import { BrowserWindow, screen, shell, type BrowserWindowConstructorOptions } from "electron";
import { APP_DISPLAY_NAME } from "@shared/app-name";
import { windowIpc } from "@shared/ipc/window";
import { emit } from "./ipc/handle";
import { resolveAppIconPath } from "./icon-utils";
import { getBrowserGuestManager } from "./browser/browser-runtime.js";
import { APP_ORIGIN, APP_URL } from "./host/web-app";
import { AuxWindows } from "./aux-windows";
import { mainLog } from "./main-log";
import type {
  StartupWindowPlan,
  StealthWindowSnapshot,
  WindowBoundsSnapshot,
} from "./updater/stealth-relaunch";

export interface WindowManagerOptions {
  preloadPath: string;
  /** Windows 关机/注销准备阶段（WM_QUERYENDSESSION）：暂停宿主重连并抑制关机噪音上报。 */
  onQuerySessionEnd?: () => void;
  /** Windows 关机/注销确认（WM_ENDSESSION）：Electron 不会发 before-quit，在此补跑退出收尾。 */
  onSessionEnd?: () => void;
  /** 主窗口焦点变化通知（供空闲静默更新调度器启停倒计时）。 */
  onFocusChange?: (focused: boolean) => void;
  /** 主窗口全屏状态变化通知（全屏期间禁止静默重启）。 */
  onFullScreenChange?: () => void;
  /** 主窗口原来的页面已经不在：换成了新页面（含刷新）、渲染进程异常退出（`crashed`）或窗口关闭。页面报过的状态随之作废。 */
  onPageGone?: (crashed: boolean) => void;
  /** 页面没有响应用户的操作，或又恢复了响应。 */
  onResponsiveChange?: (responsive: boolean) => void;
}

/** 校验保存的窗口坐标是否与当前可用显示器有足够交集，防止拔掉外接屏后窗口落到屏外。 */
function isBoundsVisibleOnAnyDisplay(bounds: WindowBoundsSnapshot): boolean {
  try {
    const display = screen.getDisplayMatching(bounds);
    const area = display.workArea;
    const overlapW = Math.min(bounds.x + bounds.width, area.x + area.width) - Math.max(bounds.x, area.x);
    const overlapH = Math.min(bounds.y + bounds.height, area.y + area.height) - Math.max(bounds.y, area.y);
    return overlapW >= 120 && overlapH >= 120;
  } catch {
    return false;
  }
}

/**
 * 主窗口。页面是挂在固定来源上的网页应用（界面插件由 Rust 宿主组合）。入口页由主进程提供、不依赖宿主，窗口一创建就加载它，宿主
 * 启动期间显示启动画面（见 host/entry-page.ts）。宿主故障或界面打不开时，生命线页盖在它上面（见 lifeline/lifeline.ts）。
 */
export class WindowManager {
  private mainWindow: BrowserWindow | null = null;
  private options: WindowManagerOptions;
  private isQuitting = false;
  /** macOS 原生全屏下触发关窗拦截后，等待退出全屏再隐藏的状态标志（防止直接 hide 遗留黑屏 Space）。 */
  private pendingHideAfterFullScreen = false;
  /** 窗口当前的页面。重建窗口时据此加载。 */
  private pageUrl = APP_URL;
  /** 页面的进程没有响应。 */
  private pageUnresponsive = false;
  /** 正在结束没有响应的页面进程，好重新加载。 */
  private reloading = false;
  /** 本次启动由 stealth-relaunch 指定的窗口恢复计划；仅在首次创建主窗口时消费一次。 */
  private startupPlan: StartupWindowPlan = { kind: "normal" };
  /** 静默恢复留在托盘时暂存的最大化标记，等用户首次点开窗口时补做最大化。 */
  private pendingMaximizeOnShow = false;
  /** macOS 后台可见恢复时通过 setAlwaysOnTop(true, "normal", -1) 保持在其他窗口之后，首次获焦或唤起时解除。 */
  private keptBehindOtherApps = false;

  constructor(options: WindowManagerOptions) {
    this.options = options;
  }

