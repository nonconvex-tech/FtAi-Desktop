/**
 * 监督 Rust 宿主（引擎）：应用启动时拉起，退出时一起停；中途崩溃时清理它留下的进程、按退避重启；连续两次启动不起来就用安全模式。
 * 一个引擎进程怎么拉起、怎么通信见 engine-process.ts，页面来源与转发见 web-app.ts。状态变化经 `onStatus` 交给生命线页
 * （lifeline/lifeline.ts）决定显示什么。
 */

import { app, protocol } from "electron";
import { classifiedError, type ErrorCategory } from "@shared/errors";
import type { SafeModeFeature } from "@shared/ipc/lifeline";
import { appendHostLogs } from "../ipc/logger.ipc";
import { CredentialBroker } from "../credentials/service";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";
import { reportHostFailure } from "../sentry";
import type { HostIdleResult } from "../updater/stealth-scheduler";
import { BundleResolver } from "./bundle";
import { EngineProcess, reapEngine, SHELL_API_VERSION, type EngineEvent, type EngineExit, type ShutdownMode } from "./engine-process";
import { EngineStarts } from "./engine-starts";
import { readLegacyUserToken } from "./legacy-user-token";
import { parseRuntimeStart, RuntimeProcesses } from "./runtime-processes";
import { APP_SCHEME, forwardWebRequest, isRustClientPath, isWebDocumentPath, rustPluginWebHost, rustWebHost, serveWebDocument } from "./web-app";

/** 拉起到打招呼：可执行文件第一次运行时系统可能要先检查它。 */
const HELLO_TIMEOUT_MS = 60_000;
/** 打招呼到就绪：读登录 shell 的环境最多 10 秒，其余一般不到 1 秒。 */
const READY_TIMEOUT_MS = 45_000;
/**
 * 等旧的后台服务退出：引擎自己最多等 90 秒，到时强行结束它、再等 5 秒（Rust 侧 `daemon::WAIT` 与 `RELEASE_WAIT`），等到之后还要启动。
 * 旧服务撤了登记、说不出是谁时，引擎 5 秒后也会说在等，不会耗光 {@link READY_TIMEOUT_MS} 被当成启动失败。
 */
const WAITING_TIMEOUT_MS = 95_000 + READY_TIMEOUT_MS;
/** 就绪之后插件一直没启动完，运行满这么久也算启动成功：慢不等于会崩。 */
const STARTED_AFTER_MS = 30_000;
/** 重启的退避：1、2、4…秒，最长 30 秒；稳定运行一分钟后归零。 */
const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;
const STABLE_AFTER_MS = 60_000;
/** 一直启动不起来时自动重试几次，之后等用户决定。 */
const MAX_FAILED_STARTS = 4;
/** 可执行文件没能拉起时自动重试几次：Windows 上每次失败都会卡住主线程一会儿。 */
const MAX_SPAWN_RETRIES = 2;
/** 请引擎退出之后，除了等对话的时间，再给它多久收尾；超过就强行结束。 */
const WIND_DOWN_MS = 10_000;
/** Windows 收到 query-session-end 之后，用户取消了关机时多久恢复。 */
const SESSION_END_FALLBACK_MS = 20_000;

/** Windows 注销、关机时系统结束控制台进程的退出码（DBG_TERMINATE_PROCESS）。 */
const WINDOWS_EXIT_LOGOFF = 0x40010004;

/** 引擎此刻的状况，`detail` 是给人看的技术细节。 */
export type HostStatus =
  | { kind: "starting" }
  /** 等升级之前留在后台的旧服务（或命令行起的后台服务）退出。 */
  | { kind: "waiting" }
  /** `safeMode` 是安全模式下停用的功能，正常启动时为 null；`safeModeChosen` 是用户自己选的安全模式。 */
  | { kind: "ready"; safeMode: readonly SafeModeFeature[] | null; safeModeChosen?: boolean }
  | { kind: "occupied"; executable: string; version: string | null }
  /** 旧服务一直没退出。 */
  | { kind: "busy"; detail: string }
  /** 引擎不在了，稍后自动重启。 */
  | { kind: "restarting"; detail: string }
  /** 不再自动重试。 */
  | { kind: "failed"; detail: string }
  /** 应用在运行中被换成了另一版，要重新打开。 */
  | { kind: "outdated" };

