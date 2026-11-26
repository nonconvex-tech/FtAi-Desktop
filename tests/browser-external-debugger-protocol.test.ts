import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { browserExternalService } from "@/services/browser-external.service";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import * as protocol from "@shared/browser/external/protocol";
import { browserExternalIpc } from "@shared/ipc/browser-external";
import channels from "../apps/browser-extension/channels.json";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * Chrome 调试通道的协议契约：同时加载 FtAi 与扩展两侧，锁住版本号、方法表、通知、命令白名单、错误码，
 * 并用真实服务端 + 真实扩展方法跑一遍端到端（只替换 socket 和 Chrome）。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;

// debugger.resume：用户在同一轮里亲手发了消息，扩展清掉这个对话本轮的取消标记
const EXTENSION_METHODS = ["browser.info", "group.list", "tabs.open", "tabs.read", "tabs.close", "group.close", "debugger.send", "turn.end", "debugger.resume"];
// 协议 6 起没有 tabs.opened（网页自己开的新页不告诉模型）
const APP_NOTIFICATIONS = ["debugger.detached", "debugger.event"];
const NEW_ERROR_CODES = ["debugger_cancelled", "debugger_attach_failed", "dialog_pending", "command_not_allowed", "command_timeout"];

function extensionSide() {
  const f = createFakeDebuggerChrome(); f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  return { f, groups, sessions, methods };
}

describe("版本、方法表、通知", () => {
  it("协议版本是 8", () => {
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  });

  it("FtAi 提供的方法：握手 + ping 心跳；两侧一致", () => {
    expect([...protocol.EXTERNAL_BROWSER_METHODS.app].sort()).toEqual(["handshake", "ping"]);
    expect(Object.keys(createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn() })).sort()).toEqual(["handshake", "ping"]);
  });

  it("扩展提供的方法：分组的 6 个 + debugger.send + turn.end + debugger.resume，共 9 个；声明与实现一致", () => {
    expect([...protocol.EXTERNAL_BROWSER_METHODS.extension].sort()).toEqual([...EXTENSION_METHODS].sort());
    expect(Object.keys(extensionSide().methods).sort()).toEqual([...EXTENSION_METHODS].sort());
  });

  it("扩展发给 FtAi 的通知：debugger.event / debugger.detached（tabs.opened 已删）；FtAi 发给扩展的仍只有 connection.superseded", () => {
    expect([...protocol.EXTERNAL_BROWSER_NOTIFICATIONS.app].sort()).toEqual(APP_NOTIFICATIONS);
    expect([...protocol.EXTERNAL_BROWSER_NOTIFICATIONS.extension]).toEqual(["connection.superseded"]);
    const server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "t", supported: false });
    expect(Object.keys(server.notifications).sort()).toEqual(APP_NOTIFICATIONS);
    const connection = new BrowserExtensionConnection({} as never, "host", "Chrome/140");
    expect(Object.keys(connection.notifications).sort()).toEqual(["connection.superseded"]);
  });

  it("新增的 IPC 通道：动作与一轮结束", () => {
    expect(browserExternalIpc).toMatchObject({ act: { channel: "browser_external_act" }, turnEnd: { channel: "browser_external_turn_end" } });
  });

  // 当前协议 8：7 是旧版本，9 是更新的版本
  it("协议 7 的旧扩展握手时，提示升级扩展；协议 9 的新扩展提示升级 FtAi", () => {
    const app = createAppMethods({ channel: "dev", appVersion: "t", onHandshake: vi.fn() });
    const handshake = (protocolVersion: number) => app.handshake({ protocolVersion, extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: "i", browser: { name: "Chrome", version: "140" } });
    expect(() => handshake(7)).toThrow(expect.objectContaining({ code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: 7 } }));
    expect(() => handshake(9)).toThrow(expect.objectContaining({ code: "protocol_version_mismatch", params: { appProtocolVersion: 8, extensionProtocolVersion: 9 } }));
  });
});

describe("tabs.navigate 已删除（按网址导航、前进后退都走调试器）", () => {
  it("协议方法表和扩展实现里都没有它", () => {
    expect(protocol.EXTERNAL_BROWSER_METHODS.extension).not.toContain("tabs.navigate");
    expect(extensionSide().methods).not.toHaveProperty("tabs.navigate");
  });

  it("经 RPC 调它得到失败（方法不存在），不碰 Chrome 的导航、前进、后退", async () => {
    const s = extensionSide();
    const opened = await s.methods["tabs.open"]({ ...conv, url: "https://a.example/" }) as { tabId: string };
    s.f.chrome.tabs.update.mockClear();
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", s.methods);
    for (const params of [{ url: "https://b.example/" }, { direction: "back" }]) {
      await expect(app.request("tabs.navigate", { ...conv, tabId: opened.tabId, ...params })).rejects.toBeInstanceOf(Error);
    }
    expect(s.f.chrome.tabs.update).not.toHaveBeenCalled();
    expect(s.f.chrome.tabs.goBack).not.toHaveBeenCalled();
    expect(s.f.chrome.tabs.goForward).not.toHaveBeenCalled();
    app.close(); ext.close();
  });
});

