import { app, BrowserWindow, powerMonitor } from "electron";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { ExternalBrowserFeature } from "./browser/external/feature";
import { resolveExtensionDirectory } from "./browser/external/extension-directory";
import { browserHostSocketPath } from "./browser/external/socket-path";
import { getLocalServiceMonitor } from "./browser/browser-local-service-monitor";
import { APP_INTERNAL_NAME } from "@shared/app-name";
import { updaterIpc } from "@shared/ipc/updater";
import { WindowManager } from "./window-manager";
import { ProtocolManager, registerPrivilegedSchemes } from "./protocol";
import { HostManager, type HostStatus } from "./host/host-manager";
import { exportDiagnostics, type BundleOptions } from "./lifeline/diagnostics";
import { Lifeline } from "./lifeline/lifeline";
import { QuitFlow } from "./quit-flow";
import { TrayManager } from "./tray-manager";
import { MenuManager } from "./menu-manager";
import { UpdaterManager } from "./updater/updater-manager";
import {
  canSilentInstallWithoutElevation,
  consumeStealthMarker,
  isStealthVersionBlocked,
  promoteStealthMarkerToForeground,
  readStealthUpdateState,
  reconcileStealthOutcome,
  recordStealthAttempt,
  resolveStartupWindowPlan,
  writeStealthMarker,
  type StealthOutcome,
} from "./updater/stealth-relaunch";
import {
  resolveStealthIdleDelayMs,
  StealthUpdateScheduler,
} from "./updater/stealth-scheduler";
import { registerAllIpc } from "./ipc";
import { emit } from "./ipc/handle";
import { registerHostIpc } from "./ipc/host.ipc";
import { getPreferencesStore } from "./ipc/preferences.ipc";
import { resolveAppIconPath } from "./icon-utils";
import { initMainSentry } from "./sentry";
import { classifiedError } from "@shared/errors";
import { atBoundary } from "./failure-boundary";
import { mainLog } from "./main-log";
import { guardConsoleStreams } from "./console-streams";
import { appendMainProcessLog } from "./ipc/logger.ipc";

/**
 * FtAi Electron 主进程入口：
 * 负责单实例控制、系统托盘、应用原生菜单、系统事件监听、原生窗口管理、宿主生命周期与核心 IPC 调度。
 */

// 统一配置应用名称与平台标识，避免在 dev 阶段显示为 Electron；这里只设内部名（决定 userData 目录），显示名见
// packages/shared/app-name.ts。必须排在一切读 userData 的代码之前：Electron 第一次取 userData 就把目录定下来，之后再改名
// 不再生效，而下面 Sentry 的初始化（它的会话缓存）与设备标识都会读 userData。
app.name = APP_INTERNAL_NAME;
if (typeof app.setName === "function") {
  app.setName(APP_INTERNAL_NAME);
}
if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
  app.setAppUserModelId("tech.ft.ftai-desktop");
}

// 启动器先退出、stdout/stderr 的管道关了之后再写，不能成为未捕获异常；日志文件照常写（见 console-streams.ts）
guardConsoleStreams((name, error) => {
  appendMainProcessLog("warn", `[Main] ${name} closed (${error.code ?? error.message}); console output stops`);
});
// 崩溃上报要在其余初始化之前装好钩子，才能覆盖启动阶段的异常与原生崩溃（设名字不会出错，排在它前面）。
initMainSentry();
// 紧跟在 Sentry 之后：Sentry 会把它自己的 scheme 并进这次注册，顺序反过来会覆盖我们的特权（见函数注释）。
registerPrivilegedSchemes();

// 内置浏览器 Guest 页面用 Chromium overlay 滚动条：默认隐藏、滚动时浮现、轨道无底色无边框。
// 应用自己页面的滚动条由样式决定，见渲染进程 styles/index.css 的全局规则。
app.commandLine.appendSwitch("enable-features", "OverlayScrollbar");

// 判断是否为开发模式
const isDev = process.env.NODE_ENV === "development" || !app.isPackaged;
const preloadPath = join(__dirname, "../preload/index.cjs");
/** 装更新之前最多等在跑的对话多久。 */
const UPDATE_WAIT_MS = 60_000;

