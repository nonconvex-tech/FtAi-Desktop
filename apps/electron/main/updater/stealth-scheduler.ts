/**
 * 空闲无感自动更新调度器（StealthUpdateScheduler）。
 *
 * 当更新包已静默下载完成（`downloaded`）且属于非强制更新（`action === "optional"`）时，
 * 持续监听窗口焦点、全屏、系统休眠、没保存的文件改动与 Rust 宿主活跃度：
 * - 所有本地门禁满足后启动 10 分钟空闲倒计时；
 * - 倒计时期间一旦用户重新聚焦窗口、进入全屏、系统休眠或出现没保存的文件改动，立刻取消；
 * - 倒计时结束时向 Rust 宿主执行二次终检（`GET /health/idle`），确认无活跃对话/终端/审批/远程控制后，
 *   触发无感静默安装并重启。
 */

import type { UpdateAction } from "@shared/ipc/updater";
import type { UpdaterLogFn } from "./updater-manager";

/** 默认空闲等待时长：10 分钟无焦点且无活跃任务。 */
export const DEFAULT_STEALTH_IDLE_DELAY_MS = 10 * 60 * 1000;

/** 仅因 Rust 宿主正忙（如跑着 Agent 轮次或开着终端）推迟后的复查间隔：5 分钟。 */
export const HOST_BUSY_RETRY_DELAY_MS = 5 * 60 * 1000;

export type StealthIdleBlocker =
  | "disabled"
  | "not_ready"
  | "forced_interactive"
  | "auto_update_off"
  | "system_suspended"
  | "install_keeps_failing"
  | "elevation_required"
  | "window_focused"
  | "window_fullscreen"
  | "unsaved_files"
  | "in_flight";

export interface HostIdleResult {
  idle: boolean;
  activeSessions: number;
  activeTerminals: number;
  pendingInteractions: number;
  remoteControlConnected: boolean;
}

export interface StealthUpdateSchedulerOptions {
  /** 是否允许启用（例如打包版且未设置 FTAI_DISABLE_STEALTH_UPDATE=1）。 */
  isEnabled: () => boolean;
  /** 当前已下载就绪的版本号；未下载就绪时返回 null。 */
  getDownloadedVersion: () => string | null;
  /** 当前更新策略动作；`forced` 仍走现有强提示交互，不等待空闲。 */
  getUpdateAction: () => UpdateAction;
  /** 目标版本是否已触发同版本连续失败熔断。 */
  isVersionBlocked: (version: string) => boolean;
  /** 当前安装目录是否支持免 UAC / 非只读静默安装。 */
  canInstallSilently: () => boolean;
  /** 任意应用窗口是否聚焦。 */
  isAnyWindowFocused: () => boolean;
  /** 任意应用窗口是否处于全屏。 */
  isAnyWindowFullScreen: () => boolean;
  /** 异步询问 Rust 宿主是否完全空闲（fail-closed：查询失败须返回 idle: false）。 */
  checkHostIdle: () => Promise<HostIdleResult>;
  /** 触发真正的静默安装与重启流程。 */
  performStealthInstall: (targetVersion: string) => Promise<void>;
  /** 空闲倒计时毫秒数，默认 10 分钟（测试与走查可注入覆盖）。 */
  idleDelayMs?: number;
  /** 宿主忙碌时的复查间隔，默认 5 分钟。 */
  hostBusyRetryMs?: number;
  log?: UpdaterLogFn;
}

/** 解析环境变量中的空闲等待时长覆盖（仅用于走查/验证，下限 1 秒防误配 0ms 立即重启）。 */
export function resolveStealthIdleDelayMs(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.FTAI_STEALTH_UPDATE_DELAY_MS?.trim();
  if (!raw) return DEFAULT_STEALTH_IDLE_DELAY_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 1_000) return DEFAULT_STEALTH_IDLE_DELAY_MS;
  return Math.floor(parsed);
}

export class StealthUpdateScheduler {
  private readonly idleDelayMs: number;
  private readonly hostBusyRetryMs: number;
  private readonly log: UpdaterLogFn;
  private autoUpdateEnabled = true;
  private systemSuspended = false;
  private screenLocked = false;
  private unsavedFiles = false;
  private triggerInFlight = false;
  private disposed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastBlocker: StealthIdleBlocker | null = null;

  constructor(private readonly options: StealthUpdateSchedulerOptions) {
    this.idleDelayMs = options.idleDelayMs ?? DEFAULT_STEALTH_IDLE_DELAY_MS;
    this.hostBusyRetryMs = options.hostBusyRetryMs ?? HOST_BUSY_RETRY_DELAY_MS;
    this.log = options.log ?? (() => undefined);
  }

