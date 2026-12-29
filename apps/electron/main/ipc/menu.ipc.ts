import { menuIpc } from "@shared/ipc/menu";
import type { MenuManager } from "../menu-manager";
import { handle } from "./handle";

/**
 * 注册原生应用菜单相关 IPC 路由。
 */
export function registerMenuIpc(menuManager: MenuManager): void {
  handle(menuIpc.sync, ({ labels, commands }) => menuManager.sync(labels, commands));

  handle(menuIpc.setSettingsAccelerator, ({ accelerator }) => menuManager.setSettingsAccelerator(accelerator));

  handle(menuIpc.checkForUpdates, () => { menuManager.checkForUpdates(); });
  handle(menuIpc.exportDiagnostics, () => { menuManager.exportDiagnostics(); });
}
