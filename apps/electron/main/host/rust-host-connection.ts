/**
 * 连 Rust 宿主（docs/architecture.md，生命周期见 host-manager.ts）。宿主是每个数据目录一个的后台服务，主进程是它的客户端：拉起宿主
 * 可执行文件，它要么自己当宿主，要么把本可执行文件起的、已在跑的宿主交给我们，要么告诉我们另一份安装的宿主占着这个数据
 * 目录（Rust 侧 `crates/host/src/daemon.rs`：有效的宿主不会被隐式替换）。宿主的环境、日志、Sentry 与钥匙串都由它自己办，
 * 主进程只做这些（Rust 侧 `crates/host/src/lifecycle.rs`）：
 * - 拉起：可执行文件起一个脱离本进程的宿主进程（怎样脱离由它负责），把它的 `ready`（宿主协议的地址，带令牌；宿主的 pid）、
 *   `occupied`（另一份安装的宿主占着，没动它；用户确认改用这一份后带 `--takeover` 再拉起）或 `fatal`（启动失败）作为 stdout
 *   上唯一的一行转给我们，随即退出。之前的 stderr（宿主来不及记日志的输出，如 panic）逐行记进
 *   应用日志。
 * - 生命周期通道：以同一个令牌连宿主协议同一端口上的 `/lifecycle`（WebSocket，每帧一条 JSON），一直连着，表示桌面端在运行
 *   （窗口全关、只剩托盘也算）。经它应答数据导入时取旧登录令牌的请求（`legacy-user-token-request` / `legacy-user-token`，名字与
 *   形状沿用 0.12 宿主协议）。通道意外断开说明宿主不在了，按故障处理。
 * - 停止：装更新前运行可执行文件的 `--stop`，等宿主跑完在跑的轮次、退出完（先停后装）。
 * 应用退出时只断开通道，宿主留在后台。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { statSync } from "node:fs";
import { basename } from "node:path";
import { createInterface } from "node:readline";

/** 拉起的可执行文件 stderr 的一行，由主进程写进应用日志。 */
export interface HostStderrLine {
  /** 毫秒时间戳。 */
  readonly ts: number;
  readonly message: string;
}

export type HostFailureKind = "spawn" | "exit" | "protocol" | "lifecycle" | "fatal";

/** 没能连上宿主，或连上之后宿主不在了。 */
export interface HostFailure {
  message: string;
  /** 宿主自报的完整错误，或 stderr 末尾。 */
  diagnostic: string;
  kind?: HostFailureKind;
  /** spawn 错误码（如 UNKNOWN / ENOENT / EACCES）、进程退出码或 WebSocket 关闭码。 */
  code?: string | number | null;
  /** 计划内退出（如 WS Close 1001 带已知原因）或瞬态断连时设为 false，不上报 fatal。 */
  fatal?: boolean;
  /** 宿主大概率仍存活或正在平滑换代（如 1006 但 PID 仍存活、1001 replaced），首次可静默重连不闪故障页。 */
  transient?: boolean;
  /** 附加到 Sentry 的结构化上下文（不含 PII）。 */
  tags?: Record<string, string>;
}

/** 对 `legacy-user-token-request` 的应答：`token` 为 null 表示没有；`error` 是没能读出的原因。 */
interface LegacyUserTokenAnswer {
  readonly type: "legacy-user-token";
  readonly id: number;
  readonly token: string | null;
  readonly error?: string;
}

/** 占着数据目录的另一份安装的宿主。 */
export interface HostOccupant {
  /** 起它的宿主可执行文件。 */
  readonly executable: string;
  /** 它的安装说明里的版本；没有时为 null。 */
  readonly version: string | null;
  readonly pid: number;
}

