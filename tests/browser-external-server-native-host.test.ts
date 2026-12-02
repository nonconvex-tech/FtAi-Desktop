import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";

/**
 * 真实的外部浏览器服务端维护宿主状态。
 * 安装器经 setNativeHost 写入，服务端随查询与 statusChanged 推送带上 nativeHost；
 * 扩展连上、断开这些连接状态变化不能把宿主状态冲掉，否则设置页会退回「正在准备」并一直停在那里。
 * 启动测试与 IPC 契约测试用的都是服务端替身，这里用真实服务端补上这一段。
 */
let directory: string | undefined;
let server: ExternalBrowserServer | undefined;

afterEach(async () => {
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

  it("查询拿到的是副本：改动返回值不影响服务端里的宿主状态", async () => {
    const { server } = await createServer();
    server.setNativeHost({ state: "ready" });

    const snapshot = server.getStatus();
    (snapshot.nativeHost as { state: string }).state = "installing";

    expect(server.getStatus().nativeHost).toEqual({ state: "ready" });
  });
});