/** 退出码转成文字：Windows 的 NTSTATUS 写成十六进制，不同的崩溃在 Sentry 上不混成一组。 */
export function formatExitCode(code: number | null): string {
  if (code === null) return "none";
  return code >= 0x10000 ? `0x${(code >>> 0).toString(16).toUpperCase()}` : String(code);
}

/**
 * 引擎的环境就是主进程的：它按自己的安装位置找应用的其余部分、自己读登录 shell 的环境（crates/host 的 install.rs、
 * shell_env.rs）。只有一项它算不出来：以 `--user-data-dir` 隔离（开发版、走查）时的 userData。
 */
function engineEnvironment(): NodeJS.ProcessEnv {
  return app.commandLine.hasSwitch("user-data-dir")
    ? { ...process.env, FTAI_DESKTOP_USER_DATA: app.getPath("userData") }
    : { ...process.env };
}

const NOT_IDLE: HostIdleResult = { idle: false, activeSessions: 0, activeTerminals: 0, pendingInteractions: 0, remoteControlConnected: false };

export interface HostManagerOptions {
  onStatus: (status: HostStatus) => void;
  /** 引擎的进程变了：本机网页服务据此认哪些进程是本应用起的；不在时为 null。 */
  onEngine: (pid: number | null) => void;
  /** 有人请引擎退出（`ftai` 的停止命令、另一份安装确认接管）：退出整个应用。 */
  onStopRequested: (restart: boolean) => void;
}

/** 一次启动，到引擎退出为止。 */
interface Run {
  readonly engine: EngineProcess;
  /** 替它起的插件进程。 */
  readonly runtimes: RuntimeProcesses;
  readonly safeMode: boolean;
  timer: NodeJS.Timeout | undefined;
  /** 走到哪一步：打过招呼、就绪、启动成功。 */
  phase: "launched" | "greeted" | "ready" | "started";
  /** 引擎说了为什么不启动（被占用、等不到旧服务退出）：退出不算故障。 */
  declined: boolean;
  /** 启动失败的说明，等它退出时一并处理。 */
  failure: { message: string; diagnostic: string } | undefined;
}

export class HostManager {
  private readonly bundle = BundleResolver.resolveActiveBundle();
  private readonly credentials = new CredentialBroker(this.bundle.legacyKeyringModule);
  private readonly starts = new EngineStarts();
  private run: Run | undefined;
  /** 宿主协议的地址；未就绪时为 undefined。 */
  private endpoint: string | undefined;
  /** 等引擎就绪的调用（页面要的地址、引擎不在时到达的页面请求），就绪时一并兑现。 */
  private waiters: ((url: string) => void)[] = [];
  /** 连续退出了几次，决定运行中崩溃后的退避；稳定运行一分钟后归零。 */
  private exits = 0;
  /** 连续几次没能启动，决定这时的退避与要不要放弃；启动成功后归零。运行中崩溃的不算，否则会没试过安全模式就放弃。 */
  private failedStarts = 0;
  private restartTimer: NodeJS.Timeout | undefined;
  private stableTimer: NodeJS.Timeout | undefined;
  private sessionEndTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  private sessionEnding = false;
  /** 正在停：引擎退出时兑现。 */
  private stopped: (() => void) | undefined;
  /** 本轮连续故障中已上报的一种：退避重试时同一种不重复报。 */
  private reported: string | undefined;

  constructor(private readonly options: HostManagerOptions) {}

  /** 拉起引擎；已经在跑或应用正在退出时什么也不做。`takeover` 是用户确认了请另一份安装退出。 */
  start(takeover = false): void {
    if (this.stopping || this.sessionEnding || this.run) return;
    clearTimeout(this.restartTimer);
    const safeMode = this.starts.safeMode;
    this.options.onStatus({ kind: "starting" });
    const runtimes = new RuntimeProcesses({
      runtimeDir: this.bundle.firstPartyTsDir,
      onOutput: (id, data) => { engine.runtimeOutput(id, data); },
      onExit: (id, code) => { engine.runtimeExited(id, code); },
    });
    const engine = new EngineProcess({
      binary: this.bundle.hostBinary,
      args: ["--managed", ...(safeMode ? ["--safe-mode"] : []), ...(takeover ? ["--takeover"] : [])],
      env: engineEnvironment(),
      onEvent: (event) => { this.receive(run, event); },
      onExit: (exit) => { this.exited(run, exit); },
      // 引擎装上日志之后自己写，这里只有它来不及记的
      onStderr: (line) => { appendHostLogs([{ ts: Date.now(), level: "warn", name: "stderr", message: line }]); },
      answer: async (method, params) => {
        if (method === "runtime.start") return runtimes.start(parseRuntimeStart(params));
        if (method === "legacy.userToken") return readLegacyUserToken();
        const answered = this.credentials.answer(method, params);
        if (answered === undefined) throw new Error(`unknown method ${method}`);
        return answered;
      },
    });
    const run: Run = { engine, runtimes, safeMode, timer: undefined, phase: "launched", declined: false, failure: undefined };
    this.run = run;
    this.limit(run, HELLO_TIMEOUT_MS);
  }

