import {
  nativeTheme,
  shell,
  type BrowserWindow,
  type BrowserWindowConstructorOptions,
  type WebContents,
  type WindowOpenHandlerResponse,
} from "electron";
import { AUX_WINDOW_NAME_PREFIX, parseAuxWindowFeatures } from "@shared/aux-window";

/**
 * 主窗口页面打开的辅助小窗（契约见 packages/shared/aux-window.ts）。
 *
 * 小窗是同源 about:blank 子窗口，和主窗口同一个渲染进程：界面与数据都在主窗口的页面里，小窗只是一块画布。
 * 由此有三条约束：
 * - 主窗口页面导航（故障页、重新加载）或渲染进程退出时，小窗的内容已经没了，一并关掉，不留空窗；
 * - 有小窗时主窗口不能被后台降速，否则主窗口收进托盘或被挡住时，小窗里的计时器与重绘跟着变慢；
 * - 不设父窗口：macOS 上子窗口会粘着父窗口移动（拖不出去），Windows 上会随父窗口最小化而消失。
 * 位置与大小不记：每次打开都用页面给的默认尺寸（缺省 320×480），位置交给系统默认。
 * 打开时一律置顶；页面可以经 auxWindowIpc.setAlwaysOnTop 取消（见 setAlwaysOnTop）。
 */
export class AuxWindows {
  private readonly windows = new Map<string, BrowserWindow>();

  constructor(private readonly host: BrowserWindow) {
    const contents = host.webContents;
    // 登记主窗口的 webContents，IPC 按请求方查到这里：只有主窗口能操作它自己开的小窗
    owners.set(contents, this);
    contents.on("did-create-window", (child, { frameName }) => this.adopt(child, frameName));
    contents.on("did-start-navigation", (details) => {
      if (details.isMainFrame && !details.isSameDocument) this.closeAll();
    });
    contents.on("render-process-gone", () => this.closeAll());
    host.on("closed", () => this.closeAll());
  }

  /** 供主窗口的 setWindowOpenHandler 调用：是小窗请求就放行并给出窗口参数，否则返回 null 交还原逻辑。 */
  handleOpen(url: string, frameName: string, features: string): WindowOpenHandlerResponse | null {
    if ((url !== "" && url !== "about:blank") || !frameName.startsWith(AUX_WINDOW_NAME_PREFIX)) return null;
    const size = parseAuxWindowFeatures(features);
    const options: BrowserWindowConstructorOptions = {
      width: size.width ?? 320,
      height: size.height ?? 480,
      minWidth: size.minWidth,
      minHeight: size.minHeight,
      maxWidth: size.maxWidth,
      // 两个平台都无边框，标题栏、拖动区与关闭按钮由页面自己画，行为一致
      frame: false,
      alwaysOnTop: true,
      fullscreenable: false,
      maximizable: false,
      // 置顶时 Windows 上不占任务栏按钮；也就不能最小化，否则最小化后无处找回（取消置顶时放开，见 setAlwaysOnTop）
      skipTaskbar: process.platform !== "darwin",
      minimizable: false,
      // 页面画出来之前的底色，避免深色主题下白屏一闪
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#18181b" : "#ffffff",
      // 其余网页偏好继承主窗口（沙箱、上下文隔离）；小窗不承载内置浏览器
      webPreferences: { webviewTag: false },
    };
    return { action: "allow", overrideBrowserWindowOptions: options };
  }

  /**
   * 置顶开关。名字不是自己开的小窗时静默忽略。
   * Windows 上取消置顶后小窗会被别的窗口盖住，这时要有任务栏按钮、能最小化，用户才找得回来；
   * 重新置顶时回到打开时的样子。macOS 上不动这两项：skipTaskbar 本就只在非 macOS 设，被盖住时经 Mission Control 找回。
   */
  setAlwaysOnTop(name: string, alwaysOnTop: boolean): void {
    const child = this.windows.get(name);
    if (!child || child.isDestroyed()) return;
    child.setAlwaysOnTop(alwaysOnTop);
    if (process.platform === "darwin") return;
    child.setSkipTaskbar(alwaysOnTop);
    child.setMinimizable(!alwaysOnTop);
  }

  /** 叫到最前并聚焦（取消置顶后可能被别的窗口盖住）。名字不是自己开的小窗时静默忽略。 */
  focus(name: string): void {
    const child = this.windows.get(name);
    if (!child || child.isDestroyed()) return;
    if (child.isMinimized()) child.restore();
    child.show();
    child.focus();
  }

  private adopt(child: BrowserWindow, frameName: string): void {
    if (!frameName.startsWith(AUX_WINDOW_NAME_PREFIX)) return;
    this.windows.get(frameName)?.close();
    this.windows.set(frameName, child);
    if (this.windows.size === 1) this.host.webContents.setBackgroundThrottling(false);

    // 小窗里不允许再开窗或导航：外链交给系统浏览器，其余一律拒绝
    child.webContents.setWindowOpenHandler(({ url }) => {
      if (/^(https?|mailto):/.test(url)) void shell.openExternal(url);
      return { action: "deny" };
    });
    child.webContents.on("will-navigate", (event) => event.preventDefault());

    child.on("closed", () => {
      if (this.windows.get(frameName) === child) this.windows.delete(frameName);
      if (this.windows.size === 0 && !this.host.isDestroyed()) this.host.webContents.setBackgroundThrottling(true);
    });
  }

  private closeAll(): void {
    for (const child of this.windows.values()) if (!child.isDestroyed()) child.close();
  }
}

/** 主窗口 webContents → 它的小窗。WeakMap：主窗口销毁后自动释放。 */
const owners = new WeakMap<WebContents, AuxWindows>();

/** 请求方是登记过的主窗口时返回它的小窗，其余（小窗自己、其他页面）返回 undefined。 */
export function auxWindowsOf(sender: WebContents): AuxWindows | undefined {
  return owners.get(sender);
}