// 请求单实例锁，禁止多开
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  let windowManager: WindowManager;
  let protocolManager: ProtocolManager;
  let hostManager: HostManager;
  let lifeline: Lifeline;
  let quitFlow: QuitFlow;
  let hostStatus: HostStatus = { kind: "starting" };
  let lastSafeMode: boolean | undefined;
  let trayManager: TrayManager;
  let menuManager: MenuManager;
  let updaterManager: UpdaterManager;
  let stealthScheduler: StealthUpdateScheduler;
  let isQuitting = false;
  let stealthInstallInFlight = false;
  let cachedCanInstallSilently: boolean | undefined;
  const userDataDir = app.getPath("userData");
  // 在 app.whenReady() 之前同步消费 stealth-relaunch.json：
  // macOS 上 Squirrel.Mac (ShipIt) 通过 NSWorkspace 拉起新版时会默认激活进程抢占顶部菜单栏与焦点，
  // 必须在事件循环进入 ready 前先切到 accessory 策略阻止 LaunchServices 激活，再于 ready 中退让前台。
  const initialStealthMarker = consumeStealthMarker(userDataDir);
  const initialStartupPlan = resolveStartupWindowPlan(initialStealthMarker);
  const macStealthHiddenLaunch =
    process.platform === "darwin" && initialStartupPlan.kind === "hidden";
  if (macStealthHiddenLaunch) {
    try {
      app.setActivationPolicy("accessory");
    } catch {
      // 忽略低版本或受限环境下的策略设置异常，后续 ready 中仍有 app.hide() 兜底
    }
  }
  const browserChannel = __FTAI_BROWSER_CHANNEL__;
  // 开发 runner 直接启动 dist-electron/main/index.js，getAppPath() 指向该目录而非仓库。
  // 以打包入口定位仓库，避免安装依赖终端当前目录；正式包仍从 resources 取随包宿主。
  const browserHostName = process.platform === "win32" ? "ftai-browser-host.exe" : "ftai-browser-host";
  const browserHostBinary = app.isPackaged
    ? join(process.resourcesPath, "binaries", browserHostName)
    : resolve(__dirname, `../../binaries/${browserHostName}`);

  // 外部 Chrome 的连接归主进程所有；Renderer 刷新不会影响宿主端口。开不开跟随管理端开关（能力键 `@ftai/browser-extension`）：
  // 渲染进程拿到可用性后经 setEnabled 告诉功能对象，开时才建 socket 服务、本机组件安装器与其余外部浏览器 IPC，关着时什么都不建、
  // 不装也不删已有清单。启动时一律关着，所以本机组件的准备总在窗口加载之后，不拖慢启动。
  const ftaiHome = process.env.FTAI_HOME || join(homedir(), ".ftai");
  const externalBrowser = new ExternalBrowserFeature({
    socketPath: browserHostSocketPath(ftaiHome, process.platform),
    appVersion: app.getVersion(),
    platform: process.platform,
    channel: browserChannel,
    hostBinary: browserHostBinary,
    // 打包后所有主进程模块共用一个 __dirname（dist-electron/main）；开发版据此找到仓库，给设置页安装引导显示扩展目录
    extensionDirectory: resolveExtensionDirectory(browserChannel, __dirname),
    downloadUrl: __FTAI_BROWSER_EXTENSION_DOWNLOAD_URL__,
    extensionVersion: __FTAI_BROWSER_EXTENSION_VERSION__,
  });
  // 独立监听 before-quit：不受下面停机流程里 isQuitting 的影响，每次退出都停。
  app.on("before-quit", () => { void externalBrowser.stop(); });

  const finishQuit = () => {
    if (isQuitting) return;
    isQuitting = true;
    stealthScheduler?.dispose();
    lifeline.close();
    windowManager.setQuitting(true);
    trayManager.destroy();
  };

  /** 退出途中收到用户主动唤起事件时，将已落盘的静默 marker 升级为前景恢复，避免重启后仍藏在托盘。 */
  const handleUserWakeDuringStealthQuit = () => {
    if (!stealthInstallInFlight) return;
    if (promoteStealthMarkerToForeground(userDataDir)) {
      appendMainProcessLog("info", "[stealth-relaunch] 退出安装途中检测到用户主动唤起，重启后将切回前台");
    }
  };

  windowManager = new WindowManager({
    preloadPath,
    onQuerySessionEnd: () => { hostManager.suspendForSessionEnd(); },
    onSessionEnd: () => {
      finishQuit();
      hostManager.endSession();
    },
    onFocusChange: (focused) => {
      if (focused) stealthScheduler?.reportWindowFocus();
      else stealthScheduler?.reportWindowBlur();
    },
    onFullScreenChange: () => { stealthScheduler?.reportWindowFullScreenChange(); },
    onPageGone: (crashed) => {
      // 页面没了，没保存的改动也不在了；不清掉会一直挡着静默更新。新页面启动时自己会再报
      stealthScheduler?.setUnsavedFiles(false);
      lifeline?.pageChanged({ kind: crashed ? "crashed" : "loading" });
    },
    onResponsiveChange: (responsive) => { lifeline?.setUnresponsive(!responsive); },
  });

  hostManager = new HostManager({
    onStatus: (status) => {
      // 换了启动方式，界面插件与能用的功能都不一样了：重新加载。只看就绪之间的变化，第一次就绪时页面正等着它
      if (status.kind === "ready") {
        const safeMode = status.safeMode !== null;
        if (lastSafeMode !== undefined && lastSafeMode !== safeMode) windowManager.reloadApp();
        lastSafeMode = safeMode;
      }
      hostStatus = status;
      lifeline.hostChanged(status);
    },
    // 新标签页的「本机网页」只列引擎起的进程（含 agent 的命令、应用内终端与插件进程），见 browser-local-services.ts
    onEngine: (pid) => { getLocalServiceMonitor().setHostPid(pid); },
    onStopRequested: (restart) => { void quitFlow.requested(restart); },
  });

  quitFlow = new QuitFlow({
    host: hostManager,
    getWindow: () => windowManager.getMainWindow(),
    onQuitting: finishQuit,
  });

  const saveDiagnostics = async (bundle?: BundleOptions) => {
    lifeline.setExporting(true);
    try {
      await exportDiagnostics(windowManager.getMainWindow(), hostStatus, bundle);
    } finally {
      lifeline.setExporting(false);
    }
  };
  // 失败已经由更新器上报，并经它的状态显示在生命线页上
  const ignoreFailure = () => undefined;

  lifeline = new Lifeline({
    getWindow: () => windowManager.getMainWindow(),
    getUpdate: () => updaterManager.lifelineStatus(),
    isSafeMode: () => hostManager.startsSafely,
    saveFeedback: ({ content, email, diagnostics }) =>
      saveDiagnostics({ note: [content.trim(), email.trim()].filter(Boolean).join("\n\n"), withoutLogs: !diagnostics }),
    act: async (action) => {
      switch (action) {
        case "retry":
          hostManager.retry();
          return;
        case "takeOver":
          hostManager.start(true);
          return;
        case "startNormally":
          lifeline.startingOver();
          await hostManager.startNormally();
          return;
        case "startSafely":
          if (!(await quitFlow.confirm("restart"))) return;
          lifeline.startingOver();
          await hostManager.startSafely();
          // 页面可能已经崩溃或卡死，不等引擎就绪就换掉；它会等着新的引擎，就绪时不用再加载一次
          lastSafeMode = undefined;
          windowManager.reloadApp();
          return;
        case "restartApp":
          app.relaunch();
          quitFlow.quit();
          return;
        case "quit":
          quitFlow.quit();
          return;
        case "reloadPage":
          windowManager.reloadApp();
          return;
        case "checkUpdate":
          await updaterManager.checkForUpdates().catch(ignoreFailure);
          lifeline.refresh();
          return;
        case "downloadUpdate":
          await updaterManager.downloadUpdate().catch(ignoreFailure);
          return;
        case "installUpdate":
          if (await quitFlow.confirm("restart")) await updaterManager.install();
          return;
        case "exportDiagnostics":
          await saveDiagnostics();
          return;
        default:
      }
    },
  });

  protocolManager = new ProtocolManager(() => windowManager.getMainWindow());

  menuManager = new MenuManager({
    getMainWindow: () => windowManager.getMainWindow(),
    isDev,
    onCheckForUpdates: () => {
      const window = windowManager.showMainWindow();
      if (lifeline.workspaceTakesUpdates) {
        emit(window.webContents, updaterIpc.menuCheck);
        return;
      }
      void lifeline.open();
    },
    onExportDiagnostics: () => { void saveDiagnostics(); },
  });

  updaterManager = new UpdaterManager({
    getMainWindow: () => windowManager.getMainWindow(),
    // 安装退出流程一旦开始就放行关窗：macOS 上 Squirrel.Mac 的 quitAndInstall 会先关闭所有窗口、
    // 等窗口全部关闭后才调用 app.quit()，期间不发 before-quit。若此时窗口仍被拦成「收进托盘」，
    // 窗口永远关不掉，安装序列就卡死在「正在重新启动」。安装失败复位后恢复托盘行为。
    onQuittingForUpdateChange: (quitting) => {
      windowManager.setQuitting(quitting);
      lifeline.refresh();
      // 安装失败、应用接着运行：装之前停掉的宿主、托盘与残留静默重启标记要一并清理复位，避免后续手动重启误读旧 marker
      if (!quitting) {
        const wasStealth = stealthInstallInFlight;
        stealthInstallInFlight = false;
        hostManager.resume();
        if (wasStealth) {
          consumeStealthMarker(userDataDir);
          if (app.isReady()) {
            trayManager.createTray();
          }
        }
      }
    },
    // 先停后装：先释放外部浏览器原生宿主句柄（Windows 覆盖安装防 EBUSY），再等 Rust 宿主跑完在跑轮次并退出
    beforeInstall: async () => {
      await externalBrowser.stop().catch(() => undefined);
      await hostManager.stop("graceful", UPDATE_WAIT_MS);
    },
    onProgress: () => { lifeline.refresh(); },
    onStateChange: () => { stealthScheduler?.reportUpdaterStateChange(); },
    onAutoDownloadChange: (enabled) => { stealthScheduler?.setAutoUpdateEnabled(enabled); },
  });

  stealthScheduler = new StealthUpdateScheduler({
    isEnabled: () =>
      app.isPackaged &&
      process.env.FTAI_DISABLE_STEALTH_UPDATE !== "1" &&
      (process.platform === "darwin" || process.platform === "win32"),
    getDownloadedVersion: () => updaterManager.getDownloadedVersion(),
    getUpdateAction: () => updaterManager.getCurrentAction(),
    isVersionBlocked: (version) => isStealthVersionBlocked(userDataDir, version),
    canInstallSilently: () => {
      cachedCanInstallSilently ??= canSilentInstallWithoutElevation(app.getPath("exe"));
      return cachedCanInstallSilently;
    },
    isAnyWindowFocused: () => BrowserWindow.getFocusedWindow() !== null,
    isAnyWindowFullScreen: () =>
      BrowserWindow.getAllWindows().some((win) => !win.isDestroyed() && win.isFullScreen()),
    checkHostIdle: () => hostManager.checkHostIdle(),
    performStealthInstall: async (targetVersion) => {
      if (stealthInstallInFlight || isQuitting) return;
      stealthInstallInFlight = true;
      try {
        const fromVersion = app.getVersion();
        recordStealthAttempt(userDataDir, fromVersion, targetVersion);
        writeStealthMarker(userDataDir, {
          schemaVersion: 1,
          ts: Date.now(),
          fromVersion,
          toVersion: targetVersion,
          mode: "stealth",
          window: windowManager.captureStealthSnapshot(),
          pageUrl: windowManager.getCurrentPageUrl(),
        });
        // 退出前先收起主窗与托盘：Windows NSIS 静默覆盖期间不闪残影，也不留下重复托盘图标
        windowManager.hideForStealthUpdate();
        trayManager.destroy();
        await updaterManager.installSilently();
      } catch (error) {
        stealthInstallInFlight = false;
        consumeStealthMarker(userDataDir);
        if (app.isReady()) trayManager.createTray();
        throw error;
      }
    },
    idleDelayMs: resolveStealthIdleDelayMs(),
    log: (level, message) => appendMainProcessLog(level, message),
  });

  // 托盘的退出同菜单的「退出」一样交给 before-quit
  trayManager = new TrayManager({
    getMainWindow: () => windowManager.getMainWindow(),
    onQuit: () => { app.quit(); },
  });

  // 监听第二个实例启动事件（Windows / Linux 下常用于唤醒主窗口与接收 Deep Link）
  app.on("second-instance", (_event, argv) => {
    handleUserWakeDuringStealthQuit();
    if (!stealthInstallInFlight && !quitFlow.reopened()) {
      windowManager.showMainWindow();
    }

    // 查找 argv 中的 ftai:// 协议链接
    const deepLinkUrl = argv.find((arg) => arg.startsWith("ftai://"));
    if (deepLinkUrl) {
      protocolManager.handleDeepLink(deepLinkUrl);
    }
  });

  // macOS 处理打开协议 URL 事件
  app.on("open-url", (event, url) => {
    event.preventDefault();
    handleUserWakeDuringStealthQuit();
    // 冷启动时本事件会早于 whenReady 触发，此刻创建窗口会崩溃；
    // 链接由 ProtocolManager 积压，窗口就绪后前端会主动拉取。
    if (app.isReady() && !stealthInstallInFlight && !quitFlow.reopened()) {
      windowManager.showMainWindow();
    }
    protocolManager.handleDeepLink(url);
  });

  /** 磁盘满、目录不可写时记不下结果，只影响静默更新的计数：窗口、托盘与菜单都在它之后才建，不能被它拦住。 */
  const stealthOutcomeOfLastRun = (): StealthOutcome => {
    try {
      return reconcileStealthOutcome(userDataDir, app.getVersion());
    } catch (error) {
      mainLog("error", "[stealth-relaunch] 静默更新的结果没能记下来:", error);
      atBoundary("updater.stealth", classifiedError("storage/stealth-state", "storage", [], { message: String(error), cause: error }));
      return { kind: "none" };
    }
  };

  app.whenReady().then(() => {
    // 核对上一次静默更新是否真正升到目标版本（未生效则累计失败次数，满 2 次自动熔断）
    const stealthOutcome = stealthOutcomeOfLastRun();
    const lastInstallFailedVersion =
      stealthOutcome.kind === "failed" ? stealthOutcome.toVersion : null;
    if (stealthOutcome.kind === "succeeded") {
      appendMainProcessLog(
        "info",
        `[stealth-relaunch] 静默更新已生效: ${stealthOutcome.fromVersion} -> ${stealthOutcome.toVersion}`,
      );
    } else if (stealthOutcome.kind === "failed") {
      appendMainProcessLog(
        "warn",
        `[stealth-relaunch] 静默更新未生效 ${JSON.stringify(stealthOutcome)}`,
      );
    }

    // 读取并应用启动前已消费的 stealth-relaunch 恢复计划
    if (initialStealthMarker) {
      appendMainProcessLog(
        "info",
        `[stealth-relaunch] 命中重启恢复标记 mode=${initialStealthMarker.mode} plan=${initialStartupPlan.kind}`,
      );
    }
    windowManager.setStartupPlan(initialStartupPlan);

    // macOS 静默启动收尾：主动 hide 把菜单栏和前台激活态交还给用户原先的应用，再恢复 Dock 图标（不抢焦点）
    if (macStealthHiddenLaunch) {
      try {
        app.hide();
        app.setActivationPolicy("regular");
      } catch {
        // 忽略策略切换异常
      }
    }

    // 监听系统休眠/唤醒与锁屏/解锁：即将挂起时取消静默安装，锁屏时允许利用空闲窗口静默安装
    powerMonitor.on("suspend", () => { stealthScheduler.reportSystemSuspend(); });
    powerMonitor.on("resume", () => { stealthScheduler.reportSystemResume(); });
    powerMonitor.on("lock-screen", () => { stealthScheduler.reportScreenLock(); });
    powerMonitor.on("unlock-screen", () => { stealthScheduler.reportScreenUnlock(); });
    // macOS 环境动态设置 Dock 图标（提升 dev:electron 开发模式视觉体验，与 Tauri 及打包产物对齐）
    if (process.platform === "darwin" && app.dock) {
      const appIcon = resolveAppIconPath();
      if (appIcon) {
        try {
          app.dock.setIcon(appIcon);
        } catch {
          // 忽略特定环境下 Dock 图标设置异常
        }
      }
    }

    // 设置原生应用菜单
    menuManager.setupMenu();

    // 注册 IPC 路由
    registerAllIpc(
      () => windowManager.getMainWindow(),
      trayManager,
      menuManager,
      updaterManager,
      protocolManager,
      {
        getHostWorkStatus: () => hostManager.checkHostIdle(),
        setUnsavedFiles: (unsaved) => { stealthScheduler.setUnsavedFiles(unsaved); },
        setMenuCheckReady: (ready) => { lifeline.setTakesUpdates(ready); },
        getStealthStatus: () => ({
          lastInstallFailedVersion,
          failedVersions: readStealthUpdateState(userDataDir).failedVersions,
        }),
      },
    );
    registerHostIpc(hostManager, lifeline, () => windowManager.getMainWindow());

    // 要在窗口加载前写好：界面一启动就按它判断是否升级用户；偏好文件写不了不影响启动，界面按全新安装处理。
    try {
      getPreferencesStore().recordFirstVersion(app.getVersion());
    } catch (error) {
      mainLog("warn", "[Preferences] record_first_version_failed", error);
      atBoundary("preferences", error);
    }

    // 注册 ftai:// 协议处理
    protocolManager.register();
    hostManager.install();

    // Windows / Linux 冷启动时协议链接通过命令行参数传入（macOS 走 open-url 事件）
    const initialDeepLink = process.argv.find((arg) => arg.startsWith("ftai://"));
    if (initialDeepLink) {
      protocolManager.handleDeepLink(initialDeepLink);
    }

    // 创建主窗口
    windowManager.createMainWindow();

    // 托盘与激活入口先于引擎启动注册：引擎起不来时用户仍能通过托盘或 Dock 操控与退出
    trayManager.createTray();

    // macOS 点击 Dock 图标或重新激活时唤起主窗口
    app.on("activate", () => {
      handleUserWakeDuringStealthQuit();
      if (!stealthInstallInFlight && !quitFlow.reopened()) {
        windowManager.showMainWindow();
      }
    });

    // 系统在关机或注销：不问，尽快退出
    powerMonitor.on("shutdown", () => { quitFlow.quit(); });

    hostManager.start();
  });

  // 窗口全部关闭时的处理：保留托盘常驻，由托盘或显式退出控制生命周期
  app.on("window-all-closed", () => {
    // 若显式退出或无托盘，在非 macOS 退出应用
    if (isQuitting && process.platform !== "darwin") {
      app.quit();
    }
  });

  // 退出信号（开发时的 Ctrl+C、系统结束进程）：没有人在跟前答，不问
  const handleSignalQuit = () => { quitFlow.quit(); };
  process.on("SIGINT", handleSignalQuit);
  process.on("SIGTERM", handleSignalQuit);

  app.on("before-quit", (event) => {
    // 装更新的退出不能拦，否则会打断 macOS Squirrel.Mac (ShipIt) / Windows NSIS 的 quitAndInstall 安装序列；引擎已经在这之前停好了
    if (updaterManager.isQuittingForUpdate()) quitFlow.allow();
    quitFlow.beforeQuit(event);
  });
  app.on("will-quit", (event) => { quitFlow.willQuit(event); });
}
