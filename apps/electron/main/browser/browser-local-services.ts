/**
 * 本机网页服务的数据来源：枚举 LISTEN 端口、补进程信息、探测端口是否在提供网页。
 * 调度、缓存与订阅在 `browser-local-service-monitor.ts`。
 *
 * 只认本应用（当前桌面端连着的 Rust 宿主）启动的进程，判定见 {@link isOwnedBy}：
 * - 宿主 pid 在进程的祖先链上（宿主起的插件进程、agent 的命令、应用内终端与它们的子孙）；
 * - 或进程的环境里有 `FTAI_HOST_PID=<宿主 pid>`：宿主启动时写下这个变量，子进程都继承它。父进程已经退出、
 *   被 launchd 收养的孤儿进程（`nohup npm run dev &`）在进程树上看不出归属，只能靠它。macOS 与 Linux 能读
 *   别的进程的环境，Windows 不能，所以 Windows 上孤儿进程认不出来。
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { promisify } from "node:util";
import type {
  LocalHttpService,
  LocalServiceScheme,
} from "@shared/browser/browser-local-services";

const execFileAsync = promisify(execFile);

/** 本机服务毫秒级应答；超时的基本是收下连接却等对方先开口的非 HTTP 服务。 */
const PROBE_TIMEOUT_MS = 1500;
const COMMAND_TIMEOUT_MS = 5000;
const COMMAND_MAX_BUFFER = 4 * 1024 * 1024;

/** 一个处于 LISTEN 状态的 TCP socket，未经任何判断。 */
export interface ListeningSocket {
  pid: number;
  /** 绑定地址：`*`、`0.0.0.0`、`127.0.0.1`、`::`、`::1` 或具体网卡 IP */
  host: string;
  port: number;
  /** 枚举命令顺带给出的进程名；给不出（netstat）为 null，由 describeProcesses 补 */
  processName: string | null;
}

export interface ProcessInfo {
  processName: string | null;
  startedAtMs: number | null;
  /** 父、祖父……直到 1（或链断），不含自身；Windows 上按 ParentProcessId 与创建时间核对过，防 pid 复用错链 */
  ancestors: number[];
  /** 环境里 `FTAI_HOST_PID` 的值；读不到（Windows，或 Apple 的平台二进制）为 null */
  hostMarker: number | null;
}

/** 认不出的进程（查询失败、权限不足）按空信息处理：没有祖先链也没有标记。 */
export const UNKNOWN_PROCESS: ProcessInfo = {
  processName: null,
  startedAtMs: null,
  ancestors: [],
  hostMarker: null,
};

/**
 * 这个进程是不是本应用启动的：宿主 pid 在它的祖先链上，或它的环境里带着这个宿主写的标记。
 * 宿主自己不算（它自己的端口不是网页服务）；不知道宿主是谁时谁都不算。
 */
export function isOwnedBy(
  pid: number,
  info: ProcessInfo | undefined,
  hostPid: number | null,
): boolean {
  if (hostPid === null || pid === hostPid || !info) return false;
  return info.ancestors.includes(hostPid) || info.hostMarker === hostPid;
}

export interface ListingSource {
  /** 每轮调用，要便宜 */
  listSockets(): Promise<ListeningSocket[]>;
  /** 只对新出现的 pid 调用一次，可以贵一点 */
  describeProcesses(pids: number[]): Promise<Map<number, ProcessInfo>>;
}

/** 同一端口的所有绑定合并为一个探测对象。 */
export interface ProbeCandidate {
  /** 端口 + 持有它的全部 pid，任一进程换了就是另一个对象 */
  key: string;
  /** 多个进程共持一个端口（fork 出的 worker）时取最小的那个 */
  pid: number;
  processName: string | null;
  port: number;
  /** 探测时依次尝试的回环地址 */
  hosts: string[];
}

export type ProbeFn = (host: string, port: number) => Promise<LocalServiceScheme | null>;

function parseSocketName(name: string, pid: number, processName: string | null): ListeningSocket | null {
  const separator = name.lastIndexOf(":");
  if (separator === -1) return null;
  const port = Number(name.slice(separator + 1));
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return null;
  let host = name.slice(0, separator);
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  return { pid, host, port, processName };
}

