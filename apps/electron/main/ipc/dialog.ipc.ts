import { dialog, type BrowserWindow } from "electron";
import { dialogIpc } from "@shared/ipc/dialog";
import { handle } from "./handle";

/**
 * 注册原生对话框（文件打开、目录选择、文件保存与消息弹窗）。
 * 挂载到当前主窗口以获得平台原生的 Sheet/模态贴靠体验。
 */
export function registerDialogIpc(getMainWindow: () => BrowserWindow | null): void {
  const ownerWindow = () => {
    const win = getMainWindow();
    return win && !win.isDestroyed() ? win : null;
  };

  handle(dialogIpc.showOpenDialog, async (options = {}) => {
    const win = ownerWindow();
    return win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  });

  handle(dialogIpc.showSaveDialog, async (options = {}) => {
    const win = ownerWindow();
    return win ? await dialog.showSaveDialog(win, options) : await dialog.showSaveDialog(options);
  });

  handle(dialogIpc.showMessageBox, async (options) => {
    const win = ownerWindow();
    return win ? await dialog.showMessageBox(win, options) : await dialog.showMessageBox(options);
  });
}
