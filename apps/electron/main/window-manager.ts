import { BrowserWindow, shell, type BrowserWindowConstructorOptions } from "electron";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { windowIpc } from "@shared/ipc/window";
import { emit } from "./ipc/handle";
import { resolveAppIconPath } from "./icon-utils";
import { getBrowserGuestManager } from "./browser/browser-runtime.js";
import { APP_ORIGIN, APP_URL } from "./host/web-app";
import { AuxWindows } from "./aux-windows";

export interface WindowManagerOptions {
  preloadPath: string;
  /** Windows 关机/注销准备阶段（WM_QUERYENDSESSION）：暂停宿主重连并抑制关机噪音上报。 */
  onQuerySessionEnd?: () => void;
  /** Windows 关机/注销确认（WM_ENDSESSION）：Electron 不会发 before-quit，在此补跑退出收尾。 */
  onSessionEnd?: () => void;
}

/**
 * 主窗口。页面是挂在固定来源上的网页应用（界面插件由 Rust 宿主组合），宿主故障或界面加载失败时显示主进程给出的故障页。
 * 入口页由主进程提供、不依赖宿主，窗口一创建就加载它，宿主启动期间显示启动画面（见 host/entry-page.ts）。
 */
export class WindowManager {
  private mainWindow: BrowserWindow | null = null;
  private options: WindowManagerOptions;
  private isQuitting = false;
  /** macOS 原生全屏下触发关窗拦截后，等待退出全屏再隐藏的状态标志（防止直接 hide 遗留黑屏 Space）。 */
  private pendingHideAfterFullScreen = false;
  /** 窗口当前的页面：网页应用或故障页。重建窗口时据此加载。 */
  private pageUrl = APP_URL;

  constructor(options: WindowManagerOptions) {
    this.options = options;
  }

  /**
   * 设置应用是否处于正在退出流程中。
   * 当非退出态时，关窗事件将被拦截并改写为“隐藏至托盘”。
   */
  setQuitting(quitting: boolean): void {
    this.isQuitting = quitting;
    if (quitting) this.pendingHideAfterFullScreen = false;
  }

  /**
   * 创建并配置应用主窗口。
   * 严格遵循 FtAi UI 几何规范与平台无边框/红绿灯定位要求。
   */
  createMainWindow(): BrowserWindow {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.pendingHideAfterFullScreen = false;
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      this.mainWindow.focus();
      return this.mainWindow;
    }

    const isMac = process.platform === "darwin";
    const isWin = process.platform === "win32";
    const appIcon = resolveAppIconPath();

    const windowOptions: BrowserWindowConstructorOptions = {
      title: APP_DISPLAY_NAME,
      icon: appIcon || undefined,
      width: 1280,
      height: 800,
      // 照 Codex 主窗口的最小尺寸；进入主界面后渲染进程还会按同一组值再设一次。
      minWidth: 480,
      minHeight: 600,
      show: false, // 避免白屏闪烁，待 ready-to-show 后再呈现
      webPreferences: {
        preload: this.options.preloadPath,
        contextIsolation: true, // 启用上下文隔离
        nodeIntegration: false, // 禁用渲染进程 Node.js 原生访问，保障安全
        sandbox: true, // 启用 Chromium 沙箱
        webSecurity: true,
        webviewTag: true,
        spellcheck: false,
      },
    };

    if (isMac) {
      // macOS 定制：隐藏原生标题栏，保留左上角交通灯控件并对齐设计基准线
      windowOptions.titleBarStyle = "hiddenInset";
      windowOptions.trafficLightPosition = { x: 16, y: 16 };
      // 启用 macOS 原生毛玻璃半透明材质 (对齐 Tauri NSVisualEffectMaterial::Popover 效果)
      // 使用 popover 材质及 followWindow 状态，背景色设为透明以透出毛玻璃质感
      windowOptions.vibrancy = "popover";
      windowOptions.visualEffectState = "followWindow";
      windowOptions.backgroundColor = "#00000000";
    } else if (isWin) {
      // Windows 平台：自定义无边框窗口并启用 Windows 11 Mica / Acrylic 材质支持
      windowOptions.frame = false;
      windowOptions.backgroundMaterial = "mica";
      windowOptions.backgroundColor = "#18181b";
    } else {
      // Linux 平台：自定义无边框窗口
      windowOptions.frame = false;
      windowOptions.backgroundColor = "#18181b";
    }

    const win = new BrowserWindow(windowOptions);
    this.mainWindow = win;

    // 必须早于 Renderer 创建任何 <webview> 注册，否则首个 Guest 可能绕过 attach 安全复核。
    getBrowserGuestManager().attachToHost(win.webContents);

