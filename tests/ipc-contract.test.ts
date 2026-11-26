import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  collectChannels,
  defineEvent,
  defineEventFamily,
  defineInvoke,
  isAllowedEventChannel,
} from "@shared/ipc/contract";
import { IpcError, isResult, normalizeIpcError, unwrapResult } from "@shared/ipc/result";
import { IPC_CONTRACT_GROUPS } from "@shared/ipc";
import { call, callResult, sanitizeIpcPayload, subscribe } from "@/lib/ipc";

const handlers = vi.hoisted(() => new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>());
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, payload: unknown) => Promise<unknown>) => handlers.set(channel, handler) },
}));

const echo = defineInvoke<{ text: string }, string>("test_echo");
const ping = defineInvoke("test_ping");
const changed = defineEvent<{ id: string }>("test_changed");

describe("IPC 契约登记", () => {
  it("收集各域通道，事件族按前缀放行", () => {
    const family = defineEventFamily<string>("test:event:");
    const whitelist = collectChannels([{ echo, ping }, { changed, family }]);
    expect([...whitelist.invoke]).toEqual(["test_echo", "test_ping"]);
    expect(isAllowedEventChannel(whitelist, "test_changed")).toBe(true);
    expect(isAllowedEventChannel(whitelist, family.of("t1").channel)).toBe(true);
    expect(isAllowedEventChannel(whitelist, "test_other")).toBe(false);
  });

  it("同一通道重复登记直接失败", () => {
    expect(() => collectChannels([{ echo }, { again: defineInvoke("test_echo") }])).toThrow("test_echo");
  });

  it("全量契约表没有重复通道", () => {
    expect(() => collectChannels(IPC_CONTRACT_GROUPS)).not.toThrow();
  });
});

describe("normalizeIpcError", () => {
  it("IpcError 与结构化对象按原字段透传", () => {
    expect(normalizeIpcError(new IpcError("git_conflict", { params: { count: 2 } }))).toEqual({
      code: "git_conflict", message: "git_conflict", params: { count: 2 }, details: undefined,
    });
    expect(normalizeIpcError({ code: "custom", message: "m", params: { a: 1 } })).toEqual({
      code: "custom", message: "m", params: { a: 1 }, details: undefined,
    });
  });

  it("按 code:detail 前缀解析，前缀必须是纯标识符", () => {
    expect(normalizeIpcError(new Error("provider_name_duplicate:my-model"))).toMatchObject({ code: "provider_name_duplicate", message: "my-model" });
    expect(normalizeIpcError(new Error("git_checkout_blocked:[\"a.ts\"]")).details).toEqual(["a.ts"]);
    expect(normalizeIpcError(new Error("something went wrong: badly")).code).toBe("something went wrong: badly");
  });

  it("解析 JSON 消息并剥掉 Electron 的传输层包装", () => {
    const wrapped = new Error("Error invoking remote method 'x': Error: {\"code\":\"git_checkout_blocked\",\"params\":{\"count\":2}}");
    expect(normalizeIpcError(wrapped)).toMatchObject({ code: "git_checkout_blocked", params: { count: 2 } });
  });

  it("Error 实例上的 Node 错误码不直接采用，保持按消息解析的历史行为", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file or directory"), { code: "ENOENT" });
    expect(normalizeIpcError(enoent)).toMatchObject({ code: "ENOENT", message: "no such file or directory" });
  });

  it("unwrapResult 失败时抛 IpcError", () => {
    expect(unwrapResult({ ok: true, data: 1 })).toBe(1);
    expect(() => unwrapResult({ ok: false, error: { code: "invalid_key", message: "API key is invalid" } })).toThrow(IpcError);
    expect(isResult({ ok: true })).toBe(false);
  });
});