describe("旧导航通道已一起删除", () => {
  it("协议不再导出 parseNavigateParams，IPC 常量里没有 navigateTab", () => {
    expect(protocol).not.toHaveProperty("parseNavigateParams");
    expect(browserExternalIpc).not.toHaveProperty("navigateTab");
    expect(Object.values(browserExternalIpc).map((contract) => contract.channel)).not.toContain("browser_external_navigate");
  });

  it("服务端和渲染层服务上没有 navigateTab", () => {
    expect(ExternalBrowserServer.prototype).not.toHaveProperty("navigateTab");
    expect(browserExternalService).not.toHaveProperty("navigateTab");
  });
});

describe("分组列表里的「是小窗」标记", () => {
  it("parseGroupListResult 保留 isPopupWindow；缺省或 false 都合法；不是布尔值就是坏数据", () => {
    const tab = { id: id(42), title: "t", url: "https://a.example/", handedOverOrigin: null };
    const parsed = protocol.parseGroupListResult({ tabs: [{ ...tab, isPopupWindow: true }, tab, { ...tab, isPopupWindow: false }] }, "inst-a").tabs as any[];
    expect(parsed[0].isPopupWindow).toBe(true);
    expect(parsed[1].isPopupWindow ?? false).toBe(false);
    expect(parsed[2].isPopupWindow ?? false).toBe(false);
    expect(() => protocol.parseGroupListResult({ tabs: [{ ...tab, isPopupWindow: "yes" }] }, "inst-a")).toThrow(expect.objectContaining({ code: "invalid_params" }));
  });
});

describe("命令白名单（两侧共用同一份）", () => {
  const core = [
    "Accessibility.getFullAXTree", "DOM.getBoxModel", "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
    "Page.captureScreenshot", "Page.getNavigationHistory", "Page.navigateToHistoryEntry", "Page.handleJavaScriptDialog",
    "Page.close",   // 模型关页走 Page.close
    // 内置下拉选择、遮挡检测、等文字用到的脚本类命令也放行（防的是误用网络/存储等类别）
    "Runtime.callFunctionOn", "Runtime.evaluate", "DOM.resolveNode",
    // Chrome 上传要用 DOM.setFileInputFiles
    "DOM.setFileInputFiles",
  ];
  const forbidden = ["Network.enable", "Network.getCookies", "Storage.getCookies", "DOMStorage.getDOMStorageItems", "Page.setDownloadBehavior", "Fetch.enable", "Browser.close", "Target.createTarget"];

  it("协议里导出白名单；核心命令在里面，不该有的不在", () => {
    const list = protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[];
    expect(Array.isArray(list)).toBe(true);
    for (const method of core) expect(list).toContain(method);
    for (const method of forbidden) expect(list).not.toContain(method);
    expect(new Set(list).size).toBe(list.length);
  });

  it("扩展对白名单里的每一条都放行，对表外的命令一律拒绝（两侧口径一致）", async () => {
    const s = extensionSide();
    const tab = Number(((await s.methods["tabs.open"]({ ...conv, url: "https://a.example/" })) as { tabId: string }).tabId.split(":")[2]);
    for (const method of protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[]) {
      await expect(s.methods["debugger.send"]({ ...conv, tabId: id(tab), method })).resolves.toBeDefined();
    }
    for (const method of forbidden) {
      await expect(s.methods["debugger.send"]({ ...conv, tabId: id(tab), method })).rejects.toMatchObject({ code: "command_not_allowed" });
    }
  });
});

describe("错误码在双向 RPC 里保真", () => {
  it.each(NEW_ERROR_CODES)("%s：带参数原样传回，不会被降级成 invalid_params", async code => {
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", {
      boom: () => { throw new protocol.ExternalBrowserError(code as protocol.ExternalBrowserErrorCode, { type: "confirm", message: "确定吗" }); },
    });
    await expect(app.request("boom")).rejects.toMatchObject({ code, params: expect.objectContaining({ type: "confirm", message: "确定吗" }) });
    app.close(); ext.close();
  });

  it("no_history 仍然保真（FtAi 侧前进后退没有历史时使用）", async () => {
    const app = new ExternalBrowserRpc(message => { void ext.receive(message); }, "app", {});
    const ext = new ExternalBrowserRpc(message => { void app.receive(message); }, "ext", { boom: () => { throw new protocol.ExternalBrowserError("no_history"); } });
    await expect(app.request("boom")).rejects.toMatchObject({ code: "no_history" });
    app.close(); ext.close();
  });
});

