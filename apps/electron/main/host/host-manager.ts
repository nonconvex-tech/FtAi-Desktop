/**
 * Rust 宿主（docs/architecture.md）的生命周期：连上宿主（没有在跑的就拉起，见 rust-host-connection.ts），就绪后让窗口加载固定来源上的
 * 网页应用；宿主不在了时显示故障页并按退避重连。宿主是后台服务，应用退出时只断开，宿主留在后台。页面来源与转发见 web-app.ts。
 *
 * 另一份安装的宿主占着数据目录时（本机打的包与正式版共用数据目录、装了两份）不动它：问用户要不要改用现在打开的这一份，
 * 确认才接管，否则退出应用。有效的宿主不会被隐式替换（Rust 侧 `crates/host/src/daemon.rs`）。
 */

import { join, resolve } from "node:path";
import { app, dialog, protocol } from "electron";
import type { ErrorCategory } from "@shared/errors";
import { resolveBinaryPath } from "../binaries";
import { appendHostLogs } from "../ipc/logger.ipc";
import { reportHostFailure } from "../sentry";
import { bootFailurePageUrl, failurePageUrl, occupiedDialogCopy, spawnBlockedFailurePageUrl } from "./failure-page";
import { readLegacyUserToken } from "./legacy-user-token";
import { formatHostExitCode, RustHostConnection, type HostFailure, type HostFailureKind } from "./rust-host-connection";
import { APP_SCHEME, forwardWebRequest, isRustClientPath, isWebDocumentPath, rustPluginWebHost, rustWebHost, serveWebDocument } from "./web-app";
import type { HostIdleResult } from "../updater/stealth-scheduler";

/** 重连退避：1、2、4…秒，最长 30 秒；连上之后稳定一分钟归零。 */
const RECONNECT_BASE_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const STABLE_AFTER_MS = 60_000;
/** spawn 级失败（如 Windows 安全软件拦截 `spawn UNKNOWN`）最多自动重试次数，避免每 30 秒阻塞主线程。 */
const MAX_SPAWN_RETRIES = 2;
/** Windows 收到 query-session-end 后暂停重连的兜底恢复时间：若用户取消关机且应用继续存活，自动恢复连接。 */
const SESSION_END_FALLBACK_MS = 20_000;

const FAILURE_CATEGORY: Record<HostFailureKind, ErrorCategory> = {
  // 可执行文件拉不起来：被安全软件拦下、缺失或损坏
  spawn: "os_unavailable",
  exit: "engine",
  protocol: "incompatible",
  lifecycle: "engine",
  fatal: "engine",
};

function failureCodeKey(failure: HostFailure): string {
  if (typeof failure.code === "number") return formatHostExitCode(failure.code);
  if (typeof failure.code === "string" && failure.code.length > 0) return failure.code;
  return "";
}

/**
 * 页面启动壳（packages/client/shell）的 dist 目录：打包后在 Resources/host-runtime/client-shell（见 scripts/package/prepare-host-runtime.mjs），
 * 开发时优先读取下游发行版通过 `ELECTRON_DEV_CLIENT_SHELL_DIR` 传入的目录，缺省直接用当前仓 workspace 里的。
 */
function shellDir(): string {
  if (app.isPackaged) {
    return join(process.resourcesPath, "host-runtime", "client-shell");
  }
  const override = process.env.ELECTRON_DEV_CLIENT_SHELL_DIR?.trim();
  return override ? resolve(override) : resolve(__dirname, "../../packages/client/shell/dist");
}

/**
 * 拉起宿主的环境：原样交出主进程继承来的环境。宿主按自己的安装位置找应用的其余部分、自己读登录 shell 的环境与补 locale
 * （apps/rust-host/crates/host/src/install.rs、shell_env.rs），谁拉起它都一样。只有一项是主进程知道而宿主算不出来的：以
 * `--user-data-dir` 隔离（开发版、走查）时的 userData，宿主从里面读旧版偏好与设备标识（Windows 上日志也在里面）；没有这个参数时
 * 宿主按应用名算出的就是主进程的那个目录，不必给。已有宿主在跑时用的是拉起它时的环境；环境里的 `FTAI_*` 不同时宿主会被替换
 * （daemon.rs 的构建标识）。
 */
