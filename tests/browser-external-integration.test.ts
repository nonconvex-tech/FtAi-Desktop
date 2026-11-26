import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, type Socket } from "node:net";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { expectedBrowserExternalInvokeChannels } from "./helpers/browser-external-ipc-channels";

// 对话参数，所有以分组为边界的方法都带上它
const conv = { conversationId: "session-1", title: "季度复盘" };

const { handlers, send } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(), send: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (name: string, handler: any) => handlers.set(name, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { send, isDestroyed: () => false } }] },
}));

describe("假宿主 → UDS → 主进程 → IPC", () => {
  let directory: string;
  let server: ExternalBrowserServer;
  const sockets: Socket[] = [];
  const clients: { socket: Socket; messages: any[]; send: (message: unknown) => void }[] = [];

  beforeEach(async () => {
    handlers.clear(); send.mockClear();
    directory = await mkdtemp(join(tmpdir(), "ftai-browser-"));
    server = new ExternalBrowserServer({ socketPath: join(directory, "browser-host.sock"), appVersion: "0.11.10", requestTimeoutMs: 100 });
    await server.start();
    registerBrowserExternalIpc(server);
    vi.stubGlobal("window", { electronAPI: {
      invoke: (channel: string, params?: unknown) => handlers.get(channel)!({}, params),
    } });
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.destroy();
    clients.length = 0;
    await server?.stop();
    if (directory) await rm(directory, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });
  async function host(instanceId = "instance-a", protocolVersion: number = EXTERNAL_BROWSER_PROTOCOL_VERSION) {
    const socket = connect(join(directory, "browser-host.sock"));
    sockets.push(socket);
    const messages: any[] = [];
    createInterface({ input: socket }).on("line", (line) => messages.push(JSON.parse(line)));
    const client = { socket, messages, send: (message: unknown) => { socket.write(`${JSON.stringify(message)}\n`); } };
    clients.push(client);
    await once(socket, "connect");
    client.send({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: {
      protocolVersion, extensionId: channels.dev.extensionId, instanceId, extensionVersion: "0.1.0", browser: { name: "Chrome", version: "140" },
    } });
    await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
    return client;
  }
  function ipc(channel: string, params?: unknown) { return handlers.get(channel)!({}, params); }

  it("握手后分组查询与打开通过真实管道往返，IPC 通道完整且状态会推送", async () => {
    // 清单由契约推导，不再手抄；这里不传宿主管理器，所以没有 ensure_host
    expect([...handlers.keys()].sort()).toEqual(expectedBrowserExternalInvokeChannels({ hostManager: false }));
    expect(await browserExternalService.status()).toMatchObject({ ok: true, data: { state: "disconnected" } });
    const client = await host();
    expect(client.messages.shift()).toEqual({ jsonrpc: "2.0", id: "ext-1", result: { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, appVersion: "0.11.10" } });
    expect(send).toHaveBeenCalledWith("browser_external_status_changed", expect.objectContaining({ state: "connected" }));
    const pending = browserExternalService.groupList(conv);
    await vi.waitFor(() => expect(client.messages.length).toBe(1));
    const request = client.messages.shift();
    expect(request).toMatchObject({ jsonrpc: "2.0", id: expect.stringMatching(/^app-\d+$/), method: "group.list", params: conv });
    const tab = { id: "external:instance-a:42", title: "测试", url: "https://example.com/", handedOverOrigin: null };
    client.send({ jsonrpc: "2.0", id: request.id, result: { tabs: [tab] } });
    expect(await pending).toEqual({ ok: true, data: { tabs: [tab] } });
    const opening = browserExternalService.openTab({ ...conv, url: "https://example.com/" });
    await vi.waitFor(() => expect(client.messages.length).toBe(1));
    const open = client.messages.shift();
    expect(open).toMatchObject({ method: "tabs.open", params: { ...conv, url: "https://example.com/" } });
    client.send({ jsonrpc: "2.0", id: open.id, result: { tabId: tab.id, url: tab.url, title: tab.title } });
    expect(await opening).toEqual({ ok: true, data: { tabId: tab.id, url: tab.url, title: tab.title } });
    expect((await stat(join(directory, "browser-host.sock"))).mode & 0o777).toBe(0o600);
  });

  it.each([[EXTERNAL_BROWSER_PROTOCOL_VERSION + 1, "app"], [1, "extension"]])("版本 %s 不匹配时拒绝连接并保留升级方向 %s", async (version, upgrade) => {
    const client = await host("instance-a", version as number);
    expect(client.messages[0]).toMatchObject({ error: { code: -32000, data: { code: "protocol_version_mismatch", appProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionProtocolVersion: version } } });
    await vi.waitFor(() => expect(client.socket.destroyed).toBe(true));
    expect(await ipc("browser_external_status")).toMatchObject({ ok: true, data: { state: "version_mismatch", upgrade } });
  });

  it("同档最新成功握手替换旧连接，陈旧实例 ID 不能误关新实例同号标签", async () => {
    const first = await host();
    await host("instance-b");
    await vi.waitFor(() => expect(first.socket.destroyed).toBe(true));
    expect(await ipc("browser_external_close", { ...conv, tabId: "external:instance-a:42" })).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
    expect(await ipc("browser_external_status")).toMatchObject({ data: { state: "connected", browser: { instanceId: "instance-b" } } });
  });

  it("接管时旧宿主先收到 superseded 通知，再看到连接结束", async () => {
    const first = await host();
    const order: string[] = [];
    createInterface({ input: first.socket }).on("line", line => {
      const message = JSON.parse(line);
      if (message.method === "connection.superseded") {
        expect(message).toEqual({ jsonrpc: "2.0", method: "connection.superseded" });
        order.push("notification");
      }
    });
    first.socket.on("end", () => order.push("end"));
    first.socket.on("close", () => order.push("close"));
    await host("instance-b");
    await vi.waitFor(() => expect(order).toContain("close"));
    expect(order).toEqual(["notification", "end", "close"]);
    expect(server.getStatus()).toMatchObject({ state: "connected", browser: { instanceId: "instance-b" } });
  });

  it("断开立即结束在途请求，状态清空；无响应请求也有时限", async () => {
    const client = await host(); client.messages.length = 0;
    const pending = ipc("browser_external_group_list", conv);
    await vi.waitFor(() => expect(client.messages.length).toBe(1));
    client.socket.destroy();
    expect(await pending).toMatchObject({ ok: false, error: { code: "browser_disconnected" } });
    expect(await ipc("browser_external_status")).toMatchObject({ data: { state: "disconnected" } });
    await host("instance-b");
    // 无响应请求照样有时限，但报的是超时、连接保留
    expect(await ipc("browser_external_group_list", conv)).toMatchObject({ ok: false, error: { code: "command_timeout" } });
    expect(await ipc("browser_external_status")).toMatchObject({ data: { state: "connected" } });
  });

  it("扩展返回标签已关闭时 IPC 保留稳定错误码，非法参数不发给扩展", async () => {
    const client = await host(); client.messages.length = 0;
    expect(await ipc("browser_external_close", { ...conv, tabId: 42 })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    const pending = ipc("browser_external_close", { ...conv, tabId: "external:instance-a:42" });
    await vi.waitFor(() => expect(client.messages.length).toBe(1));
    client.send({ jsonrpc: "2.0", id: client.messages[0].id, error: { code: -32000, message: "tab_not_found", data: { code: "tab_not_found" } } });
    expect(await pending).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
  });
});
