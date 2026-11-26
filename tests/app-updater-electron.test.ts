import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import os from "node:os";
import { updaterIpc } from "@shared/ipc/updater";
import { UpdaterManager } from "../apps/electron/main/updater/updater-manager";
import { registerUpdaterIpc } from "../apps/electron/main/ipc/updater.ipc";
import { invokeHandlerData } from "./helpers/ipc-main";

// 只替换 execFileSync：架构守卫用它探测 Rosetta，其余 child_process 能力保持原样。
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: vi.fn(),
}));

// Mock Electron app & ipcMain
const ipcHandlers = new Map<string, (_event: any, ...args: any[]) => any>();

vi.mock("electron", () => {
  return {
    app: {
      getVersion: () => "1.0.0",
      getPath: () => os.tmpdir(),
      isPackaged: true,
      relaunch: vi.fn(),
      exit: vi.fn(),
    },
    ipcMain: {
      handle: (channel: string, handler: (_event: any, ...args: any[]) => any) => {
        ipcHandlers.set(channel, handler);
      },
    },
  };
});

class MockAppUpdater extends EventEmitter {
  public autoDownload = true;
  public autoInstallOnAppQuit = true;
  public logger: any = null;
  public feedUrl = "";
  public feedUrlOptions: Record<string, unknown> | null = null;
  public checkResult: any = null;
  public downloadResult: string[] = ["/path/to/downloaded-update.zip"];
  public checkForUpdatesMock = vi.fn(async () => this.checkResult);
  public downloadUpdateMock = vi.fn(async () => this.downloadResult);
  public quitAndInstallMock = vi.fn();

  public setFeedURL(options: { provider: string; url: string; useMultipleRangeRequest?: boolean }) {
    this.feedUrl = options.url;
    this.feedUrlOptions = { ...options };
  }

  public async checkForUpdates() {
    return await this.checkForUpdatesMock();
  }

  public async downloadUpdate() {
    return await this.downloadUpdateMock();
  }

  public quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean) {
    this.quitAndInstallMock(isSilent, isForceRunAfter);
  }
}

