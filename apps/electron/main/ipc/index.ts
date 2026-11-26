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
import { registerBrowserExternalIpc } from "./browser-external.ipc";
import { resolveExtensionDirectory } from "../browser/external/extension-directory";
import type { ExternalBrowserServer } from "../browser/external/server";
import type { NativeHostManager } from "../browser/external/host-install";
import { registerBrowserLocalServicesIpc } from "./browser-local-services.ipc";
import { registerPreferencesIpc } from "./preferences.ipc";
import { registerUpdaterIpc } from "./updater.ipc";
import { registerMcpAppIpc } from "./mcp-app.ipc";
import { registerAuxWindowIpc } from "./aux-window.ipc";


/**
 * 集中注册主进程所有 IPC 路由
 */
export function registerAllIpc(
  getMainWindow: () => BrowserWindow | null,
  trayManager?: TrayManager,
  menuManager?: MenuManager,
  updaterManager?: UpdaterManager,
  protocolManager?: ProtocolManager,
  externalBrowser?: ExternalBrowserServer,
  externalHostManager?: NativeHostManager,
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
  if (__FTAI_BROWSER_EXTENSION__ && externalBrowser) {
    // 打包后所有主进程模块共用一个 __dirname（dist-electron/main）；开发版据此找到仓库，给设置页安装引导显示扩展目录
    const extensionDirectory = resolveExtensionDirectory(externalBrowser.getStatus().channel ?? "dev", __dirname);
    registerBrowserExternalIpc(externalBrowser, externalHostManager, { extensionDirectory });
  }
  registerBrowserLocalServicesIpc();
  registerPreferencesIpc();
  registerMcpAppIpc();
  registerAuxWindowIpc();
  if (trayManager) {
    registerTrayIpc(trayManager);
  }
  if (menuManager) {
    registerMenuIpc(menuManager);
  }
  if (updaterManager) {
    registerUpdaterIpc(updaterManager);
  }
  if (protocolManager) {
    registerDeepLinkIpc(protocolManager);
  }
}
