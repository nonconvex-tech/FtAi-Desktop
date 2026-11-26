import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { registerBrowserExternalIpc } from "../apps/electron/main/ipc/browser-external.ipc";
import { browserExternalService } from "@/services/browser-external.service";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import * as protocol from "@shared/browser/external/protocol";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import channels from "../apps/browser-extension/channels.json";
import { createFakeChrome } from "./helpers/fake-chrome-groups";

/**
 * 以对话分组为边界的协议契约：同时加载主进程与扩展两侧，锁住方法名、参数、返回、错误码与版本号。
 */
const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => Promise<any>>() }));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => handlers.set(name, fn) }, BrowserWindow: { getAllWindows: () => [] } }));

const conv = { conversationId: "session-1", title: "季度复盘" };
const tabId = "external:instance-a:42";

describe("版本、方法表与 IPC 通道", () => {
  // 协议 6 删掉 tabs.opened 通知，7 加了 Chrome 上传，8 是当前版本；方法表都没变
  it("协议版本是 8；两侧的方法表一致，旧的「列出全部标签页」「切换标签页」已删除", () => {
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
    // 按网址导航统一走调试器，协议 5 删掉 tabs.navigate；之后新增 debugger.resume
    const extensionMethods = ["browser.info", "group.list", "tabs.open", "tabs.read", "tabs.close", "group.close", "debugger.send", "turn.end", "debugger.resume"];
    expect(protocol.EXTERNAL_BROWSER_METHODS.extension).not.toContain("tabs.navigate");
    expect([...protocol.EXTERNAL_BROWSER_METHODS.extension].sort()).toEqual([...extensionMethods].sort());
    const f = createFakeChrome();
    const methods = createExtensionMethods(f.chrome, { instanceId: "instance-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" });
    expect(Object.keys(methods).sort()).toEqual([...extensionMethods].sort());
    expect(Object.keys(createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn() })).sort()).toEqual(["handshake", "ping"]);
  });

  it("IPC 通道换成以分组为边界的一组，旧的列页、切页通道已删除", () => {
    expect(browserExternalIpc).toMatchObject({
      groupList: { channel: "browser_external_group_list" }, openTab: { channel: "browser_external_open" },
      readTab: { channel: "browser_external_read" },
      closeTab: { channel: "browser_external_close" }, closeGroup: { channel: "browser_external_group_close" },
    });
    // 旧导航通道随 tabs.navigate 一起删
    expect(browserExternalIpc).not.toHaveProperty("navigateTab");
    expect(Object.values(browserExternalIpc).map((contract) => contract.channel)).not.toContain("browser_external_navigate");
    expect(browserExternalIpc).not.toHaveProperty("listTabs");
    expect(browserExternalIpc).not.toHaveProperty("activateTab");
  });

  it("协议 3 的旧扩展握手时，提示升级扩展（当前协议 8）", () => {
    const app = createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn() });
    expect(() => app.handshake({ protocolVersion: 3, extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "i", browser: { name: "Chrome", version: "140" } }))
      .toThrow(expect.objectContaining({ code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: 3 } }));
  });
});

