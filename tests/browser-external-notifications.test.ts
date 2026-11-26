import { describe, expect, it, vi } from "vitest";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import { EXTERNAL_BROWSER_NOTIFICATIONS, EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import type { ChromeApi } from "../apps/browser-extension/src/chrome-api";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";

describe("RPC 通知与请求分流", () => {
  it("分发已知通知；未知、继承属性和失败通知不响应，带 ID 请求仍走方法表", async () => {
    const send = vi.fn(); const request = vi.fn(() => ({ ok: true })); const notify = vi.fn();
    const rpc = new ExternalBrowserRpc(send, "ext", { "group.list": request }, undefined, undefined, {
      "connection.superseded": notify,
      broken: () => { throw new Error("通知处理失败"); },
      asyncBroken: async () => { throw new Error("异步通知处理失败"); },
    });
    await rpc.receive({ jsonrpc: "2.0", method: "connection.superseded" });
    expect(notify).toHaveBeenCalledOnce();
    expect(notify).toHaveBeenCalledWith(undefined);
    for (const method of ["unknown", "toString", "group.list", "broken", "asyncBroken"]) {
      await expect(rpc.receive({ jsonrpc: "2.0", method })).resolves.toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled(); expect(request).not.toHaveBeenCalled();
    await rpc.receive({ jsonrpc: "2.0", id: "app-1", method: "group.list" });
    expect(send).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "app-1", result: { ok: true } });
    await rpc.receive({ jsonrpc: "2.0", id: "app-2", method: "connection.superseded" });
    expect(send).toHaveBeenLastCalledWith({ jsonrpc: "2.0", id: "app-2", error: { code: -32601, message: "method_not_found" } });
    expect(notify).toHaveBeenCalledOnce();
    rpc.close();
  });
  it("发送通知不带 ID、无参数时省略 params，也不留下请求超时计时器", () => {
    vi.useFakeTimers();
    try {
      const send = vi.fn(); const rpc = new ExternalBrowserRpc(send, "app", {});
      rpc.notify("connection.superseded");
      expect(send).toHaveBeenCalledExactlyOnceWith({ jsonrpc: "2.0", method: "connection.superseded" });
      rpc.notify("event", { value: 1 });
      expect(send).toHaveBeenLastCalledWith({ jsonrpc: "2.0", method: "event", params: { value: 1 } });
      expect(vi.getTimerCount()).toBe(0);
      rpc.close(); expect(() => rpc.notify("event")).toThrow("browser_disconnected");
    } finally { vi.useRealTimers(); }
  });
});

it("两侧通知注册表与协议声明完全相等，协议版本为 8", () => {
  const extension = new BrowserExtensionConnection({} as ChromeApi, "host", "Chrome/140");
  const app = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test", supported: false });
  expect(EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  // 协议 6 起删掉 tabs.opened，扩展只向 FtAi 发两个通知
  expect(EXTERNAL_BROWSER_NOTIFICATIONS).toEqual({ app: ["debugger.event", "debugger.detached"], extension: ["connection.superseded"] });
  expect(Object.keys(extension.notifications).sort()).toEqual([...EXTERNAL_BROWSER_NOTIFICATIONS.extension].sort());
  expect(Object.keys(app.notifications).sort()).toEqual([...EXTERNAL_BROWSER_NOTIFICATIONS.app].sort());
  expect(Object.values(extension.notifications).every(value => typeof value === "function")).toBe(true);
});
