import { app, type BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import {
  updaterIpc,
  type UpdateAction,
  type UpdateIdentity,
  type UpdaterCheckResult,
  type UpdaterDownloadProgress,
  type UpdaterEvent,
} from "@shared/ipc/updater";
import type { LifelineUpdate } from "@shared/ipc/lifeline";
import type { IpcError } from "@shared/ipc/result";
import { emit } from "../ipc/handle";
import { appendMainProcessLog } from "../ipc/logger.ipc";
import { atBoundary } from "../failure-boundary.js";
import { mainLog } from "../main-log";
import { lifelineFailure, updaterFailure } from "./updater-failure";
import { fetchUpdateDecision, type UpdateDecision } from "./update-policy";
import {
  autoUpdater as defaultAutoUpdater,
  type AppUpdater,
  type UpdateInfo,
  type ProgressInfo,
  type UpdateCheckResult,
} from "electron-updater";

/** 主进程内部的更新器状态摘要（不经 IPC，供诊断与测试读取）。 */
export interface UpdaterStatusDto {
  currentVersion: string;
  status: "idle" | "checking" | "available" | "not-available" | "downloading" | "downloaded" | "error";
  latestVersion?: string;
  progress?: UpdaterDownloadProgress;
  errorMessage?: string;
}

/** 更新器诊断日志落盘入口，测试可注入以避免真实写文件 */
export type UpdaterLogFn = (level: "info" | "warn" | "error", message: string) => void;

export interface UpdaterManagerOptions {
  getMainWindow: () => BrowserWindow | null;
  autoUpdater?: AppUpdater;
  feedUrl?: string;
  log?: UpdaterLogFn;
  /**
   * 「安装退出流程」开关变化时的通知。主进程据此放行窗口关闭：
   * macOS 上 Squirrel.Mac 的 quitAndInstall 会先关闭所有窗口、窗口全关后才调用 app.quit()，
   * 期间不发 before-quit，若窗口仍按「关窗收进托盘」拦截，安装序列会永远等不到窗口关闭。
   */
  onQuittingForUpdateChange?: (quitting: boolean) => void;
  /** 交给安装序列之前要做完的事（先停 Rust 宿主再装）。失败也照常安装。 */
  beforeInstall?: () => Promise<void>;
  /** 更新器状态或策略变化通知（供空闲静默更新调度器重评门禁）。 */
  onStateChange?: () => void;
  /** 有了新进展（同时也推给了界面），供生命线页刷新。 */
  onProgress?: () => void;
  /** 渲染层推送「自动下载更新」偏好变化时的通知。 */
  onAutoDownloadChange?: (enabled: boolean) => void;
}

/** 发布产物根地址：由构建期 FTAI_UPDATE_FEED_URL 注入，留空时不启用自动更新源。 */
export const DEFAULT_FEED_URL: string =
  typeof __FTAI_UPDATE_FEED_URL__ === "string" ? __FTAI_UPDATE_FEED_URL__.trim() : "";

/**
 * 格式化 electron-updater 返回的 releaseNotes。
 * releaseNotes 可能是 string，也可能是 Array<{ version: string, note: string | null }>。
 */
function normalizeReleaseNotes(releaseNotes: UpdateInfo["releaseNotes"]): string | undefined {
  if (!releaseNotes) return undefined;
  if (typeof releaseNotes === "string") return releaseNotes;
  if (Array.isArray(releaseNotes)) {
    return releaseNotes
      .map((item) => (typeof item === "string" ? item : item.note || ""))
      .filter(Boolean)
      .join("\n\n");
  }
  return undefined;
}

/**
 * 是否 Apple Silicon 宿主：原生 arm64 进程，或 x64 构建正跑在 Rosetta 下。
 * Intel Mac 上 sysctl.proc_translated 这个 oid 不存在，sysctl 直接报错，按 false 处理。
 */
function isAppleSiliconMac(): boolean {
  if (process.arch === "arm64") return true;
  try {
    const translated = execFileSync("sysctl", ["-n", "sysctl.proc_translated"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return translated.trim() === "1";
  } catch {
    return false;
  }
}

/**
 * FtAi Electron 自动更新生命周期管理器：
 * 包装 electron-updater，提供标准化事件流转发、手动/静默更新控制、下载进度广播与跨平台安装重启能力。
 */
export class UpdaterManager {
  private autoUpdater: AppUpdater;
  private getMainWindow: () => BrowserWindow | null;
  /**
   * 决策不可用时回落的更新源。必须单独留一份：决策一旦把 feedUrl 指到某个版本目录，
   * 那是一份不可变快照，没有复位路径的话后续 fail-open 会永远读它——URL 仍然解析得通、
   * 不报错、也再看不到任何新版本，fail-open 静默退化成 fail-pinned。
   */
  private readonly defaultFeedUrl: string;
  private feedUrl: string;
  private identity: UpdateIdentity = { isInternal: false, channelPreference: "unset" };
  private lastDecision: UpdateDecision | null = null;
  private currentStatus: UpdaterStatusDto["status"] = "idle";
  private latestUpdateInfo: UpdateInfo | null = null;
  /** 已经完整下载到本地的安装包版本号；同版本复查时用于避免状态被覆写回 available。 */
  private downloadedVersion: string | null = null;
  private currentProgress?: UpdaterDownloadProgress;
  private lastErrorMessage?: string;
  private lastFailure: IpcError | undefined;
  private quittingForUpdate = false;
  private onQuittingForUpdateChange?: (quitting: boolean) => void;
  private beforeInstall?: () => Promise<void>;
  private onStateChange?: () => void;
  private onProgress?: () => void;
  private onAutoDownloadChange?: (enabled: boolean) => void;
  private log: UpdaterLogFn;
  /** 懒计算并缓存：Intel 判定要起 sysctl 子进程，一次检查会问两遍。 */
  private canInstallArm64?: boolean;

  constructor(options: UpdaterManagerOptions) {
    this.getMainWindow = options.getMainWindow;
    this.autoUpdater = options.autoUpdater ?? defaultAutoUpdater;
    this.defaultFeedUrl = options.feedUrl || process.env.FTAI_UPDATE_FEED_URL || DEFAULT_FEED_URL;
    this.feedUrl = this.defaultFeedUrl;
    this.onQuittingForUpdateChange = options.onQuittingForUpdateChange;
    this.beforeInstall = options.beforeInstall;
    this.onStateChange = options.onStateChange;
    this.onProgress = options.onProgress;
    this.onAutoDownloadChange = options.onAutoDownloadChange;
    this.log = options.log ?? ((level, message) => appendMainProcessLog(level, message));

    this.configureUpdater();
    this.bindEvents();
  }

  /**
   * 配置 autoUpdater 核心属性
   */
  private configureUpdater(): void {
    // 禁用自动下载，由 UI/前端按需触发静默下载或交互式下载
    this.autoUpdater.autoDownload = false;
    // 禁用关闭应用时强制自动安装，由用户明确点击重启或安装指令
    this.autoUpdater.autoInstallOnAppQuit = false;

    // 接管 electron-updater 自身诊断输出：安装序列（Squirrel.Mac 代理服务、NSIS 调用）
    // 的失败此前只进主进程 stdout，用户反馈包里查不到，必须落到应用日志文件。
    // debug 级别过于冗长（逐块下载进度），不落盘。
    this.autoUpdater.logger = {
      info: (message?: unknown) => this.log("info", `[updater:main] ${String(message)}`),
      warn: (message?: unknown) => this.log("warn", `[updater:main] ${String(message)}`),
      error: (message?: unknown) => this.log("error", `[updater:main] ${String(message)}`),
      debug: () => undefined,
    };

    // 配置通用 HTTPS CDN 更新源（未配置时跳过，避免开源/自编译构建请求空更新源）
    if (this.defaultFeedUrl) {
      try {
        this.applyFeedUrl(this.defaultFeedUrl);
      } catch (error) {
        mainLog("warn", "[UpdaterManager] 初始化更新源失败:", error);
      }
    }
  }

  /**
   * 把当前 feedUrl 写入 electron-updater。
   *
   * useMultipleRangeRequest 必须显式关掉：差分下载默认会把多个差异块合并成一条
   * `Range: bytes=a-b, c-d, ...` 请求，要求服务端返回 multipart/byteranges。
   * 实测 cdn.ft.tech（Tengine + OSS）对多段 Range 只返回第一段（206 +
   * content-type: application/zip），electron-updater 会因 content-type 不匹配
   * 抛错并回退全量下载，差分永远无法生效。关掉后走逐段单 Range 请求，实测可用。
   */
  private applyFeedUrl(url: string): void {
    this.feedUrl = url;
    this.autoUpdater.setFeedURL({
      provider: "generic",
      url,
      useMultipleRangeRequest: false,
    });
  }

  /**
   * 本次生效的动作。决策缺失时按 `optional`——维持接入决策之前的交互，
   * 后端不可用不该让用户看到比平时更强的更新提示。
   */
  private currentAction(): UpdateAction {
    return this.lastDecision?.action ?? "optional";
  }

  /**
   * 监听 electron-updater 全生命周期事件并向渲染进程主窗口广播
   */
  private bindEvents(): void {
    this.autoUpdater.on("checking-for-update", () => {
      this.currentStatus = "checking";
      this.lastErrorMessage = undefined;
      this.broadcast({ type: "checking" });
    });

    this.autoUpdater.on("update-available", (info: UpdateInfo) => {
      if (!this.hasInstallablePackage(info)) {
        this.log(
          "warn",
          `[updater:main] 新版本 ${info.version} 没有可安装到当前架构（${process.arch}）的包，按已是最新处理`,
        );
        this.markNotAvailable(this.getCurrentVersion());
        return;
      }
      this.latestUpdateInfo = info;
      if (this.downloadedVersion === info.version) {
        // 同一版本已下载就绪：定时/焦点复查不得把状态覆盖回 available，
        // 否则 getDownloadedVersion() 会变回 null 并让空闲静默重启调度失效。
        this.currentStatus = "downloaded";
        this.onStateChange?.();
        return;
      }
      this.downloadedVersion = null;
      this.currentStatus = "available";
      const notes = normalizeReleaseNotes(info.releaseNotes);
      this.broadcast({
        type: "available",
        version: info.version,
        action: this.currentAction(),
        releaseNotes: notes,
        releaseDate: info.releaseDate,
        rawJson: info,
      });
    });

    this.autoUpdater.on("update-not-available", (info: UpdateInfo) => {
      this.markNotAvailable(info?.version || this.getCurrentVersion());
    });

    this.autoUpdater.on("download-progress", (progress: ProgressInfo) => {
      this.currentStatus = "downloading";
      const progressDto: UpdaterDownloadProgress = {
        bytesPerSecond: progress.bytesPerSecond,
        percent: progress.percent,
        total: progress.total,
        transferred: progress.transferred,
      };
      this.currentProgress = progressDto;
      this.broadcast({
        type: "progress",
        progress: progressDto,
      });
    });

    this.autoUpdater.on("update-downloaded", (info: UpdateInfo) => {
      this.downloadedVersion = info.version;
      this.currentStatus = "downloaded";
      this.latestUpdateInfo = info;
      this.broadcast({
        type: "downloaded",
        version: info.version,
      });
      this.onStateChange?.();
    });

    this.autoUpdater.on("error", (error: Error) => {
      // 先记录出错时是否正处于安装退出流程，这是区分「检查/下载失败」与「安装序列失败」的关键线索
      const failedWhileQuittingForUpdate = this.quittingForUpdate;
      // 安装序列失败时必须复位，否则窗口会一直停留在「关窗即销毁」状态，收不回托盘
      this.setQuittingForUpdate(false);
      // 若已有下载完成的包且只是后续周期复查出错（非安装阶段出错），保留 downloaded 状态以免破坏待安装态。
      this.currentStatus = !failedWhileQuittingForUpdate && this.downloadedVersion ? "downloaded" : "error";
      const message = error?.message || String(error);
      this.lastErrorMessage = message;
      const failure = updaterFailure(error);
      this.lastFailure = failure;
      const category = atBoundary("updater", failure)?.category ?? "unknown";
      console.error("[UpdaterManager] 更新流程异常:", message);
      this.log(
        "error",
        `[updater:main] 更新流程异常 ${JSON.stringify({
          message,
          stack: error?.stack?.split("\n").slice(0, 3).join(" | "),
          failedWhileQuittingForUpdate,
        })}`,
      );
      this.broadcast({
        type: "error",
        message,
        category,
        code: failure.code,
      });
      this.onStateChange?.();
    });
  }

  private markNotAvailable(version: string): void {
    this.downloadedVersion = null;
    this.currentStatus = "not-available";
    this.latestUpdateInfo = null;
    this.broadcast({ type: "not-available", version });
    this.onStateChange?.();
  }

  /**
   * 清单里是否有这台机器装得上的包。
   *
   * macOS 自 2026-08-30 起暂停发布 x64 包，新版本清单只含 arm64：Intel Mac 上
   * electron-updater 检查阶段仍会报「有新版本」，到下载阶段按架构过滤后没有可用文件才抛
   * ERR_UPDATER_NO_FILES_PROVIDED——用户先看到更新提示、再看到失败，forced 决策下还会被
   * 锁死。这里在检查阶段就拦下，按「已是最新」处理。
   *
   * 判定与 electron-updater MacUpdater 一致：URL 含 arm64 即 arm64 包；Apple Silicon
   * （含 Rosetta 下运行的 x64 构建，会顺势迁到 arm64 包）什么包都装得上，Intel 只能装
   * 非 arm64 包。清单没列文件时无从判断，交给 electron-updater 自己处理。
   */
  private hasInstallablePackage(info: UpdateInfo): boolean {
    if (process.platform !== "darwin" || !info.files?.length) return true;
    this.canInstallArm64 ??= isAppleSiliconMac();
    return this.canInstallArm64 || info.files.some((file) => !file.url.includes("arm64"));
  }

  /**
   * 向主渲染窗口广播更新事件
   */
  private broadcast(payload: UpdaterEvent): void {
    this.onProgress?.();
    const win = this.getMainWindow();
    if (win && !win.isDestroyed()) {
      emit(win.webContents, updaterIpc.event, payload);
    }
  }

  /**
   * 获取当前应用版本号
   */
  public getCurrentVersion(): string {
    return app.getVersion();
  }

  /**
   * 获取当前更新器状态摘要
   */
  public getStatus(): UpdaterStatusDto {
    return {
      currentVersion: this.getCurrentVersion(),
      status: this.currentStatus,
      latestVersion: this.latestUpdateInfo?.version,
      progress: this.currentProgress,
      errorMessage: this.lastErrorMessage,
    };
  }

  /** 生命线页显示的更新状态。 */
  public lifelineStatus(): LifelineUpdate {
    if (this.quittingForUpdate) return { state: "installing" };
    const version = this.latestUpdateInfo?.version ?? this.getCurrentVersion();
    switch (this.currentStatus) {
      case "not-available":
        return { state: "latest" };
      case "available":
        return { state: "available", version };
      case "downloading":
        return { state: "downloading", percent: Math.floor(this.currentProgress?.percent ?? 0) };
      case "downloaded":
        return { state: "ready", version };
      case "error":
        return lifelineFailure(this.lastFailure ?? updaterFailure(this.lastErrorMessage));
      default:
        return { state: this.currentStatus };
    }
  }

  /** 已下载就绪、等待安装的版本号；尚未下载完成时返回 null。 */
  public getDownloadedVersion(): string | null {
    return this.currentStatus === "downloaded" ? (this.downloadedVersion ?? this.latestUpdateInfo?.version ?? null) : null;
  }

  /** 当前生效的更新策略动作（供空闲静默更新调度器判断是否属于 optional 更新）。 */
  public getCurrentAction(): UpdateAction {
    return this.currentAction();
  }

  /**
   * 缓存渲染层推来的身份与自动下载偏好，供下一次检查及空闲静默安装判定使用。
   *
   * 检查更新发生在登录之前，会话的第一次检查必然是匿名的——那是正确行为，
   * 不要为了等身份而推迟首查，身份从下一次检查起生效。
   */
  public setIdentity(identity: UpdateIdentity): void {
    this.identity = identity;
    if (typeof identity.autoDownload === "boolean") {
      this.onAutoDownloadChange?.(identity.autoDownload);
    }
  }

  /**
   * 取本次决策并把更新源切到它指定的版本目录；决策不可用时复位到默认源。
   *
   * 每次检查都重算，不保留上一次的指向：否则一次成功的决策会把客户端钉在那份
   * 不可变的版本快照上，之后所有 fail-open 都读它，再也看不到新版本。
   */
  private async applyUpdateDecision(): Promise<void> {
    const decision = await fetchUpdateDecision(this.getCurrentVersion(), this.identity);
    this.lastDecision = decision;
    const nextFeedUrl = decision?.feedUrl ?? this.defaultFeedUrl;
    if (nextFeedUrl) {
      this.applyFeedUrl(nextFeedUrl);
    } else {
      this.feedUrl = "";
    }
    // forced 期间用户自己退出应用也顺带装上；其余情况维持由用户明确点击或空闲调度安装。
    this.autoUpdater.autoInstallOnAppQuit = decision?.action === "forced";
    this.onStateChange?.();
    this.log(
      "info",
      `[updater:main] 更新决策 ${JSON.stringify({
        action: this.currentAction(),
        channel: decision?.channel ?? null,
        targetVersion: decision?.targetVersion ?? null,
        rolloutHit: decision?.rolloutHit ?? false,
        feedUrl: this.feedUrl,
        failOpen: decision === null,
      })}`,
    );
  }

  /**
   * 检查更新
   */
  public async checkForUpdates(): Promise<UpdaterCheckResult | null> {
    // 未配置任何更新源（如自行构建未注入 FTAI_UPDATE_FEED_URL）时，不请求云端更新决策，
    // 避免自编译构建被远端决策引导至其他发布源或触发强制更新提示。
    if (!this.defaultFeedUrl) {
      this.markNotAvailable(this.getCurrentVersion());
      return {
        available: false,
        version: this.getCurrentVersion(),
        currentVersion: this.getCurrentVersion(),
        action: "optional",
      };
    }

    await this.applyUpdateDecision();
    if (!this.feedUrl) {
      this.markNotAvailable(this.getCurrentVersion());
      return {
        available: false,
        version: this.getCurrentVersion(),
        currentVersion: this.getCurrentVersion(),
        action: this.currentAction(),
      };
    }

    try {
      const checkResult: UpdateCheckResult | null = await this.autoUpdater.checkForUpdates();
      if (!checkResult || !checkResult.updateInfo) {
        return {
          available: false,
          version: this.getCurrentVersion(),
          currentVersion: this.getCurrentVersion(),
          action: this.currentAction(),
        };
      }

      const info = checkResult.updateInfo;
      // 是否可更新以 electron-updater 自身的判定为准：isUpdateAvailable 同时算进了
      // semver 比较、降级策略与灰度是否命中（清单里的 stagingPercentage）。
      // 用「版本号不等于当前版本」代替，会在降级和灰度未命中两种情况下误报有新版本，
      // 而此时 downloadUpdate 根本没有可下载的目标，必然失败。
      const isAvailable = checkResult.isUpdateAvailable && this.hasInstallablePackage(info);
      return {
        available: isAvailable,
        version: info.version,
        currentVersion: this.getCurrentVersion(),
        action: this.currentAction(),
        releaseNotes: normalizeReleaseNotes(info.releaseNotes),
        releaseDate: info.releaseDate,
        rawJson: info,
      };
    } catch (error) {
      // 在未打包开发环境下，electron-updater 会抛出 dev-app-update.yml 未找到的警告
      if (!app.isPackaged) {
        console.warn("[UpdaterManager] 开发环境检查更新跳过:", error);
        return {
          available: false,
          version: this.getCurrentVersion(),
          currentVersion: this.getCurrentVersion(),
          action: this.currentAction(),
        };
      }
      throw updaterFailure(error);
    }
  }

  /**
   * 触发新版本下载
   */
  public async downloadUpdate(): Promise<string[]> {
    // 第一条进度到之前就算在下载了
    this.currentStatus = "downloading";
    this.currentProgress = undefined;
    this.onProgress?.();
    try {
      return await this.autoUpdater.downloadUpdate();
    } catch (error) {
      throw updaterFailure(error);
    }
  }

  /**
   * 用户点「安装并重启」：先做完 beforeInstall（停掉 Rust 宿主，宿主等在跑的轮次跑完，最多约一分钟，期间界面停在「正在安装」），
   * 再进入安装序列。
   */
  public async install(): Promise<void> {
    try {
      await this.beforeInstall?.();
    } catch (error) {
      this.log("warn", `[updater:main] 安装前的准备失败，照常安装 ${error instanceof Error ? error.message : String(error)}`);
    }
    this.quitAndInstall();
  }

  /**
   * 无人值守静默安装并重启（stealth-relaunch）：
   * - Windows 上 `isSilent = true` 向 NSIS 传入 `/S`，即便 `oneClick: false` 也会完全跳过向导静默覆盖，
   *   `isForceRunAfter = true` 确保覆盖完成后自动拉起新进程；
   * - macOS 上 Squirrel.Mac (ShipIt) 原生无安装向导，`isSilent = false, isForceRunAfter = true` 即可后台替换并拉起。
   */
  public async installSilently(): Promise<void> {
    try {
      await this.beforeInstall?.();
    } catch (error) {
      this.log("warn", `[updater:main] 静默安装前的准备失败，照常安装 ${error instanceof Error ? error.message : String(error)}`);
    }
    this.quitAndInstall(process.platform === "win32", true);
  }

  /**
   * 安装更新并重启应用
   */
  public quitAndInstall(isSilent = false, isForceRunAfter = true): void {
    // 标记进入「更新安装退出」流程：主进程 before-quit 必须放行退出（不得 preventDefault），
    // 否则会打断 macOS Squirrel.Mac (ShipIt) 与 Windows NSIS 的 quitAndInstall 安装序列
    this.setQuittingForUpdate(true);
    // 同步落盘：安装序列会终止本进程，异步日志必然丢失
    this.log(
      "info",
      `[updater:main] quitAndInstall 调用 ${JSON.stringify({
        version: this.latestUpdateInfo?.version ?? null,
        status: this.currentStatus,
        isSilent,
        isForceRunAfter,
      })}`,
    );
    this.autoUpdater.quitAndInstall(isSilent, isForceRunAfter);
  }

  /**
   * 更新「安装退出流程」标记并通知主进程，两个赋值点必须走这里以保证通知不漏发。
   */
  private setQuittingForUpdate(quitting: boolean): void {
    if (this.quittingForUpdate === quitting) return;
    this.quittingForUpdate = quitting;
    this.onQuittingForUpdateChange?.(quitting);
  }

  /**
   * 当前退出是否由更新安装触发（供主进程 before-quit 判断是否放行退出）
   */
  public isQuittingForUpdate(): boolean {
    return this.quittingForUpdate;
  }

  /**
   * 普通应用重启
   */
  public relaunch(): void {
    // app.exit() 不触发 before-quit，会直接打断进行中的安装序列，因此务必留痕
    this.log(
      "warn",
      `[updater:main] relaunch 调用（强制退出重启）${JSON.stringify({
        status: this.currentStatus,
        quittingForUpdate: this.quittingForUpdate,
      })}`,
    );
    app.relaunch();
    app.exit(0);
  }
}