describe("参数与返回的校验（两侧共用）", () => {
  it("对话参数：对话 ID 必须是非空、无控制字符、不超过 200 字的字符串；标题必须是字符串", () => {
    expect(protocol.parseGroupParams(conv)).toEqual(conv);
    for (const bad of [{ title: "t" }, { conversationId: "", title: "t" }, { conversationId: "a\nb", title: "t" }, { conversationId: "x".repeat(201), title: "t" }, { conversationId: "s", title: 1 }, null]) {
      expect(() => protocol.parseGroupParams(bad)).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("打开：地址必须是完整的 http(s) 地址", () => {
    expect(protocol.parseOpenParams({ ...conv, url: "https://a.example/x?y=1" })).toEqual({ ...conv, url: "https://a.example/x?y=1" });
    for (const url of ["chrome://settings", "file:///etc/passwd", "javascript:alert(1)", "/relative", 42]) {
      expect(() => protocol.parseOpenParams({ ...conv, url })).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("读取参数带上对话与审批时冻结的站点", () => {
    const params = { ...conv, tabId, expectedOrigin: "https://a.example" };
    expect(protocol.parseReadParams(params)).toEqual(params);
    expect(() => protocol.parseReadParams({ tabId, expectedOrigin: "https://a.example" })).toThrow(expect.objectContaining({ code: "invalid_params" }));
  });

  it("分组列表：每项的 ID 必须属于当前实例，拖入站点只能是 null 或规范站点", () => {
    const tab = { id: tabId, title: "t", url: "https://a.example/", handedOverOrigin: null };
    expect(protocol.parseGroupListResult({ tabs: [tab, { ...tab, handedOverOrigin: "https://user.example" }] }, "instance-a").tabs).toHaveLength(2);
    for (const bad of [{ ...tab, id: "external:other:42" }, { ...tab, handedOverOrigin: "https://user.example/path" }, { ...tab, handedOverOrigin: undefined }]) {
      expect(() => protocol.parseGroupListResult({ tabs: [bad] }, "instance-a")).toThrow(expect.objectContaining({ code: "invalid_params" }));
    }
  });

  it("导航结果、关闭结果、收尾结果", () => {
    expect(protocol.parseNavigationResult({ tabId, url: "https://a.example/", title: "t" }, "instance-a")).toEqual({ tabId, url: "https://a.example/", title: "t" });
    expect(() => protocol.parseNavigationResult({ tabId: "external:other:1", url: "u", title: "t" }, "instance-a")).toThrow();
    expect(protocol.parseCloseResult({ tabId, result: "released" }, tabId)).toEqual({ tabId, result: "released" });
    expect(() => protocol.parseCloseResult({ tabId, result: "deleted" }, tabId)).toThrow();
    expect(protocol.parseGroupCloseResult({ closed: 2, released: 0 })).toEqual({ closed: 2, released: 0 });
    expect(() => protocol.parseGroupCloseResult({ closed: -1, released: 0 })).toThrow();
  });

  it("新错误码 tab_not_in_group 在双向 RPC 中保真", async () => {
    const f = createFakeChrome(); f.addWindow();
    const methods = createExtensionMethods(f.chrome, { instanceId: "instance-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" });
    const mine = f.userTab("https://user.example/");
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", methods);
    await expect(app.request("tabs.close", { ...conv, tabId: `external:instance-a:${mine}` })).rejects.toMatchObject({ code: "tab_not_in_group" });
    app.close(); ext.close();
  });

  it("no_history 的错误码在双向 RPC 中保真，不会被降级成参数错误（FtAi 侧前进后退没有历史时使用）", async () => {
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", { boom: () => { throw new protocol.ExternalBrowserError("no_history"); } });
    await expect(app.request("boom")).rejects.toMatchObject({ code: "no_history" });
    app.close(); ext.close();
  });
});

describe("主进程服务端到端（真实 server、RPC、IPC 与渲染层服务，只替换 socket）", () => {
  class MemorySocket extends EventEmitter {
    destroyed = false; writableEnded = false; writableLength = 0;
    messages: any[] = [];
    write(line: string) { this.messages.push(JSON.parse(line)); }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
    end(callback?: () => void) { this.writableEnded = true; callback?.(); }
    receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
  }
  let server: ExternalBrowserServer;
  async function host() {
    const socket = new MemorySocket();
    (server as any).accept(socket);
    socket.receive({ jsonrpc: "2.0", id: "ext-1", method: "handshake", params: { protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION,
      extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "instance-a", browser: { name: "Chrome", version: "140" } } });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.getStatus().state).toBe("connected"); socket.messages.length = 0;
    return socket;
  }
  beforeEach(() => {
    vi.useFakeTimers(); handlers.clear();
    server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" });
    registerBrowserExternalIpc(server);
    vi.stubGlobal("window", { electronAPI: { invoke: (channel: string, payload: unknown) => handlers.get(channel)!({}, payload) } });
  });
  afterEach(async () => { await server.stop(); vi.useRealTimers(); vi.unstubAllGlobals(); });

  it.each([
    ["groupList", "group.list", conv, { tabs: [{ id: tabId, title: "t", url: "https://a.example/", handedOverOrigin: null }] }],
    ["openTab", "tabs.open", { ...conv, url: "https://a.example/" }, { tabId, url: "https://a.example/", title: "t" }],
    ["readTab", "tabs.read", { ...conv, tabId, expectedOrigin: "https://a.example" }, { tabId, url: "https://a.example/", title: "t", text: "正文", truncated: false }],
    ["closeTab", "tabs.close", { ...conv, tabId }, { tabId, result: "closed" }],
    ["closeGroup", "group.close", { conversationId: "session-1" }, { closed: 1, released: 0 }],
  ] as const)("%s：参数原样到达扩展的 %s，结果原样回到渲染层", async (serviceMethod, rpcMethod, params, result) => {
    const socket = await host();
    const pending = (browserExternalService as any)[serviceMethod](params).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(socket.messages[0]).toMatchObject({ method: rpcMethod, params });
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result });
    expect(await pending).toEqual({ ok: true, data: result });
  });

  it("旧实例的标签页 ID 在主进程就被拒绝，不发给扩展", async () => {
    const socket = await host();
    expect(await browserExternalService.closeTab({ ...conv, tabId: "external:old:1" })).toMatchObject({ ok: false, error: { code: "tab_not_found" } });
    expect(socket.messages).toHaveLength(0);
  });

  it("扩展返回 tab_not_in_group 时，渲染层拿到同一个错误码", async () => {
    const socket = await host();
    const pending = browserExternalService.readTab({ ...conv, tabId, expectedOrigin: "https://a.example" });
    await vi.advanceTimersByTimeAsync(0);
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, error: { code: -32000, message: "tab_not_in_group", data: { code: "tab_not_in_group" } } });
    expect(await pending).toMatchObject({ ok: false, error: { code: "tab_not_in_group" } });
  });

  it("打开和导航要等页面加载，用 25 秒兜底而不是 10 秒查询兜底", async () => {
    const socket = await host();
    const pending = server.openTab({ ...conv, url: "https://a.example/" }).catch(error => error);
    await vi.advanceTimersByTimeAsync(10_001);
    expect(server.getStatus().state).toBe("connected");
    socket.receive({ jsonrpc: "2.0", id: socket.messages[0].id, result: { tabId, url: "https://a.example/", title: "t" } });
    expect(await pending).toEqual({ tabId, url: "https://a.example/", title: "t" });
  });
});
