import { Context } from "cordis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rust 宿主上插件的 remote 命名空间（services/rust/plugin-remote.rust.ts）：用真的 Cordis 上下文，宿主连接换成桩，核对随推送
 * 挂上与撤销、请求/应答的结果信封、流式的逐条与取消。
 */
const host = vi.hoisted(() => ({
  push: undefined as ((namespaces: unknown) => void) | undefined,
  request: vi.fn<(method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}));

vi.mock("../packages/client/app/src/client/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
  rustWatch: (_method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.push = onItem;
    return () => {};
  },
}));

const { RustHostError } = await import("../packages/client/app/src/client/services/rust/rust-client");
const { provideRustPluginRemotes } = await import("../packages/client/app/src/client/services/rust/plugin-remote.rust");

interface Namespace {
  reverse(text: string, signal?: AbortSignal): Promise<unknown>;
  count(to: number): AsyncIterable<unknown> & { dispose(): void };
}

const NAMESPACE = {
  namespace: "demo",
  methods: [{ name: "reverse", stream: false }, { name: "count", stream: true }],
};

let root: Context;
let fibers: { dispose(): unknown }[] = [];

beforeEach(() => {
  root = new Context();
  host.request.mockReset();
  host.stream.mockReset();
});

// 命名空间清单全页一份订阅：每个用例撤销自己的跟随者，下一个用例重新订阅
afterEach(async () => {
  for (const fiber of fibers) await fiber.dispose();
  fibers = [];
});

/** 在一个客户端插件的上下文上跟随，用例结束时撤销。 */
async function provide(): Promise<{ dispose(): unknown }> {
  const fiber = root.plugin({ name: "client", apply: (ctx: Context) => { provideRustPluginRemotes(ctx); } });
  await fiber;
  fibers.push(fiber);
  return fiber;
}

async function mounted(name: string): Promise<Namespace> {
  await vi.waitFor(() => { expect(root.get(`remote.${name}`)).toBeDefined(); });
  return root.get(`remote.${name}`) as unknown as Namespace;
}

describe("Rust 宿主插件 remote 的过渡挂载", () => {
  it("随推送挂上与撤销，调用答复结果信封，宿主协议的失败折成失败", async () => {
    await provide();
    host.push!([NAMESPACE]);
    const demo = await mounted("demo");

    host.request.mockResolvedValueOnce({ ok: true, value: "cba" });
    expect(await demo.reverse("abc")).toEqual({ ok: true, value: "cba" });
    expect(host.request).toHaveBeenCalledWith("pluginRemote.call", { namespace: "demo", method: "reverse", args: ["abc"] }, undefined);

    // 调用方另给的取消信号不发给宿主，用来取消这次调用
    const controller = new AbortController();
    host.request.mockResolvedValueOnce({ ok: true, value: "x" });
    await demo.reverse("x", controller.signal);
    expect(host.request.mock.calls.at(-1)).toEqual(["pluginRemote.call", { namespace: "demo", method: "reverse", args: ["x"] }, controller.signal]);
    // 可选的信号原样传下来是 undefined：同样不当作参数
    host.request.mockResolvedValueOnce({ ok: true, value: "x" });
    await demo.reverse("x", undefined);
    expect(host.request.mock.calls.at(-1)).toEqual(["pluginRemote.call", { namespace: "demo", method: "reverse", args: ["x"] }, undefined]);
    host.request.mockRejectedValueOnce(new DOMException("aborted", "AbortError"));
    controller.abort();
    await expect(demo.reverse("x", controller.signal)).rejects.toThrow("aborted");

    host.request.mockRejectedValueOnce(new RustHostError("disconnected", "rust host connection closed"));
    expect(await demo.reverse("x")).toEqual({ ok: false, error: { code: "disconnected", message: "rust host connection closed", details: {} } });
    // 宿主答的失败没带 details 时补上空对象
    host.request.mockResolvedValueOnce({ ok: false, error: { code: "demo/refused", message: "no" } });
    expect(await demo.reverse("x")).toEqual({ ok: false, error: { code: "demo/refused", message: "no", details: {} } });

    host.push!([]);
    await vi.waitFor(() => { expect(root.get("remote.demo")).toBeUndefined(); });
  });

  it("流式方法逐条给值，失败的一条抛错，提前跳出即取消", async () => {
    await provide();
    host.push!([NAMESPACE]);
    const demo = await mounted("demo");

    host.stream.mockImplementationOnce(async (_method, _params, onItem) => {
      onItem({ ok: true, value: 1 });
      onItem({ ok: true, value: 2 });
    });
    const values: unknown[] = [];
    for await (const value of demo.count(2)) values.push(value);
    expect(values).toEqual([1, 2]);
    expect(host.stream.mock.calls[0]![1]).toEqual({ namespace: "demo", method: "count", args: [2] });

    host.stream.mockImplementationOnce(async (_method, _params, onItem) => {
      onItem({ ok: false, error: { code: "demo/refused", message: "no", details: { reason: "test" } } });
    });
    const failing = demo.count(1)[Symbol.asyncIterator]();
    await expect(failing.next()).rejects.toMatchObject({ code: "demo/refused", details: { reason: "test" } });

    let signal: AbortSignal | undefined;
    host.stream.mockImplementationOnce((_method, _params, onItem, given) => {
      signal = given;
      onItem({ ok: true, value: 1 });
      return new Promise((_resolve, reject) => { given!.addEventListener("abort", () => { reject(new DOMException("aborted", "AbortError")); }); });
    });
    for await (const value of demo.count(10)) {
      expect(value).toBe(1);
      break;
    }
    expect(signal?.aborted).toBe(true);
  });

  it("核心插件的命名空间随第一份清单挂上：位置参数按表折成按名字的参数，值与失败包成结果信封", async () => {
    await provide();
    expect(root.get("remote.ftaiAnnouncement")).toBeUndefined();
    host.push!([]);
    const announcement = await mounted("ftaiAnnouncement") as unknown as {
      active(signal?: AbortSignal): Promise<unknown>;
      receipt(id: string, action: string): Promise<unknown>;
    };
    host.request.mockResolvedValueOnce([{ id: "a" }]);
    expect(await announcement.active(new AbortController().signal)).toEqual({ ok: true, value: [{ id: "a" }] });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiAnnouncement.active", null]);
    host.request.mockResolvedValueOnce(null);
    expect(await announcement.receipt("a", "dismissed")).toEqual({ ok: true, value: null });
    expect(host.request.mock.calls.at(-1)).toEqual(["ftaiAnnouncement.receipt", { id: "a", action: "dismissed" }, undefined]);
    host.request.mockRejectedValueOnce(new RustHostError("ftai-announcement/unavailable", "down", { status: 502 }));
    expect(await announcement.receipt("a", "shown")).toEqual({
      ok: false,
      error: { code: "ftai-announcement/unavailable", message: "down", details: { status: 502 } },
    });
  });
});
