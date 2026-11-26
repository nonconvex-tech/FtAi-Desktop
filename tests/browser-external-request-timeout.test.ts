import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import {
  EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS, EXTERNAL_BROWSER_PROTOCOL_VERSION, EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS, EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS,
} from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { NONCE, call, firstText, idleBuiltin, run } from "./helpers/browser-tool-fixtures";

/**
 * FtAi 一侧：对扩展的请求超时不再当作断线。
 *
 * 复现：修复前任何一个请求等满兜底时限，都报 browser_disconnected 并断开整条连接，
 * 别的在途请求一起被拒绝；模型看到「Chrome 未连接」，实际上 Chrome 好好的。
 * 修复后：报超时（读取请求报 read_timeout，其余报 command_timeout），连接保留，其他在途请求不受牵连；
 * 断线只看连接关闭（扩展心跳失败时由扩展断开端口，见 browser-external-heartbeat）。
 */

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>() }));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] } }));

const conv = { conversationId: "session-1", title: "季度复盘" };
const tabId = "external:instance-a:42";
const readParams = { ...conv, tabId, expectedOrigin: "https://example.com" };
/** 扩展自己的命令时限之外，FtAi 侧还多留的那点余量之后的兜底。 */
const DEBUGGER_FALLBACK_MS = EXTERNAL_BROWSER_DEBUGGER_COMMAND_TIMEOUT_MS + 5_000;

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
const settled = (promise: Promise<unknown>) => {
  const box: { value?: unknown; done: boolean } = { done: false };
  promise.then((value) => { box.value = value; box.done = true; }, (error) => { box.value = error; box.done = true; });
  return box;
};

