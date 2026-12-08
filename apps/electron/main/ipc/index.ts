import type { BrowserWindow } from "electron";
import type { TrayManager } from "../tray-manager";
import type { MenuManager } from "../menu-manager";
import type { UpdaterManager } from "../updater/updater-manager";
import type { ProtocolManager } from "../protocol";
import { registerDeepLinkIpc } from "./deep-link.ipc";
import { registerWindowIpc } from "./window.ipc";
import { registerAppIpc } from "./app.ipc";
import { registerTrayIpc } from "./tray.ipc";
import { registerMenuIpc } from "./menu.ipc";
import { registerDialogIpc } from "./dialog.ipc";
import { registerShellIpc } from "./shell.ipc";
import { registerClipboardIpc } from "./clipboard.ipc";
import { registerNotificationIpc } from "./notification.ipc";
import { registerLauncherIpc } from "./launcher.ipc";
import { registerAuthWindowIpc } from "./auth-window.ipc";
import { registerAttachmentsIpc } from "./attachments.ipc";
import { registerLoggerIpc } from "./logger.ipc";
import { registerBrowserFoundationIpc } from "./browser-foundation.ipc";
import { registerBrowserGuestIpc } from "./browser-guest.ipc";
import { registerBrowserAgentIpc } from "./browser-agent.ipc";
import { registerBrowserLocalServicesIpc } from "./browser-local-services.ipc";
import { registerPreferencesIpc } from "./preferences.ipc";
import { registerUpdaterIpc, type UpdaterIpcHooks } from "./updater.ipc";
import { registerMcpAppIpc } from "./mcp-app.ipc";
import { registerAuxWindowIpc } from "./aux-window.ipc";
import { registerArtifactIpc } from "./artifact.ipc";


/**
 * 集中注册主进程所有 IPC 路由。
 *
 * 外部 Chrome 例外：它的 IPC 跟随管理端开关，由功能对象 ExternalBrowserFeature 自己注册（建好就有 setEnabled，开着时才有
 * 其余通道），这里不注册。
 */
export function registerAllIpc(
  getMainWindow: () => BrowserWindow | null,
  trayManager?: TrayManager,
  menuManager?: MenuManager,
  updaterManager?: UpdaterManager,
  protocolManager?: ProtocolManager,
  updaterHooks?: UpdaterIpcHooks,
): void {
  registerWindowIpc(getMainWindow);
  registerAppIpc();
  registerDialogIpc(getMainWindow);
  registerShellIpc();
  registerClipboardIpc();
  registerNotificationIpc(getMainWindow);
  registerLauncherIpc();
  registerAuthWindowIpc();
  registerAttachmentsIpc();
  registerLoggerIpc(getMainWindow);
  registerBrowserFoundationIpc();
  registerBrowserGuestIpc();
  registerBrowserAgentIpc();
  registerBrowserLocalServicesIpc();
  registerPreferencesIpc();
  registerMcpAppIpc();
  registerAuxWindowIpc();
  registerArtifactIpc(getMainWindow);
  if (trayManager) {
    registerTrayIpc(trayManager);
  }
  if (menuManager) {
    registerMenuIpc(menuManager);
  }
  if (updaterManager) {
    registerUpdaterIpc(updaterManager, updaterHooks);
  }
  if (protocolManager) {
    registerDeepLinkIpc(protocolManager);
  }
}
