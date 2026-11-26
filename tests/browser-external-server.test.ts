import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";

/**
 * FtAi 主进程服务端（只替换 socket）：ping 心跳、debugger.send / turn.end 转发与超时、
 * 扩展通知的校验与分发（debugger.event / debugger.detached；协议 6 起删掉 tabs.opened）。
 */
const conv = { conversationId: "session-1", title: "季度复盘" };
const tabId = "external:instance-a:42";

class MemorySocket extends EventEmitter {
  destroyed = false; writableEnded = false; writableLength = 0;
  messages: any[] = [];
  write(line: string) { this.messages.push(JSON.parse(line)); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
  end(callback?: () => void) { this.writableEnded = true; callback?.(); }
  receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
}
let server: ExternalBrowserServer;
async function host(instanceId = "instance-a") {
  const socket = new MemorySocket();
  (server as any).accept(socket);
  socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId, browser: { name: "Chrome", version: "140" } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(server.getStatus().state).toBe("connected");
  socket.messages.length = 0;
  return socket;
}
beforeEach(() => { vi.useFakeTimers(); server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" }); });
afterEach(async () => { await server.stop(); vi.useRealTimers(); });

describe("ping 心跳", () => {
  it("扩展发来 ping：立即给出成功响应，不报 method_not_found", async () => {
    const socket = await host();
    socket.receive({ jsonrpc: "2.0", id: "ext-2", method: "ping" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages).toHaveLength(1);
    expect(socket.messages[0]).toMatchObject({ jsonrpc: "2.0", id: "ext-2" });
    expect(socket.messages[0]).toHaveProperty("result");
    expect(socket.messages[0]).not.toHaveProperty("error");
  });

  it("ping 不影响连接状态（不会被当成新握手，也不会顶掉当前连接）", async () => {
    const socket = await host();
    for (let index = 2; index < 6; index += 1) socket.receive({ jsonrpc: "2.0", id: `ext-${index}`, method: "ping" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages.map(message => "result" in message)).toEqual([true, true, true, true]);
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
  });
});

describe("debugger.send", () => {
  it("参数原样到达扩展，Chrome 返回的结果原样回来", async () => {
    const socket = await host();
    const pending = server.debuggerSend({ ...conv, tabId, method: "DOM.getBoxModel", params: { backendNodeId: 7 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages[0]).toMatchObject({ method: "debugger.send", params: { ...conv, tabId, method: "DOM.getBoxModel", params: { backendNodeId: 7 } } });
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result: { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } } });
    await expect(pending).resolves.toEqual({ model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } });
  });

  it.each([
    ["缺方法名", { ...conv, tabId }],
    ["方法名不是字符串", { ...conv, tabId, method: 1 }],
    ["参数不是对象", { ...conv, tabId, method: "DOM.getBoxModel", params: [1] }],
    ["标签页 ID 不是外部 ID", { ...conv, tabId: "42", method: "DOM.getBoxModel" }],
    ["缺对话", { tabId, method: "DOM.getBoxModel" }],
    ["不是对象", "x"],
  ])("坏参数（%s）：invalid_params，不发给扩展", async (_label, params) => {
    const socket = await host();
    await expect(server.debuggerSend(params)).rejects.toMatchObject({ code: "invalid_params" });
    expect(socket.messages).toHaveLength(0);
  });

  it("旧实例的标签页 ID 在主进程就被拒绝，不发给扩展", async () => {
    const socket = await host();
    await expect(server.debuggerSend({ ...conv, tabId: "external:old:42", method: "DOM.getBoxModel" })).rejects.toMatchObject({ code: "tab_not_found" });
    expect(socket.messages).toHaveLength(0);
  });

  it("没连上扩展：browser_disconnected", async () => {
    await expect(server.debuggerSend({ ...conv, tabId, method: "DOM.getBoxModel" })).rejects.toMatchObject({ code: "browser_disconnected" });
  });

  it("扩展报业务错误（对话框未处理）：错误码和参数一起抛给调用方", async () => {
    const socket = await host();
    const pending = server.debuggerSend({ ...conv, tabId, method: "Input.dispatchMouseEvent" }).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, error: { code: -32000, message: "dialog_pending", data: { code: "dialog_pending", type: "confirm", message: "确定要删除吗？" } } });
    expect(await pending).toMatchObject({ code: "dialog_pending", params: { type: "confirm", message: "确定要删除吗？" } });
    expect(server.getStatus().state).toBe("connected");
  });

  // 超时不当作断线——到 25 秒报 command_timeout，连接保留
  it("兜底超时 25 秒（扩展自己 20 秒，余量 5 秒）：10 秒时还在等，25 秒仍无回应报 command_timeout，连接不断", async () => {
    const socket = await host();
    const pending = server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(server.getStatus().state).toBe("connected");
    await vi.advanceTimersByTimeAsync(14_998);
    expect(server.getStatus().state).toBe("connected");
    await vi.advanceTimersByTimeAsync(2);
    expect(await pending).toMatchObject({ code: "command_timeout" });
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
  });

  // 命令返回值超大时扩展回 page_too_large，这只是这一条命令的失败，不能断开整条连接
  it("扩展报 page_too_large：这一条命令以该码失败，连接保持，后续命令照常", async () => {
    const socket = await host();
    const first = server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }).catch(error => error);
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, error: { code: -32000, message: "page_too_large", data: { code: "page_too_large" } } });
    expect(await first).toMatchObject({ code: "page_too_large" });
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
    const second = server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ jsonrpc: "2.0", id: socket.messages[1].id, result: { ok: 1 } });
    await expect(second).resolves.toEqual({ ok: 1 });
  });

  it("扩展在 20 秒返回 command_timeout 的业务错误时，连接不断", async () => {
    const socket = await host();
    const pending = server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }).catch(error => error);
    await vi.advanceTimersByTimeAsync(20_000);
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, error: { code: -32000, message: "command_timeout", data: { code: "command_timeout" } } });
    expect(await pending).toMatchObject({ code: "command_timeout" });
    expect(server.getStatus().state).toBe("connected");
  });
});