/**
 * 解析 `lsof -F pcn` 的字段输出：每行首字符是字段名，`p` 开启一个进程块，
 * 后续 `c` 是命令名，`n` 是该进程每个 socket 的地址。
 */
export function parseLsofListening(stdout: string): ListeningSocket[] {
  const sockets: ListeningSocket[] = [];
  let pid = 0;
  let processName: string | null = null;
  for (const line of stdout.split("\n")) {
    const value = line.slice(1);
    switch (line[0]) {
      case "p":
        pid = Number(value);
        processName = null;
        break;
      case "c":
        processName = value;
        break;
      case "n": {
        const socket = parseSocketName(value, pid, processName);
        if (socket) sockets.push(socket);
        break;
      }
      default:
        break;
    }
  }
  return sockets;
}

/** 解析 `netstat -ano` 的表格输出，只取 TCP 的 LISTENING 行；进程名要另查。 */
export function parseNetstatListening(stdout: string): ListeningSocket[] {
  const sockets: ListeningSocket[] = [];
  for (const line of stdout.split("\n")) {
    const [protocol, local, , state, pidText] = line.trim().split(/\s+/);
    if (protocol !== "TCP" || state !== "LISTENING" || !local) continue;
    const pid = Number(pidText);
    if (!Number.isInteger(pid)) continue;
    const socket = parseSocketName(local, pid, null);
    if (socket) sockets.push(socket);
  }
  return sockets;
}

const ELAPSED_PATTERN = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/;

/**
 * 解析 `ps -o pid=,etime=` 的输出，换算成启动时刻。
 *
 * 用 etime（`[[dd-]hh:]mm:ss`，格式固定）而不是 lstart：后者按 locale 打印日期，解析不可靠。
 */
export function parsePsStartTimes(stdout: string, nowMs: number): Map<number, number> {
  const startedAt = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const [pidText, elapsed] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const match = elapsed ? ELAPSED_PATTERN.exec(elapsed) : null;
    if (!Number.isInteger(pid) || !match) continue;
    const [, days = "0", hours = "0", minutes, seconds] = match;
    const elapsedSeconds = ((Number(days) * 24 + Number(hours)) * 60 + Number(minutes)) * 60 + Number(seconds);
    startedAt.set(pid, nowMs - elapsedSeconds * 1000);
  }
  return startedAt;
}

/** 祖先链最多走这么多层：异常数据里成环或链过长时不会一直走下去。 */
const MAX_ANCESTOR_DEPTH = 64;

/** 解析 `ps -A -o pid=,ppid=` 的输出：pid → 父 pid。 */
export function parsePsParents(stdout: string): Map<number, number> {
  const parents = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const [pidText, ppidText] = line.trim().split(/\s+/);
    const pid = Number(pidText);
    const ppid = Number(ppidText);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    parents.set(pid, ppid);
  }
  return parents;
}

/**
 * 沿父 pid 往上走，直到 1（launchd / init）、0、查不到，或成环。链断在中间（中间进程已退出）时只给出走得到的那一段：
 * 断掉之后的部分认不出归属，孤儿进程靠环境标记补。
 */
export function ancestorsOf(pid: number, parents: Map<number, number>): number[] {
  const ancestors: number[] = [];
  const seen = new Set([pid]);
  let current = pid;
  for (let depth = 0; depth < MAX_ANCESTOR_DEPTH; depth += 1) {
    const parent = parents.get(current);
    if (parent === undefined || parent <= 1 || seen.has(parent)) break;
    ancestors.push(parent);
    seen.add(parent);
    current = parent;
  }
  return ancestors;
}

/**
 * 解析 `ps -wwE -o pid=,command=` 的输出，取出每行进程环境里的 `FTAI_HOST_PID`。
 *
 * `-E` 把环境接在命令后面、变量之间以空格分隔，命令参数里也可能出现同样的字样，所以取最后一个匹配。
 * 只有本用户的进程能读到环境；Apple 的平台二进制（`/bin/sleep` 之类）连自己的也读不到，都记为没有。
 */