  /** 用户在启动不起来的页面上选择重试：从头计退避。 */
  retry(): void {
    this.exits = 0;
    this.failedStarts = 0;
    this.start();
  }

  /** 用户选择以安全模式重新启动。 */
  async startSafely(): Promise<void> {
    mainLog("info", "[HostManager] the user asked for safe mode");
    this.starts.chooseSafeMode();
    await this.halt("graceful", 0);
    this.retry();
  }

  /** 用户在安全模式下选择恢复正常启动。 */
  async startNormally(): Promise<void> {
    this.starts.reset();
    await this.halt("graceful", 0);
    this.retry();
  }

  private receive(run: Run, event: EngineEvent): void {
    if (this.run !== run) return;
    switch (event.event) {
      case "hello":
        if (event.shellApiVersion !== SHELL_API_VERSION || (app.isPackaged && event.appVersion !== app.getVersion())) {
          mainLog("warn", `[HostManager] the engine on disk is another version (${String(event.appVersion)}, api ${String(event.shellApiVersion)})`);
          run.declined = true;
          run.engine.refuse();
          this.options.onStatus({ kind: "outdated" });
          return;
        }
        run.phase = "greeted";
        this.limit(run, READY_TIMEOUT_MS);
        run.engine.welcome();
        return;
      case "waiting":
        mainLog("info", `[HostManager] waiting for the previous service to exit (${event.pid === null ? "already unregistered" : `pid ${String(event.pid)}, ${String(event.version)}`})`);
        this.limit(run, WAITING_TIMEOUT_MS);
        this.options.onStatus({ kind: "waiting" });
        return;
      case "occupied":
        mainLog("warn", `[HostManager] another installation uses the data directory (${event.executable}, pid ${String(event.pid)})`);
        run.declined = true;
        this.options.onStatus({ kind: "occupied", executable: event.executable, version: event.version });
        return;
      case "busy":
        mainLog("error", `[HostManager] the previous service is stuck: ${event.message}`);
        atBoundary("engine.claim", classifiedError("engine/previous-stuck", "engine", ["retry"], { message: event.message }));
        run.declined = true;
        this.options.onStatus({ kind: "busy", detail: event.message });
        return;
      case "ready":
        mainLog("info", `[HostManager] the engine is ready (pid ${String(run.engine.pid)}${run.safeMode ? ", safe mode" : ""})`);
        run.phase = "ready";
        this.limit(run, STARTED_AFTER_MS);
        this.stableTimer = setTimeout(() => { this.exits = 0; }, STABLE_AFTER_MS);
        this.reported = undefined;
        this.endpoint = event.endpoint;
        for (const waiter of this.waiters.splice(0)) waiter(event.endpoint);
        this.options.onEngine(run.engine.pid ?? null);
        this.options.onStatus({ kind: "ready", safeMode: run.safeMode ? event.disabled : null, safeModeChosen: run.safeMode && this.starts.safeModeChosen });
        return;
      case "started":
        this.succeeded(run);
        return;
      case "stopRequested":
        this.options.onStopRequested(event.restart);
        return;
      case "runtimeStop":
        run.runtimes.stop(event.id);
        return;
      case "fatal":
        run.failure = { message: event.message, diagnostic: event.diagnostic };
    }
  }

  /** 这一步的时限。就绪之前到时算启动失败，强行结束；就绪之后到时算启动成功。 */
  private limit(run: Run, ms: number): void {
    clearTimeout(run.timer);
    run.timer = setTimeout(() => {
      if (run.phase === "ready") {
        this.succeeded(run);
        return;
      }
      run.failure = { message: `the engine did not start within ${String(ms / 1000)} s`, diagnostic: `phase=${run.phase}` };
      run.engine.kill();
    }, ms);
  }

