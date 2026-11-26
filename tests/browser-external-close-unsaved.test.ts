import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import * as protocol from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 关有未保存内容的页：chrome.tabs.remove 弹「离开此网站？」后不返回，
 * 不处理的话 FtAi 10 秒请求超时会断开整条连接。
 * - 模型主动关页：先挂调试器、用 Page.close（走页面的 beforeunload）；弹「离开此网站？」时这次关闭不算成功，交给模型处理；
 * - 删除 / 归档对话（group.close）：有未保存内容的页按「留下」处理并移出分组，其余照常关；
 * - 无论哪种情况，请求都在 10 秒之内返回，不能断连。
 * 关页走哪一层：模型关页由 FtAi 动作层 act({kind:"close"}) 经 debugger.send 发 Page.close（见 6-agent / 6-tool）；
 * 本文件锁扩展侧：白名单、Page.close 的行为、tabs.close / group.close 的时限与结果。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const settle = () => vi.advanceTimersByTimeAsync(0);
function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: any } = { done: false };
  promise.then(value => { state.done = true; state.value = value; }, error => { state.done = true; state.error = error; });
  return state;
}

function setup() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const notes: { method: string; params: any }[] = [];
  sessions.attachNotifier((method, params) => notes.push({ method, params }));
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (url = "https://a.example/") => numeric((await call("tabs.open", { ...conv, url })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>) => call("debugger.send", { ...conv, tabId: id(tabId), method, ...(params ? { params } : {}) });
  const listed = async () => ((await call("group.list", conv)).tabs as any[]).map(tab => tab.id);
  return { f, groups, methods, call, open, send, notes, listed };
}

describe("白名单", () => {
  it("命令白名单包含 Page.close（模型关页用）；扩展放行它", async () => {
    expect(protocol.EXTERNAL_BROWSER_DEBUGGER_COMMANDS).toContain("Page.close");
    const s = setup(); const tab = await s.open();
    await expect(s.send(tab, "Page.close")).resolves.toBeDefined();
  });
});

describe("模型主动关页：Page.close", () => {
  it("没有未保存内容：页面被关掉，之后不再列出；记录被清掉（再收尾时不会把它算进去）", async () => {
    const s = setup(); const tab = await s.open(); const keep = await s.open("https://keep.example/");
    await s.send(tab, "Page.close"); await settle();
    expect(s.f.tabs.has(tab)).toBe(false);
    expect(await s.listed()).toEqual([id(keep)]);
    const record = (s.f.local.ftaiConversationGroups as Record<string, { agentTabIds: number[] }>)[conv.conversationId];
    expect(record.agentTabIds).not.toContain(tab);                      // 记录里不再有这个 ID
    // group.close 走 Page.close（假 Chrome 用 setTimeout(0) 关页），假定时器下要推进时间
    const closing = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.value).toEqual({ closed: 1, released: 0 });
  });

  it("没有未保存内容：关页后调试器随页面一起没了，不留会话；一轮结束不报错", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.close"); await settle();
    expect(s.f.attached.has(tab)).toBe(false);
    await expect(s.call("turn.end", { conversationId: conv.conversationId })).resolves.toBeDefined();
  });

  it("有未保存内容：Page.close 立即返回，页面保留，弹出的「离开此网站？」（beforeunload）转发给 FtAi", async () => {
    const s = setup(); const tab = await s.open(); s.f.markUnsaved(tab);
    const closing = track(s.send(tab, "Page.close"));
    await vi.advanceTimersByTimeAsync(100);
    expect(closing.done).toBe(true); expect(closing.error).toBeUndefined();
    expect(s.f.tabs.has(tab)).toBe(true);
    expect(s.notes.filter(note => note.method === "debugger.event").map(note => note.params)).toContainEqual(expect.objectContaining({ tabId: id(tab), method: "Page.javascriptDialogOpening", params: expect.objectContaining({ type: "beforeunload" }) }));
  });

  it("有未保存内容：之后其他命令按「有对话框未处理」报 dialog_pending（类型 beforeunload）", async () => {
    const s = setup(); const tab = await s.open(); s.f.markUnsaved(tab);
    await s.send(tab, "Page.close"); await settle();
    await expect(s.send(tab, "Input.dispatchMouseEvent")).rejects.toMatchObject({ code: "dialog_pending", params: { type: "beforeunload" } });
  });

  it("在对话框上 accept：页面被关掉，记录清掉", async () => {
    const s = setup(); const tab = await s.open(); s.f.markUnsaved(tab);
    await s.send(tab, "Page.close"); await settle();
    await s.send(tab, "Page.handleJavaScriptDialog", { accept: true }); await settle();
    expect(s.f.tabs.has(tab)).toBe(false);
    expect(await s.listed()).toEqual([]);
  });

  it("在对话框上 dismiss：页面保留，之后命令恢复正常", async () => {
    const s = setup(); const tab = await s.open(); s.f.markUnsaved(tab);
    await s.send(tab, "Page.close"); await settle();
    await s.send(tab, "Page.handleJavaScriptDialog", { accept: false }); await settle();
    expect(s.f.tabs.has(tab)).toBe(true);
    expect(await s.listed()).toContain(id(tab));
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
  });

  it("关页前页面不在本对话分组：tab_not_in_group，不挂调试器", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/");
    await expect(s.send(mine, "Page.close")).rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(s.f.chrome.debugger.attach).not.toHaveBeenCalled();
  });
});

