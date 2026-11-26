import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import { ExternalBrowserError, EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import type { ChromeApi, NativePort } from "../apps/browser-extension/src/chrome-api";
import { readFileSync } from "node:fs";
import ts from "typescript";

const alarmName = "ftai-browser-reconnect:host";
function fixture(session: Record<string, unknown> = {}, alarms = new Map<string, { name: string; periodInMinutes: number }>()) {
  let mode: "ok" | "offline" | "app" | "extension" | "pending" = "ok";
  const attempts: { app: ExternalBrowserRpc; port: NativePort; emit: (message: unknown) => void; drop: () => void; handshake?: any }[] = [];
  const chrome: ChromeApi = {
    runtime: {
      id: channels.dev.extensionId,
      getManifest: () => ({ version: "0.1.0" }), onStartup: { addListener: vi.fn() },
      connectNative: vi.fn(() => {
        if (mode === "offline") throw new Error("宿主不可用");
        const messages: ((message: unknown) => void)[] = []; const disconnects: (() => void)[] = [];
        const emit = (message: unknown) => messages.forEach(listener => listener(message));
        const drop = () => disconnects.forEach(listener => listener());
        const app = new ExternalBrowserRpc(emit, "app", {
          handshake: params => {
            attempt.handshake = params;
            if (mode === "app" || mode === "extension") throw new ExternalBrowserError("protocol_version_mismatch", {
              appProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION + (mode === "app" ? -1 : 1), extensionProtocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION,
            });
            if (mode === "pending") return new Promise(() => {});
            return { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, appVersion: "test" };
          },
        });
        const port: NativePort = {
          postMessage: message => { void app.receive(message); }, disconnect: vi.fn(drop),
          onMessage: { addListener: listener => messages.push(listener) },
          onDisconnect: { addListener: listener => disconnects.push(listener) },
        };
        const attempt = { app, port, emit, drop, handshake: undefined as any }; attempts.push(attempt);
        return port;
      }),
    },
    alarms: {
      get: vi.fn(async name => alarms.get(name)),
      create: vi.fn(async (name, info) => { alarms.set(name, { name, ...info }); }),
      clear: vi.fn(async name => alarms.delete(name)), onAlarm: { addListener: vi.fn() },
    },
    storage: {
      session: { get: vi.fn(async () => structuredClone(session)), set: vi.fn(async values => { Object.assign(session, structuredClone(values)); }) },
      local: { get: vi.fn(async () => ({})), set: vi.fn(async () => {}) },
    },
    // 重连测试不关心标签页，只补齐类型要求的接口
    tabs: {
      query: vi.fn(async () => []), get: vi.fn(), update: vi.fn(), create: vi.fn(), remove: vi.fn(), group: vi.fn(), ungroup: vi.fn(),
      goBack: vi.fn(), goForward: vi.fn(), onUpdated: { addListener: vi.fn() },
    },
    tabGroups: { get: vi.fn(), update: vi.fn() },
    // chrome.windows.get 是必选接口
    windows: { get: vi.fn(async (id: number) => ({ id, type: "normal", incognito: false, state: "normal" })), getLastFocused: vi.fn(async () => ({ id: 1 })), getAll: vi.fn(async () => []), create: vi.fn() },
    scripting: { executeScript: vi.fn(async () => []) },
    permissions: { contains: vi.fn(async () => true) },
  };
  const connection = new BrowserExtensionConnection(chrome, "host", "Chrome/140");
  return { chrome, connection, session, alarms, attempts, mode: (value: typeof mode) => { mode = value; } };
}
async function settle() { await vi.advanceTimersByTimeAsync(0); }
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("扩展重连状态机", () => {
  it("断开后 5 秒重试并创建 30 秒闹钟，握手成功清理全部重试，旧端口事件不伤新连接", async () => {
    const f = fixture(); await f.connection.start();
    f.attempts[0].drop(); await settle();
    expect(f.alarms.get(alarmName)).toEqual({ name: alarmName, periodInMinutes: 0.5 });
    await vi.advanceTimersByTimeAsync(4999); expect(f.attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1); expect(f.attempts).toHaveLength(2);
    // 握手成功后只剩一个心跳定时器
    expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(1);
    expect(f.attempts[1].handshake.instanceId).toBe(f.attempts[0].handshake.instanceId);
    f.attempts[0].drop(); await vi.advanceTimersByTimeAsync(60_000);
    expect(f.attempts).toHaveLength(2);
  });
  it("connectNative 同步失败也无限重试，闹钟与定时器同轮抵达不会双连", async () => {
    const f = fixture(); f.mode("offline"); await expect(f.connection.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(f.chrome.runtime.connectNative).toHaveBeenCalledTimes(4);
    expect(f.chrome.alarms.create).toHaveBeenCalledTimes(1);
    f.connection.handleAlarm({ name: "other" }); await settle();
    expect(f.chrome.runtime.connectNative).toHaveBeenCalledTimes(4);
    f.mode("ok");
    f.connection.handleAlarm({ name: alarmName }); f.connection.handleAlarm({ name: alarmName }); await settle();
    expect(f.attempts).toHaveLength(1); expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(1);
  });
  it("握手尚未返回时闹钟不能另开端口；10 秒握手超时后才重新计时", async () => {
    const f = fixture(); f.mode("pending"); const started = f.connection.start().catch(error => error); await settle();
    f.connection.handleAlarm({ name: alarmName }); await settle(); expect(f.attempts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000); expect(await started).toBeUndefined();
    expect(f.alarms.has(alarmName)).toBe(true);
    f.mode("ok"); await vi.advanceTimersByTimeAsync(5000);
    expect(f.attempts).toHaveLength(2); expect(vi.getTimerCount()).toBe(1);
  });
  it("FtAi 需要升级时继续重试，版本匹配后自动连接", async () => {
    const f = fixture(); f.mode("app"); await f.connection.start();
    expect(f.alarms.has(alarmName)).toBe(true);
    await vi.advanceTimersByTimeAsync(5000); expect(f.attempts).toHaveLength(2);
    f.mode("ok"); await vi.advanceTimersByTimeAsync(5000);
    expect(f.attempts).toHaveLength(3); expect(f.alarms.size).toBe(0);
  });
  it.each(["extension", "superseded"] as const)("%s 停止重连并跨 worker 回收保留，重新加载清空 session 后恢复", async reason => {
    const f = fixture(); if (reason === "extension") f.mode("extension");
    await f.connection.start();
    if (reason === "superseded") { f.attempts[0].emit({ jsonrpc: "2.0", method: "connection.superseded" }); f.attempts[0].drop(); await settle(); }
    await vi.advanceTimersByTimeAsync(60_000); f.connection.handleAlarm({ name: alarmName }); await settle();
    expect(f.attempts).toHaveLength(1); expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(0);
    const resumed = fixture(f.session, f.alarms); await resumed.connection.start();
    resumed.connection.handleAlarm({ name: alarmName }); await settle();
    expect(resumed.chrome.runtime.connectNative).not.toHaveBeenCalled();
    const reloaded = fixture(); await reloaded.connection.start(); expect(reloaded.attempts).toHaveLength(1);
  });
  it("普通断线后的 worker 重建保留实例并允许闹钟唤醒，兼容旧版的 attempted 标记", async () => {
    const f = fixture({ ftaiBrowserConnection: { instanceId: "old-instance", attempted: true } });
    f.mode("offline"); await f.connection.start(); await settle();
    vi.clearAllTimers();
    const resumed = fixture(f.session, f.alarms);
    const starting = resumed.connection.start().catch(error => error); resumed.connection.handleAlarm({ name: alarmName }); expect(await starting).toBeUndefined(); await settle();
    expect(resumed.attempts).toHaveLength(1);
    expect(resumed.attempts[0].handshake.instanceId).toBe("old-instance"); expect(resumed.alarms.size).toBe(0);
  });
  it("原生断线消费 lastError，不把 App 没启动当成未处理异常", async () => {
    const f = fixture(); await f.connection.start(); const read = vi.fn(() => ({ message: "Native host has exited." }));
    Object.defineProperty(f.chrome.runtime, "lastError", { get: read });
    f.attempts[0].drop(); await settle(); expect(read).toHaveBeenCalled();
    expect(f.alarms.has(alarmName)).toBe(true);
  });
  it("异步闹钟创建在成功握手之后才完成时，仍清掉迟到闹钟", async () => {
    const f = fixture(); let finish: () => void = () => {};
    vi.mocked(f.chrome.alarms.create).mockImplementation((name, info) => new Promise(resolve => {
      finish = () => { f.alarms.set(name, { name, ...info }); resolve(); };
    }));
    f.mode("offline"); await f.connection.start(); await settle();
    f.mode("ok"); f.connection.handleAlarm({ name: alarmName }); await settle();
    finish(); await settle();
    expect(f.attempts).toHaveLength(1); expect(f.alarms.size).toBe(0);
  });
});

it("background 在开始异步初始化前同步注册闹钟监听，启动事件不会重复创建连接", async () => {
  const source = readFileSync("apps/browser-extension/src/background.ts", "utf8");
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const f = fixture(); let startup: () => void = () => {}; let alarm: (value: { name: string }) => void = () => {};
  const order: string[] = [];
  f.chrome.runtime.onStartup.addListener = fn => { startup = fn; order.push("startup-listener"); };
  f.chrome.alarms.onAlarm.addListener = fn => { alarm = fn; order.push("alarm-listener"); };
  const start = vi.fn(async () => { order.push("start"); }); const handleAlarm = vi.fn();
  const constructor = vi.fn(function () { return { start, handleAlarm }; });
  // 分组对象也要在顶层同步构造（它注册 tabs.onUpdated），并交给连接共用
  const groups = { kind: "groups" };
  const groupsConstructor = vi.fn(function () { order.push("groups"); return groups; });
  new Function("require", "exports", "chrome", "__NATIVE_HOST_NAME__", "navigator", js)(
    () => ({ BrowserExtensionConnection: constructor, connectBrowserExtension: start, ConversationGroups: groupsConstructor }), {}, f.chrome, "host", { userAgent: "Chrome/140" },
  );
  expect(groupsConstructor).toHaveBeenCalledOnce();
  expect(order.indexOf("groups")).toBeLessThan(order.indexOf("start"));
  expect(constructor).toHaveBeenCalledWith(f.chrome, "host", "Chrome/140", groups);
  expect(order.indexOf("alarm-listener")).toBeGreaterThanOrEqual(0);
  expect(order.indexOf("alarm-listener")).toBeLessThan(order.indexOf("start"));
  startup(); alarm({ name: alarmName });
  expect(constructor).toHaveBeenCalledOnce(); expect(handleAlarm).toHaveBeenCalledWith({ name: alarmName });
});
