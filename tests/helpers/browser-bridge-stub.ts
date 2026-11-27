import { vi } from "vitest";

/**
 * 换掉 browser-tool-bridge.service 用的替身。只引用 vitest：替身工厂里引入的模块不能再间接引入被换掉的那个，
 * 否则模块图成环，测试一直等不到替身就绪。订阅表与断言用的 mock 放在模块状态上，测试经 browser-bridge-fixture 使用。
 *
 *   vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);
 */

export type CallFrame = { type: "call"; callId: string; sessionId: string; turn: number; tool: string; arguments: Record<string, unknown> };

export const handlers = {
  call: new Set<(frame: CallFrame) => void>(),
  cancel: new Set<(callId: string) => void>(),
  turnEnd: new Set<(sessionId: string, turn: number, completed: boolean) => void>(),
  reset: new Set<() => void>(),
};

/** 换下来的通道上可以断言的部分。 */
export const bridge = {
  complete: vi.fn(async (_callId: string, _outcome: unknown) => {}),
  requestPermission: vi.fn(async (_callId: string, _ask: unknown): Promise<unknown> => ({ result: "allowed" })),
  chooseGrant: vi.fn(async () => {}),
};

const subscribe = <T>(set: Set<T>) => (handler: T) => { set.add(handler); return () => { set.delete(handler); }; };

/** 换掉 browser-tool-bridge.service 用的模块。 */
export const bridgeModule = {
  browserToolBridge: {
    onCall: subscribe(handlers.call),
    onCancel: subscribe(handlers.cancel),
    onTurnEnd: subscribe(handlers.turnEnd),
    onReset: subscribe(handlers.reset),
    complete: (callId: string, outcome: unknown) => bridge.complete(callId, outcome),
    requestPermission: (callId: string, ask: unknown) => bridge.requestPermission(callId, ask),
    permissionAskOf: () => undefined,
    chooseGrant: () => bridge.chooseGrant(),
    listSitePermissions: async () => [],
    revokeSitePermission: async () => {},
  },
};

