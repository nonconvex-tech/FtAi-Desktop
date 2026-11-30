import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * 契约测试：两侧各自实现、靠约定对齐的地方，一个用例同时加载两侧。
 *
 * 1. `setEnabled`、`openDownload`：渲染进程的真实服务（`browserExternalService`）→ 真实 preload 的通道放行 → 主进程真实的
 *    `ExternalBrowserFeature` 注册的 handler。electron 只换成把 preload 的 `ipcRenderer.invoke` 接到 `ipcMain.handle` 收下的 handler。
 * 2. 能力键：宿主登记的键（Rust 宿主，`crates/host/tests/feature_availability.rs` 从同一份文件读）与渲染进程读取的键
 *    都是 Chrome 扩展自己的包名 `apps/browser-extension/package.json` 的 `name`；这里用这份文件的名字推快照，确认渲染进程认的
 *    正是它（别的名字不算）。
 */
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<unknown>>(),
  exposed: {} as Record<string, any>,
  resolve: vi.fn(),
  exec: vi.fn(),
}));
vi.mock("electron", () => ({
  ipcMain: {
    handle: (channel: string, handler: any) => { mocks.handlers.set(channel, handler); },
    removeHandler: (channel: string) => { mocks.handlers.delete(channel); },
  },
  ipcRenderer: {
    invoke: async (channel: string, payload: unknown) => {
      const handler = mocks.handlers.get(channel);
      if (!handler) throw new Error(`No handler registered for '${channel}'`);
      return handler({}, payload);
    },
    on: vi.fn(), removeListener: vi.fn(),
  },
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { mocks.exposed[name] = api; } },
  webFrame: { getZoomFactor: () => 1, setZoomFactor: vi.fn() },
  webUtils: { getPathForFile: () => "" },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock("../apps/electron/main/browser/external/host-install", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  NativeHostManager: class { ensure() { return Promise.resolve({ state: "ready" }); } removeLegacyProbe() { return Promise.resolve(); } },
}));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: vi.fn(async () => false) }));
vi.mock("../apps/electron/main/ipc/launcher.ipc", () => ({ resolveMacAppPath: mocks.resolve }));
vi.mock("node:child_process", async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), execFile: mocks.exec }));

import { ExternalBrowserFeature } from "../apps/electron/main/browser/external/feature";
import channels from "../apps/browser-extension/channels.json";

const DOWNLOAD = "https://download.example.com/browser-extension";
let directory: string;
let feature: ExternalBrowserFeature | undefined;

beforeEach(async () => {
  vi.resetModules();
  mocks.handlers.clear();
  for (const key of Object.keys(mocks.exposed)) delete mocks.exposed[key];
  mocks.resolve.mockReturnValue("/Applications/Google Chrome.app");
  mocks.exec.mockReset();
  mocks.exec.mockImplementation((_bin: string, _args: string[], callback: (error: Error | null) => void) => { callback(null); });
  directory = mkdtempSync(join(tmpdir(), "ftai-contract-"));
  // preload 在顶层读 location（只给入口页暴露启动壳接口）；这里不是入口页
  vi.stubGlobal("location", { protocol: "file:", hostname: "" });
  await import("../apps/electron/preload/index");
  vi.stubGlobal("window", { electronAPI: mocks.exposed.electronAPI });
});
afterEach(async () => {
  await feature?.stop().catch(() => {});
  feature = undefined;
  vi.unstubAllGlobals();
  rmSync(directory, { recursive: true, force: true });
});

function listening(path: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(path);
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => { socket.destroy(); resolve(false); });
  });
}

