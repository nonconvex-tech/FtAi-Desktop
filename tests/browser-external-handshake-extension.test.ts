import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";
import channels from "../apps/browser-extension/channels.json";

beforeEach(() => vi.useFakeTimers());
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

// 当前协议是 8
it.each(["dev", "production"] as const)("双端真实握手使用协议 8 与 Chrome runtime ID：%s", async channel => {
  const accepted = vi.fn();
  const f = createExtensionBridge({ extensionId: channels[channel].extensionId,
    methods: () => createAppMethods({ channel, appVersion: "test", onHandshake: accepted }) });
  await new BrowserExtensionConnection(f.chrome, channels[channel].nativeHostName, "Chrome/140").start();
  expect(EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  expect(f.attempts[0].sent[0]).toMatchObject({ method: "handshake", params: {
    protocolVersion: 8, extensionId: channels[channel].extensionId,
  } });
  expect(accepted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ extensionId: channels[channel].extensionId }));
  expect(f.attempts[0].responses[0]).toMatchObject({ result: { protocolVersion: 8, appVersion: "test" } });
  // 握手成功后还有一个心跳定时器，重连用的闹钟和定时器必须清干净
  expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(1);
});

it("异档拒绝不停止扩展，按 5 秒和 30 秒闹钟继续尝试；切换 App 档位后自行连上", async () => {
  let channel: "dev" | "production" = "dev";
  const accepted = vi.fn();
  const f = createExtensionBridge({ extensionId: channels.production.extensionId,
    methods: () => createAppMethods({ channel, appVersion: "test", onHandshake: accepted }) });
  const connection = new BrowserExtensionConnection(f.chrome, "host", "Chrome/140");
  await connection.start();
  expect(f.attempts[0].responses[0]).toMatchObject({ error: { data: { code: "extension_channel_mismatch" } } });
  expect(accepted).not.toHaveBeenCalled();
  expect(f.session.ftaiBrowserConnection.stopped).toBeUndefined();
  expect(f.alarms.get("ftai-browser-reconnect:host")).toEqual({ name: "ftai-browser-reconnect:host", periodInMinutes: 0.5 });
  await vi.advanceTimersByTimeAsync(15_000);
  expect(f.attempts).toHaveLength(4);
  // 模拟 worker 回收：保留 Chrome session/闹钟，丢掉进程内定时器后重新创建控制器。
  vi.clearAllTimers();
  const resumed = new BrowserExtensionConnection(f.chrome, "host", "Chrome/140");
  resumed.handleAlarm({ name: "ftai-browser-reconnect:host" }); await vi.advanceTimersByTimeAsync(0);
  expect(f.attempts).toHaveLength(5);
  channel = "production"; await vi.advanceTimersByTimeAsync(5000);
  expect(f.attempts).toHaveLength(6); expect(accepted).toHaveBeenCalledOnce();
  expect(f.alarms.size).toBe(0); expect(vi.getTimerCount()).toBe(1);
});
