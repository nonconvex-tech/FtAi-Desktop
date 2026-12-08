import { shell } from "electron";
import { shellIpc } from "@shared/ipc/shell";
import { IpcError } from "@shared/ipc/result";
import { handle } from "./handle";

/**
 * 注册系统 Shell 调用（Finder/资源管理器定位、系统默认程序打开、外链唤起）。
 */
export function registerShellIpc(): void {
  handle(shellIpc.showItemInFolder, ({ path }) => {
    if (typeof path !== "string" || path.trim().length === 0) return false;
    shell.showItemInFolder(path.trim());
    return true;
  });

  handle(shellIpc.openPath, async ({ path }) => {
    if (typeof path !== "string" || path.trim().length === 0) return "Invalid path";
    return await shell.openPath(path.trim());
  });

  handle(shellIpc.trashItem, async ({ path }) => {
    if (typeof path !== "string" || path.trim().length === 0) return false;
    await shell.trashItem(path.trim());
    return true;
  });

  handle(shellIpc.openExternal, async ({ url, options }) => {
    if (typeof url !== "string" || url.trim().length === 0) throw new IpcError("invalid_url");
    await shell.openExternal(url.trim(), options);
  });
}