  /** 返回当前阻断静默重启的本地原因；返回 null 表示本地条件全部满足。 */
  public idleBlocker(): StealthIdleBlocker | null {
    if (this.disposed || !this.options.isEnabled()) return "disabled";
    if (this.triggerInFlight) return "in_flight";
    const version = this.options.getDownloadedVersion();
    if (!version) return "not_ready";
    if (this.options.getUpdateAction() !== "optional") return "forced_interactive";
    if (!this.autoUpdateEnabled) return "auto_update_off";
    if (this.systemSuspended) return "system_suspended";
    if (this.options.isVersionBlocked(version)) return "install_keeps_failing";
    if (!this.options.canInstallSilently()) return "elevation_required";
    // 锁屏态下（如 Windows 按 Win+L 离开电脑），BrowserWindow.getFocusedWindow() 可能仍返回锁屏前窗口，
    // 但用户已不在操作界面，放行锁屏作为空闲静默更新窗口（解锁时若窗口仍聚焦会立刻取消倒计时）
    if (!this.screenLocked && this.options.isAnyWindowFocused()) return "window_focused";
    if (!this.screenLocked && this.options.isAnyWindowFullScreen()) return "window_fullscreen";
    // 重启会丢掉受保护文件或冲突中的改动，锁屏离开也一样要等
    if (this.unsavedFiles) return "unsaved_files";
    return null;
  }

  public isCountdownActive(): boolean {
    return this.timer !== null;
  }

  public setAutoUpdateEnabled(enabled: boolean): void {
    this.autoUpdateEnabled = enabled;
    this.reevaluate();
  }

  /** 页面里有没有没保存的文件改动；全部保存或放弃后重新等满整段空闲时间。 */
  public setUnsavedFiles(unsaved: boolean): void {
    this.unsavedFiles = unsaved;
    this.reevaluate();
  }

  public reportWindowFocus(): void {
    if (this.timer !== null) {
      this.log("info", "[stealth-update] 窗口获得焦点，取消空闲重启倒计时");
      this.cancelTimer();
    }
    this.lastBlocker = "window_focused";
  }

  public reportWindowBlur(): void {
    this.reevaluate();
  }

  public reportWindowFullScreenChange(): void {
    this.reevaluate();
  }

  public reportUpdaterStateChange(): void {
    this.reevaluate();
  }

  public reportSystemSuspend(): void {
    this.systemSuspended = true;
    this.cancelTimer();
    this.lastBlocker = "system_suspended";
  }

  public reportSystemResume(): void {
    this.systemSuspended = false;
    this.reevaluate();
  }

  public reportScreenLock(): void {
    this.screenLocked = true;
    this.reevaluate();
  }

  public reportScreenUnlock(): void {
    this.screenLocked = false;
    this.reevaluate();
  }

  /** 重新评估本地门禁：不满足则取消倒计时，满足且未在计时则开启倒计时。 */
  public reevaluate(): void {
    const blocker = this.idleBlocker();
    if (blocker !== null) {
      if (this.timer !== null) {
        this.log("info", `[stealth-update] 取消空闲重启倒计时: ${blocker}`);
        this.cancelTimer();
      }
      if (
        blocker !== this.lastBlocker &&
        blocker !== "not_ready" &&
        blocker !== "disabled" &&
        blocker !== "in_flight"
      ) {
        this.log("info", `[stealth-update] 暂不安排静默重启: ${blocker}`);
      }
      this.lastBlocker = blocker;
      return;
    }

    this.lastBlocker = null;
    if (this.timer !== null) return;
    this.scheduleIn(this.idleDelayMs);
  }

  public dispose(): void {
    this.disposed = true;
    this.cancelTimer();
  }

  private scheduleIn(delayMs: number): void {
    this.cancelTimer();
    this.log(
      "info",
      `[stealth-update] 本地已空闲且更新包就绪，将在 ${Math.round(delayMs / 1000)}s 后复检并静默安装`,
    );
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.tryTrigger();
    }, delayMs);
    this.timer.unref?.();
  }

  private cancelTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private async tryTrigger(): Promise<void> {
    const blocker = this.idleBlocker();
    if (blocker !== null) {
      this.log("info", `[stealth-update] 倒计时结束但条件已变化，跳过触发: ${blocker}`);
      this.lastBlocker = blocker;
      return;
    }

    const version = this.options.getDownloadedVersion();
    if (!version) return;

    this.triggerInFlight = true;
    try {
      const hostIdle = await this.options.checkHostIdle();
      if (this.disposed) return;

      // 异步查询期间窗口可能被用户重新点开，必须再检一次同步条件
      const afterProbeBlocker = this.checkSyncBlockersIgnoringInFlight();
      if (afterProbeBlocker !== null) {
        this.log("info", `[stealth-update] 宿主检查返回后条件不再满足，取消触发: ${afterProbeBlocker}`);
        this.lastBlocker = afterProbeBlocker;
        return;
      }

      if (!hostIdle.idle) {
        this.log(
          "info",
          `[stealth-update] Rust 宿主仍在忙，${Math.round(this.hostBusyRetryMs / 1000)}s 后重试 ${JSON.stringify(hostIdle)}`,
        );
        this.triggerInFlight = false;
        this.scheduleIn(this.hostBusyRetryMs);
        return;
      }

      const targetVersion = this.options.getDownloadedVersion();
      if (!targetVersion) return;

      this.log("info", `[stealth-update] 空闲终检全部通过，启动静默安装与重启 -> ${targetVersion}`);
      await this.options.performStealthInstall(targetVersion);
    } catch (error) {
      this.log(
        "warn",
        `[stealth-update] 静默安装触发异常，放弃本轮并等待下次重评: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.triggerInFlight = false;
    }
  }

  private checkSyncBlockersIgnoringInFlight(): StealthIdleBlocker | null {
    const prev = this.triggerInFlight;
    this.triggerInFlight = false;
    try {
      return this.idleBlocker();
    } finally {
      this.triggerInFlight = prev;
    }
  }
}