describe("端到端：真实 FtAi 服务端 + 真实扩展方法", () => {
  class MemorySocket extends EventEmitter {
    destroyed = false; writableEnded = false; writableLength = 0;
    onWrite: (message: any) => void = () => {};
    write(line: string) { this.onWrite(JSON.parse(line)); }
    destroy() { if (!this.destroyed) { this.destroyed = true; this.emit("close"); } }
    end(callback?: () => void) { this.writableEnded = true; callback?.(); }
    receive(message: unknown) { this.emit("data", Buffer.from(JSON.stringify(message) + "\n")); }
  }
  let server: ExternalBrowserServer;
  beforeEach(() => { server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test" }); });
  afterEach(async () => { await server.stop(); });

  async function link() {
    const s = extensionSide();
    const socket = new MemorySocket();
    const ext = new ExternalBrowserRpc(message => socket.receive(message), "ext", s.methods);
    socket.onWrite = message => { void ext.receive(message); };
    s.sessions.attachNotifier((method, params) => ext.notify(method, params));
    (server as any).accept(socket);
    await ext.request("handshake", { protocolVersion: protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION, extensionId: channels.dev.extensionId, extensionVersion: "0.1.0", instanceId: info.instanceId, browser: { name: "Chrome", version: "140" } });
    await vi.waitFor(() => expect(server.getStatus().state).toBe("connected"));
    return s;
  }
  const openTab = async () => (await server.openTab({ ...conv, url: "https://a.example/" })).tabId;

  it("debugger.send：命令经服务端到扩展，Chrome 的结果原样回来；调试器只挂一次", async () => {
    const s = await link(); const tabId = await openTab();
    s.f.responses.set("Page.getLayoutMetrics", { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    const first = await server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    await server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    expect(first).toEqual({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    expect(s.f.chrome.debugger.attach).toHaveBeenCalledTimes(1);
  });

  it("turn.end：扩展卸掉本对话的调试器", async () => {
    const s = await link(); const tabId = await openTab();
    await server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    expect(s.f.attached.size).toBe(1);
    await server.turnEnd({ conversationId: conv.conversationId });
    expect(s.f.attached.size).toBe(0);
  });

  it("扩展的业务错误带着参数回到 FtAi：dialog_pending（类型与文字）、command_not_allowed、tab_not_in_group", async () => {
    const s = await link(); const tabId = await openTab(); const numeric = Number(tabId.split(":")[2]);
    await server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    s.f.emit(numeric, "Page.javascriptDialogOpening", { type: "alert", message: "保存成功", url: "https://a.example/" });
    await expect(server.debuggerSend({ ...conv, tabId, method: "Input.dispatchMouseEvent" })).rejects.toMatchObject({ code: "dialog_pending", params: expect.objectContaining({ type: "alert", message: "保存成功" }) });
    await expect(server.debuggerSend({ ...conv, tabId, method: "Network.getCookies" })).rejects.toMatchObject({ code: "command_not_allowed" });
    const mine = s.f.userTab("https://user.example/");
    await expect(server.debuggerSend({ ...conv, tabId: id(mine), method: "Page.getLayoutMetrics" })).rejects.toMatchObject({ code: "tab_not_in_group" });
  });

  // 页面开了新标签页不通知 FtAi；新页照样收进分组，列分组看得到
  it("扩展的通知到达 FtAi 订阅者：用户点取消、对话框弹出；页面开了新标签页不再通知，但列分组照样列出新页", async () => {
    const s = await link(); const tabId = await openTab(); const numeric = Number(tabId.split(":")[2]);
    const events: any[] = []; server.subscribeDebugger(event => events.push(event));
    await server.debuggerSend({ ...conv, tabId, method: "Page.getLayoutMetrics" });
    s.f.emit(numeric, "Page.javascriptDialogOpening", { type: "confirm", message: "删除？" });
    s.f.userCancelsDebugger(numeric);
    const popup = await s.f.pageOpensTab(numeric, "https://popup.example/");
    await vi.waitFor(async () => expect((await server.groupList(conv)).tabs.map((tab: { id: string }) => tab.id)).toContain(id(popup)));
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(events).toEqual([
      { kind: "event", tabId, method: "Page.javascriptDialogOpening", params: { type: "confirm", message: "删除？" } },
      // detached 事件带上对话 ID，FtAi 用它把「用户点了取消」记到对应对话
      { kind: "detached", tabId, reason: "canceled_by_user", conversationId: conv.conversationId },
    ]);
  });
});