  private succeeded(run: Run): void {
    clearTimeout(run.timer);
    run.phase = "started";
    this.failedStarts = 0;
    if (!run.safeMode) this.starts.reset();
  }

  private exited(run: Run, exit: EngineExit): void {
    if (this.run !== run) return;
    clearTimeout(run.timer);
    clearTimeout(this.stableTimer);
    this.run = undefined;
    this.endpoint = undefined;
    this.options.onEngine(null);
    // 引擎正常退出时自己收拾过了。被强行结束、崩溃的，它起的进程还在
    const clean = exit.code === 0;
    const reaped = clean || exit.spawnError ? Promise.resolve() : reapEngine(this.bundle.hostBinary, engineEnvironment());
    void Promise.all([reaped, run.runtimes.windDown()]).then(() => {
      if (this.stopped) {
        this.stopped();
        return;
      }
      if (run.declined || this.stopping || this.sessionEnding) return;
      this.failed(run, exit);
    });
  }

  private failed(run: Run, exit: EngineExit): void {
    const code = formatExitCode(exit.code);
    const reason = run.failure?.message ?? exit.spawnError?.message ?? `the engine exited (code ${code}, signal ${exit.signal ?? "none"})`;
    const detail = [reason, run.failure?.diagnostic, exit.spawnError?.diagnostic, exit.stderr].filter(Boolean).join("\n");
    const starting = run.phase !== "started";
    this.report(run, exit, code, reason, detail);
    // 没能拉起来的不算：换成安全模式也拉不起来
    if (starting && !exit.spawnError && !run.safeMode) this.starts.failed();

    this.exits += 1;
    if (starting) this.failedStarts += 1;
    if (starting && this.failedStarts >= (exit.spawnError ? 1 + MAX_SPAWN_RETRIES : MAX_FAILED_STARTS)) {
      mainLog("error", `[HostManager] ${reason}; giving up after ${String(this.failedStarts)} attempts`);
      this.options.onStatus({ kind: "failed", detail });
      return;
    }
    const delay = Math.min(RESTART_BASE_MS * 2 ** ((starting ? this.failedStarts : this.exits) - 1), RESTART_MAX_MS);
    mainLog("error", `[HostManager] ${reason}; restarting in ${String(delay)} ms`);
    this.options.onStatus({ kind: "restarting", detail });
    this.restartTimer = setTimeout(() => { this.start(); }, delay);
  }

  private report(run: Run, exit: EngineExit, code: string, reason: string, detail: string): void {
    // 正常退出（如有人直接给它发了 SIGTERM）与系统注销不是故障
    if (!run.failure && (exit.code === 0 || exit.code === WINDOWS_EXIT_LOGOFF)) return;
    const kind = exit.spawnError ? "spawn" : run.failure ? "fatal" : "exit";
    const key = `${kind}:${exit.spawnError?.code ?? (run.failure ? reason : `${code}:${exit.signal ?? ""}`)}`;
    if (this.reported === key) return;
    this.reported = key;
    const category: ErrorCategory = exit.spawnError ? "os_unavailable" : "engine";
    reportHostFailure(category, reason, detail, {
      tags: {
        host_failure_kind: kind,
        host_phase: run.phase,
        host_safe_mode: String(run.safeMode),
        ...(kind === "exit" ? { host_exit_code: code, host_exit_signal: exit.signal ?? "none" } : {}),
        ...(exit.spawnError?.code ? { host_error_code: exit.spawnError.code } : {}),
      },
      fingerprint: ["host-failed", key],
    });
  }

  /** 请引擎退出，等它（连同它起的进程）都不在了。`waitMs` 是最多等在跑的对话多久，之后还不退出就强行结束。 */
  private async halt(mode: ShutdownMode, waitMs: number): Promise<void> {
    clearTimeout(this.restartTimer);
    const { run } = this;
    if (!run) return;
    clearTimeout(run.timer);
    await new Promise<void>((resolve) => {
      const kill = setTimeout(() => {
        mainLog("error", "[HostManager] the engine did not exit in time; killing it");
        atBoundary("engine.stop", classifiedError("engine/exit-timeout", "engine", [], { message: `phase=${run.phase}` }));
        run.engine.kill();
      }, waitMs + WIND_DOWN_MS);
      this.stopped = () => {
        clearTimeout(kill);
        this.stopped = undefined;
        resolve();
      };
      run.engine.shutdown(mode, waitMs);
    });
  }