export function parsePsEnvironmentMarkers(stdout: string): Map<number, number> {
  const markers = new Map<number, number>();
  for (const line of stdout.split("\n")) {
    const match = /^\s*(\d+)\s(.*)$/.exec(line);
    if (!match) continue;
    let marker: number | null = null;
    for (const found of (match[2] ?? "").matchAll(/(?:^|\s)FTAI_HOST_PID=(\d+)(?=\s|$)/g)) {
      marker = Number(found[1]);
    }
    if (marker !== null && Number.isInteger(marker)) markers.set(Number(match[1]), marker);
  }
  return markers;
}

/** 解析 Windows 侧 PowerShell 输出的进程信息 JSON 数组（见 windowsDescribeScript）。 */
export function parseWindowsProcesses(stdout: string): Map<number, ProcessInfo> {
  const processes = new Map<number, ProcessInfo>();
  const trimmed = stdout.trim();
  if (!trimmed) return processes;
  const parsed: unknown = JSON.parse(trimmed);
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    const pid = Number(record.pid);
    if (!Number.isInteger(pid)) continue;
    const started = typeof record.started === "string" ? Date.parse(record.started) : Number.NaN;
    processes.set(pid, {
      processName: typeof record.name === "string" ? record.name : null,
      startedAtMs: Number.isNaN(started) ? null : started,
      ancestors: Array.isArray(record.ancestors)
        ? record.ancestors.map(Number).filter((value) => Number.isInteger(value))
        : [],
      // Windows 读不了别的进程的环境，归属只看进程树
      hostMarker: null,
    });
  }
  return processes;
}

const LOOPBACK_PROBE_ORDER = ["127.0.0.1", "::1"] as const;

/**
 * 绑定地址能从哪些回环地址连上。`*` 与 `::` 在 lsof 里分不清 v4/v6，`::` 默认又是
 * 双栈，两个都试；绑在具体网卡 IP 上的服务从 127.0.0.1 连不上，直接排除。
 */
function loopbackHosts(host: string): readonly string[] {
  if (host === "*" || host === "::") return LOOPBACK_PROBE_ORDER;
  if (host === "0.0.0.0" || host.startsWith("127.")) return ["127.0.0.1"];
  if (host === "::1") return ["::1"];
  return [];
}

export function toProbeCandidates(sockets: ListeningSocket[]): ProbeCandidate[] {
  const byPort = new Map<number, { owners: Map<number, ListeningSocket>; hosts: Set<string> }>();
  for (const socket of sockets) {
    const hosts = loopbackHosts(socket.host);
    if (!hosts.length) continue;
    let entry = byPort.get(socket.port);
    if (!entry) {
      entry = { owners: new Map(), hosts: new Set() };
      byPort.set(socket.port, entry);
    }
    entry.owners.set(socket.pid, socket);
    for (const host of hosts) entry.hosts.add(host);
  }
  return [...byPort]
    .map(([port, { owners, hosts }]) => {
      const pids = [...owners.keys()].sort((a, b) => a - b);
      const owner = owners.get(Math.min(...pids));
      return {
        key: `${port}:${pids.join(",")}`,
        pid: owner?.pid ?? 0,
        processName: owner?.processName ?? null,
        port,
        hosts: LOOPBACK_PROBE_ORDER.filter((host) => hosts.has(host)),
      };
    })
    .sort((a, b) => a.port - b.port);
}

const HTML_MEDIA_TYPES = new Set(["text/html", "application/xhtml+xml"]);
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 3;
const LOOPBACK_HOSTNAMES = new Set(["localhost", "127.0.0.1", "[::1]"]);

interface ProbeResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
}

function isHtmlContentType(header: string | undefined): boolean {
  const mediaType = header?.split(";", 1)[0]?.trim().toLowerCase();
  return Boolean(mediaType && HTML_MEDIA_TYPES.has(mediaType));
}

/**
 * 只跟随回环地址上同协议同端口的跳转；跳去别的端口或别的机器，这个端口就不是在提供网页。
 * localhost 与 127.0.0.1 / ::1 视为同一处：服务端按配置拼出的绝对地址常写的是 localhost。
 */
function sameOriginRedirect(
  response: ProbeResponse,
  port: number,
  scheme: LocalServiceScheme,
): string | null {
  const location = response.headers.location;
  if (!REDIRECT_STATUSES.has(response.status) || !location) return null;
  let target: URL;
  try {
    target = new URL(location, `${scheme}://localhost:${port}/`);
  } catch {
    return null;
  }
  const targetPort = target.port || (target.protocol === "https:" ? "443" : "80");
  if (target.protocol !== `${scheme}:` || targetPort !== String(port)) return null;
  if (!LOOPBACK_HOSTNAMES.has(target.hostname.toLowerCase())) return null;
  return `${target.pathname}${target.search}`;
}

