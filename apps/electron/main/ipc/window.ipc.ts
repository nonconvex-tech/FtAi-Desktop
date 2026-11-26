import { nativeTheme, screen, type BrowserWindow } from "electron";
import { windowIpc } from "@shared/ipc/window";
import { resolveEnsuredWindowSpan } from "../window-bounds";
import { handle } from "./handle";

/**
 * 注册窗口生命周期控制、几何度量与外观主题同步 IPC 路由。
 */
export function registerWindowIpc(
  getMainWindow: () => BrowserWindow | null,
): void {
  const mainWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  handle(windowIpc.minimize, () => {
    mainWindow()?.minimize();
  });

  handle(windowIpc.toggleMaximize, () => {
    const win = mainWindow();
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });

  handle(windowIpc.close, () => {
    mainWindow()?.close();
  });

  handle(windowIpc.show, () => {
    const win = mainWindow();
    if (!win) return;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.show();
    win.focus();
  });

  handle(windowIpc.isMaximized, () => mainWindow()?.isMaximized() ?? false);

  handle(windowIpc.isFullscreen, () => mainWindow()?.isFullScreen() ?? false);

  handle(windowIpc.isFocused, () => mainWindow()?.isFocused() ?? false);

  // 登录小窗口与主界面之间切换尺寸，带动画以免跳变
  handle(windowIpc.setSize, ({ width, height }) => {
    mainWindow()?.setSize(Math.round(width), Math.round(height), true);
  });

  /**
   * 把窗口撑到至少 target 宽，用于「窄窗口下展开侧栏」。
   *
   * 不复用 window:set-size：那条是无条件设定，而这里必须按屏幕工作区钳制——分屏或本身
   * 就窄的屏幕上直接 setSize 会把窗口推出可视区。撑不到目标时返回 false，由调用方决定
   * 降级行为（当前是照常展开、让内容挤一挤，好过点了没反应）。
   */
  handle(windowIpc.ensureMinWidth, ({ width, grow }) => {
    const win = mainWindow();
    if (!win) return false;
    const target = Number.isFinite(width) ? width : 0;
    if (target <= 0) return false;

    const bounds = win.getBounds();
    if (bounds.width >= target) return true;
    // 全屏/最大化下改尺寸会把窗口踢出这些状态，不如维持原样让调用方降级
    if (win.isFullScreen() || win.isMaximized()) return false;

    const workArea = screen.getDisplayMatching(bounds).workArea;
    // 侧栏从哪边出现，窗口就往哪边长，用户视线里那条边才是不动的
    const span = resolveEnsuredWindowSpan(bounds, target, workArea, grow === "left" ? "left" : "right");
    if (!span) return false;
    // 带动画：渲染进程那边的抑制按时间窗口计，足以覆盖整段动画；让位判定另有「窗口是否
    // 真的变窄」把关，撑宽期间宽度只增不减，不会被动画的中间帧误触发。
    win.setBounds({ ...bounds, x: span.x, width: span.width }, true);
    return span.width >= target;
  });

  handle(windowIpc.setMinimumSize, ({ width, height }) => {
    mainWindow()?.setMinimumSize(Math.round(width), Math.round(height));
  });

  handle(windowIpc.getSize, () => {
    const win = mainWindow();
    if (!win) return { width: 1280, height: 800 };
    const [width, height] = win.getSize();
    return { width, height };
  });

  // 同步原生外观主题 (联动 macOS Vibrancy 材质、原生菜单与文件对话框)
  handle(windowIpc.setTheme, ({ theme }) => {
    // 只认 light/dark，其余一律交还系统：themeSource 收到未知取值会直接抛错
    nativeTheme.themeSource = theme === "light" || theme === "dark" ? theme : "system";
  });

  handle(windowIpc.getTrafficLightGeometry, () => {
    if (process.platform !== "darwin") return null;
    // macOS 交通灯标准几何：中心 Y 轴 22px，最右缘 70px (对齐 docs/specs/UI-STYLE-GUIDE.md 基准)
    return { centerY: 22, trailingX: 70 };
  });
}
