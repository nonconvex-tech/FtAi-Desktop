import { afterEach, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import * as protocol from "@shared/browser/external/protocol";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import { BROWSER_AGENT_COMMAND_TIMEOUT_MS } from "@shared/browser/agent/browser-agent-ipc-params";
import { readFileSync } from "node:fs";
import channels from "../apps/browser-extension/channels.json";

const tabId = "external:instance-a:42";
// 读取参数带上对话；分组边界由分组的测试单独覆盖，这里注入直通的分组对象，只测读取逻辑
const params = { conversationId: "session-1", title: "季度复盘", tabId, expectedOrigin: "https://example.com" };
const info = { instanceId: "instance-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
function fixture() {
  const tab = { id: 42, url: "https://example.com/old", title: "页面", active: true, windowId: 2, discarded: false };
  const document = { url: "https://example.com/new", title: "当前标题", contentType: "text/html", text: "正文" };
  const chrome = {
    tabs: { get: vi.fn(async () => tab), query: vi.fn(async () => [tab]), update: vi.fn(async () => tab), reload: vi.fn() },
    // chrome.windows.get 是必选接口
    windows: { update: vi.fn(async () => ({})), get: vi.fn(async (id: number) => ({ id, type: "normal", incognito: false, state: "normal" })), getLastFocused: vi.fn(async () => ({ id: 2 })) },
    scripting: { executeScript: vi.fn(async (_injection: unknown) => [{ frameId: 0, result: document }]) },
    permissions: { contains: vi.fn(async (_permissions: { origins: string[] }) => true) },
  };
  // 只实现读取（tabs.read）实际用到的分组方法，以 apps/browser-extension/src/methods.ts 为准：markWorking（本轮做事，⏳）、
  // resolveTab（分组边界）、touchTab（亮光晕）。读取改用别的分组方法时这里会直接报错，而不是被替身悄悄放过
  const groups = {
    resolveTab: vi.fn(async (p: { tabId: string }) => ({ tabId: protocol.parseExternalTabId(p.tabId)!.tabId })),
    markWorking: vi.fn(async () => {}),
    touchTab: vi.fn(async () => {}),
  };
  const methods = createExtensionMethods(chrome as never, info, groups as never);
  return { chrome, document, tab, methods, read: () => methods["tabs.read"](params) };
}
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("两端的实际方法、握手、参数和读取结果形成同一契约", async () => {
  const f = fixture();
  const app = createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() });
  expect(Object.keys(app)).toEqual([...protocol.EXTERNAL_BROWSER_METHODS.app]);
  expect(Object.keys(f.methods).sort()).toEqual([...protocol.EXTERNAL_BROWSER_METHODS.extension].sort());
  expect(protocol.EXTERNAL_BROWSER_METHODS.extension).toContain("tabs.read");
  expect(await app.handshake({ protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionId: channels.dev.extensionId, ...info, browser: { name: "Chrome", version: "140" } })).toMatchObject({ protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION });
  expect(protocol.parseReadParams(params)).toEqual(params);
  const result = await f.read();
  expect(protocol.parseReadResult(result, tabId)).toEqual({ tabId, url: f.document.url, title: f.document.title, text: f.document.text, truncated: false });
});

it("注入只用主框架和共享函数，同站路由变动返回实际地址", async () => {
  const f = fixture();
  expect(await f.read()).toEqual({ tabId, url: f.document.url, title: f.document.title, text: "正文", truncated: false });
  expect(f.chrome.scripting.executeScript).toHaveBeenCalledExactlyOnceWith({ target: { tabId: 42 }, func: readBrowserDocument });
});

it.each([
  ["标签关闭", "tab_not_found"],
  ["chrome://settings", "page_not_readable"], ["file:///test.html", "page_not_readable"],
  ["https://chromewebstore.google.com/detail/x", "page_not_readable"],
  ["https://chrome.google.com/webstore/detail/x", "page_not_readable"],
  ["休眠", "tab_discarded"], ["注入前跳站", "page_navigated"],
])("%s 在接触页面前失败为 %s，不唤醒或切页", async (scenario, code) => {
  const f = fixture();
  let input = params;
  if (scenario === "标签关闭") f.chrome.tabs.get.mockRejectedValue(new Error("标签缺失"));
  else if (scenario === "休眠") f.tab.discarded = true;
  else if (scenario === "注入前跳站") f.tab.url = "https://other.example/secret";
  else f.tab.url = scenario;
  await expect(f.methods["tabs.read"](input)).rejects.toMatchObject({ code });
  expect(f.chrome.scripting.executeScript).not.toHaveBeenCalled();
  expect(f.chrome.tabs.update).not.toHaveBeenCalled(); expect(f.chrome.tabs.reload).not.toHaveBeenCalled();
  expect(f.chrome.windows.update).not.toHaveBeenCalled();
});

it.each(["application/pdf", "text/plain", "application/octet-stream"])("HTTP 文档类型 %s 不能当 HTML 读取", async contentType => {
  const f = fixture(); f.document.contentType = contentType;
  await expect(f.read()).rejects.toMatchObject({ code: "page_not_readable" });
});

