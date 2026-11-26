import { dialogIpc } from "@shared/ipc/dialog";
import { call, hasDesktopBridge } from "@/lib/ipc";

/** 原生文件对话框；主进程把对话框挂到主窗口上，以获得平台原生的模态贴靠。 */
export const dialogService = {
  /**
   * 让用户选一个文件夹，返回其路径；取消选择或非桌面环境（浏览器预览）返回 undefined。
   * 对话框本身打开失败按 call 抛错。
   */
  async chooseDirectory(title: string): Promise<string | undefined> {
    if (!hasDesktopBridge()) return undefined;
    const res = await call(dialogIpc.showOpenDialog, { title, properties: ["openDirectory"] });
    if (res.canceled || !res.filePaths.length) return undefined;
    return res.filePaths[0];
  },
};