beforeEach(() => {
  vi.useFakeTimers(); handlers.clear();
  server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
  registerBrowserExternalIpc(server);
  vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload) } });
});
afterEach(async () => { await server.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("请求超时：报超时，连接保留", () => {
  it("调试命令等满兜底时限：command_timeout，连接仍是已连接，socket 不断", async () => {
    const socket = await host();
    const pending = settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    await vi.advanceTimersByTimeAsync(DEBUGGER_FALLBACK_MS + 1);
    expect(pending.done).toBe(true);
    expect(pending.value).toMatchObject({ code: "command_timeout" });
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
  });

  it("读取等满兜底时限：read_timeout，连接仍是已连接", async () => {
    const socket = await host();
    const pending = settled(server.readTab(readParams));
    await vi.advanceTimersByTimeAsync(EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS + 1);
    expect(pending.value).toMatchObject({ code: "read_timeout" });
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
  });

  it("查询（列分组）等满 10 秒：command_timeout，连接仍是已连接", async () => {
    const socket = await host();
    const pending = settled(server.groupList(conv));
    await vi.advanceTimersByTimeAsync(EXTERNAL_BROWSER_REQUEST_TIMEOUT_MS + 1);
    expect(pending.value).toMatchObject({ code: "command_timeout" });
    expect(server.getStatus().state).toBe("connected");
    expect(socket.destroyed).toBe(false);
  });

  it("超时之后的操作照常：下一条命令发得出去，回应也能收到", async () => {
    const socket = await host();
    settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    await vi.advanceTimersByTimeAsync(DEBUGGER_FALLBACK_MS + 1);
    const next = settled(server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" }));
    await vi.advanceTimersByTimeAsync(0);
    const message = socket.messages.at(-1);
    expect(message).toMatchObject({ method: "debugger.send", params: { method: "Page.getLayoutMetrics" } });
    socket.receive({ jsonrpc: "2.0", id: message.id, result: { ok: 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(next.value).toEqual({ ok: 1 });
  });

  it("超时的那条迟到的回应被丢掉，不串给后面的请求", async () => {
    const socket = await host();
    const late = settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    await vi.advanceTimersByTimeAsync(0);
    const timedOutId = socket.messages[0].id;
    await vi.advanceTimersByTimeAsync(DEBUGGER_FALLBACK_MS + 1);
    const next = settled(server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" }));
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ jsonrpc: "2.0", id: timedOutId, result: { stale: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(late.value).toMatchObject({ code: "command_timeout" });
    expect(next.done).toBe(false);
    socket.receive({ jsonrpc: "2.0", id: socket.messages.at(-1).id, result: { fresh: true } });
    await vi.advanceTimersByTimeAsync(0);
    expect(next.value).toEqual({ fresh: true });
  });
});

describe("其他在途请求不受牵连", () => {
  it("一条调试命令超时，另一条还在等的命令不被拒绝，回应到了照常拿到结果", async () => {
    const socket = await host();
    const slow = settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    await vi.advanceTimersByTimeAsync(10_000);
    const other = settled(server.debuggerSend({ ...conv, tabId: "external:instance-a:43", method: "Page.getLayoutMetrics" }));
    await vi.advanceTimersByTimeAsync(0);
    const otherId = socket.messages.at(-1).id;
    await vi.advanceTimersByTimeAsync(DEBUGGER_FALLBACK_MS - 10_000 + 1);
    expect(slow.value).toMatchObject({ code: "command_timeout" });
    expect(other.done).toBe(false);
    socket.receive({ jsonrpc: "2.0", id: otherId, result: { ok: 2 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(other.value).toEqual({ ok: 2 });
  });

  it("读取超时不牵连同时在途的查询", async () => {
    const socket = await host();
    const read = settled(server.readTab(readParams));
    await vi.advanceTimersByTimeAsync(EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS - 1_000);
    const listing = settled(server.groupList(conv));
    await vi.advanceTimersByTimeAsync(0);
    const listingId = socket.messages.at(-1).id;
    await vi.advanceTimersByTimeAsync(1_001);
    expect(read.value).toMatchObject({ code: "read_timeout" });
    socket.receive({ jsonrpc: "2.0", id: listingId, result: { tabs: [] } });
    await vi.advanceTimersByTimeAsync(0);
    expect(listing.value).toEqual({ tabs: [] });
  });
});

describe("真断开仍报未连接", () => {
  it("连接关闭：在途请求全部报 browser_disconnected，状态变成未连接（回归）", async () => {
    const socket = await host();
    const a = settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    const b = settled(server.readTab(readParams));
    await vi.advanceTimersByTimeAsync(0);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.value).toMatchObject({ code: "browser_disconnected" });
    expect(b.value).toMatchObject({ code: "browser_disconnected" });
    expect(server.getStatus().state).toBe("disconnected");
  });

  it("超时与真断开同时发生：先超时的报 command_timeout，断开时还在等的报 browser_disconnected", async () => {
    const socket = await host();
    const first = settled(server.debuggerSend({ ...conv, tabId, method: "Page.captureScreenshot" }));
    await vi.advanceTimersByTimeAsync(5_000);
    const second = settled(server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" }));
    await vi.advanceTimersByTimeAsync(DEBUGGER_FALLBACK_MS - 5_000 + 1);
    expect(first.value).toMatchObject({ code: "command_timeout" });
    expect(second.done).toBe(false);
    socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(second.value).toMatchObject({ code: "browser_disconnected" });
    expect(server.getStatus().state).toBe("disconnected");
  });
});

describe("从服务端一路到模型：不报「未连接」", () => {
  function chromeOverRealIpc() {
    return {
      locale: "zh-CN", nonce: () => NONCE, ...conv,
      requestApproval: vi.fn(async () => "accept" as const),
      // 进站核对向权限入口要（这里一律放行，本文件只关心超时）
      requestPermission: vi.fn(async () => ({ result: "allowed" })),
      // isControlCancelled、isTurnEnded 都是必选成员：不处于「已取消」、这一轮还没收尾
      isControlCancelled: () => false,
      isTurnEnded: () => false,
      browser: browserExternalService,
    };
  }

  it("读取超时：模型看到 browser_read_timeout（要求停下来问用户），之后连接仍在", async () => {
    const socket = await host();
    const chrome = chromeOverRealIpc();
    const response = settled(run(call("browser_read", { tabId }), { builtin: idleBuiltin(), chrome: chrome as never }));
    // 工具层先查连接状态、列分组：按顺序回应
    for (let step = 0; step < 20 && !socket.messages.some((message) => message.method === "tabs.read"); step += 1) {
      await vi.advanceTimersByTimeAsync(0);
      const listing = socket.messages.find((message) => message.method === "group.list" && !message.answered);
      if (listing) {
        listing.answered = true;
        socket.receive({ jsonrpc: "2.0", id: listing.id, result: { tabs: [{ id: tabId, title: "页", url: "https://example.com/a", handedOverOrigin: null }] } });
      }
    }
    expect(socket.messages.some((message) => message.method === "tabs.read")).toBe(true);
    await vi.advanceTimersByTimeAsync(EXTERNAL_BROWSER_READ_REQUEST_TIMEOUT_MS + 1);
    await vi.waitFor(() => expect(response.done).toBe(true));
    const payload = JSON.parse(firstText(response.value as never));
    expect(payload.code).toBe("browser_read_timeout");
    expect(payload.code).not.toBe("browser_chrome_disconnected");
    expect(String(payload.nextStep ?? "")).toMatch(/stop/i);
    expect(server.getStatus().state).toBe("connected");
  });
});