describe("setEnabled / openDownload：渲染进程服务 ↔ preload 放行 ↔ 主进程 handler", () => {
  it("渲染进程 setEnabled 经 preload 放行，主进程真的开、关", async () => {
    const socketPath = join(directory, "browser-host.sock");
    feature = new ExternalBrowserFeature({
      socketPath, appVersion: "0.15.0", platform: "darwin", channel: "production",
      hostBinary: "/repo/binaries/ftai-browser-host", downloadUrl: DOWNLOAD, extensionVersion: "1.2.3",
    });
    const { browserExternalService } = await import("@/services/browser-external.service");
    expect(await browserExternalService.setEnabled({ enabled: true })).toEqual({ ok: true, data: null });
    expect(await listening(socketPath)).toBe(true);
    expect(await browserExternalService.setEnabled({ enabled: false })).toEqual({ ok: true, data: null });
    expect(await listening(socketPath)).toBe(false);
  });

  it("渲染进程 openDownload 经 preload 放行，主进程用 Chrome 打开配套版本的 zip", async () => {
    feature = new ExternalBrowserFeature({
      socketPath: join(directory, "browser-host.sock"), appVersion: "0.15.0", platform: "darwin", channel: "production",
      hostBinary: "/repo/binaries/ftai-browser-host", downloadUrl: DOWNLOAD, extensionVersion: "1.2.3",
    });
    const { browserExternalService } = await import("@/services/browser-external.service");
    await browserExternalService.setEnabled({ enabled: true });
    expect(await browserExternalService.openDownload()).toEqual({ ok: true, data: { ok: true } });
    expect(mocks.exec.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", `${DOWNLOAD}/ftai-browser-extension-1.2.3.zip`]],
    ]);
  });

  it("渲染进程 openWebStore 经 preload 放行，主进程用 Chrome 打开正式档商店详情页", async () => {
    feature = new ExternalBrowserFeature({
      socketPath: join(directory, "browser-host.sock"), appVersion: "0.15.0", platform: "darwin", channel: "production",
      hostBinary: "/repo/binaries/ftai-browser-host", downloadUrl: "", extensionVersion: "1.2.3",
    });
    const { browserExternalService } = await import("@/services/browser-external.service");
    await browserExternalService.setEnabled({ enabled: true });
    expect(await browserExternalService.openWebStore()).toEqual({ ok: true, data: { ok: true } });
    expect(mocks.exec.mock.calls.map((call) => call.slice(0, 2))).toEqual([
      ["/usr/bin/open", ["-a", "/Applications/Google Chrome.app", `https://chromewebstore.google.com/detail/${channels.production.extensionId}`]],
    ]);
  });
});

describe("能力键：宿主登记 ↔ 渲染进程读取", () => {
  it("渲染进程认的键就是扩展的包名；别的名字的可用性不算", async () => {
    // 应用初始化时偏好设置会监听 window 的事件，替身要有这两个成员
    vi.stubGlobal("window", {
      electronAPI: mocks.exposed.electronAPI,
      matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
      addEventListener: vi.fn(), removeEventListener: vi.fn(),
    });
    const key = (JSON.parse(readFileSync("apps/browser-extension/package.json", "utf8")) as { name: string }).name;
    expect(key).toBe("@ftai/browser-extension");
    const { applicationFixture } = await import("./helpers/react-application");
    const { createApplication } = await import("@/stores/react/application");
    const { featureAvailabilityChannel } = await import("./helpers/react-browser-settings");
    for (const [snapshotKey, expected] of [[key, true], ["@ftai/browser-extension-other", false], ["browser-extension", false]] as const) {
      const ports = applicationFixture();
      const availability = featureAvailabilityChannel({ [snapshotKey]: { available: true, internalOnly: false } });
      const setEnabled = vi.fn(async () => ({ ok: true as const, data: null }));
      Object.assign(ports.services.browserRuntime.chrome, { setEnabled });
      delete (ports.services.browserRuntime as { chromeEnabled?: boolean }).chromeEnabled;
      const app = createApplication({ ...ports.services, featureAvailability: availability.service } as never);
      await app.ready;
      await vi.waitFor(() => expect(setEnabled).toHaveBeenCalled());
      expect(setEnabled.mock.calls.at(-1)?.[0], snapshotKey).toEqual({ enabled: expected });
      app.dispose();
    }
  });
});
