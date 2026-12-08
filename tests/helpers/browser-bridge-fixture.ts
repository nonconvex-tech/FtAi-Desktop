import { expect, vi, type Mock } from "vitest";
export { seedSession } from "./react-browser-bridge";
import { browserFixture, waitForBrowserFixture } from "./react-browser-bridge";
import { browserToolResult } from "./browser-tool-harness";
import { bridge, handlers, type CallFrame } from "./browser-bridge-stub";

// 用 export ... from 直接转出：先 import 再写 `export { bridge }`，测试文件经 vitest 的模块转换取到的是 undefined
export { bridge } from "./browser-bridge-stub";

/**
 * 走真实执行接线（stores/browser-tool-context 的 installBrowserToolBridge）的测试共用的小工具。
 *
 * 浏览器工具注册在宿主插件上，调用、取消、轮末与「宿主重新连上」经 serve 流推给界面（browser-tool-bridge.service）。
 * 测试文件把这个服务换成 browser-bridge-stub 的替身：
 *
 *   vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);
 *
 * 然后用 {@link sendToolCall} 推一次调用、{@link completeTurn} 推轮末、{@link resetHost} 模拟宿主重启。界面交回的结构化结果
 * 按宿主的整理方式变回模型拿到的结果（browser-tool-harness），断言照旧看模型拿到什么。权限请求缺省放行
 * （判定在宿主，由插件的单测锁），需要时改 {@link bridge}.requestPermission 的返回值。
 * 接线只装一次（模块级幂等），所以订阅表放在跨用例保留的模块状态上。
 */

export const NONCE = "0123456789abcdef0123456789abcdef";
export const SHOP = "https://shop.example";
export const CHROME_TAB = "external:instance-a:42";
export const CHROME_TAB_2 = "external:instance-a:43";

export type BridgeRoute = (params: Record<string, any>) => unknown;

/**
 * preload 的 on 登记下来的监听。跨用例保留：installBrowserToolBridge 只装一次，它订阅的主进程事件
 * （如 browser_external_control_cancelled）只登记在第一次 stubPreload 的桥上，后面用例推的事件也要送得到。
 */
const listeners = new Map<string, Set<(payload: unknown) => void>>();

/**
 * 预加载桥：invoke 按通道交给 routes（找不到的：Chrome 已连接、分组里一页 shop.example、动作一律成功），
 * on 把监听登记下来。返回 invoke 的 mock 与登记表，便于断言发出了哪些命令、推主进程事件。
 */
export function stubPreload(routes: Record<string, BridgeRoute> = {}) {
  const preferences: Record<string, unknown> = {};
  const defaults: Record<string, BridgeRoute> = {
    ftai_preference_get: (params) => ({ ok: true, data: params.key in preferences ? preferences[params.key] : params.fallback }),
    ftai_preference_set: (params) => { preferences[params.key] = JSON.parse(JSON.stringify(params.value)); return { ok: true, data: true }; },
    browser_external_status: () => ({ ok: true, data: { state: "connected", browser: { name: "Chrome", version: "140", extensionVersion: "0.1.0", instanceId: "instance-a" } } }),
    browser_external_group_list: () => ({ ok: true, data: { tabs: [{ id: CHROME_TAB, title: "购物车", url: `${SHOP}/cart`, handedOverOrigin: null }] } }),
    browser_external_open: (params) => ({ ok: true, data: { tabId: CHROME_TAB_2, url: params.url, title: "打开的标题" } }),
    browser_external_read: () => ({ ok: true, data: { tabId: CHROME_TAB, url: `${SHOP}/cart`, title: "购物车", text: "正文", truncated: false } }),
    browser_external_close: () => ({ ok: true, data: { tabId: CHROME_TAB, result: "closed" } }),
    browser_external_act: (params) => (params.kind === "screenshot"
      ? { ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 100, height: 50, scale: 1, kind: "viewport" } }
      : params.kind === "close" ? { ok: true, data: { closed: true } } : { ok: true, data: null }),
    browser_external_turn_end: () => ({ ok: true, data: null }),
    ftai_browser_guest_config: () => ({ ok: true, data: { partition: "persist:ftai-browser-react-test" } }),
    ftai_browser_agent_screenshot: () => ({ ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 100, height: 50, scale: 1, kind: "viewport" } }),
  };
  const invoke = vi.fn(async (channel: string, params: Record<string, any> = {}) => {
    const route = routes[channel] ?? defaults[channel];
    return route ? route(params) : { ok: true, data: {} };
  });
  const on = vi.fn((channel: string, listener: (payload: unknown) => void) => {
    const set = listeners.get(channel) ?? new Set();
    set.add(listener);
    listeners.set(channel, set);
    return () => { set.delete(listener); };
  });
  // 保留 jsdom 的窗口、事件与几何；只替换真正的 preload 边界。
  Object.defineProperty(window, "electronAPI", { configurable: true, value: { invoke, on } });
  /** 主进程向渲染进程推一个 IPC 事件（经 preload 的 on 送到渲染进程的订阅者）。 */
  const emit = (channel: string, payload: unknown) => {
    for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload);
  };
  return { invoke, emit, preferences };
}

