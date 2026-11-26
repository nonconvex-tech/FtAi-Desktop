import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connectBrowserExtension } from "../apps/browser-extension/src/connection";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import type { ChromeApi, NativePort } from "../apps/browser-extension/src/chrome-api";
import { EXTERNAL_BROWSER_PROTOCOL_VERSION } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { createFakeChrome } from "./helpers/fake-chrome-groups";

function fixture() {
  const received: unknown[] = [];
  const listeners: ((message: unknown) => void)[] = [];
  const disconnected: (() => void)[] = [];
  const session: Record<string, unknown> = {};
  const app = new ExternalBrowserRpc((message) => listeners.forEach((listener) => listener(message)), "app", {
    handshake: (params) => { received.push(params); return { protocolVersion: EXTERNAL_BROWSER_PROTOCOL_VERSION, appVersion: "0.11.10" }; },
  });
  const port: NativePort = {
    postMessage: (message) => { void app.receive(message); },
    disconnect: vi.fn(() => disconnected.forEach((listener) => listener())),
    onMessage: { addListener: (listener) => listeners.push(listener) },
    onDisconnect: { addListener: (listener) => disconnected.push(listener) },
  };
  // 标签页、分组、窗口用内存版 Chrome（fake-chrome-groups）；连接相关的 API 仍在这里单独模拟
  const fake = createFakeChrome(); fake.addWindow();
  const chrome: ChromeApi = {
    ...fake.chrome,
    alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => true), onAlarm: { addListener: vi.fn() } },
    runtime: { id: channels.dev.extensionId, connectNative: vi.fn(() => port), getManifest: () => ({ version: "0.1.0" }), onStartup: { addListener: vi.fn() } },
    storage: { ...fake.chrome.storage, session: { get: async () => session, set: async (value) => { Object.assign(session, value); } } },
  } as ChromeApi;
  return { chrome, port, app, received, session, fake };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

describe("扩展连接与 Chrome API", () => {
  it("真实扩展方法经过双向 RPC 返回信息，能在本对话分组里打开并列出标签页", async () => {
    const f = fixture();
    await connectBrowserExtension(f.chrome, "tech.ft.browser.dev", "Chrome/140.0.0.0");
    expect(f.chrome.runtime.connectNative).toHaveBeenCalledWith("tech.ft.browser.dev");
    const info: any = await f.app.request("browser.info");
    expect(info).toMatchObject({ name: "Chrome", version: "140.0.0.0", extensionVersion: "0.1.0", instanceId: expect.any(String) });
    const conv = { conversationId: "session-1", title: "季度复盘" };
    const opened: any = await f.app.request("tabs.open", { ...conv, url: "https://example.com/" });
    expect(opened.tabId).toMatch(new RegExp(`^external:${info.instanceId}:\\d+$`));
    expect(await f.app.request("group.list", conv)).toEqual({ tabs: [{ id: opened.tabId, title: opened.title, url: "https://example.com/", handedOverOrigin: null }] });
    f.port.disconnect(); f.app.close();
  });

  it("旧实例、坏参数和分组外的标签页均返回可翻译的业务码，且不碰页面", async () => {
    const f = fixture();
    await connectBrowserExtension(f.chrome, "host", "Chrome/140");
    const conv = { conversationId: "session-1", title: "季度复盘" };
    await expect(f.app.request("tabs.close", { ...conv, tabId: "external:old-instance:42" })).rejects.toMatchObject({ code: "tab_not_found" });
    await expect(f.app.request("tabs.close", { ...conv, tabId: 42 })).rejects.toMatchObject({ code: "invalid_params" });
    const info: any = await f.app.request("browser.info");
    const mine = f.fake.userTab("https://user.example/");
    await expect(f.app.request("tabs.close", { ...conv, tabId: `external:${info.instanceId}:${mine}` })).rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(f.chrome.tabs.remove).not.toHaveBeenCalled();
    expect(f.chrome.tabs.ungroup).not.toHaveBeenCalled();
    f.port.disconnect(); f.app.close();
  });

  it("普通断线后的 worker 可以重新连接，重新启用清空会话后生成新实例", async () => {
    const f = fixture();
    await connectBrowserExtension(f.chrome, "host", "Chrome/140");
    f.port.disconnect();
    await connectBrowserExtension(f.chrome, "host", "Chrome/140");
    expect(f.chrome.runtime.connectNative).toHaveBeenCalledTimes(2);
    expect(f.received).toHaveLength(2);
    f.app.close();
    const fresh = fixture();
    await connectBrowserExtension(fresh.chrome, "host", "Chrome/140");
    expect(fresh.received).toHaveLength(1);
    expect(fresh.received[0]).not.toMatchObject({ instanceId: (f.received[0] as any).instanceId });
    fresh.port.disconnect(); fresh.app.close();
  });
});
