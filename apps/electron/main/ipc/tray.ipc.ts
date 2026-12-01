import { trayIpc } from "@shared/ipc/tray";
import type { TrayManager } from "../tray-manager";
import { handle } from "./handle";

/**
 * 注册系统托盘菜单同步相关 IPC 路由。
 */
export function registerTrayIpc(trayManager: TrayManager): void {
  handle(trayIpc.syncMenu, ({ labels, sessions, running, sections }) => trayManager.syncMenu(labels, sessions, running, sections));
}