/** 界面一侧这一轮的 turn id（同 services/chat.service 的 chatTurnId）。 */
export function turnIdOf(sessionId: string, turn: number): string {
  return `${sessionId}:${String(turn)}`;
}

let callSeq = 0;

/** 模型拿到的结果（同旧版的回包形状）。 */
export type ModelResponse = { success: boolean; contentItems: { type: string; text?: string; imageUrl?: string }[] };

/**
 * 宿主推来一次调用；等界面交回结果，按宿主的整理方式变成模型拿到的结果。
 * 不等结果时（用来看「卡出来了没有」）取返回值里的 callId 与 response。
 */
export function sendToolCall(input: { sessionId: string; tool: string; args?: Record<string, unknown>; turn?: number }) {
  expect(handlers.call.size, "没有装上浏览器调用的接线（installBrowserToolBridge）").toBeGreaterThan(0);
  const callId = `call-${++callSeq}`;
  const frame: CallFrame = {
    type: "call", callId, sessionId: input.sessionId, turn: input.turn ?? 1, tool: input.tool,
    arguments: { display_title: "动作", ...(input.args ?? {}) },
  };
  const dispatch = waitForBrowserFixture().then(() => { for (const handler of handlers.call) handler(frame); });
  const response = async (): Promise<ModelResponse> => {
    await dispatch;
    await vi.waitFor(() => expect(bridge.complete.mock.calls.some(([id]) => id === callId)).toBe(true), { timeout: 8_000 });
    const outcome = bridge.complete.mock.calls.find(([id]) => id === callId)![1];
    return browserToolResult(outcome, { nonce: () => NONCE });
  };
  return { callId, response };
}

export async function callTool(input: { sessionId: string; tool: string; args?: Record<string, unknown>; turn?: number }) {
  return sendToolCall(input).response();
}

/** 宿主取消一次调用（模型停止、轮次结束）。 */
export function cancelCall(callId: string): void {
  for (const handler of handlers.cancel) handler(callId);
}

/** 用过浏览器的一轮正常做完：宿主推轮末。 */
export function completeTurn(sessionId: string, turn: number): void {
  expect(handlers.turnEnd.size, "没有订阅轮末").toBeGreaterThan(0);
  for (const handler of handlers.turnEnd) handler(sessionId, turn, true);
}

/** 宿主推轮末：`completed` 为 false 是这一轮没做完（用户停止、出错、宿主退出）。 */
export function endTurn(sessionId: string, turn: number, completed: boolean): void {
  expect(handlers.turnEnd.size, "没有订阅轮末").toBeGreaterThan(0);
  for (const handler of handlers.turnEnd) handler(sessionId, turn, completed);
}

/** 宿主重启或连接断开后重新连上（新一代流的 ready）。 */
export async function resetHost(): Promise<void> {
  await waitForBrowserFixture();
  for (const handler of handlers.reset) handler();
}

/** 回包里第一段文字按 JSON 解析（错误、ok 结果都是这样）。 */
export function resultJson(response: { contentItems: { type: string; text?: string }[] }): Record<string, any> {
  const item = response.contentItems.find((entry) => entry.type === "inputText");
  try {
    return JSON.parse(item?.text ?? "{}");
  } catch {
    return { raw: item?.text };
  }
}

/** invoke 里发到这些通道的调用。 */
export function invoked(invoke: Mock, ...channels: string[]): Array<Record<string, any>> {
  return invoke.mock.calls.filter(([channel]) => channels.includes(channel)).map(([, params]) => params as Record<string, any>);
}
