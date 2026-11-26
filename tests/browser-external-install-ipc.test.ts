import { afterEach, describe, expect, it, vi } from "vitest";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import { browserExternalService } from "@/services/browser-external.service";
import { getExternalBrowserSettingsUi } from "@/lib/browser/external/settings-ui";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { expectedBrowserExternalInvokeChannels } from "./helpers/browser-external-ipc-channels";

/**
 * 宿主默认安装的 IPC 契约：主进程与界面之间只剩一个宿主通道——「确保就绪」（设置页的「重试」），
 * 旧的安装、卸载通道删掉；宿主状态随现有的 statusChanged 推送，不另开通道。
 * 同时加载主进程 IPC 与界面的服务、显示函数，锁住通道名、参数形状和状态字段两侧一致。
 */
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<any>>(),
  rendererListeners: new Map<string, (payload: unknown) => void>(),
}));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, handler: any) => mocks.handlers.set(channel, handler) },
  // 主进程 emit → 渲染进程 subscribe：webContents.send 直接投递给界面侧登记的监听
  BrowserWindow: { getAllWindows: () => [{ webContents: {
    isDestroyed: () => false,
    send: (channel: string, payload: unknown) => mocks.rendererListeners.get(channel)?.(payload),
  } }] },
}));
vi.mock("../apps/electron/main/browser/external/extension-status", () => ({ detectChromeExtension: vi.fn(async () => false) }));

afterEach(() => { vi.unstubAllGlobals(); mocks.handlers.clear(); mocks.rendererListeners.clear(); });

function connect(manager?: { ensure: () => Promise<unknown> }) {
  let push: ((status: ExternalBrowserStatus) => void) | undefined;
  const server = {
    getStatus: (): ExternalBrowserStatus => ({ state: "disconnected", channel: "dev", nativeHost: { state: "ready" } }),
    subscribe: (listener: (status: ExternalBrowserStatus) => void) => { push = listener; return () => {}; },
    // 主进程直接调用 server.subscribeDebugger，替身要有这个成员
    subscribeDebugger: () => () => {},
  };
  registerBrowserExternalIpc(server as never, manager as never);
  const invoke = vi.fn(async (channel: string, params: unknown) => {
    const handler = mocks.handlers.get(channel);
    expect(handler, `主进程缺少通道 ${channel}`).toBeDefined();
    return handler!({}, params);
  });
  vi.stubGlobal("window", { electronAPI: {
    invoke,
    on: (channel: string, listener: (payload: unknown) => void) => { mocks.rendererListeners.set(channel, listener); return () => {}; },
  } });
  return { invoke, push: (status: ExternalBrowserStatus) => push!(status) };
}

describe("宿主「确保就绪」IPC 契约", () => {
  it("契约里只剩确保就绪这一个宿主通道：没有旧的安装、卸载通道，界面服务也没有对应方法", () => {
    expect(browserExternalIpc.ensureHost.channel).toBe("browser_external_ensure_host");
    expect(browserExternalIpc).not.toHaveProperty("installHost");
    expect(browserExternalIpc).not.toHaveProperty("uninstallHost");
    expect(typeof browserExternalService.ensureHost).toBe("function");
    expect(browserExternalService).not.toHaveProperty("installHost");
    expect(browserExternalService).not.toHaveProperty("uninstallHost");
  });

  it("主进程只注册确保就绪；界面「重试」经真实通道调到安装器，拿回宿主状态", async () => {
    const manager = { ensure: vi.fn(async () => ({ state: "ready" as const })) };
    const { invoke } = connect(manager);

    // 清单由契约推导，不再手抄；这里传了宿主管理器，所以多一条 ensure_host
    expect([...mocks.handlers.keys()].sort()).toEqual(expectedBrowserExternalInvokeChannels({ hostManager: true }));
    // 参数形状：不带载荷
    expect(await browserExternalService.ensureHost()).toEqual({ ok: true, data: { state: "ready" } });
    expect(invoke.mock.calls.map(([channel, params]) => [channel, params])).toEqual([["browser_external_ensure_host", undefined]]);
    expect(manager.ensure).toHaveBeenCalledOnce();
  });

  it("确保就绪失败：宿主状态（失败 + 错误码）原样交回，不当成 IPC 失败", async () => {
    connect({ ensure: vi.fn(async () => ({ state: "failed" as const, code: "host_binary_missing" as const })) });
    expect(await browserExternalService.ensureHost()).toEqual({ ok: true, data: { state: "failed", code: "host_binary_missing" } });
  });

  it("没有安装器（扩展功能关闭、非 macOS）时不注册确保就绪", () => {
    connect();
    expect(mocks.handlers.has("browser_external_ensure_host")).toBe(false);
    expect(mocks.handlers.has(browserExternalIpc.status.channel)).toBe(true);
  });

  it("宿主状态随 statusChanged 推送：主进程推出，界面订阅收到，设置行据此显示失败与原因", async () => {
    const { push } = connect({ ensure: vi.fn(async () => ({ state: "ready" as const })) });
    const received: ExternalBrowserStatus[] = [];
    await browserExternalService.subscribe((status) => received.push(status));

    push({ state: "disconnected", channel: "dev", nativeHost: { state: "failed", code: "host_install_failed" } });

    expect(received.at(-1)?.nativeHost).toEqual({ state: "failed", code: "host_install_failed" });
    expect(getExternalBrowserSettingsUi(received.at(-1)!, null)).toMatchObject({ primary: "retry", hostFailure: "host_install_failed" });

    push({ state: "disconnected", channel: "dev", nativeHost: { state: "installing" } });
    expect(getExternalBrowserSettingsUi(received.at(-1)!, null)).toMatchObject({ primary: "preparing", hostFailure: null });
  });

  it("查询状态同样带上宿主状态", async () => {
    connect({ ensure: vi.fn(async () => ({ state: "ready" as const })) });
    const result = await browserExternalService.status();
    expect(result).toMatchObject({ ok: true, data: { nativeHost: { state: "ready" } } });
    expect(getExternalBrowserSettingsUi((result as { data: ExternalBrowserStatus }).data, null).primary).toBe("manage");
  });
});