describe("拖进来的页照旧只移出分组，不经调试器", () => {
  it("tabs.close 拖入页：released，页面还在，没挂调试器", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await settle();
    s.f.chrome.debugger.attach.mockClear();
    expect(await s.call("tabs.close", { ...conv, tabId: id(mine) })).toEqual({ tabId: id(mine), result: "released" });
    expect(s.f.tabs.has(mine)).toBe(true);
    expect(s.f.chrome.debugger.attach).not.toHaveBeenCalled();
  });
});

describe("tabs.close 遇到未保存内容：10 秒之内返回", () => {
  it.each([["FtAi 开的页", "agent"], ["小窗页", "popup"]])("%s：不再一直不返回，请求在 9.999 秒之内落定且不抛错", async (_label, kind) => {
    const s = setup(); const opener = await s.open();
    let tab = opener;
    if (kind === "popup") tab = (await s.f.pageOpensPopupWindow(opener, "https://popup.example/")).tabId;
    await settle();
    s.f.markUnsaved(tab);
    const closing = track(s.call("tabs.close", { ...conv, tabId: id(tab) }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.done).toBe(true);
    expect(closing.error).toBeUndefined();
    expect(s.f.tabs.has(tab)).toBe(true);                 // 页面没关，草稿还在
  });

  it("守卫：没有未保存内容的 FtAi 开的页照常关掉（closed）", async () => {
    const s = setup(); const tab = await s.open();
    expect(await s.call("tabs.close", { ...conv, tabId: id(tab) })).toEqual({ tabId: id(tab), result: "closed" });
    expect(s.f.tabs.has(tab)).toBe(false);
  });
});

describe("group.close 遇到未保存内容", () => {
  async function scenario() {
    const s = setup();
    const normal = await s.open("https://normal.example/");
    const dirty = await s.open("https://dirty.example/");
    const popup = (await s.f.pageOpensPopupWindow(normal, "https://popup.example/")).tabId; await settle();
    const dirtyPopup = (await s.f.pageOpensPopupWindow(normal, "https://popup2.example/")).tabId; await settle();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, s.f.tabs.get(normal)!.groupId); await settle();
    s.f.markUnsaved(dirty); s.f.markUnsaved(dirtyPopup);
    return { s, normal, dirty, popup, dirtyPopup, mine };
  }

  it("整个 group.close 在 9.999 秒之内返回；没有未保存内容的页关掉计入 closed，有的页不关、移出分组计入 released（含拖入页）", async () => {
    const { s, normal, dirty, popup, dirtyPopup, mine } = await scenario();
    const closing = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.done).toBe(true);
    expect(closing.error).toBeUndefined();
    expect(closing.value).toEqual({ closed: 2, released: 3 });        // closed: 普通页 + 普通小窗页；released: 未保存的页 + 未保存的小窗页 + 拖入页
    expect(s.f.tabs.has(normal)).toBe(false); expect(s.f.tabs.has(popup)).toBe(false);
    expect(s.f.tabs.has(dirty)).toBe(true); expect(s.f.tabs.has(dirtyPopup)).toBe(true); expect(s.f.tabs.has(mine)).toBe(true);
    expect(s.f.tabs.get(dirty)?.groupId).toBe(-1); expect(s.f.tabs.get(mine)?.groupId).toBe(-1);   // 都移出了分组，留给用户
  });

  it("弹窗按「留下」处理：没有对未保存的页点过「离开」（不 accept），收尾后不留调试器", async () => {
    const { s, dirty } = await scenario();
    const closing = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.done).toBe(true);
    const dialogAnswers = s.f.commands.filter(item => item.method === "Page.handleJavaScriptDialog").map(item => item.params?.accept);
    expect(dialogAnswers).not.toContain(true);
    expect(s.f.tabs.has(dirty)).toBe(true);
    expect(s.f.attached.size).toBe(0);
  });

  it("记录被清掉：再次 group.close 什么都不剩", async () => {
    const { s } = await scenario();
    const first = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999); expect(first.done).toBe(true);
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 0, released: 0 });
    expect(await s.call("group.list", conv)).toEqual({ tabs: [] });
  });

  // FtAi 开的页一律先挂调试器、用 Page.close 关；拖进来的页照旧只移出分组、不挂调试器
  it("没有任何未保存内容：FtAi 开的页先挂调试器再 Page.close 关掉（closed），拖入页释放（released），收尾后不留调试器，也不调用 tabs.remove", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open("https://b.example/");
    const mine = s.f.userTab("https://user.example/"); s.f.dragIntoGroup(mine, s.f.tabs.get(a)!.groupId); await settle();
    s.f.chrome.debugger.attach.mockClear(); s.f.chrome.tabs.remove.mockClear(); s.f.order.length = 0;
    const closing = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.value).toEqual({ closed: 2, released: 1 });
    for (const tab of [a, b]) {
      expect(s.f.order.indexOf(`attach:${tab}`)).toBeGreaterThanOrEqual(0);
      expect(s.f.order.indexOf(`attach:${tab}`)).toBeLessThan(s.f.order.indexOf(`command:${tab}:Page.close`));
      expect(s.f.tabs.has(tab)).toBe(false);
    }
    expect(s.f.chrome.debugger.attach.mock.calls.map(([target]) => target.tabId).sort()).toEqual([a, b].sort());   // 拖入页没挂
    expect(s.f.chrome.tabs.remove).not.toHaveBeenCalled();
    expect(s.f.tabs.has(mine)).toBe(true);
    expect(s.f.attached.size).toBe(0);
  });
});

