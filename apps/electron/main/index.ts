import { app } from "electron";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { ExternalBrowserServer } from "./browser/external/server";
import { NativeHostManager } from "./browser/external/host-install";
import { getLocalServiceMonitor } from "./browser/browser-local-service-monitor";
import { APP_INTERNAL_NAME } from "@shared/app-name";
import { WindowManager } from "./window-manager";
import { ProtocolManager, registerPrivilegedSchemes } from "./protocol";
import { HostManager } from "./host/host-manager";
import { TrayManager } from "./tray-manager";
import { MenuManager } from "./menu-manager";
import { UpdaterManager } from "./updater/updater-manager";
import { registerAllIpc } from "./ipc";
import { registerHostIpc } from "./ipc/host.ipc";
import { getPreferencesStore } from "./ipc/preferences.ipc";
import { resolveAppIconPath } from "./icon-utils";
import { initMainSentry } from "./sentry";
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

// 请求单实例锁，禁止多开
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  let windowManager: WindowManager;
  let protocolManager: ProtocolManager;
  let hostManager: HostManager;
  let trayManager: TrayManager;
  let menuManager: MenuManager;
  let updaterManager: UpdaterManager;
  let isQuitting = false;
  const browserChannel = __FTAI_BROWSER_CHANNEL__;
  // 开发 runner 直接启动 dist-electron/main/index.js，getAppPath() 指向该目录而非仓库。
  // 以打包入口定位仓库，避免安装依赖终端当前目录；正式包仍从 resources 取随包宿主。
  const browserHostBinary = app.isPackaged
    ? join(process.resourcesPath, "binaries", "ftai-browser-host")
    : resolve(__dirname, "../../binaries/ftai-browser-host");

  // 外部 Chrome 的连接归主进程所有；Renderer 刷新不会影响宿主端口。
  // 关闭时连实例也不创建，避免正式构建生成 socket 或注册外部浏览器 IPC。
  const externalBrowser = __FTAI_BROWSER_EXTENSION__ ? new ExternalBrowserServer({
    socketPath: join(process.env.FTAI_HOME || join(homedir(), ".ftai"), "browser-host.sock"),
    appVersion: app.getVersion(),
    supported: process.platform === "darwin",
    channel: browserChannel,
  }) : undefined;
  // 宿主默认安装的安装器。扩展功能关闭（正式版）时不创建：什么都不装，也不删任何已有清单；
  // 非 macOS 也不创建，设置页按连接状态的 unsupported 显示「当前系统暂不支持」，不算安装失败。
  // 宿主状态经 onStatus 交给外部浏览器服务，随 statusChanged 推给设置页。
  const externalHostManager = __FTAI_BROWSER_EXTENSION__ && process.platform === "darwin" ? new NativeHostManager({
    channel: browserChannel,
    sourceBinary: browserHostBinary,
    platform: process.platform,
    onStatus: (status) => externalBrowser?.setNativeHost(status),
  }) : undefined;
  // 独立监听 before-quit：不受下面停机流程里 isQuitting 的影响，每次退出都停。
  app.on("before-quit", () => { void externalBrowser?.stop(); });

  const finishQuit = () => {
    if (isQuitting) return;
    isQuitting = true;
    windowManager.setQuitting(true);
    trayManager.destroy();
    hostManager.disconnect();
  };

  windowManager = new WindowManager({
    preloadPath,
    onQuerySessionEnd: () => { hostManager.suspendForSessionEnd(); },
    onSessionEnd: finishQuit,
  });

  // 页面的界面插件由 Rust 宿主组合（现有渲染进程是其中固定的一行），宿主就绪或故障时切换窗口内容。
  hostManager = new HostManager({
    onReady: (hostPid) => {
      // 新标签页的「本机网页」只列这个宿主起的进程（含 agent 的命令、应用内终端与插件进程），见 browser-local-services.ts
      getLocalServiceMonitor().setHostPid(hostPid);
      windowManager.loadApp();
    },
    onFailure: (pageUrl) => { windowManager.showFailure(pageUrl); },
    onHostLost: () => { getLocalServiceMonitor().setHostPid(null); },
  });

  protocolManager = new ProtocolManager(() => windowManager.getMainWindow());

  menuManager = new MenuManager({
    getMainWindow: () => windowManager.getMainWindow(),
    isDev,
  });

  updaterManager = new UpdaterManager({
    getMainWindow: () => windowManager.getMainWindow(),
    // 安装退出流程一旦开始就放行关窗：macOS 上 Squirrel.Mac 的 quitAndInstall 会先关闭所有窗口、
    // 等窗口全部关闭后才调用 app.quit()，期间不发 before-quit。若此时窗口仍被拦成「收进托盘」，
    // 窗口永远关不掉，安装序列就卡死在「正在重新启动」。安装失败复位后恢复托盘行为。
    onQuittingForUpdateChange: (quitting) => {
      windowManager.setQuitting(quitting);
      // 安装失败、应用接着运行：装之前停掉的宿主要接回来
      if (!quitting) hostManager.resume();
    },
    // 先停后装：宿主等在跑的轮次跑完、退出完，再交给安装序列
    beforeInstall: () => hostManager.stopForUpdate(),
  });

  // 托盘与系统信号的退出同菜单的「退出」一样交给 before-quit，由那里收起托盘、断开宿主；不先设 isQuitting，否则那里直接放行
  trayManager = new TrayManager({
    getMainWindow: () => windowManager.getMainWindow(),
    onQuit: () => { app.quit(); },
  });

  // 监听第二个实例启动事件（Windows / Linux 下常用于唤醒主窗口与接收 Deep Link）
  app.on("second-instance", (_event, argv) => {
    windowManager.showMainWindow();

    // 查找 argv 中的 ftai:// 协议链接
    const deepLinkUrl = argv.find((arg) => arg.startsWith("ftai://"));
    if (deepLinkUrl) {
      protocolManager.handleDeepLink(deepLinkUrl);
    }
  });

  // macOS 处理打开协议 URL 事件
  app.on("open-url", (event, url) => {
    event.preventDefault();
    // 冷启动时本事件会早于 whenReady 触发，此刻创建窗口会崩溃；
    // 链接由 ProtocolManager 积压，窗口就绪后前端会主动拉取。
    if (app.isReady()) {
      windowManager.showMainWindow();
    }
    protocolManager.handleDeepLink(url);
  });

  app.whenReady().then(() => {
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
      externalBrowser,
      externalHostManager,
    );
    registerHostIpc(hostManager, () => windowManager.getMainWindow());

    // 要在窗口加载前写好：界面一启动就按它判断是否升级用户；偏好文件写不了不影响启动，界面按全新安装处理。
    try {
      getPreferencesStore().recordFirstVersion(app.getVersion());
    } catch (error) {
      console.warn("[Preferences] record_first_version_failed", error);
    }

    void externalBrowser?.start().catch((error: unknown) => {
      console.warn("[ExternalBrowser] socket_start_failed", error);
    });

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

    // 托盘与激活入口先于宿主启动注册：即使宿主拉起异常（如 Windows 安全软件拦截 spawn UNKNOWN），用户仍能通过托盘或 Dock 操控与退出
    trayManager.createTray();

    // macOS 点击 Dock 图标或重新激活时唤起主窗口
    app.on("activate", () => {
      windowManager.showMainWindow();
    });

    try {
      hostManager.start();
    } catch (error) {
      console.error("[Main] hostManager.start failed:", error);
    }

    // 窗口出来之后再在后台确保宿主就绪、清理旧探针，都不等待结果——
    // 要读写磁盘、算哈希，放在窗口前面会拖慢启动；ensure 自己不抛错，失败只写日志并推给设置页显示。
    if (externalHostManager) {
      void externalHostManager.removeLegacyProbe().catch((error: unknown) => {
        console.warn("[ExternalBrowser] legacy_probe_cleanup_failed", error);
      });
      void externalHostManager.ensure();
    }
  });

  // 窗口全部关闭时的处理：保留托盘常驻，由托盘或显式退出控制生命周期
  app.on("window-all-closed", () => {
    // 若显式退出或无托盘，在非 macOS 退出应用
    if (isQuitting && process.platform !== "darwin") {
      app.quit();
    }
  });

  // 响应 POSIX 退出信号
  const handleSignalQuit = () => { app.quit(); };
  process.on("SIGINT", handleSignalQuit);
  process.on("SIGTERM", handleSignalQuit);

  // 退出时收起托盘、断开宿主。宿主是后台服务，留在后台（用户的终端、在跑的对话都在宿主里）。装更新触发的退出在这之前已经停掉了
  // 宿主（updaterManager 的 beforeInstall）；这里不得 preventDefault，否则会打断 macOS Squirrel.Mac (ShipIt) / Windows NSIS 的
  // quitAndInstall 安装序列
  app.on("before-quit", finishQuit);
}
