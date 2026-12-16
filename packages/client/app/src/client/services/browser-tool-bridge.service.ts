/**
 * 宿主浏览器工具与界面执行器之间的通道：工具注册在 Rust 宿主的核心插件 browser 上（ftaiBrowser.*，
 * apps/rust-host/plugins/browser），执行在界面（标签页归属与两个后端都在渲染进程），宿主经 `serve` 流推来调用、取消与轮末，
 * 界面执行完经 `complete` 交回结构化结果。
 *
 * - 流常驻：宿主重启或连接断开后自动重开，新一条流的第一帧 `ready` 到达时通知 `onReset`：
 *   上一条流上还在执行的调用宿主已按不可用结束，界面按「两边收尾」处理。
 * - 执行中要权限时经 {@link browserToolBridge.requestPermission} 问宿主；宿主出卡时，审批卡要显示这次请求的站点、网址
 *   与文件，所以这里按调用 id 记着它（{@link browserToolBridge.permissionAskOf}），答复后删掉。
 * - 宿主的失败抛 `RustHostError`，由调用处决定记日志、兜底还是交给调用方。
 */
import type {
  BrowserPermissionAsk,
  BrowserPermissionGrant,
  BrowserPermissionResult,
  BrowserServeFrame,
  BrowserSitePermission,
  BrowserToolOutcome,
} from "@/types/host/browser";
import { logger } from "@/lib/logger";
import { ftaiBrowser } from "./rust/browser.rust";

export type BrowserCallFrame = Extract<BrowserServeFrame, { type: "call" }>;

interface BridgeHandlers {
  call: (frame: BrowserCallFrame) => void;
  cancel: (callId: string) => void;
  turnEnd: (sessionId: string, turn: number, completed: boolean) => void;
  reset: () => void;
}

const handlers: { [K in keyof BridgeHandlers]: Set<BridgeHandlers[K]> } = {
  call: new Set(),
  cancel: new Set(),
  turnEnd: new Set(),
  reset: new Set(),
};

/** 执行中的权限请求，按调用 id 记（宿主出卡时取它画卡片）。 */
const permissionAsks = new Map<string, BrowserPermissionAsk>();

function subscribe<K extends keyof BridgeHandlers>(kind: K, handler: BridgeHandlers[K]): () => void {
  handlers[kind].add(handler);
  return () => { handlers[kind].delete(handler); };
}

// 页面整个生命周期常驻，常驻订阅自己负责重连。宿主每开一条流先推一帧 ready：第一条不算重置，之后每次重开
// （宿主重启、连接断开、插件停用后再启用）上一条流上的调用都已作废
let opened = false;
ftaiBrowser.serve((frame) => {
  switch (frame.type) {
    case "ready": {
      if (opened) for (const handler of handlers.reset) handler();
      opened = true;
      break;
    }
    case "call": {
      for (const handler of handlers.call) handler(frame);
      break;
    }
    case "cancel": {
      for (const handler of handlers.cancel) handler(frame.callId);
      break;
    }
    case "turnEnd": {
      for (const handler of handlers.turnEnd) handler(frame.sessionId, frame.turn, frame.completed);
      break;
    }
    default:
      // 新增帧类型必须在这里显式处理，漏了编译不通过
      frame satisfies never;
  }
});

export const browserToolBridge = {
  /** 宿主推来一次调用。 */
  onCall(handler: (frame: BrowserCallFrame) => void): () => void {
    return subscribe("call", handler);
  },

  /** 调用被取消（模型停止、轮次结束）：不必再交回结果。 */
  onCancel(handler: (callId: string) => void): () => void {
    return subscribe("cancel", handler);
  },

  /** 用过浏览器的一轮结束；`completed` 是这一轮正常做完（用户停止、出错、宿主退出时为 false）。 */
  onTurnEnd(handler: (sessionId: string, turn: number, completed: boolean) => void): () => void {
    return subscribe("turnEnd", handler);
  },

  /** 宿主重启或连接断开后重新连上：上一代的调用都已作废。 */
  onReset(handler: () => void): () => void {
    return subscribe("reset", handler);
  },

  /**
   * 交回结果。结果里的值来自主进程与扩展的 IPC（结构化克隆过的数据），都是 JSON，这里按宿主的线上类型交出。
   * 交不回去（宿主已经把这次调用结束了）时只记日志：宿主那边已有结论。
   */
  async complete(callId: string, outcome: BrowserToolOutcome | { kind: string; [key: string]: unknown }): Promise<void> {
    try {
      await ftaiBrowser.complete(callId, outcome as BrowserToolOutcome);
    } catch (error) {
      logger.warn("[browser-tool] completing a call failed", { callId, error });
    }
  },

  /** 执行中要一项权限；问不到宿主时按拒绝（权限是安全边界，出错不放行）。 */
  async requestPermission(callId: string, ask: BrowserPermissionAsk): Promise<BrowserPermissionResult> {
    permissionAsks.set(callId, ask);
    try {
      return await ftaiBrowser.requestPermission(callId, ask);
    } catch (error) {
      logger.warn("[browser-tool] permission request failed", { callId, kind: ask.kind, error });
      return { result: "declined", decision: "decline" };
    } finally {
      permissionAsks.delete(callId);
    }
  },

  /** 宿主为这次调用出卡时，卡片要显示的那次权限请求。 */
  permissionAskOf(callId: string | undefined): BrowserPermissionAsk | undefined {
    return callId === undefined ? undefined : permissionAsks.get(callId);
  },

  /** 卡上选的授权范围，在应答审批之前交给宿主；交不到时宿主按「允许一次」处理，只记日志。 */
  async chooseGrant(callId: string, grant: BrowserPermissionGrant): Promise<void> {
    try {
      await ftaiBrowser.chooseGrant(callId, grant);
    } catch (error) {
      logger.warn("[browser-tool] delivering the grant scope failed", { callId, grant, error });
    }
  },

  /** 设置页「网站权限」：总是允许的站点。 */
  async listSitePermissions(): Promise<BrowserSitePermission[]> {
    return await ftaiBrowser.listSitePermissions();
  },

  /** 撤销一个站点的总是允许（访问与上传一起）。 */
  async revokeSitePermission(origin: string): Promise<void> {
    await ftaiBrowser.revokeSitePermission(origin);
  },
};

export type BrowserToolBridge = typeof browserToolBridge
export type { BrowserToolOutcome } from './browser-tool.service'