describe("归档时不残留「离开此网站？」确认框", () => {
  async function scenario() {
    const s = setup();
    const normal = await s.open("https://normal.example/");
    const dirty = await s.open("https://dirty.example/");
    const popup = (await s.f.pageOpensPopupWindow(normal, "https://popup.example/")).tabId; await settle();
    const dirtyPopup = (await s.f.pageOpensPopupWindow(normal, "https://popup2.example/")).tabId; await settle();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, s.f.tabs.get(normal)!.groupId); await settle();
    s.f.markUnsaved(dirty); s.f.markUnsaved(dirtyPopup);
    s.f.chrome.tabs.remove.mockClear(); s.f.chrome.debugger.attach.mockClear(); s.f.order.length = 0;
    return { s, normal, dirty, popup, dirtyPopup, mine };
  }
  const run = async (s: ReturnType<typeof setup>) => {
    const closing = track(s.call("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    return closing;
  };
  const removedIds = (s: ReturnType<typeof setup>) => s.f.chrome.tabs.remove.mock.calls.flatMap(([ids]) => [ids].flat());

  it("Chrome 里不残留确认框，对有未保存内容的页不调用 chrome.tabs.remove（真实 Chrome 里它引发的确认框事后点不掉）", async () => {
    const { s, dirty, dirtyPopup } = await scenario();
    const closing = await run(s);
    expect(closing.done).toBe(true);
    expect(s.f.residualConfirms.size).toBe(0);
    expect(removedIds(s)).not.toContain(dirty); expect(removedIds(s)).not.toContain(dirtyPopup);
  });

  it("所有 FtAi 开的页（普通页、未保存页、普通小窗页、未保存小窗页）都是先挂调试器、再发 Page.close", async () => {
    const { s, normal, dirty, popup, dirtyPopup } = await scenario();
    await run(s);
    for (const tab of [normal, dirty, popup, dirtyPopup]) {
      const attach = s.f.order.indexOf(`attach:${tab}`); const close = s.f.order.indexOf(`command:${tab}:Page.close`);
      expect(attach, `attach ${tab}`).toBeGreaterThanOrEqual(0);
      expect(close, `Page.close ${tab}`).toBeGreaterThan(attach);
    }
  });

  it("未保存的页：弹出 beforeunload 后当场经调试器按「留下」处理（Page.handleJavaScriptDialog accept:false），在 Page.close 之后；页面保留、移出分组", async () => {
    const { s, dirty, dirtyPopup } = await scenario();
    const closing = await run(s);
    for (const tab of [dirty, dirtyPopup]) {
      const answers = s.f.commands.filter(item => item.tabId === tab && item.method === "Page.handleJavaScriptDialog");
      expect(answers.map(item => item.params?.accept), `tab ${tab}`).toEqual([false]);
      expect(s.f.order.indexOf(`command:${tab}:Page.handleJavaScriptDialog`)).toBeGreaterThan(s.f.order.indexOf(`command:${tab}:Page.close`));
      expect(s.f.tabs.has(tab)).toBe(true);
    }
    expect(s.f.tabs.get(dirty)?.groupId).toBe(-1);
    expect(closing.value).toEqual({ closed: 2, released: 3 });         // 普通页 + 普通小窗页关掉；未保存页、未保存小窗页、拖入页释放
  });

  it("没有未保存内容的页：Page.close 关掉计入 closed，记录清掉（再收尾什么都不剩）", async () => {
    const { s, normal, popup } = await scenario();
    await run(s);
    expect(s.f.tabs.has(normal)).toBe(false); expect(s.f.tabs.has(popup)).toBe(false);
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 0, released: 0 });
  });

  it("收尾后不残留调试器；拖进来的页不挂调试器、不发 Page.close", async () => {
    const { s, mine } = await scenario();
    await run(s);
    expect(s.f.attached.size).toBe(0);
    expect(s.f.chrome.debugger.attach.mock.calls.map(([target]) => target.tabId)).not.toContain(mine);
    expect(s.f.commands.filter(item => item.tabId === mine)).toEqual([]);
  });

  it("挂不上调试器的页（普通页）：退回原做法 tabs.remove，照常关掉计入 closed，整个 group.close 仍在 9.999 秒内返回", async () => {
    const { s, normal } = await scenario();
    s.f.failAttach(normal, "Cannot attach to this target.");
    const closing = await run(s);
    expect(closing.done).toBe(true); expect(closing.error).toBeUndefined();
    expect(removedIds(s)).toContain(normal);
    expect(s.f.tabs.has(normal)).toBe(false);
    expect(closing.value).toEqual({ closed: 2, released: 3 });
  });

  it("挂不上调试器的页（未保存页）：退回 tabs.remove + 时限，不关、移出分组、计入 released，仍在 9.999 秒内返回、不抛错", async () => {
    const { s, dirty } = await scenario();
    s.f.failAttach(dirty, "Cannot attach to this target.");
    const closing = await run(s);
    expect(closing.done).toBe(true); expect(closing.error).toBeUndefined();
    expect(removedIds(s)).toContain(dirty);
    expect(s.f.tabs.has(dirty)).toBe(true); expect(s.f.tabs.get(dirty)?.groupId).toBe(-1);
    expect(closing.value).toEqual({ closed: 2, released: 3 });
  });

  it("一个页挂载失败不影响其余页的处理（其余页仍走 Page.close）", async () => {
    const { s, normal, dirty } = await scenario();
    s.f.failAttach(normal, "Cannot attach to this target.");
    await run(s);
    expect(s.f.order.indexOf(`command:${dirty}:Page.close`)).toBeGreaterThanOrEqual(0);
    expect(s.f.residualConfirms.has(dirty)).toBe(false);
  });

  it("连接层：归档含未保存页时 group.close 在 9.999 秒内响应，端口不断，且没有残留确认框", async () => {
    const f = createFakeDebuggerChrome(); f.addWindow();
    const bridge = createExtensionBridge({
      extensionId: channels.dev.extensionId,
      methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }),
    });
    Object.assign(bridge.chrome, {
      tabs: f.chrome.tabs, tabGroups: f.chrome.tabGroups, windows: f.chrome.windows, scripting: f.chrome.scripting,
      permissions: f.chrome.permissions, debugger: f.chrome.debugger, webNavigation: f.chrome.webNavigation,
    });
    (bridge.chrome.storage as { local: unknown }).local = f.chrome.storage.local;
    let connection!: BrowserExtensionConnection;
    const groups = new ConversationGroups(bridge.chrome, () => connection.currentInstanceId);
    const sessions = new DebuggerSessions(bridge.chrome as never, groups, () => connection.currentInstanceId);
    connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", groups, sessions);
    await connection.start(); await settle();
    const app = () => bridge.attempts.at(-1)!.app;
    const a = await app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    const b = await app().request("tabs.open", { ...conv, url: "https://b.example/" }) as { tabId: string };
    f.markUnsaved(numeric(b.tabId));
    const closing = track(app().request("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.value).toEqual({ closed: 1, released: 1 });
    expect(f.residualConfirms.size).toBe(0);
    expect(f.tabs.has(numeric(a.tabId))).toBe(false); expect(f.tabs.has(numeric(b.tabId))).toBe(true);
    expect(bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
    expect(f.attached.size).toBe(0);
  });
});