describe("主进程 handle / emit", () => {
  beforeEach(() => handlers.clear());

  it("成功返回数据包成信封；IpcError 不记日志，意外异常记录后规整", async () => {
    const { handle } = await import("../apps/electron/main/ipc/handle");
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    handle(echo, ({ text }) => {
      if (text === "expected") throw new IpcError("echo_rejected");
      if (text === "crash") throw new Error("boom");
      return text.toUpperCase();
    });
    const invoke = handlers.get("test_echo")!;
    expect(await invoke({}, { text: "hi" })).toEqual({ ok: true, data: "HI" });
    expect(await invoke({}, { text: "expected" })).toMatchObject({ ok: false, error: { code: "echo_rejected" } });
    expect(errorLog).not.toHaveBeenCalled();
    expect(await invoke({}, { text: "crash" })).toMatchObject({ ok: false, error: { code: "boom" } });
    expect(errorLog).toHaveBeenCalledWith("Error occurred in handler for 'test_echo':", expect.any(Error));
    errorLog.mockRestore();
  });

  it("emit 跳过已销毁的窗口", async () => {
    const { emit } = await import("../apps/electron/main/ipc/handle");
    const live = { isDestroyed: () => false, send: vi.fn() };
    const dead = { isDestroyed: () => true, send: vi.fn() };
    emit(live as never, changed, { id: "1" });
    emit(dead as never, changed, { id: "2" });
    emit(null, changed, { id: "3" });
    expect(live.send).toHaveBeenCalledWith("test_changed", { id: "1" });
    expect(dead.send).not.toHaveBeenCalled();
  });
});

describe("渲染进程 call / callResult / subscribe", () => {
  const bridge = { invoke: vi.fn(), on: vi.fn() };
  beforeEach(() => {
    bridge.invoke.mockReset();
    bridge.on.mockReset();
    vi.stubGlobal("window", { electronAPI: bridge });
  });
  afterEach(() => vi.unstubAllGlobals());

  it("按契约通道发送脱敏后的载荷并透传信封", async () => {
    bridge.invoke.mockResolvedValue({ ok: true, data: "HI" });
    expect(await call(echo, { text: "hi" })).toBe("HI");
    expect(bridge.invoke).toHaveBeenCalledWith("test_echo", { text: "hi" });
    await call(ping);
    expect(bridge.invoke).toHaveBeenLastCalledWith("test_ping", undefined);
  });

  it("失败信封：callResult 返回，call 抛 IpcError", async () => {
    bridge.invoke.mockResolvedValue({ ok: false, error: { code: "echo_rejected", params: { a: 1 } } });
    expect(await callResult(echo, { text: "x" })).toEqual({ ok: false, error: { code: "echo_rejected", params: { a: 1 } } });
    await expect(call(echo, { text: "x" })).rejects.toMatchObject({ code: "echo_rejected", params: { a: 1 } });
  });

  it("传输层失败与非信封响应都规整为错误码", async () => {
    bridge.invoke.mockRejectedValueOnce(new Error("ipc_channel_not_allowed:test_echo"));
    expect(await callResult(echo, { text: "x" })).toMatchObject({ ok: false, error: { code: "ipc_channel_not_allowed" } });
    bridge.invoke.mockResolvedValueOnce("raw");
    expect(await callResult(echo, { text: "x" })).toMatchObject({ ok: false, error: { code: "ipc_invalid_response" } });
  });

  it("非桌面环境返回 ipc_unavailable，订阅为空操作", async () => {
    vi.stubGlobal("window", {});
    expect(await callResult(ping)).toMatchObject({ ok: false, error: { code: "ipc_unavailable" } });
    expect(typeof subscribe(changed, () => undefined)).toBe("function");
  });

  it("订阅按契约通道转发载荷，处理器异常不外抛", () => {
    const unsubscribe = vi.fn();
    bridge.on.mockReturnValue(unsubscribe);
    const seen: string[] = [];
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(subscribe(changed, ({ id }) => { seen.push(id); throw new Error("handler"); })).toBe(unsubscribe);
    const listener = bridge.on.mock.calls[0][1] as (payload: unknown) => void;
    expect(bridge.on.mock.calls[0][0]).toBe("test_changed");
    expect(() => listener({ id: "a" })).not.toThrow();
    expect(seen).toEqual(["a"]);
    errorLog.mockRestore();
  });

  it("sanitizeIpcPayload 克隆结构化载荷并清理不可传输字段", () => {
    const sanitized = sanitizeIpcPayload({ list: [1, 2], action: () => {} });
    expect(sanitized).toEqual({ list: [1, 2] });
    expect(sanitizeIpcPayload(undefined)).toBeUndefined();
  });
});
