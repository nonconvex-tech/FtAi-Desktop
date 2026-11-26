import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserGuestManager } from "../apps/electron/main/browser/browser-guest-manager";
import { browserGuestIpc } from "@shared/ipc/browser-guest";
import { invokeHandler, invokeHandlerData } from "./helpers/ipc-main";

const { handlers, query, cancel, clear, cancelHost } = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(), query: vi.fn(), cancel: vi.fn(), clear: vi.fn(), cancelHost: vi.fn(),
}));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler) } }));
vi.mock("../apps/electron/main/browser/browser-runtime", () => ({ getBrowserGuestManager: vi.fn() }));
vi.mock("../apps/electron/main/ipc/preferences.ipc", () => ({ getPreferencesStore: () => ({ get: () => true }) }));
vi.mock("../apps/electron/main/browser/browser-online-suggestions", () => ({ BrowserOnlineSuggestions: class { query = query; cancel = cancel; clear = clear; cancelHost = cancelHost; } }));
import { registerBrowserGuestIpc } from "../apps/electron/main/ipc/browser-guest.ipc";

describe("地址建议 IPC 边界与删除分派", () => {
  const manager = { removeBrowserVisits: vi.fn(() => 2), removeBrowserSearchQuery: vi.fn(() => 3), clearBrowserVisits: vi.fn() };
  beforeEach(() => { vi.clearAllMocks(); handlers.clear(); registerBrowserGuestIpc(manager as unknown as BrowserGuestManager); });
  function event(type = "window", subframe = false) {
    const frame = {};
    return { sender: { id: 1, mainFrame: frame, getType: () => type, once: vi.fn() }, senderFrame: subframe ? {} : frame };
  }
  it("拒绝 Guest、子框架与缺失标签身份，允许宿主且绑定销毁清理", () => {
    const invoke = handlers.get(browserGuestIpc.suggestionsQuery.channel)!;
    const payload = { tabId: "a", query: "vue", engine: "bing", locale: "zh-CN" };
    invoke(event("webview"), payload);
    invoke(event("window", true), payload);
    invoke(event(), { ...payload, tabId: "" });
    expect(query).not.toHaveBeenCalled();
    const host = event();
    invoke(host, payload);
    expect(query).toHaveBeenCalledWith("1:a", payload);
    host.sender.once.mock.calls[0][1]();
    expect(cancelHost).toHaveBeenCalledWith(1);
  });
  it("批量删除一次分派，词条删除使用独立语义，并清除在线缓存", async () => {
    const remove = (payload: { urls: string[] } | { query: string }) =>
      invokeHandlerData(handlers, browserGuestIpc.visitRemove, payload, event());
    const urls = ["https://a.com/", "https://b.com/"];
    expect(await remove({ urls })).toBe(2);
    expect(manager.removeBrowserVisits).toHaveBeenCalledExactlyOnceWith(urls);
    expect(await remove({ query: "vue" })).toBe(3);
    expect(manager.removeBrowserSearchQuery).toHaveBeenCalledExactlyOnceWith("vue");
    expect(clear).toHaveBeenCalledTimes(2);
  });
  it("保存失败向前端返回失败，不能伪造删除成功", async () => {
    manager.removeBrowserVisits.mockImplementationOnce(() => { throw new Error("browser_history_write_failed"); });
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(await invokeHandler(handlers, browserGuestIpc.visitRemove, { urls: ["https://a.com/"] }, event()))
      .toMatchObject({ ok: false, error: { code: "browser_history_write_failed" } });
    errorLog.mockRestore();
  });
});
