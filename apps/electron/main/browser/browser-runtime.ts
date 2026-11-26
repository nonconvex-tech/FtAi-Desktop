import { BrowserFoundationManager } from "./browser-foundation.js";
import { BrowserGuestManager } from "./browser-guest-manager.js";
import { BrowserAgentController } from "./browser-agent-controller.js";

let browserFoundationManager: BrowserFoundationManager | null = null;
let browserGuestManager: BrowserGuestManager | null = null;
let browserAgentController: BrowserAgentController | null = null;

/**
 * Browser Foundation 与真实 Guest 必须共享同一份开关和 Storage 注册表，
 * 否则状态接口报告 ready 时，attach 校验仍可能拿到另一份 partition 身份。
 */
export function getBrowserFoundationManager(): BrowserFoundationManager {
  if (!browserFoundationManager) {
    browserFoundationManager = new BrowserFoundationManager();
  }
  return browserFoundationManager;
}

export function getBrowserGuestManager(): BrowserGuestManager {
  if (!browserGuestManager) {
    browserGuestManager = new BrowserGuestManager(getBrowserFoundationManager());
  }
  return browserGuestManager;
}

/**
 * Agent 控制层与 Guest 管理器必须共用同一个实例：受管 Guest 白名单只在
 * BrowserGuestManager 里，换一份实例就等于绕开了那道白名单。
 */
export function getBrowserAgentController(): BrowserAgentController {
  if (!browserAgentController) {
    browserAgentController = new BrowserAgentController(getBrowserGuestManager());
  }
  return browserAgentController;
}