  /** 设置由 `stealth-relaunch` 解析出的首窗恢复计划（须在 `createMainWindow` 之前调用）。 */
  setStartupPlan(plan: StartupWindowPlan): void {
    this.startupPlan = plan;
    if (plan.kind !== "normal" && plan.pageUrl && plan.pageUrl.startsWith(`${APP_ORIGIN}/`)) {
      this.pageUrl = plan.pageUrl;
    }
  }

  /** 采集当前主窗口的几何与可见状态，写入 `stealth-relaunch.json` 供新进程还原。 */
  captureStealthSnapshot(): StealthWindowSnapshot {
    const win = this.getMainWindow();
    if (!win) {
      return {
        visible: false,
        minimized: false,
        maximized: false,
        bounds: null,
        otherAppFullScreen: false,
      };
    }
    const maximized = win.isMaximized();
    const minimized = win.isMinimized();
    // 最大化/最小化时用 getNormalBounds 保存还原尺寸，避免解除最大化后窗口占满整屏
    const rawBounds = maximized || minimized ? win.getNormalBounds() : win.getBounds();
    return {
      visible: win.isVisible(),
      minimized,
      maximized,
      bounds: {
        x: rawBounds.x,
        y: rawBounds.y,
        width: rawBounds.width,
        height: rawBounds.height,
      },
      otherAppFullScreen: false,
    };
  }

  /** 当前主窗口停留在网页应用内的 URL。 */
  getCurrentPageUrl(): string | undefined {
    return this.pageUrl.startsWith(`${APP_ORIGIN}/`) ? this.pageUrl : undefined;
  }

