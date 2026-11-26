import { describe, expect, it } from "vitest";
import { ExternalBrowserServer } from "../apps/electron/main/browser/external/server";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import * as protocol from "@shared/browser/external/protocol";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 两侧都没有 tabs.opened 通知。
 * 网页自己开的新标签页不主动告诉模型，扩展照样把新页收进分组。
 *
 * 契约测试，同时加载两侧：
 * - FtAi 一侧：协议声明与服务端真实的通知注册表里都没有 tabs.opened；
 * - 扩展一侧：真实的分组与调试器会话，在页面开新页的每条路径上都不再发 tabs.opened，
 *   发出的每个通知都在 FtAi 服务端真实接受的清单里；新页照样收进分组。
 */

const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** FtAi 服务端真实接受的通知（注册表的键），不是测试里抄的一份。 */
function acceptedByFtAi(): string[] {
  const server = new ExternalBrowserServer({ socketPath: "unused", appVersion: "test", supported: false });
  return Object.keys(server.notifications);
}

function extensionSide() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const notes: { method: string; params: unknown }[] = [];
  sessions.attachNotifier((method, params) => notes.push({ method, params }));
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (url = "https://a.example/") => numeric((await call("tabs.open", { ...conv, url })).tabId);
  const listedIds = async () => ((await call("group.list", conv)).tabs as { id: string }[]).map((tab) => tab.id);
  return { f, notes, call, open, listedIds };
}

describe("协议版本与 tabs.opened 通知", () => {
  it("两侧共用的协议版本是 8", () => {
    expect(protocol.EXTERNAL_BROWSER_PROTOCOL_VERSION).toBe(8);
  });

  it("FtAi 接受的通知清单里没有 tabs.opened：协议声明与服务端注册表都没有，两者一致", () => {
    expect(protocol.EXTERNAL_BROWSER_NOTIFICATIONS.app).not.toContain("tabs.opened");
    const accepted = acceptedByFtAi();
    expect(accepted).not.toContain("tabs.opened");
    expect([...accepted].sort()).toEqual([...protocol.EXTERNAL_BROWSER_NOTIFICATIONS.app].sort());
  });
});

describe("扩展不再发 tabs.opened，新页照样收进分组", () => {
  type Scenario = [label: string, opens: (s: ReturnType<typeof extensionSide>, source: number) => Promise<number>];
  const scenarios: Scenario[] = [
    ["window.open / target=_blank（带 opener）", (s, source) => s.f.pageOpensTab(source, "https://popup.example/a")],
    ["链接打开（只有 onCreatedNavigationTarget）", (s, source) => s.f.linkOpensTab(source, "https://blank.example/b")],
    ["链接打开，两个事件都带来源", (s, source) => s.f.linkOpensTab(source, "https://blank.example/c", { withOpenerToo: true })],
    ["链接打开，onCreatedNavigationTarget 先到", (s, source) => s.f.linkOpensTab(source, "https://blank.example/d", { order: "target-first" })],
    ["window.open 弹出独立小窗", async (s, source) => (await s.f.pageOpensPopupWindow(source, "https://popup.example/e")).tabId],
    ["链接 / 脚本打开独立小窗", async (s, source) => (await s.f.linkOpensPopupWindow(source, "https://popup.example/f")).tabId],
  ];

  it.each(scenarios)("%s：新页列在本对话的分组里；扩展没发 tabs.opened，发出的通知都在 FtAi 接受的清单里", async (_label, opens) => {
    const s = extensionSide();
    const source = await s.open();
    const opened = await opens(s, source);
    await flush();
    expect(await s.listedIds()).toContain(id(opened));
    expect(s.notes.map((note) => note.method)).not.toContain("tabs.opened");
    const accepted = acceptedByFtAi();
    for (const note of s.notes) expect(accepted, `扩展发了 FtAi 不接受的通知 ${note.method}`).toContain(note.method);
  });

  it("一次完整的使用（挂调试器、对话框弹出、用户点取消、页面开新页）：发出的通知全在 FtAi 接受的清单里，没有 tabs.opened", async () => {
    const s = extensionSide();
    const tab = await s.open();
    await s.call("debugger.send", { ...conv, tabId: id(tab), method: "Page.getLayoutMetrics" });
    s.f.emit(tab, "Page.javascriptDialogOpening", { type: "confirm", message: "删除？" });
    s.f.emit(tab, "Page.javascriptDialogClosed", { result: false, userInput: "" });
    await s.f.pageOpensTab(tab, "https://popup.example/");
    s.f.userCancelsDebugger(tab);
    await flush();
    const methods = s.notes.map((note) => note.method);
    expect(methods).toEqual(expect.arrayContaining(["debugger.event", "debugger.detached"]));
    expect(methods).not.toContain("tabs.opened");
    const accepted = acceptedByFtAi();
    for (const method of methods) expect(accepted).toContain(method);
  });
});
