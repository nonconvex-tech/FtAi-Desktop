import { afterEach, expect, it, vi } from "vitest";
import { connect, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";

const { handlers, send } = vi.hoisted(() => ({ handlers: new Map<string, any>(), send: vi.fn() }));
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, fn: any) => handlers.set(key, fn) }, BrowserWindow: {
  getAllWindows: () => [{ webContents: { isDestroyed: () => false, send } }],
} }));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: async () => false }));

let directory: string; let server: ExternalBrowserServer; const sockets: Socket[] = [];
afterEach(async () => {
  sockets.splice(0).forEach(socket => socket.destroy()); await server?.stop();
  if (directory) await rm(directory, { recursive: true, force: true });
  handlers.clear(); vi.clearAllMocks(); vi.unstubAllGlobals();
});
async function start(channel: "dev" | "production") {
  directory = await mkdtemp(join(tmpdir(), "browser-channel-isolation-"));
  server = new ExternalBrowserServer({ socketPath: join(directory, "b.sock"), appVersion: "test", channel });
  await server.start(); registerBrowserExternalIpc(server);
  vi.stubGlobal("window", { electronAPI: { invoke: (key: string, params: unknown) => handlers.get(key)({}, params) } });
}
async function handshake(extensionId: string | undefined, instanceId: string, protocolVersion: number = EXTERNAL_BROWSER_PROTOCOL_VERSION) {
  const socket = connect(join(directory, "b.sock")); sockets.push(socket);
  const lines = createInterface({ input: socket }); const messages: any[] = [];
  lines.on("line", line => messages.push(JSON.parse(line)));
  await once(socket, "connect");
  socket.write(JSON.stringify({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: {
    protocolVersion, extensionVersion: "0.1.0", browser: { name: "Chrome", version: "140" }, extensionId, instanceId,
  } }) + "\n");
  await vi.waitFor(() => expect(messages.length).toBeGreaterThan(0));
  return { socket, messages };
}

it.each(["dev", "production"] as const)("%s 的异档/未知 ID 拒绝不改变未连接状态，也不覆盖已连接实例", async channel => {
  await start(channel);
  const other = channel === "dev" ? "production" : "dev";
  const initial = await browserExternalService.status();
  for (const extensionId of [channels[other].extensionId, "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"]) {
    const rejected = await handshake(extensionId, "rejected");
    expect(rejected.messages[0]).toMatchObject({ error: { data: { code: "extension_channel_mismatch" } } });
    await vi.waitFor(() => expect(rejected.socket.destroyed).toBe(true));
    expect(await browserExternalService.status()).toEqual(initial);
    expect(send).not.toHaveBeenCalled();
  }
  const accepted = await handshake(channels[channel].extensionId, "accepted");
  const connected = await browserExternalService.status();
  expect(connected).toMatchObject({ ok: true, data: { state: "connected", extensionInstalled: true, browser: { instanceId: "accepted" } } });
  send.mockClear();
  const rejected = await handshake(channels[other].extensionId, "other-channel");
  expect(rejected.messages[0]).toMatchObject({ error: { data: { code: "extension_channel_mismatch" } } });
  await vi.waitFor(() => expect(rejected.socket.destroyed).toBe(true));
  expect(await browserExternalService.status()).toEqual(connected);
  expect(accepted.socket.destroyed).toBe(false); expect(send).not.toHaveBeenCalled();
  expect(accepted.messages).toHaveLength(1);
  // 真正往返一次列表，防止只保留表面 connected 却损坏原连接。
  const pending = browserExternalService.groupList({ conversationId: "session-1", title: "季度复盘" });
  await vi.waitFor(() => expect(accepted.messages).toHaveLength(2));
  accepted.socket.write(JSON.stringify({ jsonrpc: "2.0", id: accepted.messages[1].id, result: { tabs: [] } }) + "\n");
  expect(await pending).toEqual({ ok: true, data: { tabs: [] } });
});

it("旧协议无 ID 时设置页收到升级扩展状态；之后异档拒绝不覆盖升级提示", async () => {
  await start("dev");
  const old = await handshake(undefined, "old-instance", 1);
  // 当前协议是 8
  expect(old.messages[0]).toMatchObject({ error: { data: { code: "protocol_version_mismatch", appProtocolVersion: 8 } } });
  const upgrade = await browserExternalService.status();
  expect(upgrade).toMatchObject({ ok: true, data: { state: "version_mismatch", upgrade: "extension", extensionProtocolVersion: 1 } });
  send.mockClear();
  await handshake(channels.production.extensionId, "other-instance");
  expect(await browserExternalService.status()).toEqual(upgrade); expect(send).not.toHaveBeenCalled();
});