describe("UpdaterManager (Electron 主进程自动更新管理)", () => {
  let mockAutoUpdater: MockAppUpdater;
  let mockWindow: { webContents: { send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean }; isDestroyed: () => boolean };
  let manager: UpdaterManager;
  let logMock: ReturnType<typeof vi.fn>;
  let quittingChangeMock: ReturnType<typeof vi.fn>;
  let fetchMock: ReturnType<typeof vi.fn>;

  /** 让下一次检查拿到指定决策；不调用则默认决策不可用（fail-open）。 */
  function respondWithDecision(decision: Record<string, unknown>): void {
    fetchMock.mockResolvedValue({ ok: true, json: async () => decision });
  }

  let previousFeedUrlEnv: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    // 隔离构建/CI 环境的 FTAI_UPDATE_FEED_URL，避免污染默认源初始化与决策逻辑单测。
    previousFeedUrlEnv = process.env.FTAI_UPDATE_FEED_URL;
    delete process.env.FTAI_UPDATE_FEED_URL;
    // 默认让决策接口不可用：多数用例关心的是 fail-open 之后的既有行为。
    fetchMock = vi.fn(async () => {
      throw new Error("decision endpoint unavailable");
    });
    vi.stubGlobal("fetch", fetchMock);
    ipcHandlers.clear();

    mockAutoUpdater = new MockAppUpdater();
    mockWindow = {
      webContents: {
        send: vi.fn(),
        isDestroyed: () => false,
      },
      isDestroyed: () => false,
    };

    logMock = vi.fn();
    quittingChangeMock = vi.fn();
    manager = new UpdaterManager({
      getMainWindow: () => mockWindow as any,
      autoUpdater: mockAutoUpdater as any,
      feedUrl: "https://cdn.ft.tech/software/ft-ai-desktop/",
      log: logMock as any,
      onQuittingForUpdateChange: quittingChangeMock,
    });
  });

  afterEach(() => {
    if (previousFeedUrlEnv === undefined) delete process.env.FTAI_UPDATE_FEED_URL;
    else process.env.FTAI_UPDATE_FEED_URL = previousFeedUrlEnv;
    vi.unstubAllGlobals();
  });

  test("未配置默认更新源时不请求云端更新决策与 autoUpdater，直接返回无更新", async () => {
    respondWithDecision({
      action: "forced",
      channel: "stable",
      target_version: "9.9.9",
      feed_url: "https://cdn.ft.tech/software/ft-ai-desktop/9.9.9/",
      rollout_hit: true,
    });
    const emptyUpdater = new MockAppUpdater();
    const emptyManager = new UpdaterManager({
      getMainWindow: () => mockWindow as any,
      autoUpdater: emptyUpdater as any,
      log: logMock as any,
    });
    expect(emptyUpdater.feedUrl).toBe("");

    const result = await emptyManager.checkForUpdates();

    expect(result).toEqual({
      available: false,
      version: "1.0.0",
      currentVersion: "1.0.0",
      action: "optional",
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(emptyUpdater.checkForUpdatesMock).not.toHaveBeenCalled();
  });

  test("正确初始化 updater 配置（禁用自动下载与退出自装，配置 CDN 源）", () => {
    expect(mockAutoUpdater.autoDownload).toBe(false);
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mockAutoUpdater.feedUrl).toBe("https://cdn.ft.tech/software/ft-ai-desktop/");
    expect(manager.getCurrentVersion()).toBe("1.0.0");
    expect(manager.getStatus().status).toBe("idle");
  });

  // cdn.ft.tech 对多段 Range 只返回第一段，electron-updater 会因拿不到
  // multipart/byteranges 而放弃差分回退全量下载。这个开关一旦丢失，差分会静默
  // 失效且没有任何报错，因此初始化与运行时换源两条路径都必须锁死。
  test("更新源始终关闭多段 Range 请求（差分下载依赖单段 Range）", async () => {
    expect(mockAutoUpdater.feedUrlOptions).toMatchObject({
      provider: "generic",
      url: "https://cdn.ft.tech/software/ft-ai-desktop/",
      useMultipleRangeRequest: false,
    });

    mockAutoUpdater.checkResult = { isUpdateAvailable: false, updateInfo: { version: "1.0.0" } };
    respondWithDecision({
      action: "optional",
      channel: "stable",
      target_version: "1.1.0",
      feed_url: "https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/",
      rollout_hit: false,
    });
    await manager.checkForUpdates();

    expect(mockAutoUpdater.feedUrlOptions).toMatchObject({
      provider: "generic",
      url: "https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/",
      useMultipleRangeRequest: false,
    });
  });

  // 决策把更新源指到某个版本目录后，那是一份不可变快照。若没有复位路径，
  // 之后每一次 fail-open 都会继续读它——URL 解析得通、不报错、也再看不到新版本，
  // fail-open 静默退化成 fail-pinned。这是本方案唯一的硬要求。
  test("决策不可用时更新源复位到默认源，而不是停在上一次的版本目录", async () => {
    mockAutoUpdater.checkResult = { isUpdateAvailable: false, updateInfo: { version: "1.0.0" } };
    respondWithDecision({
      action: "optional",
      channel: "beta",
      target_version: "1.1.0",
      feed_url: "https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/",
      rollout_hit: true,
    });
    await manager.checkForUpdates();
    expect(mockAutoUpdater.feedUrl).toBe("https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/");

    fetchMock.mockRejectedValue(new Error("timeout"));
    await manager.checkForUpdates();

    expect(mockAutoUpdater.feedUrl).toBe("https://cdn.ft.tech/software/ft-ai-desktop/");
  });

  // forced 期间用户自己退出应用也要顺带装上，否则「必须更新」会被一次退出绕开。
  test("forced 决策打开退出自装，恢复 optional 后关掉", async () => {
    mockAutoUpdater.checkResult = { isUpdateAvailable: false, updateInfo: { version: "1.0.0" } };

    respondWithDecision({ action: "forced", channel: "stable", target_version: "1.1.0", feed_url: null });
    await manager.checkForUpdates();
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(true);

    respondWithDecision({ action: "optional", channel: "stable", target_version: "1.1.0", feed_url: null });
    await manager.checkForUpdates();
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  // FTAI_UPDATE_FEED_URL 是本地联调固定更新源的逃生口，被决策覆盖就失去了意义。
  test("设了 FTAI_UPDATE_FEED_URL 时跳过决策请求，更新源保持不变", async () => {
    const previous = process.env.FTAI_UPDATE_FEED_URL;
    process.env.FTAI_UPDATE_FEED_URL = "http://localhost:8080/updates/";
    try {
      const local = new UpdaterManager({
        getMainWindow: () => mockWindow as any,
        autoUpdater: mockAutoUpdater as any,
        log: logMock as any,
      });
      mockAutoUpdater.checkResult = { isUpdateAvailable: false, updateInfo: { version: "1.0.0" } };
      respondWithDecision({
        action: "optional",
        channel: "stable",
        target_version: "1.1.0",
        feed_url: "https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/",
      });

      await local.checkForUpdates();

      expect(fetchMock).not.toHaveBeenCalled();
      expect(mockAutoUpdater.feedUrl).toBe("http://localhost:8080/updates/");
    } finally {
      if (previous === undefined) delete process.env.FTAI_UPDATE_FEED_URL;
      else process.env.FTAI_UPDATE_FEED_URL = previous;
    }
  });

  // 后端的 action / channel 是封闭枚举，加了新值不能让旧客户端炸掉或误升级。
  test("未知的 action 与 channel 分别按 optional 与 stable 处理", async () => {
    mockAutoUpdater.checkResult = { isUpdateAvailable: true, updateInfo: { version: "1.1.0" } };
    respondWithDecision({
      action: "quarantine",
      channel: "canary",
      target_version: "1.1.0",
      feed_url: "https://cdn.ft.tech/software/ft-ai-desktop/1.1.0/",
    });

    const res = await manager.checkForUpdates();
    expect(res?.action).toBe("optional");
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
  });

  test("检查到新版本时返回结构化 DTO 并广播 available 事件", async () => {
    mockAutoUpdater.checkResult = {
      isUpdateAvailable: true,
      updateInfo: {
        version: "1.1.0",
        releaseNotes: "## 1.1.0\n- 新增功能",
        releaseDate: "2026-08-18T12:00:00Z",
      },
    };

    const res = await manager.checkForUpdates();
    expect(res).not.toBeNull();
    expect(res?.available).toBe(true);
    expect(res?.version).toBe("1.1.0");
    expect(res?.currentVersion).toBe("1.0.0");
    expect(res?.releaseNotes).toContain("新增功能");

    // 触发 autoUpdater 的 update-available 事件
    mockAutoUpdater.emit("update-available", mockAutoUpdater.checkResult.updateInfo);
    expect(mockWindow.webContents.send).toHaveBeenCalledWith("app-updater:event", {
      type: "available",
      version: "1.1.0",
      action: "optional",
      releaseNotes: "## 1.1.0\n- 新增功能",
      releaseDate: "2026-08-18T12:00:00Z",
      rawJson: mockAutoUpdater.checkResult.updateInfo,
    });
    expect(manager.getStatus().status).toBe("available");
  });

  test("没有新版本时返回 available: false 并广播 not-available 事件", async () => {
    mockAutoUpdater.checkResult = {
      isUpdateAvailable: false,
      updateInfo: {
        version: "1.0.0",
      },
    };

    const res = await manager.checkForUpdates();
    expect(res?.available).toBe(false);
    expect(res?.version).toBe("1.0.0");

    mockAutoUpdater.emit("update-not-available", mockAutoUpdater.checkResult.updateInfo);
    expect(mockWindow.webContents.send).toHaveBeenCalledWith("app-updater:event", {
      type: "not-available",
      version: "1.0.0",
    });
  });

  // 分阶段放量时清单里带 stagingPercentage，未命中的客户端仍会拿到更高版本号的
  // updateInfo，只是 electron-updater 判定为「无更新」。若按版本号不等来判断可用性，
  // 这批用户会看到一个永远下不下来的新版本提示。
  test("灰度未命中（版本号更高但 isUpdateAvailable 为 false）时返回 available: false", async () => {
    mockAutoUpdater.checkResult = {
      isUpdateAvailable: false,
      updateInfo: {
        version: "1.2.0",
        stagingPercentage: 10,
      },
    };

    const res = await manager.checkForUpdates();
    expect(res?.available).toBe(false);
    expect(res?.version).toBe("1.2.0");
    expect(res?.currentVersion).toBe("1.0.0");
  });

  test("下载进度事件广播与状态维护", () => {
    mockAutoUpdater.emit("download-progress", {
      bytesPerSecond: 102400,
      percent: 50.5,
      total: 2048000,
      transferred: 1034240,
    });

    expect(mockWindow.webContents.send).toHaveBeenCalledWith("app-updater:event", {
      type: "progress",
      progress: {
        bytesPerSecond: 102400,
        percent: 50.5,
        total: 2048000,
        transferred: 1034240,
      },
    });
    expect(manager.getStatus().status).toBe("downloading");
    expect(manager.getStatus().progress?.percent).toBe(50.5);
  });

  test("下载完成与异常事件广播", () => {
    mockAutoUpdater.emit("update-downloaded", { version: "1.1.0" });
    expect(mockWindow.webContents.send).toHaveBeenCalledWith("app-updater:event", {
      type: "downloaded",
      version: "1.1.0",
    });
    expect(manager.getStatus().status).toBe("downloaded");

    mockAutoUpdater.emit("error", new Error("网络连接超时"));
    expect(mockWindow.webContents.send).toHaveBeenCalledWith("app-updater:event", {
      type: "error",
      message: "网络连接超时",
    });
    expect(manager.getStatus().status).toBe("error");
  });

  test("调用 downloadUpdate 与 quitAndInstall", async () => {
    const files = await manager.downloadUpdate();
    expect(files).toEqual(["/path/to/downloaded-update.zip"]);
    expect(mockAutoUpdater.downloadUpdateMock).toHaveBeenCalled();

    manager.quitAndInstall(false, true);
    expect(mockAutoUpdater.quitAndInstallMock).toHaveBeenCalledWith(false, true);
  });

  // 先停后装：beforeInstall（停 Rust 宿主，等在跑的轮次跑完）做完才进入安装序列；它失败也照常安装
  test("install 等 beforeInstall 做完再进入安装序列，失败也照常安装", async () => {
    let finish!: () => void;
    const beforeInstall = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    const local = new UpdaterManager({
      getMainWindow: () => mockWindow as any,
      autoUpdater: mockAutoUpdater as any,
      feedUrl: "https://cdn.ft.tech/software/ft-ai-desktop/",
      log: logMock as any,
      beforeInstall,
    });
    const installing = local.install();
    await Promise.resolve();
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    expect(mockAutoUpdater.quitAndInstallMock).not.toHaveBeenCalled();
    finish();
    await installing;
    expect(mockAutoUpdater.quitAndInstallMock).toHaveBeenCalledTimes(1);

    beforeInstall.mockImplementationOnce(() => Promise.reject(new Error("stop failed")));
    await local.install();
    expect(mockAutoUpdater.quitAndInstallMock).toHaveBeenCalledTimes(2);
  });

  // macOS 上 Squirrel.Mac 的 quitAndInstall 先关窗、窗口全关后才退出，期间不发 before-quit。
  // 主进程靠这个通知放行关窗，漏发就会卡死在「正在重新启动」。
  test("安装退出流程开关变化通知主进程，安装失败后复位", () => {
    manager.quitAndInstall(false, true);
    expect(quittingChangeMock).toHaveBeenCalledWith(true);

    quittingChangeMock.mockClear();
    mockAutoUpdater.emit("error", new Error("安装失败"));
    expect(quittingChangeMock).toHaveBeenCalledWith(false);

    // 状态未变化时不重复通知
    quittingChangeMock.mockClear();
    mockAutoUpdater.emit("error", new Error("再次失败"));
    expect(quittingChangeMock).not.toHaveBeenCalled();
  });

  test("quitAndInstall 触发前标记 isQuittingForUpdate 以便 before-quit 放行退出，且发生错误时重置", () => {
    expect(manager.isQuittingForUpdate()).toBe(false);

    manager.quitAndInstall(false, true);

    expect(manager.isQuittingForUpdate()).toBe(true);
    expect(mockAutoUpdater.quitAndInstallMock).toHaveBeenCalledWith(false, true);

    mockAutoUpdater.emit("error", new Error("安装失败"));
    expect(manager.isQuittingForUpdate()).toBe(false);
  });

  test("更新流程异常落盘应用日志，并标注是否发生在安装退出流程中", () => {
    manager.quitAndInstall(false, true);
    logMock.mockClear();

    mockAutoUpdater.emit("error", new Error("ShipIt 替换失败"));

    const errorLog = logMock.mock.calls.find(([level]) => level === "error");
    expect(errorLog).toBeDefined();
    expect(errorLog![1]).toContain("ShipIt 替换失败");
    // 出错前正处于安装退出流程，是区分「下载失败」与「安装序列失败」的关键线索
    expect(errorLog![1]).toContain('"failedWhileQuittingForUpdate":true');
  });

  test("quitAndInstall 与 relaunch 均留痕，安装序列杀掉进程后仍可追溯", () => {
    manager.quitAndInstall(false, true);
    const installLog = logMock.mock.calls.find(([, msg]) => msg.includes("quitAndInstall 调用"));
    expect(installLog).toBeDefined();
    expect(installLog![0]).toBe("info");

    logMock.mockClear();
    manager.relaunch();
    const relaunchLog = logMock.mock.calls.find(([, msg]) => msg.includes("relaunch 调用"));
    expect(relaunchLog).toBeDefined();
    expect(relaunchLog![0]).toBe("warn");
  });

  test("electron-updater 自身诊断输出接入应用日志文件", () => {
    logMock.mockClear();
    (mockAutoUpdater as any).logger.info("Checking for update");
    (mockAutoUpdater as any).logger.error("Cannot pipe update.zip");
    (mockAutoUpdater as any).logger.debug("逐块进度不落盘");

    expect(logMock).toHaveBeenCalledWith("info", "[updater:main] Checking for update");
    expect(logMock).toHaveBeenCalledWith("error", "[updater:main] Cannot pipe update.zip");
    expect(logMock).toHaveBeenCalledTimes(2);
  });

  test("IPC 路由注册与通道响应 (registerUpdaterIpc)", async () => {
    registerUpdaterIpc(manager);

    mockAutoUpdater.checkResult = {
      isUpdateAvailable: true,
      updateInfo: {
        version: "2.0.0",
        releaseNotes: [{ note: "新特性 1" }, { note: "新特性 2" }],
      },
    };

    // 检查通道不接受参数：渲染进程即使传了 feedUrl 也不生效，更新源只由主进程按决策决定。
    const checkHandler = ipcHandlers.get(updaterIpc.check.channel)!;
    const checkRes = await checkHandler(null, { feedUrl: "https://evil.example.com/" });
    expect(checkRes.ok).toBe(true);
    expect(checkRes.data.version).toBe("2.0.0");
    expect(checkRes.data.releaseNotes).toBe("新特性 1\n\n新特性 2");
    expect(mockAutoUpdater.feedUrl).toBe("https://cdn.ft.tech/software/ft-ai-desktop/");

    expect(await invokeHandlerData(ipcHandlers, updaterIpc.download)).toEqual(["/path/to/downloaded-update.zip"]);

    expect(await invokeHandlerData(ipcHandlers, updaterIpc.install)).toBe(true);
    expect(mockAutoUpdater.quitAndInstallMock).toHaveBeenCalledWith(false, true);
  });

  test("setIdentity 只接受认得的通道偏好", async () => {
    registerUpdaterIpc(manager);
    const setIdentity = vi.spyOn(manager, "setIdentity");

    await invokeHandlerData(ipcHandlers, updaterIpc.setIdentity, { isInternal: true, channelPreference: "beta" });
    expect(setIdentity).toHaveBeenLastCalledWith({ isInternal: true, channelPreference: "beta" });

    await invokeHandlerData(ipcHandlers, updaterIpc.setIdentity, { isInternal: "yes", channelPreference: "nightly" } as any);
    expect(setIdentity).toHaveBeenLastCalledWith({ isInternal: false, channelPreference: "unset" });
  });
});

// macOS 自 2026-08-30 起暂停发布 x64 包，新版本清单只含 arm64。electron-updater 要到
// 下载阶段才按架构过滤文件，Intel Mac 会先被告知「有新版本」再在下载时失败；
// 守卫必须在检查阶段就把它按「已是最新」处理，而 Apple Silicon（含 Rosetta）不受影响。
describe("UpdaterManager 按当前 Mac 架构过滤清单", () => {
  const originalPlatform = process.platform;
  const originalArch = process.arch;
  let mockAutoUpdater: MockAppUpdater;
  let mockWindow: { webContents: { send: ReturnType<typeof vi.fn>; isDestroyed: () => boolean }; isDestroyed: () => boolean };
  let logMock: ReturnType<typeof vi.fn>;

  const arm64OnlyCheckResult = {
    isUpdateAvailable: true,
    updateInfo: {
      version: "2.0.0",
      files: [{ url: "https://cdn.example.com/ft-ai-desktop/2.0.0/FtAi%20Desktop-2.0.0-arm64.zip" }],
    },
  };

  function simulateMac(arch: "x64" | "arm64", rosetta: boolean): void {
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    Object.defineProperty(process, "arch", { value: arch, configurable: true });
    vi.mocked(execFileSync).mockImplementation(() => {
      // Intel 上 sysctl.proc_translated 不存在，sysctl 以非零退出。
      if (!rosetta) throw new Error("sysctl: unknown oid 'sysctl.proc_translated'");
      return "1\n" as any;
    });
  }

  function createManager(): UpdaterManager {
    return new UpdaterManager({
      getMainWindow: () => mockWindow as any,
      autoUpdater: mockAutoUpdater as any,
      feedUrl: "https://cdn.ft.tech/software/ft-ai-desktop/",
      log: logMock as any,
    });
  }

  beforeEach(() => {
    vi.mocked(execFileSync).mockReset();
    vi.stubGlobal("fetch", vi.fn(async () => {
      throw new Error("decision endpoint unavailable");
    }));
    mockAutoUpdater = new MockAppUpdater();
    mockWindow = { webContents: { send: vi.fn(), isDestroyed: () => false }, isDestroyed: () => false };
    logMock = vi.fn();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true });
    Object.defineProperty(process, "arch", { value: originalArch, configurable: true });
  });

  test("Intel Mac 遇到只有 arm64 包的新版本时按已是最新处理，且不对渲染层广播 available", async () => {
    simulateMac("x64", false);
    const manager = createManager();
    mockAutoUpdater.checkResult = arm64OnlyCheckResult;

    const checkPromise = manager.checkForUpdates();
    mockAutoUpdater.emit("update-available", arm64OnlyCheckResult.updateInfo);
    const result = await checkPromise;

    expect(result?.available).toBe(false);
    expect(manager.getStatus().status).toBe("not-available");
    expect(mockWindow.webContents.send).toHaveBeenCalledWith(
      "app-updater:event",
      expect.objectContaining({ type: "not-available", version: "1.0.0" }),
    );
    expect(mockWindow.webContents.send).not.toHaveBeenCalledWith(
      "app-updater:event",
      expect.objectContaining({ type: "available" }),
    );
    expect(logMock).toHaveBeenCalledWith("warn", expect.stringContaining("没有可安装到当前架构（x64）的包"));
  });

  test("Intel Mac 上清单仍含 x64 包时照常可更新", async () => {
    simulateMac("x64", false);
    const manager = createManager();
    mockAutoUpdater.checkResult = {
      isUpdateAvailable: true,
      updateInfo: {
        version: "2.0.0",
        files: [
          { url: "https://cdn.example.com/ft-ai-desktop/2.0.0/FtAi%20Desktop-2.0.0-x64.zip" },
          { url: "https://cdn.example.com/ft-ai-desktop/2.0.0/FtAi%20Desktop-2.0.0-arm64.zip" },
        ],
      },
    };

    const result = await manager.checkForUpdates();

    expect(result?.available).toBe(true);
  });

  test("Rosetta 下运行的 x64 构建可以升到 arm64 包", async () => {
    simulateMac("x64", true);
    const manager = createManager();
    mockAutoUpdater.checkResult = arm64OnlyCheckResult;

    const result = await manager.checkForUpdates();

    expect(result?.available).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith("sysctl", ["-n", "sysctl.proc_translated"], expect.anything());
  });

  test("Apple Silicon 原生进程不探测 Rosetta，直接可更新", async () => {
    simulateMac("arm64", false);
    const manager = createManager();
    mockAutoUpdater.checkResult = arm64OnlyCheckResult;

    const result = await manager.checkForUpdates();

    expect(result?.available).toBe(true);
    expect(execFileSync).not.toHaveBeenCalled();
  });
});
