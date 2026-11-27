import { nativeTheme, type BrowserWindow } from "electron";
import { windowIpc } from "@shared/ipc/window";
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
    // macOS 交通灯标准几何：中心 Y 轴 22px，最右缘 70px (对齐 项目规格文档 基准)
    return { centerY: 22, trailingX: 70 };
  });
}