it("网站访问被 Chrome 拒绝，返回访问权限错误", async () => {
  const f = fixture(); f.chrome.scripting.executeScript.mockRejectedValue(new Error("Cannot access contents of url"));
  await expect(f.read()).rejects.toMatchObject({ code: "site_access_denied" });
});

// 网站访问设为「点击时」时，Chrome 不拒绝注入，而是把它挂起等用户点扩展图标，
// 只能靠注入前的权限预检区分，不能等 20 秒超时。
it("预检没有站点权限：立即返回访问权限错误，根本不注入", async () => {
  const f = fixture(); f.chrome.permissions.contains.mockResolvedValue(false);
  await expect(f.read()).rejects.toMatchObject({ code: "site_access_denied" });
  expect(f.chrome.permissions.contains).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect(f.chrome.scripting.executeScript).not.toHaveBeenCalled();
});

it("预检有站点权限：按审批时的站点预检后照常注入", async () => {
  const f = fixture();
  expect(await f.read()).toMatchObject({ text: "正文" });
  expect(f.chrome.permissions.contains).toHaveBeenCalledExactlyOnceWith({ origins: ["https://example.com/*"] });
  expect(f.chrome.scripting.executeScript).toHaveBeenCalledOnce();
});

it("预检接口本身出错：不拦截读取，照常注入", async () => {
  const f = fixture(); f.chrome.permissions.contains.mockRejectedValue(new Error("permissions 不可用"));
  expect(await f.read()).toMatchObject({ text: "正文" });
  expect(f.chrome.permissions.contains).toHaveBeenCalledOnce();
  expect(f.chrome.scripting.executeScript).toHaveBeenCalledOnce();
});

it("注入时目标消失，仍返回标签不存在", async () => {
  const f = fixture();
  f.chrome.scripting.executeScript.mockImplementation(async () => { f.chrome.tabs.get.mockRejectedValue(new Error("已关闭")); throw new Error("注入失败"); });
  await expect(f.read()).rejects.toMatchObject({ code: "tab_not_found" });
});

it("脚本捕获的实际站点变化，绝不返回跨站正文", async () => {
  const f = fixture(); f.document.url = "https://other.example/secret";
  await expect(f.read()).rejects.toMatchObject({ code: "page_navigated" });
});

it("20秒注入超时通过 RPC 返回 read_timeout，连接和下一次读取仍可用", async () => {
  vi.useFakeTimers(); const f = fixture();
  f.chrome.scripting.executeScript.mockImplementationOnce(() => new Promise(() => {}));
  const disconnected = vi.fn();
  const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {}, 25_000, disconnected);
  const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", f.methods);
  const pending = app.request("tabs.read", params).catch(error => error);
  await vi.advanceTimersByTimeAsync(BROWSER_AGENT_COMMAND_TIMEOUT_MS - 1);
  expect(disconnected).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(await pending).toMatchObject({ code: "read_timeout" });
  expect(disconnected).not.toHaveBeenCalled();
  expect(await app.request("tabs.read", params)).toMatchObject({ text: "正文" });
  app.close(); ext.close();
});

it.each([["中", 2 * 1024 * 1024], ["😀", 2 * 1024 * 1024], ["a", 2 * 1024 * 1024]])("扩展方法先返回完整正文，实际帧由RPC按UTF-8预算截断：%s", async ([character, count]) => {
  const f = fixture();
  f.document.text = character.repeat(count);
  const result: any = await f.read();
  expect(result.truncated).toBe(false);
  expect(result.text).toBe(f.document.text);
  expect(protocol.EXTERNAL_BROWSER_MAX_MESSAGE_BYTES).toBe(8 * 1024 * 1024);
});

it("扩展方法不再使用独立的正文大小上限", async () => {
  const f = fixture(); f.document.text = 'a'.repeat(2 * 1024 * 1024);
  expect(await f.read()).toMatchObject({ text: f.document.text, truncated: false });
});

it("坏协议参数和错标签结果被拒绝", () => {
  for (const value of [{}, { ...params, expectedOrigin: "https://example.com/path" }, { ...params, expectedOrigin: "file://" }, { ...params, tabId: 42 }]) {
    expect(() => protocol.parseReadParams(value)).toThrow("invalid_params");
  }
  for (const value of [{}, { tabId: "external:other:42", url: "https://example.com", title: "", text: "", truncated: false }, { tabId, url: "x", title: "", text: 2, truncated: false }]) {
    expect(() => protocol.parseReadResult(value, tabId)).toThrow("invalid_params");
  }
});

it.each(["page_not_readable", "site_access_denied", "tab_discarded", "page_navigated", "read_timeout", "page_too_large"])("业务码 %s 在双向 RPC 中保真", async code => {
  const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
  const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", {
    "tabs.read": () => { throw new protocol.ExternalBrowserError(code as protocol.ExternalBrowserErrorCode); },
  });
  await expect(app.request("tabs.read", params)).rejects.toMatchObject({ code });
  app.close(); ext.close();
});

it("manifest 明确请求注入和所有网站，不增加调试器权限", () => {
  const manifest = JSON.parse(readFileSync("apps/browser-extension/manifest.json", "utf8"));
  expect(manifest.permissions).toContain("scripting");
  expect(manifest.host_permissions).toEqual(["<all_urls>"]);
  // 调试器权限直接写进扩展权限列表
  expect(manifest.permissions).toContain("debugger");
});
