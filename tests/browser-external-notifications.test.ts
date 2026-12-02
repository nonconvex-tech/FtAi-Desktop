import { describe, expect, it, vi } from "vitest";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";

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