  /** 静默安装退出前立即收起主窗口，避免退出瞬间闪烁或阻挡安装器。 */
  hideForStealthUpdate(): void {
    const win = this.getMainWindow();
    if (win && win.isVisible()) {
      win.hide();
    }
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

    const plan = this.startupPlan;
    this.startupPlan = { kind: "normal" };
    this.pendingMaximizeOnShow = false;
    this.keptBehindOtherApps = false;

    const restoredBounds = plan.kind !== "normal" ? plan.bounds : null;
    const windowOptions: BrowserWindowConstructorOptions = {
      title: APP_DISPLAY_NAME,
      icon: appIcon || undefined,
      width: restoredBounds ? Math.max(480, restoredBounds.width) : 1280,
      height: restoredBounds ? Math.max(600, restoredBounds.height) : 800,
      ...(restoredBounds && isBoundsVisibleOnAnyDisplay(restoredBounds)
        ? { x: restoredBounds.x, y: restoredBounds.y }
        : {}),
      // 照 Codex 主窗口的最小尺寸；进入主界面后渲染进程还会按同一组值再设一次。
      minWidth: 480,
      minHeight: 600,
      show: false, // 避免白屏闪烁，待 ready-to-show 后按启动计划决定是否呈现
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
    const releaseBehindOtherApps = () => {
      if (!this.keptBehindOtherApps || win.isDestroyed()) return;
      this.keptBehindOtherApps = false;
      win.setAlwaysOnTop(false);
    };

    const contents = () => (win.isDestroyed() ? null : win.webContents);
    win.on("focus", () => {
      releaseBehindOtherApps();
      emit(contents(), windowIpc.focusChanged, true);
      this.options.onFocusChange?.(true);
    });
    win.on("blur", () => {
      emit(contents(), windowIpc.focusChanged, false);
      this.options.onFocusChange?.(false);
    });
    // 窗口收进托盘时主动触发一次失焦重评，避免部分平台上 hide() 不稳定派发 blur 导致空闲倒计时未启动
    win.on("hide", () => {
      this.options.onFocusChange?.(false);
    });
    win.on("resize", () => emit(contents(), windowIpc.resized));
    win.on("maximize", () => emit(contents(), windowIpc.maximizedChanged, true));
    win.on("unmaximize", () => emit(contents(), windowIpc.maximizedChanged, false));
    win.on("enter-full-screen", () => this.options.onFullScreenChange?.());

    // 监听窗口就绪事件：按 stealth-relaunch 启动计划决定是否展示、如何避免抢焦点。
    // Windows 下 stealth 计划统一走 `hidden`（静默留在托盘），绝不调用 show()/showInactive()/setAlwaysOnTop()。
    win.once("ready-to-show", () => {
      if (win.isDestroyed()) return;
      if (plan.kind === "hidden") {
        this.pendingMaximizeOnShow = plan.maximized;
        return;
      }
      if (plan.kind === "minimized") {
        this.pendingMaximizeOnShow = plan.maximized;
        win.minimize();
        return;
      }
      if (plan.kind === "background_behind" && isMac) {
        if (plan.maximized) win.maximize();
        // relativeLevel = -1 仅在 macOS 上生效：把窗口稳稳放在常规层级之下，不盖住用户前景窗口
        win.setAlwaysOnTop(true, "normal", -1);
        this.keptBehindOtherApps = true;
        win.showInactive();
        return;
      }
      if (plan.kind === "foreground" && plan.maximized) {
        win.maximize();
      }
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

    win.webContents.on("did-navigate", (_event, url) => {
      this.pageUrl = url;
      this.options.onPageGone?.(false);
    });
    win.webContents.on("render-process-gone", (_event, { reason }) => {
      this.pageUnresponsive = false;
      if (this.reloading) {
        this.reloading = false;
        this.options.onPageGone?.(false);
        // 等这一轮事件走完，旧进程的收尾不会再取消新的加载
        setImmediate(() => { if (!win.isDestroyed()) this.loadPage(win); });
        return;
      }
      mainLog("error", `[WindowManager] the page is gone: ${reason}`);
      this.options.onPageGone?.(reason !== "clean-exit");
    });
    win.on("unresponsive", () => {
      // 开发者工具停在断点上不算
      if (win.webContents.isDevToolsOpened()) return;
      this.pageUnresponsive = true;
      this.options.onResponsiveChange?.(false);
    });
    win.on("responsive", () => {
      this.pageUnresponsive = false;
      this.options.onResponsiveChange?.(true);
    });
    this.loadPage(win);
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
      this.options.onFullScreenChange?.();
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
      this.pendingMaximizeOnShow = false;
      this.keptBehindOtherApps = false;
      this.mainWindow = null;
      this.pageUnresponsive = false;
      this.reloading = false;
      this.options.onPageGone?.(false);
    });

    return win;
  }

  /**
   * 重新加载网页应用。页面没有响应时加载不进去，先结束它的进程，进程没了再加载：同时做的话，加载会随旧进程一起取消。
   * 页面正常时直接加载，卸载前的保存照常进行。
   */
  reloadApp(): void {
    this.pageUrl = APP_URL;
    const win = this.getMainWindow();
    if (win === null || this.reloading) return;
    if (this.pageUnresponsive && !win.webContents.isCrashed()) {
      this.reloading = true;
      win.webContents.forcefullyCrashRenderer();
    } else {
      this.loadPage(win);
    }
  }

  private loadPage(win: BrowserWindow): void {
    // 加载被下一次加载或关窗取消时也会拒绝；加载不出来由生命线页说明
    win.loadURL(this.pageUrl).catch((error: unknown) => { mainLog("warn", "[WindowManager] loading the page failed:", error); });
  }

  /**
   * 唤起并置顶主窗口（支持从隐藏/最小化状态中恢复）。
   */
  showMainWindow(): BrowserWindow {
    this.pendingHideAfterFullScreen = false;
    // 若用户趁窗口还没 ready-to-show 就主动点开托盘/Dock，立刻把本次隐藏计划切回前景展示
    if (this.startupPlan.kind === "hidden" || this.startupPlan.kind === "minimized" || this.startupPlan.kind === "background_behind") {
      this.startupPlan = {
        kind: "foreground",
        bounds: this.startupPlan.bounds,
        maximized: this.startupPlan.maximized,
        pageUrl: this.startupPlan.pageUrl,
      };
    }
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      if (this.keptBehindOtherApps) {
        this.keptBehindOtherApps = false;
        this.mainWindow.setAlwaysOnTop(false);
      }
      if (this.mainWindow.isMinimized()) this.mainWindow.restore();
      if (this.pendingMaximizeOnShow) {
        this.pendingMaximizeOnShow = false;
        this.mainWindow.maximize();
      }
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