export interface RustHostConnectionOptions {
  /** 宿主可执行文件的绝对路径。 */
  binary: string;
  /** 另一份安装的宿主占着数据目录，没动它；这一次连接到此结束，要改用这一份时以 `takeover` 再连。 */
  onOccupied: (occupant: HostOccupant) => void;
  /** 连上了宿主：`url` 是渲染进程直连的 WebSocket 地址，带鉴权参数；`pid` 是宿主的进程。 */
  onReady: (url: string, pid: number) => void;
  /** 没能连上宿主，或连上之后宿主不在了。每次连接只报告一次，主动断开不算。 */
  onFailure: (failure: HostFailure) => void;
  /** 拉起的可执行文件 stderr 的一行。 */
  onStderr: (line: HostStderrLine) => void;
  /** 读旧正式版保存的登录令牌（数据导入）；没有时为 null，读不出时抛错。 */
  readLegacyUserToken: () => Promise<string | null>;
  /** 测试注入用；默认使用 Node `child_process.spawn`。 */
  spawnProcess?: typeof spawn;
  /** 测试注入用；默认使用全局 `WebSocket`。 */
  createWebSocket?: (url: string) => WebSocket;
  /** 测试注入用；默认通过 `process.kill(pid, 0)` 探测进程是否仍存活。 */
  isPidAlive?: (pid: number) => boolean;
}

type RustHostEvent =
  | { type: "ready"; url: string; pid: number; desktopTickets?: boolean }
  | { type: "occupied"; pid: number; executable: string; version: string | null }
  | { type: "fatal"; message: string; diagnostic: string };

/** 一次连接：就绪之前是拉起的可执行文件，之后是生命周期通道。 */
interface Attempt {
  launcher: ChildProcess | undefined;
  lifecycle: WebSocket | undefined;
  stderr: string;
  /** 已报告故障或已主动断开：之后的事件都不再处理。 */
  ended: boolean;
}

const MAX_STDERR_CHARS = 64 * 1024;

/** 解析宿主 stdout 的一行；不是合法的消息时为 undefined。 */
export function parseRustHostEvent(line: string): RustHostEvent | undefined {
  const record = parseObject(line);
  if (record?.type === "ready") {
    return typeof record.url === "string" && typeof record.pid === "number" ? (record as RustHostEvent) : undefined;
  }
  if (record?.type === "occupied") {
    if (typeof record.pid !== "number" || typeof record.executable !== "string") return undefined;
    return { type: "occupied", pid: record.pid, executable: record.executable, version: typeof record.version === "string" ? record.version : null };
  }
  if (record?.type === "fatal") {
    return typeof record.message === "string" && typeof record.diagnostic === "string" ? (record as RustHostEvent) : undefined;
  }
  return undefined;
}

/** 生命周期通道上宿主发来的取旧令牌请求的 id；别的帧（只给启动入口的消息）为 undefined。 */
export function legacyUserTokenRequestId(frame: string): number | undefined {
  const record = parseObject(frame);
  return record?.type === "legacy-user-token-request" && typeof record.id === "number" ? record.id : undefined;
}

/** 宿主协议地址（`ws://127.0.0.1:<端口>/ws?token=…`）对应的生命周期通道：同一端口、同一个令牌。 */
export function lifecycleUrl(url: string): string {
  const lifecycle = new URL(url);
  lifecycle.pathname = "/lifecycle";
  return lifecycle.toString();
}

function parseObject(text: string): Record<string, unknown> | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Windows CSRSS 注销/关机终止控制台进程的退出码（0x40010004 = DBG_TERMINATE_PROCESS）。 */
export const WINDOWS_EXIT_LOGOFF = 0x40010004;
/** Windows 会话关闭期间新建进程 DLL 初始化失败退出码（0xC0000142 = STATUS_DLL_INIT_FAILED）。 */
export const WINDOWS_EXIT_DLL_INIT_FAILED = 0xC0000142;

/** 宿主主动告知的计划内退出原因（通过 WS Close 1001 reason 下发）。 */
const PLANNED_CLOSE_REASONS = new Set([
  "asked to stop",
  "asked to shut down",
  "the host executable was replaced",
  "windows session ending",
  "signal sigterm",
  "host is exiting",
]);

/** 格式化退出码：Windows NTSTATUS（>= 0x10000）统一转为大写十六进制，避免 Sentry 混组不同崩溃码。 */
export function formatHostExitCode(code: number | null | undefined): string {
  if (typeof code !== "number" || !Number.isFinite(code)) return "null";
  if (code >= 0x10000) return `0x${(code >>> 0).toString(16).toUpperCase()}`;
  return String(code);
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCodeOf(error) === "EPERM";
  }
}

