import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";
import channels from "../apps/browser-extension/channels.json";

/**
 * 心跳与断线清理。
 * 扩展每 30 秒向 FtAi 发一次 ping，3 秒没回应就卸掉所有调试器并断开；
 * 端口断开（FtAi 退出或崩溃）立即卸掉；通知出口随连接建立与断开挂上、摘下。
 */
beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

function debuggersDouble() {
  return { attachNotifier: vi.fn(), shutdown: vi.fn(async () => {}), send: vi.fn(), turnEnd: vi.fn() };
}
function fixture(options: { ping?: () => unknown } = {}) {
  const debuggers = debuggersDouble();
  const bridge = createExtensionBridge({
    extensionId: channels.dev.extensionId,
    methods: () => ({
      ...createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }),
      ...(options.ping ? { ping: options.ping } : {}),
    }),
  });
  const connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", undefined, debuggers as never);
  return { ...bridge, connection, debuggers };
}
const pings = (f: ReturnType<typeof fixture>, attempt = 0) => f.attempts[attempt].sent.filter(message => message.method === "ping");

describe("心跳", () => {
  it("握手成功后每 30 秒发一次 ping：29.999 秒时还没有，30 秒时有一次，60 秒时有两次", async () => {
    const f = fixture(); await f.connection.start();
    await vi.advanceTimersByTimeAsync(29_999); expect(pings(f)).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1); expect(pings(f)).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(30_000); expect(pings(f)).toHaveLength(2);
    expect(f.debuggers.shutdown).not.toHaveBeenCalled();
    expect(f.attempts).toHaveLength(1);
  });

  it("ping 请求是普通 JSON-RPC 请求（带 ID、不带参数），FtAi 回应后连接保持", async () => {
    const f = fixture(); await f.connection.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pings(f)[0]).toMatchObject({ jsonrpc: "2.0", method: "ping", id: expect.stringMatching(/^ext-\d+$/) });
    expect(f.attempts[0].responses.at(-1)).toHaveProperty("result");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });

  it("FtAi 卡住不回应：3 秒后卸掉所有调试器并断开（2.999 秒时还不动）", async () => {
    const f = fixture({ ping: () => new Promise(() => {}) }); await f.connection.start();
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.advanceTimersByTimeAsync(2_999);
    expect(f.debuggers.shutdown).not.toHaveBeenCalled();
    expect(f.attempts[0].port.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.debuggers.shutdown).toHaveBeenCalled();
    expect(f.attempts[0].port.disconnect).toHaveBeenCalled();
  });

  // 任何回应（包括错误回应）都算活着，只有超时才算失联
  it("FtAi 回的是错误响应（ping 处理器抛错 → internal_error）：算活着，连接保持，下一轮照常发心跳", async () => {
    const f = fixture({ ping: () => { throw new Error("x"); } }); await f.connection.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pings(f)).toHaveLength(1);
    expect(f.attempts[0].responses.at(-1)).toHaveProperty("error");
    await vi.advanceTimersByTimeAsync(3_000);
    expect(f.debuggers.shutdown).not.toHaveBeenCalled();
    expect(f.attempts[0].port.disconnect).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pings(f)).toHaveLength(2);
    expect(f.attempts).toHaveLength(1);
  });

  it("FtAi 没有 ping 方法（method_not_found 错误响应）：同样算活着", async () => {
    const debuggers = debuggersDouble();
    const bridge = createExtensionBridge({
      extensionId: channels.dev.extensionId,
      methods: () => ({ handshake: createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }).handshake }),
    });
    const connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", undefined, debuggers as never);
    await connection.start();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(bridge.attempts[0].responses.some(message => message.error?.code === -32601)).toBe(true);
    expect(debuggers.shutdown).not.toHaveBeenCalled();
    expect(bridge.attempts).toHaveLength(1);
    expect(bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });

  it("失联后照常重连；重连成功再次发心跳", async () => {
    const f = fixture({ ping: () => new Promise(() => {}) }); await f.connection.start();
    await vi.advanceTimersByTimeAsync(33_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.attempts.length).toBeGreaterThanOrEqual(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pings(f, 1)).toHaveLength(1);
  });

  it("连接断开后不再发心跳（旧端口的定时器不会泄漏）", async () => {
    const f = fixture(); await f.connection.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(pings(f)).toHaveLength(1);          // 先确认心跳确实在跑，下面的「不再发」才有意义
    f.attempts[0].port.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    const before = pings(f).length;
    await vi.advanceTimersByTimeAsync(29_000);
    expect(pings(f).length).toBe(before);
  });
});

describe("断线清理与通知出口", () => {
  it("端口断开（FtAi 退出或崩溃）：立即卸掉所有调试器，不等任何定时器", async () => {
    const f = fixture(); await f.connection.start();
    f.attempts[0].port.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.debuggers.shutdown).toHaveBeenCalled();
  });

  it("被新连接接管（connection.superseded）后同样卸掉", async () => {
    const f = fixture(); await f.connection.start();
    await f.connection.notifications["connection.superseded"](undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(f.debuggers.shutdown).toHaveBeenCalled();
  });

  it("握手完成后挂上通知出口；出口发出的通知走当前端口，不带 ID", async () => {
    const f = fixture(); await f.connection.start();
    const notify = f.debuggers.attachNotifier.mock.calls.map(([fn]) => fn).filter(Boolean).at(-1) as (method: string, params: unknown) => void;
    expect(notify).toBeTypeOf("function");
    notify("debugger.detached", { tabId: "external:i:1", reason: "target_closed" });
    expect(f.attempts[0].sent.at(-1)).toEqual({ jsonrpc: "2.0", method: "debugger.detached", params: { tabId: "external:i:1", reason: "target_closed" } });
  });

  it("断开时摘掉通知出口（传 null）", async () => {
    const f = fixture(); await f.connection.start();
    f.attempts[0].port.disconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.debuggers.attachNotifier.mock.calls.at(-1)?.[0]).toBeNull();
  });

  it("重连后通知出口指向新端口，旧端口收不到", async () => {
    const f = fixture(); await f.connection.start();
    f.attempts[0].port.disconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.attempts).toHaveLength(2);
    const notify = f.debuggers.attachNotifier.mock.calls.map(([fn]) => fn).filter(Boolean).at(-1) as (method: string, params: unknown) => void;
    const oldCount = f.attempts[0].sent.length;
    // 例子用协议里的通知 debugger.detached
    notify("debugger.detached", { tabId: "external:i:2", reason: "target_closed" });
    expect(f.attempts[1].sent.at(-1)).toMatchObject({ method: "debugger.detached" });
    expect(f.attempts[0].sent.length).toBe(oldCount);
  });

  it("从没连上过的扩展（握手失败）也会清理，不会留着调试器", async () => {
    const debuggers = debuggersDouble();
    const bridge = createExtensionBridge({
      extensionId: channels.production.extensionId,
      methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }),
    });
    const connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", undefined, debuggers as never);
    await connection.start();
    expect(debuggers.shutdown).toHaveBeenCalled();
  });

  it("没有传调试器会话时（旧调用方式）连接行为不变，不抛错", async () => {
    const bridge = createExtensionBridge({ extensionId: channels.dev.extensionId, methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }) });
    const connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140");
    await expect(connection.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(40_000);
    expect(bridge.attempts).toHaveLength(1);
    expect(bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });
});