    // 绑定窗口原生生命周期事件，通过 WebContents 广播至渲染层。
    // 全屏切换不单独推送：渲染层在 resized 里按需重读全屏状态。
    // 已销毁的窗口访问 webContents 会抛错，先判窗口再交给 emit 判 webContents。
    const contents = () => (win.isDestroyed() ? null : win.webContents);
    win.on("focus", () => emit(contents(), windowIpc.focusChanged, true));
    win.on("blur", () => emit(contents(), windowIpc.focusChanged, false));
    win.on("resize", () => emit(contents(), windowIpc.resized));
    win.on("maximize", () => emit(contents(), windowIpc.maximizedChanged, true));
    win.on("unmaximize", () => emit(contents(), windowIpc.maximizedChanged, false));

    // 监听窗口就绪事件，平滑展示
    win.once("ready-to-show", () => {
      win.show();
    });

    // 拦截外链跳转，统一调用系统默认浏览器打开；只放行应用自己的辅助小窗（见 aux-windows.ts）
    const auxWindows = new AuxWindows(win);
    win.webContents.setWindowOpenHandler(({ url, frameName, features }) => {
      const aux = auxWindows.handleOpen(url, frameName, features);
      if (aux) return aux;
      if (
        url.startsWith("http://") ||
        url.startsWith("https://") ||
        url.startsWith("mailto:")
      ) {
        void shell.openExternal(url);
      }
      return { action: "deny" };
    });

    // 阻止页面意外拖拽导航：只允许留在网页应用的来源内，其余交给系统浏览器
    win.webContents.on("will-navigate", (event, url) => {
      if (url.startsWith(`${APP_ORIGIN}/`)) return;
      event.preventDefault();
      if (/^(https?|mailto):/.test(url)) void shell.openExternal(url);
    });

    // 故障页上的「重新加载」是页面自己发起的导航，不经 load；以实际完成的导航为准
    win.webContents.on("did-navigate", (_event, url) => { this.pageUrl = url; });
    void win.loadURL(this.pageUrl);
    if (process.env.ELECTRON_OPEN_DEVTOOLS === "true") {
      win.webContents.openDevTools({ mode: "detach" });
    }

    // Windows 关机/注销时 Electron 不触发 app before-quit，需在主窗口上监听 query-session-end / session-end
    if (process.platform === "win32") {
      win.on("query-session-end", () => {
        this.options.onQuerySessionEnd?.();
      });
      win.on("session-end", () => {
        this.options.onSessionEnd?.();
      });
    }

    // macOS 全屏关窗收尾：等系统退出独立全屏 Space 回到桌面后再隐藏，避免遗留黑屏空间
    win.on("leave-full-screen", () => {
      if (!this.pendingHideAfterFullScreen) return;
      this.pendingHideAfterFullScreen = false;
      if (!this.isQuitting && !win.isDestroyed()) {
        win.hide();
      }
    });

    // 拦截关窗事件：默认收起隐藏至托盘，仅显式退出时允许真正销毁窗口
    win.on("close", (event) => {
      if (!this.isQuitting) {
        event.preventDefault();
        // macOS 原生全屏位于独立 Space，直接 win.hide() 会把用户留在空黑屏空间；
        // 先退出全屏，待 leave-full-screen 触发后再隐藏（退出动画期间忽略重复触发）。
        if (isMac && win.isFullScreen()) {
          if (!this.pendingHideAfterFullScreen) {
            this.pendingHideAfterFullScreen = true;
            win.setFullScreen(false);
          }
          return;
        }
        win.hide();
      }
    });

    win.on("closed", () => {
      this.pendingHideAfterFullScreen = false;
      this.mainWindow = null;
    });

    return win;
  }

  /**
   * 宿主就绪：窗口在故障页上时换回网页应用（故障重启后宿主端口会变，页面来源不变，整页加载以连上新宿主）。
   * 已在网页应用上时不动：首次启动时入口页先于宿主加载，正等着宿主就绪；宿主每次就绪前若出过故障，窗口一定在故障页上。
   */
  loadApp(): void {
    if (!this.pageUrl.startsWith(APP_URL)) this.load(APP_URL);
  }

  /**
   * 显示故障页：宿主故障时，重启就绪后由 loadApp 换回网页应用；界面加载失败时由用户在页面上重新加载。
   * @param pageUrl - 故障页的 data URL。
   */
  showFailure(pageUrl: string): void {
    this.load(pageUrl);
  }

  private load(url: string): void {
    this.pageUrl = url;
    const win = this.getMainWindow();
    if (win !== null) void win.loadURL(url);
  }

  /**
   * 唤起并置顶主窗口（支持从隐藏/最小化状态中恢复）。
   */
  showMainWindow(): BrowserWindow {
    this.pendingHideAfterFullScreen = false;
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      if (!this.mainWindow.isVisible()) this.mainWindow.show();
      this.mainWindow.focus();
      return this.mainWindow;
    }
    return this.createMainWindow();
  }

  getMainWindow(): BrowserWindow | null {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      return this.mainWindow;
    }
    return null;
  }
}