function hostEnvironment(): NodeJS.ProcessEnv {
  return app.commandLine.hasSwitch("user-data-dir")
    ? { ...process.env, FTAI_DESKTOP_USER_DATA: app.getPath("userData") }
    : { ...process.env };
}

export interface HostManagerOptions {
  /** 连上了宿主（首次或故障重连后）：窗口加载网页应用。`hostPid` 是宿主进程，本机网页服务据此认进程归属。 */
  onReady: (hostPid: number) => void;
  /** 宿主故障或界面加载失败：窗口显示这个故障页（data URL）。宿主故障时随后自动重连。 */
  onFailure: (pageUrl: string) => void;
  /** 宿主断开（故障、退出、装更新前停掉）：之前按它认的进程归属失效，等重连后再给新的 pid。 */
  onHostLost?: () => void;
}

/**
 * 连上宿主后窗口加载网页应用，渲染进程里的服务经 `hostIpc.rustEndpoint` 连它；界面插件的启动图与产物经页面来源上的 `/client/`
 * 转发给它（docs/architecture.md 第 4 步）。故障时显示故障页、按退避重连（宿主不在了就重新拉起），连上后窗口重新加载
 * 网页应用，页面里的服务随之取到新地址。
 */
export class HostManager {
  private readonly host: RustHostConnection;
  /** 宿主协议的地址；未就绪时为 undefined。 */
  private endpoint: string | undefined;
  /** 等宿主就绪的调用（页面要的宿主地址、宿主不在时到达的页面请求），就绪时一并兑现。 */
  private waiters: ((url: string) => void)[] = [];
  private reconnectAttempts = 0;
  private stableTimer: NodeJS.Timeout | undefined;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private sessionEndResumeTimer: NodeJS.Timeout | undefined;
  private stopping = false;
  private sessionEnding = false;
  private everReady = false;
  private retryExhausted = false;
  /** 本轮连续故障中已上报 Sentry 的指纹键：同类退避重试不重复刷 fatal，连上就绪后清零。 */
  private reportedFailureKey: string | undefined;
  private readonly shellDir = shellDir();