/** 拿到响应头就断开：判定只看头部，正文不需要。 */
function requestHeaders(
  host: string,
  port: number,
  scheme: LocalServiceScheme,
  path: string,
): Promise<ProbeResponse | "timeout" | null> {
  return new Promise((resolve) => {
    const options = {
      host,
      port,
      method: "GET",
      path,
      agent: false,
      timeout: PROBE_TIMEOUT_MS,
      headers: { connection: "close" },
    };
    const request = scheme === "https"
      ? https.request({ ...options, rejectUnauthorized: false }, onResponse)
      : http.request(options, onResponse);
    let timedOut = false;
    function onResponse(response: http.IncomingMessage) {
      resolve({ status: response.statusCode ?? 0, headers: response.headers });
      response.destroy();
    }
    request.on("timeout", () => {
      timedOut = true;
      request.destroy();
    });
    request.on("error", () => resolve(timedOut ? "timeout" : null));
    request.end();
  });
}

async function probeScheme(
  host: string,
  port: number,
  scheme: LocalServiceScheme,
): Promise<boolean | "timeout"> {
  let path = "/";
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const response = await requestHeaders(host, port, scheme, path);
    if (response === "timeout") return "timeout";
    if (!response) return false;
    const next = sameOriginRedirect(response, port, scheme);
    if (next === null) return isHtmlContentType(response.headers["content-type"]);
    path = next;
  }
  return false;
}

/**
 * 唯一的判定依据：请求首页，最终响应的 Content-Type 是 HTML。状态码不管（登录页常是 401，
 * SPA 的 404 也是页面）；连接被拒、回了非 HTTP 字节、超时不应答、或 Content-Type 不是 HTML 都算不是。
 *
 * 用 GET 而不是 HEAD：不少服务对 HEAD 只回 405 或不带 Content-Type，那就看不到证据了。
 * 明文不通再试 TLS；但明文超时就不试了——TLS 服务收到明文会立刻断开而不是沉默，再等一次只是白等。
 */
export async function probeHttp(host: string, port: number): Promise<LocalServiceScheme | null> {
  const plain = await probeScheme(host, port, "http");
  if (plain === true) return "http";
  if (plain === "timeout") return null;
  return (await probeScheme(host, port, "https")) === true ? "https" : null;
}

/** 从探测结果拼出对外的服务对象。 */
export function toLocalHttpService(
  candidate: ProbeCandidate,
  host: string,
  scheme: LocalServiceScheme,
  info: ProcessInfo | undefined,
): LocalHttpService {
  return {
    host,
    port: candidate.port,
    pid: candidate.pid,
    processName: candidate.processName ?? info?.processName ?? "",
    scheme,
    startedAtMs: info?.startedAtMs ?? null,
  };
}

/**
 * lsof 与 ps 在没有任何匹配、或有些进程无权查看时都以 1 退出，stdout 里已有的结果照常可用；
 * 只有根本没跑起来（找不到命令等）才没有 stdout。
 */
async function execCollectingStdout(file: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync(file, args, {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
      env: { ...process.env, LC_ALL: "C" },
    });
    return stdout;
  } catch (error) {
    const stdout = (error as { stdout?: unknown })?.stdout;
    if (typeof stdout === "string") return stdout;
    throw error;
  }
}

function pidList(pids: number[]): string {
  return pids.filter((pid) => Number.isInteger(pid) && pid > 0).join(",");
}

/**
 * 读一批进程的环境里有没有宿主的标记；读不到就是没有（别的用户的进程、已经退出的进程、平台二进制）。
 * macOS 一次 `ps -wwE` 全读出来；Linux 逐个读 `/proc/<pid>/environ`。
 */
