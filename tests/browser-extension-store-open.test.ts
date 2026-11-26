import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 「用 Chrome 打开商店页」。
 *
 * - 地址固定 `https://chromewebstore.google.com/detail/<正式档 ID>`，ID 只能来自 `channels.json`；
 *   这里把 channels.json 换成一份假的（正式档 ID 与真的不同），地址跟着假 ID 变，就证明确实只有这一个来源。
 * - 只用 `/usr/bin/open -a <Chrome 路径> <地址>`，不经过默认浏览器。
 * - 找不到 Chrome 时报稳定的 `chrome_open_failed`。
 * - IPC 不带参数：渲染进程传进来的任何网址都必须被丢掉。
 */
// vi.mock 的工厂会被提升到文件最前面，里面只能引用 vi.hoisted 出来的值
const fake = vi.hoisted(() => ({
  devId: "fakefakedevid0000000000000000000",
  productionId: "fakefakestoreid00000000000000000",
}));
vi.mock("../apps/browser-extension/channels.json", () => ({
  default: {
    dev: { key: "dev-public-key", extensionId: fake.devId, nativeHostName: "tech.ft.ftai.browser.dev" },
    production: { key: "production-public-key", extensionId: fake.productionId, nativeHostName: "tech.ft.ftai.browser" },
  },
}));

const mocks = vi.hoisted(() => ({ resolve: vi.fn(), exec: vi.fn(), handlers: new Map<string, any>() }));
vi.mock("../apps/electron/main/ipc/launcher.ipc", () => ({ resolveMacAppPath: mocks.resolve }));
vi.mock("node:child_process", () => ({ execFile: mocks.exec }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: any) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: vi.fn(async () => false) }));

import { browserExternalIpc } from "@shared/ipc/browser-external";
import { IPC_CHANNEL_WHITELIST } from "@shared/ipc";
import { openChromeWebStore } from "../apps/electron/main/browser/external/chrome-pages";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";

const FAKE_PRODUCTION_ID = fake.productionId;
const STORE_URL = `https://chromewebstore.google.com/detail/${FAKE_PRODUCTION_ID}`;
/** 真的 channels.json 里的正式档 ID：与假的那份不同，才能证明地址不是写死的。 */
const realProductionId = (JSON.parse(readFileSync(new URL("../apps/browser-extension/channels.json", import.meta.url), "utf8")) as {
  production: { extensionId: string };
}).production.extensionId;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resolve.mockReturnValue("/Applications/Google Chrome.app");
  mocks.exec.mockImplementation((_bin: string, _args: string[], callback: (error: Error | null) => void) => { callback(null); });
});
afterEach(() => { vi.unstubAllGlobals(); mocks.handlers.clear(); });

describe("打开商店页：固定 Chrome、固定地址", () => {
  it("只用 /usr/bin/open -a <Chrome> 打开正式档 ID 的商店页，不经过默认浏览器", async () => {
    expect(FAKE_PRODUCTION_ID === realProductionId, "假 channels.json 必须与真文件不同，否则证明不了来源").toBe(false);
    await openChromeWebStore();
    expect(mocks.resolve).toHaveBeenCalledWith({ macAppNames: ["Google Chrome.app"], macBundleIds: ["com.google.Chrome"] });
    // 只有一种调用方式：不带 -a 的 `open <地址>`（会走默认浏览器）一次都不许出现
    expect(mocks.exec.mock.calls.map(call => call.slice(0, 2))).toEqual([["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", STORE_URL]]]);
  });

  it("地址只有一个来源：换掉 channels.json 的正式档 ID，打开的地址跟着变", async () => {
    await openChromeWebStore();
    const url = mocks.exec.mock.calls[0][1][2];
    expect(url).toBe(STORE_URL);
    expect(url).not.toContain(realProductionId);
  });
});

describe("打开商店页：失败路径", () => {
  it("找不到 Chrome：报 chrome_open_failed，且不执行任何命令", async () => {
    mocks.resolve.mockReturnValue(null);
    await expect(openChromeWebStore()).rejects.toMatchObject({ code: "chrome_open_failed" });
    expect(mocks.exec).not.toHaveBeenCalled();
  });

  it("启动命令失败同样映射为 chrome_open_failed", async () => {
    mocks.exec.mockImplementation((_bin: string, _args: string[], callback: (error: Error) => void) => { callback(new Error("failure")); });
    await expect(openChromeWebStore()).rejects.toMatchObject({ code: "chrome_open_failed" });
  });
});

describe("打开商店页：IPC 契约", () => {
  function connect() {
    const server = {
      getStatus: () => ({ state: "disconnected", channel: "production", nativeHost: { state: "ready" } }),
      subscribe: () => () => {},
      subscribeDebugger: () => () => {},
    };
    registerBrowserExternalIpc(server as never);
  }

  it("契约声明、preload 放行、主进程注册、界面服务可调用，且通道不带参数", async () => {
    connect();
    expect(browserExternalIpc.openWebStore.channel).toBe("browser_external_open_web_store");
    // preload 只放行登记过的通道
    expect(IPC_CHANNEL_WHITELIST.invoke.has(browserExternalIpc.openWebStore.channel)).toBe(true);
    const handler = mocks.handlers.get(browserExternalIpc.openWebStore.channel);
    expect(handler, `主进程缺少通道 ${browserExternalIpc.openWebStore.channel}`).toBeDefined();
    const invoke = vi.fn(async (channel: string, params: unknown) => {
      expect(mocks.handlers.has(channel), `主进程缺少通道 ${channel}`).toBe(true);
      return mocks.handlers.get(channel)({}, params);
    });
    vi.stubGlobal("window", { electronAPI: { invoke } });
    expect(await browserExternalService.openWebStore()).toEqual({ ok: true, data: { ok: true } });
    // 界面侧一个参数都不传
    expect(invoke.mock.calls.map(([channel, params]) => [channel, params])).toEqual([["browser_external_open_web_store", undefined]]);
    expect(mocks.exec.mock.calls.at(-1)?.slice(0, 2)).toEqual(["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", STORE_URL]]);
  });

  it("渲染进程塞进来的网址被丢掉：即使给了 url，打开的仍是商店页", async () => {
    connect();
    const handler = mocks.handlers.get(browserExternalIpc.openWebStore.channel);
    expect(handler, "主进程没有注册打开商店页的通道").toBeDefined();
    await handler({}, { url: "https://evil.example/", channel: "dev" });
    expect(mocks.exec.mock.calls.map(call => call.slice(0, 2))).toEqual([["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", STORE_URL]]]);
  });
});
