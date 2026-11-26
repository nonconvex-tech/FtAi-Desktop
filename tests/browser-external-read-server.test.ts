import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>() }));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] } }));
// 读取参数带上对话；「列表」是以分组为边界的 group.list
const conv = { conversationId: "session-1", title: "季度复盘" };
const params = { ...conv, tabId: "external:instance-a:42", expectedOrigin: "https://example.com" };
const result = { tabId: params.tabId, url: "https://example.com/read", title: "标题", text: "正文", truncated: false };
// 保留真实 server/RPC/IPC/服务接线，只用内存流替代 OS socket，精确控制20/25秒边界。
class MemorySocket extends EventEmitter {
  destroyed = false; writableEnded = false; writableLength = 0;
  messages: any[] = [];
  write(line: string) { this.messages.push(JSON.parse(line)); }
  destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
  end(callback?: () => void) { this.writableEnded = true; callback?.(); }
  receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + '\n')); }
}
let server: ExternalBrowserServer;
async function host(instanceId = "instance-a") {
  const socket = new MemorySocket();
  (server as any).accept(socket);
  socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
    extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId, browser: { name: "Chrome", version: "140" } } });
  await vi.advanceTimersByTimeAsync(0);
  expect(server.getStatus().state).toBe("connected"); socket.messages.length = 0;
  return socket;
}
beforeEach(() => {
  vi.useFakeTimers(); handlers.clear();
  server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
  registerBrowserExternalIpc(server);
  vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload) } });
});
afterEach(async () => { await server.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("readTab 从服务经过 IPC 到扩展，参数和结果原样往返", async () => {
  const socket = await host(); const pending = browserExternalService.readTab(params).catch(error => error);
  await vi.advanceTimersByTimeAsync(0);
  expect(socket.messages[0]).toMatchObject({ method: "tabs.read", params });
  socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result });
  expect(await pending).toEqual({ ok: true, data: result });
});

it("20秒读页业务超时不触发10秒查询兜底，连接仍可列页", async () => {
  const socket = await host(); const pending = server.readTab(params).catch(error => error);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(server.getStatus().state).toBe("connected");
  expect(socket.messages[0]).toMatchObject({ method: "tabs.read" });
  socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, error: { code: -32000, data: { code: "read_timeout" } } });
  expect(await pending).toMatchObject({ code: "read_timeout" });
  expect(server.getStatus().state).toBe("connected");
  const listing = server.groupList(conv);
  socket.receive({ jsonrpc: "2.0", id: socket.messages.at(-1).id, result: { tabs: [] } });
  expect(await listing).toEqual({ tabs: [] });
});

// 超时不当作断线——读取到 25 秒报 read_timeout、查询到 10 秒报 command_timeout，连接都保留
it("扩展完全无响应：读取到25秒报读取超时，其它查询仍是10秒报命令超时，连接都不断", async () => {
  await host(); const read = server.readTab(params).catch(error => error);
  await vi.advanceTimersByTimeAsync(24_999); expect(server.getStatus().state).toBe("connected");
  await vi.advanceTimersByTimeAsync(1);
  expect(await read).toMatchObject({ code: "read_timeout" });
  expect(server.getStatus().state).toBe("connected");
  const query = server.groupList(conv).catch(error => error);
  await vi.advanceTimersByTimeAsync(9_999); expect(server.getStatus().state).toBe("connected");
  await vi.advanceTimersByTimeAsync(1); expect(await query).toMatchObject({ code: "command_timeout" });
  expect(server.getStatus().state).toBe("connected");
});

it("陈旧实例在主进程拒绝，不把同号请求送进新扩展", async () => {
  const socket = await host("instance-b");
  await expect(server.readTab(params)).rejects.toMatchObject({ code: "tab_not_found" });
  expect(socket.messages).toEqual([]);
});

it("读取期间发生接管，旧连接的正文不能通过主进程", async () => {
  const socket = await host(); const read = server.readTab(params).catch(error => error);
  await host("instance-b");
  if (socket.messages[0]?.id) socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result });
  expect(await read).toMatchObject({ code: "browser_disconnected" });
  expect(server.getStatus()).toMatchObject({ browser: { instanceId: "instance-b" } });
});
