/**
 * 网页应用的启动失败与 Rust 宿主协议的地址（契约见 packages/shared/ipc/host.ts）。地址带宿主协议的令牌，
 * 所以只接受主窗口顶层、网页应用来源上的页面；其他窗口、子框架或被导航到别处的页面一律拒绝。
 */
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { hostIpc } from "@shared/ipc/host";
import type { HostManager } from "../host/host-manager";
import { APP_ORIGIN } from "../host/web-app";
import { handle } from "./handle";

function assertAppFrame(event: IpcMainInvokeEvent, getMainWindow: () => BrowserWindow | null): void {
  const window = getMainWindow();
  if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.origin !== APP_ORIGIN) {
    throw new Error("host boot rejected: request did not come from the application window");
  }
}

export function registerHostIpc(hostManager: HostManager, getMainWindow: () => BrowserWindow | null): void {
  handle(hostIpc.bootFailed, (message, event) => {
    assertAppFrame(event, getMainWindow);
    hostManager.bootFailed(message);
  });
  handle(hostIpc.rustEndpoint, (_payload, event) => {
    assertAppFrame(event, getMainWindow);
    return hostManager.rustHostEndpoint();
  });
}
