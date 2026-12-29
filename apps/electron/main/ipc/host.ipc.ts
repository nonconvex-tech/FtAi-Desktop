/**
 * 网页应用的启动结果、Rust 宿主协议的地址与安全模式（契约见 packages/shared/ipc/host.ts）。地址带宿主协议的令牌，
 * 所以只接受主窗口顶层、网页应用来源上的页面；其他窗口、子框架或被导航到别处的页面一律拒绝。
 */
import type { BrowserWindow, IpcMainInvokeEvent } from "electron";
import { classifiedError } from "@shared/errors";
import { hostIpc } from "@shared/ipc/host";
import type { HostManager } from "../host/host-manager";
import { APP_ORIGIN } from "../host/web-app";
import { atBoundary } from "../failure-boundary";
import { mainLog } from "../main-log";
import type { Lifeline } from "../lifeline/lifeline";
import { handle } from "./handle";

function assertAppFrame(event: IpcMainInvokeEvent, getMainWindow: () => BrowserWindow | null): void {
  const window = getMainWindow();
  if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame || event.senderFrame?.origin !== APP_ORIGIN) {
    throw new Error("host boot rejected: request did not come from the application window");
  }
}

export function registerHostIpc(hostManager: HostManager, lifeline: Lifeline, getMainWindow: () => BrowserWindow | null): void {
  handle(hostIpc.booted, (_payload, event) => {
    assertAppFrame(event, getMainWindow);
    lifeline.pageChanged({ kind: "running" });
  });
  handle(hostIpc.bootFailed, (message, event) => {
    assertAppFrame(event, getMainWindow);
    // 这时渲染进程的日志与上报都还没接上，只有这里能留下记录
    mainLog("error", `[Main] the web app did not start: ${message}`);
    atBoundary("page.boot", classifiedError("page/boot-failed", "engine", ["retry", "send_feedback"], { message }));
    lifeline.pageChanged({ kind: "failed", detail: message });
  });
  handle(hostIpc.bootDegraded, (message, event) => {
    assertAppFrame(event, getMainWindow);
    mainLog("error", `[Main] some bundled plugins did not load: ${message}`);
    atBoundary("page.boot", classifiedError("page/boot-degraded", "engine", [], { message }));
  });
  handle(hostIpc.safeMode, (_payload, event) => {
    assertAppFrame(event, getMainWindow);
    return hostManager.safeMode;
  });
  handle(hostIpc.showSafeMode, (_payload, event) => {
    assertAppFrame(event, getMainWindow);
    lifeline.showSafeMode();
  });
  handle(hostIpc.rustEndpoint, (_payload, event) => {
    assertAppFrame(event, getMainWindow);
    return hostManager.rustHostEndpoint();
  });
}
