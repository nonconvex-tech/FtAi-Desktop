import { describe, expect, it, vi } from "vitest";
import { chromeSettings as createExternalBrowserSettingsState } from "./helpers/chrome-settings";
import type { BrowserExternalService } from "@/services/browser-external.service";
import type { ExternalBrowserStatus } from "@shared/browser/external/protocol";

function fixture() {
  let notify: (status: ExternalBrowserStatus) => void = () => {};
  const connected: ExternalBrowserStatus = { state: "connected", browser: { name: "Chrome", version: "140", extensionVersion: "0.1.0", instanceId: "a" } };
  const unsubscribe = vi.fn();
  const service: BrowserExternalService = {
    status: vi.fn(async () => ({ ok: true, data: connected })),
    groupList: vi.fn(async () => ({ ok: true, data: { tabs: [] } })),
    subscribe: vi.fn(async (listener) => { notify = listener; return unsubscribe; }),
  };
  return { service, connected, notify: (status: ExternalBrowserStatus) => notify(status), unsubscribe };
}
describe("扩展设置页状态", () => {
  it("设置页不提供标签列表和切换，也不查询任何标签页", async () => {
    const f = fixture(); const model = createExternalBrowserSettingsState(f.service);
    await model.start();
    expect(model.store.getState().status.state).toBe("connected");
    for (const removed of ["tabs", "loading", "activating", "refresh", "activate"]) expect(model).not.toHaveProperty(removed);
    expect(f.service.groupList).not.toHaveBeenCalled();
    model.dispose(); expect(f.unsubscribe).toHaveBeenCalledOnce();
  });
  it("订阅后收到的新状态优先于迟到的初始状态快照", async () => {
    const f = fixture(); let finish: any;
    vi.mocked(f.service.status).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const model = createExternalBrowserSettingsState(f.service);
    const starting = model.start();
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    f.notify({ state: "version_mismatch", upgrade: "app", appProtocolVersion: 1, extensionProtocolVersion: 2 });
    finish({ ok: true, data: f.connected }); await starting;
    expect(model.store.getState().status.state).toBe("version_mismatch");
    model.dispose();
  });
});

it("聚焦时重读安装态，离页移除监听", async () => {
  const f = fixture();
  const focusTarget = new EventTarget();
  const model = createExternalBrowserSettingsState(f.service, { focusTarget: focusTarget as never });
  await model.start();
  focusTarget.dispatchEvent(new Event("focus"));
  await vi.waitFor(() => expect(f.service.status).toHaveBeenCalledTimes(2));
  model.dispose(); focusTarget.dispatchEvent(new Event("focus"));
  expect(f.service.status).toHaveBeenCalledTimes(2);
});
it("更新的聚焦检测优先于旧检测", async () => {
  const f = fixture(); const model = createExternalBrowserSettingsState(f.service);
  await model.start();
  let finish: any;
  vi.mocked(f.service.status).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const old = model.reload();
  vi.mocked(f.service.status).mockResolvedValueOnce({ ok: true, data: { state: "disconnected", nativeHost: { state: "ready" }, extensionInstalled: false } });
  await model.reload();
  finish({ ok: true, data: f.connected }); await old;
  expect(model.store.getState().status.extensionInstalled).toBe(false); model.dispose();
});
it("Electron 原生窗口重新聚焦也重新检测，失焦不检测，离页解绑", async () => {
  const f = fixture(); let focus: (value: boolean) => void = () => {};
  const off = vi.fn();
  vi.stubGlobal("window", { electronAPI: { invoke: vi.fn(), on: (channel: string, listener: typeof focus) => {
    if (channel === "window:focus-changed") focus = listener;
    return off;
  } } });
  const model = createExternalBrowserSettingsState(f.service);
  try {
    await model.start(); focus(false); expect(f.service.status).toHaveBeenCalledOnce();
    focus(true); await vi.waitFor(() => expect(f.service.status).toHaveBeenCalledTimes(2));
    model.dispose(); expect(off).toHaveBeenCalledOnce();
  } finally { model.dispose(); vi.unstubAllGlobals(); }
});