  /** 应用退出或装更新前：停掉引擎，之后不再启动，直到 {@link resume}。 */
  async stop(mode: ShutdownMode, waitMs = 0): Promise<void> {
    this.stopping = true;
    this.sessionEnding = false;
    clearTimeout(this.sessionEndTimer);
    await this.halt(mode, waitMs);
  }

  /** 装更新失败、应用接着运行：重新拉起。 */
  resume(): void {
    if (!this.stopping) return;
    this.stopping = false;
    this.retry();
  }

  /** 此刻的引擎是以安全模式启动的。 */
  get safeMode(): boolean {
    return this.run?.safeMode === true;
  }

  /** 下一次启动会不会用安全模式：引擎此刻不在时也答得出。 */
  get startsSafely(): boolean {
    return this.starts.safeMode;
  }

  /** 引擎还在（包括正在启动、正在退出）。 */
  get running(): boolean {
    return this.run !== undefined;
  }

  /**
   * Windows 收到 `query-session-end`（系统关机、注销的准备阶段）：系统会陆续结束各个进程，期间引擎退出不算故障、不重启。
   * 用户取消了关机、应用继续运行时，过一会儿恢复。
   */
  suspendForSessionEnd(): void {
    if (this.stopping) return;
    this.sessionEnding = true;
    clearTimeout(this.restartTimer);
    clearTimeout(this.sessionEndTimer);
    this.sessionEndTimer = setTimeout(() => {
      if (this.stopping || !this.sessionEnding) return;
      this.sessionEnding = false;
      this.retry();
    }, SESSION_END_FALLBACK_MS);
  }

  /** Windows 确认关机、注销：没有时间等，请引擎立即收尾；主进程一结束它也会自己退出。 */
  endSession(): void {
    this.stopping = true;
    this.run?.engine.shutdown("abort");
  }

  /** 宿主协议的地址，没就绪时等到就绪。 */
  rustHostEndpoint(): Promise<string> {
    if (this.endpoint !== undefined) return Promise.resolve(this.endpoint);
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  /**
   * 引擎有没有在做事（进行中的对话、终端、待答的审批与提问、远程控制连接）。引擎没就绪、超时或答得不对时为 undefined。
   */
  async activity(timeoutMs = 2_000): Promise<HostIdleResult | undefined> {
    if (this.endpoint === undefined) return undefined;
    const host = rustWebHost(this.endpoint);
    try {
      const response = await fetch(`${host.origin}/health/idle`, { headers: host.credentials, signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) return undefined;
      const body = (await response.json()) as Record<string, unknown>;
      if (typeof body.idle !== "boolean") return undefined;
      const count = (value: unknown): number => (typeof value === "number" ? value : 0);
      return {
        idle: body.idle,
        activeSessions: count(body.activeSessions),
        activeTerminals: count(body.activeTerminals),
        pendingInteractions: count(body.pendingInteractions),
        remoteControlConnected: body.remoteControlConnected === true,
      };
    } catch {
      return undefined;
    }
  }

  /** 能不能趁空闲静默重启：不确定时一律当作在忙。 */
  async checkHostIdle(): Promise<HostIdleResult> {
    return (this.stopping ? undefined : await this.activity()) ?? NOT_IDLE;
  }

  /** 接管网页应用的来源；须在 app ready 之后调用。 */
  install(): void {
    protocol.handle(APP_SCHEME, (request) => this.handleAppRequest(request));
  }

  /**
   * 页面来源上的请求：入口页与静态文件由主进程提供，`/client/` 与插件的 HTTP 路由转发给引擎。引擎不在时等它重启好再转发，
   * 不回错误状态：页面接收启动图变化的通道是 EventSource，按规范收到非 200 响应就永久关闭、不再重连。页面离开时，转发带着的
   * request.signal 让请求随之取消。
   */
  private async handleAppRequest(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (isWebDocumentPath(pathname)) return serveWebDocument(request, this.bundle.uiDir);
    const endpoint = await this.rustHostEndpoint();
    return forwardWebRequest(request, isRustClientPath(pathname) ? rustWebHost(endpoint) : rustPluginWebHost(endpoint));
  }
}
