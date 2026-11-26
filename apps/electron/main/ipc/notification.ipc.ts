import { Notification, type BrowserWindow } from "electron";
import { notificationIpc } from "@shared/ipc/notification";
import { emit, handle } from "./handle";

/**
 * 注册系统原生通知 IPC 路由。
 * 支持通知弹出与点击后唤醒置顶应用主窗口；带 tag 或 sessionId 的通知点击后再回传渲染进程，
 * 由它找回插件的点击回调或定位会话。
 */
export function registerNotificationIpc(
  getMainWindow: () => BrowserWindow | null,
): void {
  handle(notificationIpc.isSupported, () => Notification.isSupported());

  handle(notificationIpc.show, (options) => {
    if (!Notification.isSupported() || !options?.title) return false;

    try {
      const notif = new Notification({
        title: options.title,
        body: options.body ?? "",
        subtitle: options.subtitle,
        silent: options.silent ?? false,
        icon: options.icon,
        urgency: options.urgency,
      });
      notif.on("click", () => {
        const win = getMainWindow();
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        if (!win.isVisible()) win.show();
        win.focus();
        // 通知由渲染进程发出，点击时窗口必然存活，无需像 Deep Link 那样做冷启动积压
        if (options.tag) emit(win.webContents, notificationIpc.clicked, { tag: options.tag });
        else if (options.sessionId) emit(win.webContents, notificationIpc.clicked, { sessionId: options.sessionId });
      });

      notif.show();
      return true;
    } catch {
      return false;
    }
  });
}
