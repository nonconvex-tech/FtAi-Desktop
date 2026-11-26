import { afterEach, expect, it, vi } from "vitest";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { invokeHandler } from "./helpers/ipc-main";
const mocks = vi.hoisted(() => ({ handlers: new Map<string, any>(), detect: vi.fn(async () => true), open: vi.fn(async () => ({ ok: true })) }));
vi.mock("electron", () => ({ ipcMain: { handle: (key: string, handler: any) => mocks.handlers.set(key, handler) }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: mocks.detect }));
vi.mock("../apps/electron/main/browser/external/chrome-pages", () => ({ openChromeExtensionsPage: mocks.open }));
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); mocks.handlers.clear(); });
it("同时加载两侧，真实贯穿通道与 extensionInstalled 状态字段", async () => {
  // 主进程直接调用 server.subscribeDebugger，替身要有这个成员
  const server = { getStatus: () => ({ state: "disconnected", channel: "production", nativeHost: { state: "ready" } }), subscribe: () => () => {}, subscribeDebugger: () => () => {} };
  registerBrowserExternalIpc(server as never);
  const invoke = vi.fn(async (key: string, params: unknown) => {
    expect(mocks.handlers.has(key), `主进程缺少通道 ${key}`).toBe(true);
    return mocks.handlers.get(key)({}, params);
  });
  vi.stubGlobal("window", { electronAPI: { invoke } });
  expect(await browserExternalService.status()).toMatchObject({ ok: true, data: { extensionInstalled: true } });
  await browserExternalService.openExtensionsPage(); await browserExternalService.openExtensionSettings();
  expect(invoke.mock.calls.map(c => c[0])).toEqual([browserExternalIpc.status.channel, "browser_external_open_extensions_page", "browser_external_open_extension_settings"]);
  expect(mocks.detect).toHaveBeenCalledWith({ channel: "production" });
  expect(mocks.open.mock.calls).toEqual([["production", false], ["production", true]]);
});
it("已连接状态直接视为已安装，不被磁盘检测误报覆盖", async () => {
  mocks.detect.mockResolvedValueOnce(false);
  registerBrowserExternalIpc({ getStatus: () => ({ state: "connected", channel: "dev" }), subscribe: () => () => {}, subscribeDebugger: () => () => {} } as never);
  expect(await invokeHandler(mocks.handlers, browserExternalIpc.status)).toMatchObject({ ok: true, data: { extensionInstalled: true } });
});