  constructor(private readonly options: HostManagerOptions) {
    this.host = new RustHostConnection({
      binary: resolveBinaryPath("ftai-rust-host"),
      onOccupied: (occupant) => {
        if (this.stopping || this.sessionEnding) return;
        console.warn(`[HostManager] the data directory is served by another installation (${occupant.executable}, pid ${String(occupant.pid)})`);
        const copy = occupiedDialogCopy(app.getLocale(), occupant.executable, occupant.version);
        void dialog
          .showMessageBox({ type: "question", message: copy.message, detail: copy.detail, buttons: copy.buttons, defaultId: 0, cancelId: 1 })
          .then(({ response }) => {
            if (this.stopping || this.sessionEnding) return;
            if (response === 0) this.host.connect(hostEnvironment(), true);
            else app.quit();
          })
          .catch((error: unknown) => {
            console.error("[HostManager] occupied dialog failed:", error);
          });
      },
      onReady: (url, pid) => {
        console.info(`[HostManager] connected to the rust host (pid ${String(pid)})`);
        this.everReady = true;
        this.retryExhausted = false;
        this.reportedFailureKey = undefined;
        this.endpoint = url;
        for (const waiter of this.waiters.splice(0)) waiter(url);
        clearTimeout(this.stableTimer);
        this.stableTimer = setTimeout(() => { this.reconnectAttempts = 0; }, STABLE_AFTER_MS);
        this.options.onReady(pid);
      },
      onFailure: (failure) => {
        this.endpoint = undefined;
        clearTimeout(this.stableTimer);
        // 宿主不在了：它起的进程不再算本应用的（重连后按新 pid 重新认）
        this.options.onHostLost?.();
        if (this.stopping || this.sessionEnding) {
          console.info(`[HostManager] ignoring host disconnect during shutdown/session-end: ${failure.message}`);
          return;
        }
        const kind = failure.kind ?? "unknown";
        const codeKey = failureCodeKey(failure);
        const failureKey = `${kind}:${codeKey || failure.message}`;
        if (failure.fatal !== false && this.reportedFailureKey !== failureKey) {
          this.reportedFailureKey = failureKey;
          reportHostFailure(failure.kind ? FAILURE_CATEGORY[failure.kind] : "unknown", failure.message, failure.diagnostic, {
            tags: {
              ...failure.tags,
              host_phase: this.everReady ? "reconnect" : "initial",
              ...(codeKey ? { host_exit_code: codeKey } : {}),
            },
            fingerprint: ["host-failed", kind, codeKey || failure.message],
          });
        }
        if (failure.kind === "spawn" && this.reconnectAttempts >= MAX_SPAWN_RETRIES) {
          this.retryExhausted = true;
          console.error(`[HostManager] ${failure.message}; stopped automatic retries after ${String(this.reconnectAttempts + 1)} attempts`);
          this.options.onFailure(spawnBlockedFailurePageUrl(app.getLocale(), failure.message, failure.diagnostic));
          return;
        }
        const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.reconnectAttempts, RECONNECT_MAX_MS);
        this.reconnectAttempts += 1;
        // 宿主进程仍存活（瞬态回环断连）或正在平滑替换可执行文件时，首次重连不闪故障页
        if (failure.transient && this.reconnectAttempts === 1) {
          console.warn(`[HostManager] ${failure.message}; reconnecting silently in ${String(delay)} ms`);
        } else {
          console.error(`[HostManager] ${failure.message}; reconnecting in ${String(delay)} ms`);
          this.options.onFailure(failurePageUrl(app.getLocale(), failure.message, failure.diagnostic, Math.ceil(delay / 1000)));
        }
        this.reconnectTimer = setTimeout(() => { this.start(); }, delay);
      },
      // 宿主自己写日志；拉起到就绪之间的 stderr 只有它来不及记的（如 panic），记为 warn
      onStderr: (line) => { appendHostLogs([{ ts: line.ts, level: "warn", name: "stderr", message: line.message }]); },
      readLegacyUserToken,
    });
  }

  /** 宿主协议的地址，没连上时等到连上。 */
  rustHostEndpoint(): Promise<string> {
    if (this.endpoint !== undefined) return Promise.resolve(this.endpoint);
    return new Promise((resolve) => { this.waiters.push(resolve); });
  }

  /**
   * 查询 Rust 宿主是否处于完全空闲态（无活跃对话轮次、无存活终端、无待答审批/提问、无远程控制活跃连接）。
   * 坚持 fail-closed：宿主未连上、超时或解析异常一律视作忙碌，绝不在不确定时冒险静默重启。
   */
  async checkHostIdle(timeoutMs = 2_000): Promise<HostIdleResult> {
    const busyFallback: HostIdleResult = {
      idle: false,
      activeSessions: 0,
      activeTerminals: 0,
      pendingInteractions: 0,
      remoteControlConnected: false,
    };
    if (this.endpoint === undefined || this.stopping) return busyFallback;
    const host = rustWebHost(this.endpoint);
    try {
      const response = await fetch(`${host.origin}/health/idle`, {
        headers: host.credentials,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!response.ok) return busyFallback;
      const body = (await response.json()) as Record<string, unknown>;
      if (typeof body?.idle !== "boolean") return busyFallback;
      return {
        idle: body.idle,
        activeSessions: typeof body.activeSessions === "number" ? body.activeSessions : 0,
        activeTerminals: typeof body.activeTerminals === "number" ? body.activeTerminals : 0,
        pendingInteractions: typeof body.pendingInteractions === "number" ? body.pendingInteractions : 0,
        remoteControlConnected: body.remoteControlConnected === true,
      };
    } catch {
      return busyFallback;
    }
  }

  /** 接管网页应用的来源；须在 app ready 之后调用。 */
  install(): void {
    protocol.handle(APP_SCHEME, (request) => this.handleAppRequest(request));
  }

  /**
   * 页面来源上的请求：入口页与启动壳的脚本由主进程提供，`/client/` 与插件的 HTTP 路由转发给宿主。宿主不在时（故障重连）
   * 等重新连上再转发，不回错误状态：页面接收启动图变化的通道是 EventSource，按规范收到非 200 响应就永久关闭、不再重连。
   * 页面离开时，转发带着的 request.signal 让请求随之取消。
   */
  private async handleAppRequest(request: Request): Promise<Response> {
    const pathname = new URL(request.url).pathname;
    if (isWebDocumentPath(pathname)) {
      // 用户在失败页点「重试启动」导航回入口页时，重新启动连接尝试
      if (this.retryExhausted && !this.stopping) {
        this.retryExhausted = false;
        this.reconnectAttempts = 0;
        this.start();
      }
      return serveWebDocument(request, this.shellDir);
    }
    if (isRustClientPath(pathname)) return forwardWebRequest(request, rustWebHost(await this.rustHostEndpoint()));
    return forwardWebRequest(request, rustPluginWebHost(await this.rustHostEndpoint()));
  }

  /**
   * 页面的启动壳没能启动全部界面插件：显示界面加载失败页。宿主照常运行，不重启。
   * 宿主已不在时不处理：宿主故障页已经显示，重连后自动换回网页应用。
   */
  bootFailed(message: string): void {
    console.error("[HostManager] web app boot failed:", message);
    if (this.endpoint === undefined) return;
    this.options.onFailure(bootFailurePageUrl(app.getLocale(), message));
  }

  /** 连上宿主（没有在跑的就拉起）；已在连或应用正在退出时什么也不做。 */
  start(): void {
    if (this.stopping || this.sessionEnding) return;
    this.host.connect(hostEnvironment());
  }

  /**
   * Windows 收到 `query-session-end`（系统关机/注销/重启准备阶段）：
   * 暂停自动重连并抑制 fatal 上报，防止在正在关闭的会话里反复重拉宿主触发 `0xC0000142`（MAIN-37）与 `1006`（MAIN-38）。
   * 若用户取消关机、应用继续存活，超时后自动恢复连接。
   */
  suspendForSessionEnd(): void {
    if (this.stopping) return;
    this.sessionEnding = true;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.sessionEndResumeTimer);
    this.sessionEndResumeTimer = setTimeout(() => {
      if (this.stopping || !this.sessionEnding) return;
      this.sessionEnding = false;
      if (this.endpoint === undefined) {
        this.reconnectAttempts = 0;
        this.start();
      }
    }, SESSION_END_FALLBACK_MS);
  }

  /** 应用退出：断开宿主并取消待执行的重连，宿主留在后台。 */
  disconnect(): void {
    this.stopping = true;
    this.sessionEnding = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.stableTimer);
    clearTimeout(this.sessionEndResumeTimer);
    this.host.disconnect();
  }

  /**
   * 装更新前：先停宿主再装，免得旧版本的宿主用着被换掉的应用包。宿主等在跑的轮次
   * 跑完再退出，期间界面照常；之后不再重连，装失败时由 {@link resume} 接回来。
   */
  async stopForUpdate(): Promise<void> {
    this.stopping = true;
    this.sessionEnding = false;
    clearTimeout(this.reconnectTimer);
    clearTimeout(this.stableTimer);
    clearTimeout(this.sessionEndResumeTimer);
    await this.host.stopHost(hostEnvironment());
    this.host.disconnect();
  }

  /** 装更新失败、应用接着运行：重新连上宿主（已经停了就拉起新的）。不是在 {@link stopForUpdate} 之后时什么也不做。 */
  resume(): void {
    if (!this.stopping) return;
    this.stopping = false;
    this.reconnectAttempts = 0;
    this.start();
  }
}
