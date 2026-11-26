import { afterEach, describe, expect, it } from "vitest";
import { connect, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import channels from "../apps/browser-extension/channels.json";

/**
 * 真实的外部浏览器服务端维护宿主状态。
 * 安装器经 setNativeHost 写入，服务端随查询与 statusChanged 推送带上 nativeHost；
 * 扩展连上、断开这些连接状态变化不能把宿主状态冲掉，否则设置页会退回「正在准备」并一直停在那里。
 * 启动测试与 IPC 契约测试用的都是服务端替身，这里用真实服务端补上这一段。
 */
let directory: string | undefined;
let server: ExternalBrowserServer | undefined;
const sockets: Socket[] = [];

afterEach(async () => {
  sockets.splice(0).forEach(socket => socket.destroy());
  await server?.stop(); server = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

async function createServer() {
  directory = await mkdtemp(join(tmpdir(), "browser-native-host-"));
  const created = new ExternalBrowserServer({ socketPath: join(directory, "b.sock"), appVersion: "test", channel: "dev" });
  server = created;
  const pushed: ExternalBrowserStatus[] = [];
  created.subscribe(status => pushed.push(status));
  return { server: created, pushed, socketPath: join(directory, "b.sock") };
}

/** 以开发档扩展的身份完成一次握手，等服务端进入 connected。 */
async function handshake(socketPath: string, target: ExternalBrowserServer): Promise<Socket> {
  const socket = connect(socketPath); sockets.push(socket);
  await once(socket, "connect");
  socket.write(JSON.stringify({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: {
    protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionVersion: "0.1.0", browser: { name: "Chrome", version: "140" },
    extensionId: channels.dev.extensionId, instanceId: "instance-a",
  } }) + "\n");
  await waitFor(() => target.getStatus().state === "connected");
  return socket;
}

async function waitFor(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error("等待超时");
}

describe("服务端的宿主状态", () => {
  it("安装器还没写入时，状态里不带 nativeHost（界面按「正在准备」显示）", async () => {
    const { server } = await createServer();
    expect(server.getStatus()).not.toHaveProperty("nativeHost");
  });

  it("setNativeHost：查询拿到最新的宿主状态，订阅者按顺序收到推送", async () => {
    const { server, pushed } = await createServer();

    server.setNativeHost({ state: "installing" });
    server.setNativeHost({ state: "failed", code: "host_install_failed" });

    expect(server.getStatus().nativeHost).toEqual({ state: "failed", code: "host_install_failed" });
    expect(pushed.map(status => status.nativeHost)).toEqual([
      { state: "installing" },
      { state: "failed", code: "host_install_failed" },
    ]);
    // 推送的仍是完整状态：连接状态与档位都在
    expect(pushed.at(-1)).toMatchObject({ state: "disconnected", channel: "dev" });
  });

  it("扩展连上、再断开：宿主状态都保留，不被连接状态的变化冲掉", async () => {
    const { server, pushed, socketPath } = await createServer();
    await server.start();
    server.setNativeHost({ state: "ready" });

    const socket = await handshake(socketPath, server);
    expect(server.getStatus()).toMatchObject({ state: "connected", nativeHost: { state: "ready" } });
    expect(pushed.at(-1)).toMatchObject({ state: "connected", nativeHost: { state: "ready" } });

    socket.destroy();
    await waitFor(() => server.getStatus().state === "disconnected");
    expect(server.getStatus()).toMatchObject({ state: "disconnected", nativeHost: { state: "ready" } });
    expect(pushed.at(-1)).toMatchObject({ state: "disconnected", nativeHost: { state: "ready" } });
  });

  it("查询拿到的是副本：改动返回值不影响服务端里的宿主状态", async () => {
    const { server } = await createServer();
    server.setNativeHost({ state: "ready" });

    const snapshot = server.getStatus();
    (snapshot.nativeHost as { state: string }).state = "installing";

    expect(server.getStatus().nativeHost).toEqual({ state: "ready" });
  });
});