describe("连接不因关页断开（假定时器，连接层）", () => {
  async function rig() {
    const f = createFakeDebuggerChrome(); f.addWindow();
    const bridge = createExtensionBridge({
      extensionId: channels.dev.extensionId,
      methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }),
    });
    Object.assign(bridge.chrome, {
      tabs: f.chrome.tabs, tabGroups: f.chrome.tabGroups, windows: f.chrome.windows, scripting: f.chrome.scripting,
      permissions: f.chrome.permissions, debugger: f.chrome.debugger, webNavigation: f.chrome.webNavigation,
    });
    (bridge.chrome.storage as { local: unknown }).local = f.chrome.storage.local;
    let connection!: BrowserExtensionConnection;
    const groups = new ConversationGroups(bridge.chrome, () => connection.currentInstanceId);
    const sessions = new DebuggerSessions(bridge.chrome as never, groups, () => connection.currentInstanceId);
    connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", groups, sessions);
    await connection.start(); await settle();
    return { f, bridge, app: () => bridge.attempts.at(-1)!.app };
  }

  it("tabs.close 关有未保存内容的页：9.999 秒之内收到响应，不触发请求超时，端口没断", async () => {
    const r = await rig();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    r.f.markUnsaved(numeric(opened.tabId));
    const closing = track(r.app().request("tabs.close", { ...conv, tabId: opened.tabId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.done).toBe(true);
    expect(closing.error).toBeUndefined();
    expect(r.bridge.attempts).toHaveLength(1);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });

  it("group.close 里有未保存内容的页：同样在 9.999 秒之内收到响应，端口没断，连接之后还能用", async () => {
    const r = await rig();
    const a = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    const b = await r.app().request("tabs.open", { ...conv, url: "https://b.example/" }) as { tabId: string };
    r.f.markUnsaved(numeric(b.tabId));
    const closing = track(r.app().request("group.close", { conversationId: conv.conversationId }));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(closing.done).toBe(true);
    expect(closing.value).toEqual({ closed: 1, released: 1 });
    expect(r.f.tabs.has(numeric(a.tabId))).toBe(false); expect(r.f.tabs.has(numeric(b.tabId))).toBe(true);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
    await expect(r.app().request("browser.info")).resolves.toBeDefined();
  });
});