describe("turn.end", () => {
  // turn.end 带上 title，扩展用它写 ✅ 标题；对话 ID 与标题以外的字段不发
  it("把对话 ID 与标题发给扩展，其余字段不发", async () => {
    const socket = await host();
    const pending = server.turnEnd({ ...conv, extra: "x" });
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages[0]).toMatchObject({ method: "turn.end", params: { conversationId: "session-1" } });
    // 先回包让请求收尾，再比参数：断言失败时不留下挂着的请求
    const params = socket.messages[0].params;
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result: {} });
    await expect(pending).resolves.toBeDefined();
    expect(params).toEqual({ conversationId: "session-1", title: conv.title });
  });

  it("对话 ID 不合法：invalid_params，不发出去", async () => {
    const socket = await host();
    for (const params of [{}, { conversationId: "" }, { conversationId: "a\nb" }, { conversationId: "x".repeat(201) }, null]) {
      await expect(server.turnEnd(params)).rejects.toMatchObject({ code: "invalid_params" });
    }
    expect(socket.messages).toHaveLength(0);
  });
});

describe("扩展通知的分发", () => {
  const notify = (socket: MemorySocket, method: string, params?: unknown) =>
    socket.receive({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });

  // FtAi 不再接受 tabs.opened
  it("debugger.event / debugger.detached 原样（规范化后）交给订阅者；格式完好的 tabs.opened 也不再交给订阅者；通知没有响应帧", async () => {
    const socket = await host(); const events: unknown[] = [];
    server.subscribeDebugger(event => events.push(event));
    notify(socket, "debugger.event", { tabId, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "x" } });
    notify(socket, "debugger.detached", { tabId, reason: "canceled_by_user" });
    notify(socket, "tabs.opened", { conversationId: "session-1", tabId: "external:instance-a:43", openerTabId: tabId, url: "https://popup.example/" });
    await vi.advanceTimersByTimeAsync(0);
    expect(events).toEqual([
      { kind: "event", tabId, method: "Page.javascriptDialogOpening", params: { type: "alert", message: "x" } },
      { kind: "detached", tabId, reason: "canceled_by_user" },
    ]);
    expect(socket.messages).toEqual([]);
    expect(server.getStatus().state).toBe("connected");
  });

  it("取消订阅后不再收到；多个订阅者互不影响，其中一个抛错不连累其他", async () => {
    const socket = await host(); const first = vi.fn(); const second = vi.fn(); const broken = vi.fn(() => { throw new Error("订阅者出错"); });
    const stop = server.subscribeDebugger(first); server.subscribeDebugger(broken); server.subscribeDebugger(second);
    notify(socket, "debugger.detached", { tabId, reason: "target_closed" }); await vi.advanceTimersByTimeAsync(0);
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(1);
    stop();
    notify(socket, "debugger.detached", { tabId, reason: "target_closed" }); await vi.advanceTimersByTimeAsync(0);
    expect(first).toHaveBeenCalledTimes(1); expect(second).toHaveBeenCalledTimes(2);
    expect(server.getStatus().state).toBe("connected");
  });

  it.each([
    ["debugger.event 没有参数", "debugger.event", undefined],
    ["debugger.event 参数不是对象", "debugger.event", "坏数据"],
    ["debugger.event 缺方法名", "debugger.event", { tabId }],
    ["debugger.event 方法名不是字符串", "debugger.event", { tabId, method: 3 }],
    ["debugger.event 标签页 ID 格式不对", "debugger.event", { tabId: "42", method: "Page.loadEventFired" }],
    ["debugger.event 标签页属于别的 Chrome 实例", "debugger.event", { tabId: "external:other:42", method: "Page.loadEventFired" }],
    ["debugger.detached 缺原因", "debugger.detached", { tabId }],
    ["debugger.detached 原因不是字符串", "debugger.detached", { tabId, reason: 1 }],
    ["debugger.detached 标签页属于别的实例", "debugger.detached", { tabId: "external:other:42", reason: "target_closed" }],
  ])("坏数据（%s）：丢弃，不交给订阅者，连接不受影响", async (_label, method, params) => {
    const socket = await host(); const listener = vi.fn();
    server.subscribeDebugger(listener);
    notify(socket, method, params); await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    expect(server.getStatus().state).toBe("connected");
    expect(socket.messages).toEqual([]);
  });

  // 协议 6 删掉了 tabs.opened：不再校验它的字段，整条通知都不认
  it("收到已删除的 tabs.opened（格式完好），静默丢弃：订阅者收不到、没有响应帧、连接仍是 connected", async () => {
    const socket = await host(); const listener = vi.fn();
    server.subscribeDebugger(listener);
    notify(socket, "tabs.opened", { conversationId: "session-1", tabId: "external:instance-a:43", openerTabId: tabId, url: "https://popup.example/" });
    await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
    expect(socket.messages).toEqual([]);
    expect(server.getStatus().state).toBe("connected");
  });

  it("被新连接顶掉的旧连接发来的通知不再分发", async () => {
    const stale = await host("instance-a");
    const listener = vi.fn(); server.subscribeDebugger(listener);
    await host("instance-a");
    notify(stale, "debugger.detached", { tabId, reason: "target_closed" }); await vi.advanceTimersByTimeAsync(0);
    expect(listener).not.toHaveBeenCalled();
  });
});