function wsErrorDetail(event: Event): string {
  const err = (event as { error?: unknown }).error;
  if (err instanceof Error) {
    const cause = (err as { cause?: unknown }).cause;
    const causeText = cause instanceof Error ? cause.message : (typeof cause === "string" ? cause : "");
    return causeText ? `${err.message} (${causeText})` : err.message;
  }
  const msg = (event as { message?: unknown }).message;
  return typeof msg === "string" ? msg : "";
}

function errorCodeOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" || typeof code === "number" ? String(code) : undefined;
}

function errorErrnoOf(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("errno" in error)) return undefined;
  const errno = (error as { errno?: unknown }).errno;
  return typeof errno === "string" || typeof errno === "number" ? String(errno) : undefined;
}

/** 收集不含 PII 的宿主二进制诊断信息（文件名、是否存在、体积），帮助区分安全软件拦截与文件损坏/缺失。 */
function spawnFailureDiagnostic(binary: string, error: unknown): string {
  const lines: string[] = [];
  const name = basename(binary);
  const code = errorCodeOf(error);
  const errno = errorErrnoOf(error);
  lines.push(`binary=${name} platform=${process.platform} arch=${process.arch}`);
  if (code !== undefined || errno !== undefined) {
    lines.push(`error_code=${code ?? "none"} errno=${errno ?? "none"}`);
  }
  try {
    const stat = statSync(binary);
    lines.push(`binary_exists=true is_file=${String(stat.isFile())} size=${String(stat.size)}`);
  } catch (statError) {
    lines.push(`binary_exists=false stat_error=${errorCodeOf(statError) ?? String(statError)}`);
  }
  const detail = error instanceof Error ? (error.stack ?? error.message) : String(error);
  lines.push(detail);
  return lines.join("\n");
}

function buildSpawnFailure(binary: string, error: unknown): HostFailure {
  const code = errorCodeOf(error);
  const message = error instanceof Error ? error.message : String(error);
  return {
    message,
    diagnostic: spawnFailureDiagnostic(binary, error),
    kind: "spawn",
    ...(code !== undefined ? { code } : {}),
    tags: {
      host_failure_kind: "spawn",
      ...(code !== undefined ? { host_error_code: code } : {}),
    },
  };
}

export class RustHostConnection {
  private current: Attempt | undefined;

  constructor(private readonly options: RustHostConnectionOptions) {}

