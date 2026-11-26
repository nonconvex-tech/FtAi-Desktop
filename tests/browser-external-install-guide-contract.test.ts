import { afterEach, expect, it, vi } from "vitest";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { browserExternalIpc } from "@shared/ipc/browser-external";

/**
 * 合并 main（2026-09-30）契约：扩展目录由主进程算、界面显示，两侧靠 extensionDirectory 这个字段对齐。
 * 同时加载主进程 IPC 与界面的服务、显示函数，锁住查询和推送两条路径都带上这个字段。
 */
const mocks = vi.hoisted(() => ({ handlers: new Map<string, any>(), sent: [] as unknown[] }));
vi.mock("electron", () => ({
  ipcMain: { handle: (key: string, handler: any) => mocks.handlers.set(key, handler) },
  BrowserWindow: { getAllWindows: () => [{ webContents: { isDestroyed: () => false, send: (_channel: string, payload: unknown) => mocks.sent.push(payload) } }] },
}));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: vi.fn(async () => false) }));
vi.mock("../apps/electron/main/browser/external/chrome-pages", () => ({ openChromeExtensionsPage: vi.fn(async () => ({ ok: true })) }));
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { installGuideDirectory } from "@/lib/browser/external/settings-ui";

afterEach(() => { vi.unstubAllGlobals(); mocks.handlers.clear(); mocks.sent.length = 0; });

function connect(options?: { extensionDirectory?: string }) {
  let listener: ((status: ExternalBrowserStatus) => void) | undefined;
  const server = {
    getStatus: (): ExternalBrowserStatus => ({ state: "disconnected", channel: "production", nativeHost: { state: "installing" } }),
    subscribe: (fn: (status: ExternalBrowserStatus) => void) => { listener = fn; return () => {}; },
    // 主进程直接调用 server.subscribeDebugger，替身要有这个成员
    subscribeDebugger: () => () => {},
  };
  registerBrowserExternalIpc(server as never, undefined, options);
  vi.stubGlobal("window", { electronAPI: { invoke: vi.fn(async (key: string, params: unknown) => mocks.handlers.get(key)({}, params)) } });
  return { push: (status: ExternalBrowserStatus) => listener!(status) };
}

it("主进程给出的扩展目录原样到达界面，引导里显示的就是它", async () => {
  const { push } = connect({ extensionDirectory: "/repo/apps/browser-extension/dist/production" });
  const result = await browserExternalService.status();
  expect(result).toMatchObject({ ok: true, data: { extensionDirectory: "/repo/apps/browser-extension/dist/production" } });
  expect(installGuideDirectory((result as { data: ExternalBrowserStatus }).data)).toBe("/repo/apps/browser-extension/dist/production");

  // 状态推送（连接状态变化时）同样带上，界面不会因为一次推送丢掉路径
  push({ state: "disconnected", channel: "production", nativeHost: { state: "ready" } });
  expect(mocks.sent.at(-1)).toMatchObject({ extensionDirectory: "/repo/apps/browser-extension/dist/production" });
  expect(mocks.handlers.has(browserExternalIpc.status.channel)).toBe(true);
});

it("主进程没给路径（安装包里没有仓库）时，界面退回按档位的相对路径", async () => {
  connect();
  const result = await browserExternalService.status();
  const status = (result as { data: ExternalBrowserStatus }).data;
  expect(status).not.toHaveProperty("extensionDirectory");
  expect(installGuideDirectory(status)).toBe("apps/browser-extension/dist/production");
});
