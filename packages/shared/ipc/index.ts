/**
 * 全部 IPC 契约的登记处。preload 只放行这里收集到的通道；新增域必须在此登记。
 */
import { collectChannels } from "./contract";
import { windowIpc } from "./window";
import { appIpc } from "./app";
import { trayIpc } from "./tray";
import { menuIpc } from "./menu";
import { dialogIpc } from "./dialog";
import { shellIpc } from "./shell";
import { clipboardIpc } from "./clipboard";
import { notificationIpc } from "./notification";
import { updaterIpc } from "./updater";
import { launcherIpc } from "./launcher";
import { authWindowIpc } from "./auth-window";
import { attachmentsIpc } from "./attachments";
import { loggerIpc } from "./logger";
import { browserFoundationIpc } from "./browser-foundation";
import { browserGuestIpc } from "./browser-guest";
import { browserAgentIpc } from "./browser-agent";
import { browserExternalIpc } from "./browser-external";
import { browserLocalServicesIpc } from "./browser-local-services";
import { preferencesIpc } from "./preferences";
import { mcpAppIpc } from "./mcp-app";
import { deepLinkIpc } from "./deep-link";
import { hostIpc } from "./host";
import { lifelineIpc } from "./lifeline";
import { auxWindowIpc } from "./aux-window";
import { artifactIpc } from "./artifact";

export const IPC_CONTRACT_GROUPS = [
  windowIpc,
  appIpc,
  trayIpc,
  menuIpc,
  dialogIpc,
  shellIpc,
  clipboardIpc,
  notificationIpc,
  updaterIpc,
  launcherIpc,
  authWindowIpc,
  attachmentsIpc,
  loggerIpc,
  browserFoundationIpc,
  browserGuestIpc,
  browserAgentIpc,
  browserExternalIpc,
  browserLocalServicesIpc,
  preferencesIpc,
  mcpAppIpc,
  deepLinkIpc,
  hostIpc,
  lifelineIpc,
  auxWindowIpc,
  artifactIpc,
] as const;

export const IPC_CHANNEL_WHITELIST = collectChannels(IPC_CONTRACT_GROUPS);