  /**
   * 拉起宿主可执行文件并连上宿主；已在连或已连上时什么也不做。`takeover` 是用户确认了改用这一份安装：另一份安装的宿主
   * 占着数据目录时请它退出。
   */
  connect(env: NodeJS.ProcessEnv, takeover = false): void {
    if (this.current !== undefined) return;
    const attempt: Attempt = { launcher: undefined, lifecycle: undefined, stderr: "", ended: false };
    this.current = attempt;
    const runSpawn = this.options.spawnProcess ?? spawn;
    // 不加 detached：拉起的进程转交完就退出，宿主由它另起、自己脱离（Windows 上 detached 会让宿主没有控制台，它再起的
    // 控制台程序各弹一个窗口）。stdin 给空设备，宿主不以它判断客户端在不在。
    // Windows 上 libuv 对 UV_UNKNOWN（如 Smart App Control / AV 拦截）会同步抛错而非发 error 事件，必须 try/catch。
    let launcher: ChildProcess;
    try {
      launcher = runSpawn(this.options.binary, takeover ? ["--takeover"] : [], { env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    } catch (error) {
      this.fail(attempt, buildSpawnFailure(this.options.binary, error));
      return;
    }
    attempt.launcher = launcher;
    launcher.stdout?.setEncoding("utf8");
    launcher.stderr?.setEncoding("utf8");
    if (launcher.stdout) {
      const lines = createInterface({ input: launcher.stdout, terminal: false });
      lines.on("line", (line) => {
        if (!line.trim() || attempt.launcher !== launcher) return;
        const event = parseRustHostEvent(line);
        if (event === undefined) launcher.kill("SIGTERM");
        this.release(attempt);
        if (event === undefined) this.fail(attempt, { message: "rust host sent an invalid message", diagnostic: line.slice(0, 1024), kind: "protocol" });
        else if (event.type === "fatal") this.fail(attempt, { message: event.message, diagnostic: event.diagnostic, kind: "fatal" });
        else if (event.type === "occupied") this.occupied(attempt, event);
        else this.openLifecycle(attempt, event.url, event.pid, event.desktopTickets === true);
      });
      // 没给 ready 就退出了：`exit` 可能先于最后一行到达，等 stdout 也读完再断定。stdout 只有拉起的进程持有（宿主进程的 stdout
      // 是它们之间的另一条管道），它退出后必然读完
      let exit: { message: string; code: number | null; signal: NodeJS.Signals | null } | undefined;
      let stdoutClosed = false;
      const settle = (): void => {
        if (exit !== undefined && stdoutClosed && attempt.launcher === launcher) {
          const exitCodeHex = formatHostExitCode(exit.code);
          this.fail(attempt, {
            message: exit.message,
            diagnostic: attempt.stderr.trim(),
            kind: "exit",
            code: exit.code,
            // 0x40010004 明确是 Windows 注销/关机终止，不上报 fatal
            fatal: exit.code !== WINDOWS_EXIT_LOGOFF,
            tags: {
              host_failure_kind: "exit",
              host_exit_code: exitCodeHex,
              ...(exit.signal ? { host_exit_signal: exit.signal } : {}),
            },
          });
        }
      };
      lines.once("close", () => {
        stdoutClosed = true;
        settle();
      });
      launcher.once("exit", (code, signal) => {
        exit = {
          message: `rust host exited before it was ready (code ${String(code)}, signal ${String(signal)})`,
          code,
          signal,
        };
        settle();
      });
    }
    if (launcher.stderr) {
      launcher.stderr.on("data", (chunk: string) => { attempt.stderr = (attempt.stderr + chunk).slice(-MAX_STDERR_CHARS); });
      createInterface({ input: launcher.stderr, terminal: false }).on("line", (line) => {
        if (line.trim()) this.options.onStderr({ ts: Date.now(), message: line });
      });
    }
    launcher.once("error", (error) => { this.fail(attempt, buildSpawnFailure(this.options.binary, error)); });
  }

  /** 断开：宿主留在后台。还在拉起时不等它，宿主照样起来。 */
  disconnect(): void {
    const attempt = this.current;
    if (attempt === undefined) return;
    this.current = undefined;
    attempt.ended = true;
    this.release(attempt);
    attempt.lifecycle?.close();
  }

  /**
   * 请这个数据目录的宿主退出并等它退出完（装更新前）：运行可执行文件的 `--stop`，宿主先等在跑的轮次跑完（最多 60 秒），可执行文件
   * 等到它退出、放掉数据目录才返回（Rust 侧 `daemon::stop`，最多 90 秒）。期间不断开：界面照常能看、能答审批。没停掉也返回，
   * 不挡安装：Windows 安装器装之前会再停一次（resources/installer.nsh），macOS 上宿主发现自己被换掉后会自己退出。
   */
  stopHost(env: NodeJS.ProcessEnv): Promise<void> {
    return new Promise((resolve) => {
      const runSpawn = this.options.spawnProcess ?? spawn;
      let stopping: ChildProcess;
      try {
        stopping = runSpawn(this.options.binary, ["--stop"], { env, stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
      } catch (error) {
        console.warn(`[RustHostConnection] could not stop the rust host: ${error instanceof Error ? error.message : String(error)}`);
        resolve();
        return;
      }
      let stderr = "";
      stopping.stderr?.setEncoding("utf8");
      stopping.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-MAX_STDERR_CHARS); });
      stopping.once("error", (error) => {
        console.warn(`[RustHostConnection] could not stop the rust host: ${error.message}`);
        resolve();
      });
      stopping.once("close", (code) => {
        if (code !== 0) console.warn(`[RustHostConnection] the rust host did not stop (code ${String(code)}): ${stderr.trim()}`);
        resolve();
      });
    });
  }

  /** 另一份安装的宿主占着：这一次连接到此结束，不算故障，也不重连。 */
  private occupied(attempt: Attempt, occupant: HostOccupant): void {
    if (attempt.ended) return;
    attempt.ended = true;
    if (this.current === attempt) this.current = undefined;
    this.options.onOccupied({ executable: occupant.executable, version: occupant.version, pid: occupant.pid });
  }

  /** 不再读拉起的进程：关掉管道，不让它拖住本进程退出。 */
  private release(attempt: Attempt): void {
    const launcher = attempt.launcher;
    if (launcher === undefined) return;
    attempt.launcher = undefined;
    launcher.stdout?.destroy();
    launcher.stderr?.destroy();
    launcher.unref();
  }

  private openLifecycle(attempt: Attempt, url: string, pid: number, desktopTickets: boolean): void {
    const createWs = this.options.createWebSocket ?? ((target: string) => new WebSocket(target));
    const checkPidAlive = this.options.isPidAlive ?? defaultIsPidAlive;
    // daemon 地址也给命令行使用。桌面票据由已认证的生命周期通道单独签发，重连时重新取得。
    const lifecycle = new URL(lifecycleUrl(url));
    if (desktopTickets) lifecycle.searchParams.set("desktopHandshake", "1");
    const socket = createWs(lifecycle.toString());
    let ready = !desktopTickets;
    attempt.lifecycle = socket;
    let opened = false;
    let connectedAt = 0;
    let lastError = "";
    socket.addEventListener("open", () => {
      opened = true;
      connectedAt = Date.now();
      if (!attempt.ended && ready) this.options.onReady(url, pid);
    }, { once: true });
    socket.addEventListener("error", (event) => {
      const detail = wsErrorDetail(event);
      if (detail) lastError = detail;
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      if (!ready && !attempt.ended) {
        const notice = parseObject(event.data);
        if (notice?.type === "desktop-ticket" && typeof notice.ticket === "string" && notice.ticket) {
          const endpoint = new URL(url);
          endpoint.searchParams.set("desktopTicket", notice.ticket);
          ready = true;
          this.options.onReady(endpoint.toString(), pid);
          return;
        }
      }
      const id = legacyUserTokenRequestId(event.data);
      if (id !== undefined) this.answerLegacyUserToken(attempt, socket, id);
    });
    // 连不上（`error` 之后也会到这里）或宿主不在了
    socket.addEventListener("close", (event) => {
      const reason = typeof event.reason === "string" ? event.reason.trim() : "";
      const uptimeMs = opened ? Math.max(0, Date.now() - connectedAt) : 0;
      const planned = event.code === 1001 && PLANNED_CLOSE_REASONS.has(reason);
      const pidAlive = planned ? false : checkPidAlive(pid);
      const transientDrop = event.code === 1006 && opened && pidAlive;
      const transientReplace = planned && reason === "the host executable was replaced";
      const diagnosticLines = [
        `ws_code=${String(event.code)} ws_was_open=${String(opened)} uptime_ms=${String(uptimeMs)} pid_alive=${String(pidAlive)}`,
      ];
      if (reason) diagnosticLines.push(`reason=${reason}`);
      if (lastError) diagnosticLines.push(`error=${lastError}`);
      this.fail(attempt, {
        message: `the rust host (pid ${String(pid)}) closed the lifecycle channel (code ${String(event.code)})`,
        diagnostic: diagnosticLines.join("\n"),
        kind: "lifecycle",
        code: event.code,
        fatal: !planned && !transientDrop,
        transient: transientDrop || transientReplace,
        tags: {
          host_failure_kind: "lifecycle",
          host_ws_code: String(event.code),
          host_ws_was_open: String(opened),
          host_pid_alive: String(pidAlive),
          ...(reason ? { host_close_reason: reason } : {}),
        },
      });
    });
  }

  /** 应答写回发请求的那条通道；读的期间它可能已经断开，这时不写。 */
  private answerLegacyUserToken(attempt: Attempt, socket: WebSocket, id: number): void {
    void this.options.readLegacyUserToken().then(
      (token) => ({ type: "legacy-user-token", id, token }) satisfies LegacyUserTokenAnswer,
      (error: unknown) => ({ type: "legacy-user-token", id, token: null, error: error instanceof Error ? error.message : String(error) }) satisfies LegacyUserTokenAnswer,
    ).then((answer) => {
      if (!attempt.ended && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(answer));
    });
  }

  private fail(attempt: Attempt, failure: HostFailure): void {
    if (attempt.ended) return;
    attempt.ended = true;
    if (this.current === attempt) this.current = undefined;
    this.release(attempt);
    attempt.lifecycle?.close();
    this.options.onFailure(failure);
  }
}