async function readHostMarkers(pids: number[]): Promise<Map<number, number>> {
  if (process.platform === "darwin") {
    return parsePsEnvironmentMarkers(
      await execCollectingStdout("ps", ["-wwE", "-o", "pid=,command=", "-p", pidList(pids)]),
    );
  }
  if (process.platform === "linux") {
    const markers = new Map<number, number>();
    await Promise.all(pids.map(async (pid) => {
      try {
        const environ = await readFile(`/proc/${String(pid)}/environ`, "utf8");
        const entry = environ.split("\0").find((item) => item.startsWith("FTAI_HOST_PID="));
        if (!entry) return;
        const value = Number(entry.slice("FTAI_HOST_PID=".length));
        if (Number.isInteger(value)) markers.set(pid, value);
      } catch {
        // 读不到就是没有
      }
    }));
    return markers;
  }
  return new Map();
}

const unixSource: ListingSource = {
  async listSockets() {
    return parseLsofListening(
      await execCollectingStdout("lsof", ["-nP", "+c", "0", "-iTCP", "-sTCP:LISTEN", "-F", "pcn"]),
    );
  },
  async describeProcesses(pids) {
    const list = pidList(pids);
    if (!list) return new Map();
    // 三项互不依赖，任一失败都不影响其他项：拿不到的部分按空处理，进程照常按「不是本应用的」排除
    const [startedAt, parents, markers] = await Promise.all([
      execCollectingStdout("ps", ["-o", "pid=,etime=", "-p", list])
        .then((stdout) => parsePsStartTimes(stdout, Date.now()), () => new Map<number, number>()),
      execCollectingStdout("ps", ["-A", "-o", "pid=,ppid="])
        .then(parsePsParents, () => new Map<number, number>()),
      readHostMarkers(pids).catch(() => new Map<number, number>()),
    ]);
    return new Map(pids.map((pid) => [pid, {
      processName: null,
      startedAtMs: startedAt.get(pid) ?? null,
      ancestors: ancestorsOf(pid, parents),
      hostMarker: markers.get(pid) ?? null,
    }]));
  },
};

/**
 * 别人的进程读 StartTime 会抛拒绝访问，拿不到就留空。
 *
 * 祖先链从 Win32_Process 的 ParentProcessId 往上走：Windows 没有能读别的进程环境的办法，孤儿进程只能靠它。
 * 父进程比子进程还晚创建时说明 pid 已被复用，链断在这里。
 */
function windowsDescribeScript(pids: string): string {
  return [
    "$procs = @{};",
    "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate -ErrorAction SilentlyContinue | ForEach-Object { $procs[[int]$_.ProcessId] = $_ };",
    `$items = @(Get-Process -Id ${pids} -ErrorAction SilentlyContinue | ForEach-Object {`,
    "  $started = $null;",
    "  try { $started = $_.StartTime.ToUniversalTime().ToString('o') } catch {}",
    "  $chain = @();",
    "  $current = [int]$_.Id;",
    "  $guard = 0;",
    "  while ($guard -lt 64) {",
    "    $record = $procs[$current];",
    "    if ($null -eq $record) { break }",
    "    $parentId = [int]$record.ParentProcessId;",
    "    if ($parentId -le 1) { break }",
    "    $parent = $procs[$parentId];",
    "    if ($null -eq $parent) { break }",
    "    if ($parent.CreationDate -gt $record.CreationDate) { break }",
    "    $chain += $parentId;",
    "    $current = $parentId;",
    "    $guard += 1;",
    "  }",
    "  [pscustomobject]@{ pid = $_.Id; name = $_.ProcessName; started = $started; ancestors = @($chain) }",
    "});",
    "ConvertTo-Json -Compress -InputObject $items",
  ].join(" ");
}

/** 每轮只跑 netstat（几十毫秒）；PowerShell 启动要几百毫秒，只在出现新 pid 时跑一次。 */
const windowsSource: ListingSource = {
  async listSockets() {
    const { stdout } = await execFileAsync("netstat", ["-ano"], {
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: COMMAND_MAX_BUFFER,
      windowsHide: true,
    });
    return parseNetstatListening(stdout);
  },
  async describeProcesses(pids) {
    const list = pidList(pids);
    if (!list) return new Map();
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", windowsDescribeScript(list)],
      { timeout: COMMAND_TIMEOUT_MS, maxBuffer: COMMAND_MAX_BUFFER, windowsHide: true },
    );
    return parseWindowsProcesses(stdout);
  },
};

export function createPlatformListingSource(): ListingSource {
  return process.platform === "win32" ? windowsSource : unixSource;
}
