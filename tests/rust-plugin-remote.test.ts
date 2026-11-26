import { Context } from "cordis";
import type { ClientRemote } from "@ftai/plugin-sdk/remote";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Rust 宿主上插件的 remote 命名空间（services/rust/plugin-remote.rust.ts）：用真的 Cordis 上下文，宿主连接换成桩，核对随推送
 * 挂上与撤销、请求/应答的结果信封、流式的逐条与取消、让给 0.12 宿主上的同名命名空间，以及服务层直接取命名空间；
 * 还有 `remote` 根：页面上没有时由桥提供，插件按 `ctx.remote.<命名空间>` 调用，`$stream` 断开后重开。
 */
const host = vi.hoisted(() => ({
  push: undefined as ((namespaces: unknown) => void) | undefined,
  stopped: false,
  request: vi.fn<(method: string, params: unknown, signal?: AbortSignal) => Promise<unknown>>(),
  stream: vi.fn<(method: string, params: unknown, onItem: (item: unknown) => void, signal?: AbortSignal) => Promise<void>>(),
}));

vi.mock("../packages/client/app/src/client/services/rust/rust-client", async (original) => ({
  ...(await original<object>()),
  rustRequest: host.request,
  rustStream: host.stream,
  rustWatch: (_method: string, _params: unknown, onItem: (item: unknown) => void) => {
    host.push = onItem;
    host.stopped = false;
    return () => { host.stopped = true; };
  },
}));

const { RustHostError } = await import("../packages/client/app/src/client/services/rust/rust-client");
const { provideRustPluginRemotes, rustPluginRemote } = await import("../packages/client/app/src/client/services/rust/plugin-remote.rust");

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

/** 依次给出 `values`，再抛出 `error`（有的话）；不给 `values` 时一直等到 `signal` 中止。 */
async function* items<T>(values: T[] | undefined, signal: AbortSignal, error?: Error): AsyncGenerator<T> {
  if (values === undefined) {
    await new Promise((resolve) => { signal.addEventListener("abort", resolve, { once: true }); });
    return;
  }
  yield* values;
  if (error !== undefined) throw error;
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

  it("方法表变了重新挂；0.12 宿主上已有的同名命名空间让给它；上下文撤销时停止跟随", async () => {
    root.provide("remote.taken", { fromPage: true });
    const child = await provide();
    host.push!([NAMESPACE, { namespace: "taken", methods: [{ name: "x", stream: false }] }]);
    await mounted("demo");
    expect(root.get("remote.taken")).toEqual({ fromPage: true });

    host.push!([{ namespace: "demo", methods: [{ name: "upper", stream: false }] }]);
    await vi.waitFor(() => { expect("upper" in (root.get("remote.demo") as object)).toBe(true); });
    expect("reverse" in (root.get("remote.demo") as object)).toBe(false);

    await child.dispose();
    expect(host.stopped).toBe(true);
    await vi.waitFor(() => { expect(root.get("remote.demo")).toBeUndefined(); });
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

  it("电脑操控：设置页按对象传参，桥不把它再包一层", async () => {
    await provide();
    host.push!([]);
    const computerUse = await mounted("ftaiComputerUse") as unknown as {
      listAppPermissions(): Promise<unknown>;
      revokeAppPermission(params: { bundleId: string }): Promise<unknown>;
      requestPermission(params: { kind: string }): Promise<unknown>;
    };
    host.request.mockResolvedValue(null);

    expect(await computerUse.listAppPermissions()).toEqual({ ok: true, value: null });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiComputerUse.listAppPermissions", null]);

    // 界面一半（runtime.ts）按对象调用；宿主参数就是同一个对象，不能再套一层 `{ bundleId: { bundleId } }`。
    await computerUse.revokeAppPermission({ bundleId: "com.apple.Safari" });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiComputerUse.revokeAppPermission", { bundleId: "com.apple.Safari" }]);

    await computerUse.requestPermission({ kind: "accessibility" });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiComputerUse.requestPermission", { kind: "accessibility" }]);
  });

  it("电脑操控：对话里的本对话授权，流与撤销同样按对象传参", async () => {
    await provide();
    host.push!([]);
    const computerUse = await mounted("ftaiComputerUse") as unknown as {
      watchSessionGrants?(params: { sessionId: string }): AsyncIterable<unknown> & { dispose(): void };
      revokeSessionGrant?(params: { sessionId: string; bundleId: string }): Promise<unknown>;
    };
    expect(typeof computerUse.watchSessionGrants, "桥要登记 watchSessionGrants（流）").toBe("function");
    expect(typeof computerUse.revokeSessionGrant, "桥要登记 revokeSessionGrant").toBe("function");

    host.stream.mockImplementationOnce(async (_method, _params, onItem) => { onItem([{ bundleId: "com.apple.calculator", name: "计算器" }]); });
    const lists: unknown[] = [];
    for await (const list of computerUse.watchSessionGrants!({ sessionId: "s1" })) lists.push(list);
    expect(lists).toEqual([[{ bundleId: "com.apple.calculator", name: "计算器" }]]);
    expect(host.stream.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiComputerUse.watchSessionGrants", { sessionId: "s1" }]);

    host.request.mockResolvedValueOnce(null);
    expect(await computerUse.revokeSessionGrant!({ sessionId: "s1", bundleId: "com.apple.calculator" })).toEqual({ ok: true, value: null });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiComputerUse.revokeSessionGrant", { sessionId: "s1", bundleId: "com.apple.calculator" }]);
  });

  it("终端：挂成 ftaiTerminal（0.12 占着 terminal），按会话 id 归属，create 的请求展开进参数，follow 是流", async () => {
    // 0.12 的固定命名空间里有 terminal，不论它的终端停没停用
    root.provide("remote.terminal", { fromPage: true });
    await provide();
    host.push!([]);
    expect(root.get("remote.terminal")).toEqual({ fromPage: true });
    const terminal = await mounted("ftaiTerminal") as unknown as {
      create(sessionId: string, request: object, signal?: AbortSignal): Promise<unknown>;
      follow(sessionId: string, id: string, attachmentId: string, signal?: AbortSignal): AsyncIterable<unknown> & { dispose(): void };
      resize(sessionId: string, id: string, attachmentId: string, cols: number, rows: number): Promise<unknown>;
    };
    host.request.mockResolvedValueOnce({ id: "t1" });
    expect(await terminal.create("s1", { id: "t1", cols: 80, rows: 24 }, new AbortController().signal)).toEqual({ ok: true, value: { id: "t1" } });
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["terminal.create", { sessionId: "s1", id: "t1", cols: 80, rows: 24 }]);
    host.request.mockResolvedValueOnce(null);
    await terminal.resize("s1", "t1", "a1", 100, 30);
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["terminal.resize", { sessionId: "s1", id: "t1", attachmentId: "a1", cols: 100, rows: 30 }]);

    host.stream.mockImplementationOnce(async (_method, _params, onItem) => {
      onItem({ type: "snapshot", sequence: 0 });
    });
    const frames: unknown[] = [];
    for await (const frame of terminal.follow("s1", "t1", "a1")) frames.push(frame);
    expect(frames).toEqual([{ type: "snapshot", sequence: 0 }]);
    expect(host.stream.mock.calls.at(-1)?.slice(0, 2)).toEqual(["terminal.follow", { sessionId: "s1", id: "t1", attachmentId: "a1" }]);
    host.stream.mockRejectedValueOnce(new RustHostError("disconnected", "rust host connection closed"));
    await expect(terminal.follow("s1", "t1", "a1")[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: "disconnected" });
  });

  it("远程控制：watch 是流，配对与移除设备按名字传参数，小程序码不带参数", async () => {
    await provide();
    host.push!([]);
    const remoteControl = await mounted("ftaiRemoteControl") as unknown as {
      watch(signal?: AbortSignal): AsyncIterable<unknown> & { dispose(): void };
      respondPairing(requestId: string, code: string | null): Promise<unknown>;
      revokeDevice(deviceId: string): Promise<unknown>;
      entryCode(): Promise<unknown>;
    };
    host.stream.mockImplementationOnce(async (_method, _params, onItem) => {
      onItem({ enabled: true });
    });
    const states: unknown[] = [];
    for await (const state of remoteControl.watch()) states.push(state);
    expect(states).toEqual([{ enabled: true }]);
    expect(host.stream.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiRemoteControl.watch", null]);
    host.request.mockResolvedValue(null);
    await remoteControl.respondPairing("r1", "123456");
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiRemoteControl.respondPairing", { requestId: "r1", code: "123456" }]);
    // 拒绝时 code 为 null，照样带上这个参数
    await remoteControl.respondPairing("r1", null);
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiRemoteControl.respondPairing", { requestId: "r1", code: null }]);
    await remoteControl.revokeDevice("d1");
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiRemoteControl.revokeDevice", { deviceId: "d1" }]);
    await remoteControl.entryCode();
    expect(host.request.mock.calls.at(-1)?.slice(0, 2)).toEqual(["ftaiRemoteControl.entryCode", null]);
  });

  it("页面上还没有 remote 时提供根：插件按 ctx.remote.<命名空间> 调用，撤销时一起撤；已有的（0.12 的内核行）让给它", async () => {
    const bridge = await provide();
    host.push!([NAMESPACE]);
    await mounted("demo");
    host.request.mockResolvedValueOnce({ ok: true, value: "cba" });
    // 插件前端的写法：顶层 inject 写 remote，用到命名空间的放在 ctx.inject 里
    const reply = new Promise<unknown>((resolve) => {
      fibers.push(root.plugin({
        name: "consumer",
        inject: ["remote"],
        apply: (ctx: Context) => {
          ctx.inject(["remote.demo"], (inner: Context) => {
            void (inner as unknown as { remote: { demo: Namespace } }).remote.demo.reverse("abc").then(resolve);
          });
        },
      }));
    });
    expect(await reply).toEqual({ ok: true, value: "cba" });
    await bridge.dispose();
    await vi.waitFor(() => { expect(root.get("remote")).toBeUndefined(); });

    root.provide("remote", { fromPage: true });
    await provide();
    host.push!([NAMESPACE]);
    await mounted("demo");
    expect(root.get("remote")).toEqual({ fromPage: true });
  });

  it("$stream：断开后按退避重开、从头给，正常结束抛出 ended() 给的错误", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      await provide();
      const remote = root.get("remote") as unknown as ClientRemote;
      const opened: AbortSignal[] = [];
      const stream = remote.$stream<number>({
        name: "demo",
        // 第一次给两条后断开，第二次给一条后自己结束
        open: (signal) => {
          opened.push(signal);
          return opened.length === 1 ? items([1, 2], signal, new RustHostError("disconnected", "closed")) : items([3], signal);
        },
        ended: (accepted) => new Error(`ended, accepted=${String(accepted)}`),
      });
      const values: number[] = [];
      const reading = (async () => {
        for await (const item of stream) {
          values.push(item.value);
          item.accept();
        }
      })();
      const settled = reading.catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(500);
      expect(await settled).toMatchObject({ message: "ended, accepted=true" });
      expect(values).toEqual([1, 2, 3]);
      expect(opened.map((signal) => signal.aborted)).toEqual([true, true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("$stream：连接断开以外的失败原样抛出、不再重开；dispose 停下等着的流", async () => {
    await provide();
    const remote = root.get("remote") as unknown as ClientRemote;
    let opens = 0;
    const failing = remote.$stream<number>({
      name: "failing",
      open: (signal) => {
        opens += 1;
        return items([1], signal, new RustHostError("unavailable", "plugin stopped"));
      },
      ended: () => new Error("ended"),
    });
    const seen: number[] = [];
    await expect((async () => { for await (const item of failing) seen.push(item.value); })()).rejects.toMatchObject({ code: "unavailable" });
    expect(seen).toEqual([1]);
    expect(opens).toBe(1);

    let signal: AbortSignal | undefined;
    const waiting = remote.$stream<number>({
      name: "waiting",
      open: (given) => {
        signal = given;
        return items(undefined, given);
      },
      ended: () => new Error("ended"),
    });
    const reading = (async () => { for await (const item of waiting) seen.push(item.value); })();
    await vi.waitFor(() => { expect(signal).toBeDefined(); });
    await waiting.dispose();
    await reading;
    expect(signal?.aborted).toBe(true);
    expect(() => waiting[Symbol.asyncIterator]()).toThrow("already has a consumer");
  });

  it("服务层直接取命名空间：等它出现，调用不经插件上下文", async () => {
    await provide();
    const pending = rustPluginRemote<Namespace>("demo");
    host.push!([NAMESPACE]);
    const demo = await pending;
    host.request.mockResolvedValueOnce({ ok: true, value: "cba" });
    expect(await demo.reverse("abc")).toEqual({ ok: true, value: "cba" });
    expect(host.request).toHaveBeenCalledWith("pluginRemote.call", { namespace: "demo", method: "reverse", args: ["abc"] }, undefined);
    // 已经在清单里的立即给出
    expect(Object.keys(await rustPluginRemote<object>("demo"))).toEqual(["reverse", "count"]);
    expect(Object.keys(await rustPluginRemote<object>("ftaiAnnouncement"))).toEqual(["active", "receipt"]);
  });
});
