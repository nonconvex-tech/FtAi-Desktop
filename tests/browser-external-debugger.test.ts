import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { AGENT_CURSOR_INJECTION_STYLE, hideAgentCursor, hideAgentGlow, moveAgentCursor, showAgentGlow } from "../apps/browser-extension/src/overlay";
import { createFakeDebuggerChrome, type FakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展侧（模拟 Chrome 调试器接口）：
 * 分组边界、命令白名单、懒挂与复用、取消后不重挂、标签页中途被关、超时、
 * 对话框阻塞与收尾、一轮结束 / 断线卸载、页面自己开的新标签页收进分组、代理光标。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const other = { conversationId: "session-2", title: "另一个对话" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);
const flush = () => new Promise<void>(resolve => setTimeout(resolve, 0));

function setup() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const notes: { method: string; params: any }[] = [];
  sessions.attachNotifier((method, params) => notes.push({ method, params }));
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  /** 在某个对话的分组里新开一个 FtAi 的标签页，返回数字 ID。 */
  const open = async (target = conv, url = "https://a.example/") => numeric((await call("tabs.open", { ...target, url })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>, target = conv) =>
    call("debugger.send", { ...target, tabId: id(tabId), method, ...(params ? { params } : {}) });
  const turnEnd = (target = conv) => call("turn.end", { conversationId: target.conversationId });
  const noteTypes = (method: string) => notes.filter(note => note.method === method).map(note => note.params);
  return { f, groups, sessions, methods, call, open, send, turnEnd, notes, noteTypes };
}
type Setup = ReturnType<typeof setup>;
const attachCount = (f: FakeDebuggerChrome) => f.chrome.debugger.attach.mock.calls.length;
const detachCount = (f: FakeDebuggerChrome, tabId?: number) =>
  f.chrome.debugger.detach.mock.calls.filter(([target]) => tabId === undefined || target.tabId === tabId).length;

describe("参数与分组边界", () => {
  it.each([
    ["缺方法名", { ...conv, tabId: id(1) }],
    ["方法名不是字符串", { ...conv, tabId: id(1), method: 5 }],
    ["参数不是对象", { ...conv, tabId: id(1), method: "Page.getLayoutMetrics", params: "x" }],
    ["缺对话 ID", { title: "t", tabId: id(1), method: "Page.getLayoutMetrics" }],
    ["标签页 ID 不是外部 ID", { ...conv, tabId: "42", method: "Page.getLayoutMetrics" }],
    ["不是对象", null],
  ])("坏参数（%s）：invalid_params，不挂调试器", async (_label, params) => {
    const s = setup(); await s.open();
    await expect(s.call("debugger.send", params)).rejects.toMatchObject({ code: "invalid_params" });
    expect(attachCount(s.f)).toBe(0);
  });

  it("分组外的标签页（用户自己的页）：tab_not_in_group，不挂调试器、不发命令", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    await expect(s.send(mine, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(attachCount(s.f)).toBe(0);
    expect(s.f.commands).toEqual([]);
  });

  it("别的对话分组里的标签页，对本对话来说也在分组外", async () => {
    const s = setup(); const theirs = await s.open(other);
    await expect(s.send(theirs, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "tab_not_in_group" });
    expect(attachCount(s.f)).toBe(0);
  });

  it("旧 Chrome 实例的标签页 ID：tab_not_found，不碰 Chrome", async () => {
    const s = setup(); const tab = await s.open();
    await expect(s.call("debugger.send", { ...conv, tabId: `external:other-instance:${tab}`, method: "Page.getLayoutMetrics" }))
      .rejects.toMatchObject({ code: "tab_not_found" });
    expect(attachCount(s.f)).toBe(0);
  });

  it("用户拖进分组的标签页：能发命令（能取结构、能点）", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await flush();
    s.f.responses.set("Page.getLayoutMetrics", { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    await expect(s.send(mine, "Page.getLayoutMetrics")).resolves.toEqual({ cssVisualViewport: { clientWidth: 800, clientHeight: 600 } });
    expect(s.f.attached.has(mine)).toBe(true);
  });

  it("拖出分组后立即发不了命令", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await flush();
    s.f.dragOut(mine); await flush();
    await expect(s.send(mine, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "tab_not_in_group" });
  });

  it("标签页已经被关掉：tab_not_found（不是 tab_not_in_group）", async () => {
    const s = setup(); const tab = await s.open();
    await s.f.closeTab(tab);
    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "tab_not_found" });
  });
});

describe("命令白名单", () => {
  const allowed = [
    "Accessibility.enable", "Accessibility.getFullAXTree", "Page.getFrameTree", "Page.getLayoutMetrics",
    "DOM.scrollIntoViewIfNeeded", "DOM.getBoxModel", "DOM.getNodeForLocation",
    "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
    "Page.captureScreenshot", "Page.getNavigationHistory", "Page.navigateToHistoryEntry",
    "Page.navigate", "Page.reload", "Page.handleJavaScriptDialog",
    // 脚本类命令放行（下拉选择、遮挡检测、等文字要用）
    "Runtime.callFunctionOn", "Runtime.evaluate", "DOM.resolveNode",
    // Chrome 上传要用 DOM.setFileInputFiles
    "DOM.setFileInputFiles",
  ];
  const forbidden = [
    "Network.enable", "Network.getCookies", "Network.getAllCookies", "Storage.getCookies", "DOMStorage.getDOMStorageItems",
    "Page.setDownloadBehavior", "Fetch.enable", "Browser.close", "Target.createTarget",
    "Emulation.setScriptExecutionDisabled", "Page.addScriptToEvaluateOnNewDocument", "", "page.navigate", "Page.navigate ", "__proto__",
  ];

  it.each(allowed)("放行 %s：原样转发方法和参数，返回 Chrome 的结果", async method => {
    const s = setup(); const tab = await s.open();
    s.f.responses.set(method, { echoed: method });
    await expect(s.send(tab, method, { a: 1 })).resolves.toEqual({ echoed: method });
    expect(s.f.commands.filter(item => item.method === method)).toEqual([{ tabId: tab, method, params: { a: 1 } }]);
  });

  it.each(forbidden)("拒绝 %j：command_not_allowed，不挂调试器、不发命令", async method => {
    const s = setup(); const tab = await s.open();
    await expect(s.send(tab, method)).rejects.toMatchObject({ code: "command_not_allowed" });
    expect(attachCount(s.f)).toBe(0);
    expect(s.f.commands).toEqual([]);
  });

  it("白名单外的命令不会在已挂载的标签页上漏过去", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.commands.length = 0;
    await expect(s.send(tab, "Network.getCookies", { urls: ["https://a.example/"] })).rejects.toMatchObject({ code: "command_not_allowed" });
    expect(s.f.commands).toEqual([]);
  });
});

describe("懒挂与复用", () => {
  it("只开网页、读正文、列表、关闭：从不挂调试器", async () => {
    const s = setup(); const tab = await s.open();
    await s.call("group.list", conv);
    await s.call("tabs.read", { ...conv, tabId: id(tab), expectedOrigin: "https://a.example" });
    await s.call("tabs.close", { ...conv, tabId: id(tab) });
    expect(attachCount(s.f)).toBe(0);
  });

  it("第一次发命令时才挂，挂的是这个标签页", async () => {
    const s = setup(); const tab = await s.open();
    expect(attachCount(s.f)).toBe(0);
    await s.send(tab, "Page.getLayoutMetrics");
    expect(s.f.chrome.debugger.attach).toHaveBeenCalledExactlyOnceWith({ tabId: tab }, expect.any(String));
  });

  it("同一轮里同一标签页反复用，只挂一次", async () => {
    const s = setup(); const tab = await s.open();
    for (const method of ["Page.getLayoutMetrics", "Accessibility.getFullAXTree", "Input.dispatchMouseEvent"]) await s.send(tab, method);
    expect(attachCount(s.f)).toBe(1);
    expect(detachCount(s.f)).toBe(0);
  });

  it("不同标签页各挂各的", async () => {
    const s = setup(); const first = await s.open(); const second = await s.open(conv, "https://b.example/");
    await s.send(first, "Page.getLayoutMetrics"); await s.send(second, "Page.getLayoutMetrics");
    expect(s.f.attached).toEqual(new Set([first, second]));
  });

  it("同一标签页两条命令同时到达：只挂一次，两条都执行", async () => {
    const s = setup(); const tab = await s.open();
    const release = s.f.holdAttach();
    const first = s.send(tab, "Page.getLayoutMetrics"); const second = s.send(tab, "Accessibility.getFullAXTree");
    await flush();
    expect(attachCount(s.f)).toBe(1);
    release();
    await Promise.all([first, second]);
    expect(attachCount(s.f)).toBe(1);
    expect(s.f.methods(tab)).toEqual(expect.arrayContaining(["Page.getLayoutMetrics", "Accessibility.getFullAXTree"]));
  });

  it("挂不上（开着开发者工具、Chrome 内部页）：debugger_attach_failed，不发命令；以后能挂时可以再试", async () => {
    const s = setup(); const tab = await s.open();
    s.f.failAttach(tab, "Another debugger is already attached to the tab with id: " + tab);
    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "debugger_attach_failed" });
    expect(s.f.commands).toEqual([]);
    s.f.clearAttachFailure(tab);
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
  });

  it("挂载失败的并发命令全部拿到同一个错误，不会留下半挂的调试器", async () => {
    const s = setup(); const tab = await s.open();
    s.f.failAttach(tab);
    const results = await Promise.allSettled([s.send(tab, "Page.getLayoutMetrics"), s.send(tab, "Accessibility.getFullAXTree")]);
    expect(results.map(result => result.status)).toEqual(["rejected", "rejected"]);
    expect(s.f.attached.size).toBe(0);
  });
});

// 后台标签页填写不生效的修复：挂上调试器之后、转发第一条命令之前，
// 扩展自己先发 Emulation.setFocusEmulationEnabled { enabled: true }，让后台标签页表现得像有焦点。
// 它是扩展内部命令（和挂上后的 Page.enable 一样），不经过白名单，也不是 FtAi 转发的命令。
describe("挂上后先模拟焦点（后台标签页填写）", () => {
  const FOCUS = "Emulation.setFocusEmulationEnabled";
  const focusCommands = (f: FakeDebuggerChrome, tab: number) => f.commands.filter(item => item.tabId === tab && item.method === FOCUS);

  it("挂上调试器后、第一条转发命令之前，发 setFocusEmulationEnabled { enabled: true }（后台标签页）", async () => {
    const s = setup(); const tab = await s.open();   // 新开的标签页在后台
    expect(s.f.tabs.get(tab)?.active).toBe(false);
    s.f.order.length = 0;
    await s.send(tab, "Input.insertText", { text: "张三" });
    expect(focusCommands(s.f, tab)).toEqual([{ tabId: tab, method: FOCUS, params: { enabled: true } }]);
    const attach = s.f.order.indexOf(`attach:${tab}`);
    const focus = s.f.order.indexOf(`command:${tab}:${FOCUS}`);
    const forwarded = s.f.order.indexOf(`command:${tab}:Input.insertText`);
    expect(attach).toBeGreaterThanOrEqual(0);
    expect(focus).toBeGreaterThan(attach);
    expect(focus).toBeLessThan(forwarded);
  });

  it("前台标签页也照发（扩展不区分前后台）", async () => {
    const s = setup(); const tab = await s.open(); s.f.activate(tab);
    await s.send(tab, "Page.getLayoutMetrics");
    expect(focusCommands(s.f, tab)).toHaveLength(1);
  });

  it("同一标签页本轮后续命令不重复发", async () => {
    const s = setup(); const tab = await s.open();
    for (const method of ["Page.getLayoutMetrics", "Accessibility.getFullAXTree", "Input.insertText"]) await s.send(tab, method);
    expect(focusCommands(s.f, tab)).toHaveLength(1);
  });

  it("同一标签页两条命令同时到达（并发）：只发一次，且都在它之后才转发", async () => {
    const s = setup(); const tab = await s.open();
    const release = s.f.holdAttach();
    const first = s.send(tab, "Input.insertText", { text: "a" }); const second = s.send(tab, "Page.getLayoutMetrics");
    await flush(); release(); await Promise.all([first, second]);
    expect(focusCommands(s.f, tab)).toHaveLength(1);
    const focus = s.f.order.indexOf(`command:${tab}:${FOCUS}`);
    expect(focus).toBeLessThan(s.f.order.indexOf(`command:${tab}:Input.insertText`));
    expect(focus).toBeLessThan(s.f.order.indexOf(`command:${tab}:Page.getLayoutMetrics`));
  });

  it("每个标签页各发一次", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open(conv, "https://b.example/");
    await s.send(a, "Page.getLayoutMetrics"); await s.send(b, "Page.getLayoutMetrics");
    expect(focusCommands(s.f, a)).toHaveLength(1); expect(focusCommands(s.f, b)).toHaveLength(1);
  });

  it("卸下后再次挂上（下一轮）会再发一次", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    await s.turnEnd();
    await s.send(tab, "Page.getLayoutMetrics");
    expect(focusCommands(s.f, tab)).toHaveLength(2);
    expect(attachCount(s.f)).toBe(2);
  });

  it("用户点取消、一轮结束后恢复挂载，同样会再发", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.userCancelsDebugger(tab); await flush();
    await s.turnEnd();
    await s.send(tab, "Page.getLayoutMetrics");
    expect(focusCommands(s.f, tab)).toHaveLength(2);
  });

  it("发送失败不影响后续命令：命令照常转发，也不重复重试这条内部命令", async () => {
    const s = setup(); const tab = await s.open();
    s.f.responses.set(FOCUS, () => { throw new Error("Emulation domain unavailable"); });
    s.f.responses.set("Input.insertText", { ok: 1 });
    await expect(s.send(tab, "Input.insertText", { text: "张三" })).resolves.toEqual({ ok: 1 });
    await expect(s.send(tab, "Input.insertText", { text: "李四" })).resolves.toEqual({ ok: 1 });
    expect(s.f.commands.filter(item => item.method === "Input.insertText").map(item => item.params)).toEqual([{ text: "张三" }, { text: "李四" }]);
    expect(focusCommands(s.f, tab)).toHaveLength(1);
    expect(s.f.attached.has(tab)).toBe(true);
  });

  it("它是扩展内部命令：不受白名单约束（FtAi 自己转发它仍然被拒绝），也不会出现在 FtAi 能转发的命令里", async () => {
    const s = setup(); const tab = await s.open();
    await expect(s.send(tab, FOCUS, { enabled: true })).rejects.toMatchObject({ code: "command_not_allowed" });
    expect(focusCommands(s.f, tab)).toEqual([]);          // 被拒绝的转发不会发出，也没有触发挂载
    await s.send(tab, "Page.getLayoutMetrics");
    expect(focusCommands(s.f, tab)).toHaveLength(1);       // 内部命令照发
  });

  it("挂载失败时不发（没挂上就没有标签页可发）", async () => {
    const s = setup(); const tab = await s.open();
    s.f.failAttach(tab);
    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "debugger_attach_failed" });
    expect(focusCommands(s.f, tab)).toEqual([]);
  });
});

describe("用户点提示条「取消」", () => {
  it("通知 FtAi 调试器被取消；本轮之后再发命令报 debugger_cancelled，且不再重挂", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.userCancelsDebugger(tab); await flush();
    // debugger.detached 通知带 conversationId，FtAi 据此给对话记「已取消」
    expect(s.noteTypes("debugger.detached")).toEqual([{ tabId: id(tab), reason: "canceled_by_user", conversationId: conv.conversationId }]);
    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "debugger_cancelled" });
    await expect(s.send(tab, "Input.dispatchMouseEvent")).rejects.toMatchObject({ code: "debugger_cancelled" });
    expect(attachCount(s.f)).toBe(1);
  });

  it("命令进行中被取消：这条命令以 debugger_cancelled 失败", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.holdCommands();
    const running = s.send(tab, "Accessibility.getFullAXTree");
    const outcome = running.catch(error => error);
    await flush();
    s.f.userCancelsDebugger(tab);
    expect(await outcome).toMatchObject({ code: "debugger_cancelled" });
  });

  it("一轮结束后取消状态清掉：下一轮可以重新挂", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.userCancelsDebugger(tab); await flush();
    await s.turnEnd();
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
    expect(attachCount(s.f)).toBe(2);
  });

  // 本轮内收到「取消」的对话，所有标签页都不再重挂；下一轮恢复
  it("同一对话里没被断开的其他标签页，本轮内也不再挂调试器（debugger_cancelled）；turn.end 后恢复", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open(conv, "https://b.example/");
    await s.send(a, "Page.getLayoutMetrics");
    s.f.userCancelsDebugger(a); await flush();
    await expect(s.send(b, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "debugger_cancelled" });
    expect(s.f.attached.has(b)).toBe(false);
    expect(attachCount(s.f)).toBe(1);
    await s.turnEnd();
    await expect(s.send(b, "Page.getLayoutMetrics")).resolves.toBeDefined();
    expect(s.f.attached.has(b)).toBe(true);
  });

  it("别的对话不受影响", async () => {
    const s = setup(); const mine = await s.open(); const theirs = await s.open(other, "https://b.example/");
    await s.send(mine, "Page.getLayoutMetrics"); await s.send(theirs, "Page.getLayoutMetrics", undefined, other);
    s.f.userCancelsDebugger(mine); await flush();
    await expect(s.send(theirs, "Page.getLayoutMetrics", undefined, other)).resolves.toBeDefined();
  });
});

describe("标签页中途被关", () => {
  it("命令进行中标签页被关：这条命令 tab_not_found，通知 target_closed，之后同样报 tab_not_found 且不再挂", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.holdCommands();
    const outcome = s.send(tab, "Accessibility.getFullAXTree").catch(error => error);
    await flush();
    await s.f.closeTab(tab); await flush();
    expect(await outcome).toMatchObject({ code: "tab_not_found" });
    // debugger.detached 通知带 conversationId
    expect(s.noteTypes("debugger.detached")).toEqual([{ tabId: id(tab), reason: "target_closed", conversationId: conv.conversationId }]);
    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "tab_not_found" });
    expect(attachCount(s.f)).toBe(1);
  });

  it("挂载进行中标签页被关：命令失败，没有残留的调试器", async () => {
    const s = setup(); const tab = await s.open();
    const release = s.f.holdAttach();
    const outcome = s.send(tab, "Page.getLayoutMetrics").catch(error => error);
    await flush();
    await s.f.closeTab(tab); release(); await flush();
    expect(await outcome).toBeInstanceOf(Error);
    expect(s.f.attached.size).toBe(0);
  });
});

describe("单条命令超时", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

  it("命令 20 秒没返回：command_timeout；19.999 秒时仍在等", async () => {
    const s = setup(); const tab = await s.open();
    await vi.advanceTimersByTimeAsync(0);
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.holdCommands();
    let settled: unknown = "pending";
    const running = s.send(tab, "Accessibility.getFullAXTree").then(value => { settled = value; }, error => { settled = error; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe("pending");
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(settled).toMatchObject({ code: "command_timeout" });
  });

  it("超时是单次业务错误：之后的命令照常执行", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    const release = s.f.holdCommands();
    const running = s.send(tab, "Accessibility.getFullAXTree").catch(error => error);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(await running).toMatchObject({ code: "command_timeout" });
    release();
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
  });
});

describe("对话框", () => {
  const dialog = { type: "confirm", message: "确定要删除吗？", url: "https://a.example/", hasBrowserHandler: false, defaultPrompt: "" };

  async function withDialog(s: Setup, params: Record<string, unknown> = dialog) {
    const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", params); await flush();
    return tab;
  }

  it("弹出对话框：事件转发给 FtAi，带类型与文字", async () => {
    const s = setup(); const tab = await withDialog(s);
    expect(s.noteTypes("debugger.event")).toContainEqual({ tabId: id(tab), method: "Page.javascriptDialogOpening", params: dialog });
  });

  it("对话框没处理前，其他命令一律 dialog_pending（带类型与文字）；处理对话框的命令放行", async () => {
    const s = setup(); const tab = await withDialog(s);
    for (const method of ["Input.dispatchMouseEvent", "Accessibility.getFullAXTree", "Page.captureScreenshot", "Page.navigate"]) {
      await expect(s.send(tab, method)).rejects.toMatchObject({ code: "dialog_pending", params: { type: "confirm", message: "确定要删除吗？" } });
    }
    await expect(s.send(tab, "Page.handleJavaScriptDialog", { accept: false })).resolves.toBeDefined();
  });

  it("对话框关闭事件转发给 FtAi，之后命令恢复", async () => {
    const s = setup(); const tab = await withDialog(s);
    s.f.emit(tab, "Page.javascriptDialogClosed", { result: false, userInput: "" }); await flush();
    expect(s.noteTypes("debugger.event")).toContainEqual({ tabId: id(tab), method: "Page.javascriptDialogClosed", params: { result: false, userInput: "" } });
    await expect(s.send(tab, "Input.dispatchMouseEvent")).resolves.toBeDefined();
  });

  it("只挡弹出对话框的那个标签页，同对话别的标签页照常", async () => {
    const s = setup(); const blocked = await withDialog(s); const free = await s.open(conv, "https://b.example/");
    await expect(s.send(free, "Page.getLayoutMetrics")).resolves.toBeDefined();
    await expect(s.send(blocked, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "dialog_pending" });
  });

  it("「离开此网站？」就是 beforeunload 类型的对话框，同样阻塞", async () => {
    const s = setup(); const tab = await withDialog(s, { ...dialog, type: "beforeunload", message: "" });
    await expect(s.send(tab, "Input.dispatchMouseEvent")).rejects.toMatchObject({ code: "dialog_pending", params: { type: "beforeunload" } });
  });

  it("转发给 FtAi 的只有对话框弹出 / 关闭、主页面跳转、页面加载完成；其余调试事件不转发", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.frameNavigated", { frame: { id: "main", url: "https://a.example/next" } });
    s.f.emit(tab, "Page.loadEventFired", { timestamp: 1 });
    const forwarded = s.noteTypes("debugger.event").map(event => event.method);
    expect(forwarded).toEqual(["Page.frameNavigated", "Page.loadEventFired"]);
    s.notes.length = 0;
    s.f.emit(tab, "Network.requestWillBeSent", { request: { url: "https://secret.example/?token=1" } });
    s.f.emit(tab, "Runtime.consoleAPICalled", { args: [] });
    s.f.emit(tab, "DOM.documentUpdated", {});
    s.f.emit(tab, "Page.frameNavigated", { frame: { id: "sub", parentId: "main", url: "https://ads.example/" } });
    expect(s.notes).toEqual([]);
  });

  it("格式不对的事件不让扩展出错：没有标签页 ID、不属于任何对话的标签页、缺字段的对话框事件", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    const stranger = s.f.userTab("https://user.example/");
    expect(() => {
      s.f.emitRaw({}, "Page.javascriptDialogOpening", dialog);
      s.f.emit(stranger, "Page.javascriptDialogOpening", dialog);
      s.f.emit(tab, "Page.loadEventFired", null);
    }).not.toThrow();
    // 没有标签页 ID、不属于任何对话的标签页：不会让本对话的标签页被挡住
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
    await flush();
    expect(s.noteTypes("debugger.event").every(event => event.tabId === id(tab))).toBe(true);
  });
});

describe("缺字段的对话框事件", () => {
  // 类型字段缺失时报告为 "unknown"、文字缺失时为空串
  it.each([["没有参数", undefined], ["空对象", {}], ["参数不是对象", "坏数据"], ["缺文字", { type: "confirm" }], ["缺类型", { message: "x" }]])(
    "对话框弹出事件%s：照样按「有对话框」阻塞后续命令，不抛错", async (_label, params) => {
      const s = setup(); const tab = await s.open();
      await s.send(tab, "Page.getLayoutMetrics");
      expect(() => s.f.emit(tab, "Page.javascriptDialogOpening", params)).not.toThrow();
      await flush();
      await expect(s.send(tab, "Input.dispatchMouseEvent")).rejects.toMatchObject({ code: "dialog_pending", params: { type: expect.any(String), message: expect.any(String) } });
      await expect(s.send(tab, "Page.handleJavaScriptDialog", { accept: false })).resolves.toBeDefined();
    });

  it("缺类型的对话框：类型报告为 unknown；缺文字：文字为空串", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", {}); await flush();
    await expect(s.send(tab, "Input.dispatchMouseEvent")).rejects.toMatchObject({ params: { type: "unknown", message: "" } });
  });

  it("缺字段的对话框在一轮结束时按保守方式处理（先取消再卸）", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", {}); await flush();
    s.f.commands.length = 0;
    await s.turnEnd();
    expect(s.f.commands.find(item => item.method === "Page.handleJavaScriptDialog")?.params?.accept).toBe(false);
  });
});

describe("一轮结束（turn.end）", () => {
  it("卸掉本对话所有标签页的调试器，不动别的对话", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open(conv, "https://b.example/"); const c = await s.open(other, "https://c.example/");
    for (const [tab, target] of [[a, conv], [b, conv], [c, other]] as const) await s.send(tab, "Page.getLayoutMetrics", undefined, target);
    await s.turnEnd();
    expect(s.f.attached).toEqual(new Set([c]));
    expect(detachCount(s.f, a)).toBe(1); expect(detachCount(s.f, b)).toBe(1); expect(detachCount(s.f, c)).toBe(0);
  });

  it("什么都没挂时也成功，重复调用不报错、不重复卸", async () => {
    const s = setup(); const tab = await s.open();
    await expect(s.turnEnd()).resolves.toBeDefined();
    await s.send(tab, "Page.getLayoutMetrics");
    await s.turnEnd(); await s.turnEnd();
    expect(detachCount(s.f, tab)).toBe(1);
  });

  it("撤光标与光晕：每个挂过的标签页都注入隐藏函数（前台后台一样）", async () => {
    const s = setup(); const visible = await s.open(); const hidden = await s.open(conv, "https://b.example/");
    s.f.activate(visible);
    await s.send(visible, "Page.getLayoutMetrics"); await s.send(hidden, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockClear();
    await s.turnEnd();
    for (const tab of [visible, hidden]) {
      const funcs = s.f.injected(tab).map(injection => injection.func);
      expect(funcs).toContain(hideAgentCursor); expect(funcs).toContain(hideAgentGlow);
    }
  });

  // 保守方式：alert 点确定；confirm / prompt 点取消；「离开此网站？」选留下
  it.each([
    ["alert", true], ["confirm", false], ["prompt", false], ["beforeunload", false],
  ] as const)("一轮结束时还有没处理的 %s：按保守方式关掉（accept=%s），并且先处理对话框再卸调试器", async (type, accept) => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", { type, message: "x", url: "https://a.example/", hasBrowserHandler: false, defaultPrompt: "" }); await flush();
    s.f.commands.length = 0; s.f.order.length = 0;
    await s.turnEnd();
    const handle = s.f.commands.find(item => item.method === "Page.handleJavaScriptDialog");
    expect(handle?.params?.accept).toBe(accept);
    expect(s.f.order.indexOf(`command:${tab}:Page.handleJavaScriptDialog`)).toBeGreaterThanOrEqual(0);
    expect(s.f.order.indexOf(`command:${tab}:Page.handleJavaScriptDialog`)).toBeLessThan(s.f.order.indexOf(`detach:${tab}`));
  });

  it("没有对话框时不发处理对话框的命令", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    await s.turnEnd();
    expect(s.f.methods(tab)).not.toContain("Page.handleJavaScriptDialog");
  });

  it("清掉阻塞状态：下一轮不会还被上一轮的对话框挡住", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", { type: "alert", message: "x" }); await flush();
    await s.turnEnd();
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
  });

  it("命令进行中收到 turn.end：这条命令被中止（不悬挂），调试器照样卸掉", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.holdCommands();
    const outcome = s.send(tab, "Accessibility.getFullAXTree").then(() => "done", error => error);
    await flush();
    await s.turnEnd();
    expect(await Promise.race([outcome, new Promise(resolve => setTimeout(() => resolve("hung"), 500))])).not.toBe("hung");
    expect(await outcome).toBeInstanceOf(Error);
    expect(s.f.attached.size).toBe(0);
  });

  it("挂载进行中收到 turn.end：挂上以后也要卸掉，不留泄漏的调试器；这条命令失败", async () => {
    const s = setup(); const tab = await s.open();
    const release = s.f.holdAttach();
    const outcome = s.send(tab, "Page.getLayoutMetrics").then(() => "done", error => error);
    await flush();
    const ending = s.turnEnd();
    release();
    await ending; await flush();
    expect(await outcome).toBeInstanceOf(Error);
    expect(s.f.attached.size).toBe(0);
  });

  it("参数不对：invalid_params", async () => {
    const s = setup();
    await expect(s.call("turn.end", {})).rejects.toMatchObject({ code: "invalid_params" });
    await expect(s.call("turn.end", { conversationId: "a\nb" })).rejects.toMatchObject({ code: "invalid_params" });
  });
});

describe("断线或心跳失联（shutdown）", () => {
  it("立即卸掉所有对话的调试器，撤光标与光晕", async () => {
    const s = setup(); const a = await s.open(); const c = await s.open(other, "https://c.example/");
    await s.send(a, "Page.getLayoutMetrics"); await s.send(c, "Page.getLayoutMetrics", undefined, other);
    s.f.chrome.scripting.executeScript.mockClear();
    await s.sessions.shutdown();
    expect(s.f.attached.size).toBe(0);
    for (const tab of [a, c]) {
      const funcs = s.f.injected(tab).map(injection => injection.func);
      expect(funcs).toContain(hideAgentCursor); expect(funcs).toContain(hideAgentGlow);
    }
  });

  it("不弹对话框收尾：断线时不再往页面发命令，只卸调试器", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.emit(tab, "Page.javascriptDialogOpening", { type: "confirm", message: "x" }); await flush();
    s.f.commands.length = 0;
    await s.sessions.shutdown();
    expect(s.f.commands).toEqual([]);
    expect(s.f.attached.size).toBe(0);
  });

  it("一个标签页卸载失败不影响其余的，也不抛出", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open(conv, "https://b.example/");
    await s.send(a, "Page.getLayoutMetrics"); await s.send(b, "Page.getLayoutMetrics");
    s.f.chrome.debugger.detach.mockRejectedValueOnce(new Error("Debugger is not attached"));
    await expect(s.sessions.shutdown()).resolves.toBeUndefined();
    expect(detachCount(s.f)).toBe(2);
  });

  it("没挂任何调试器时成功，重复调用无副作用", async () => {
    const s = setup(); await s.open();
    await expect(s.sessions.shutdown()).resolves.toBeUndefined();
    await expect(s.sessions.shutdown()).resolves.toBeUndefined();
    expect(detachCount(s.f)).toBe(0);
  });

  it("shutdown 与正常 turn.end 同时发生：每个调试器只卸一次，都不报错", async () => {
    const s = setup(); const a = await s.open(); const b = await s.open(conv, "https://b.example/");
    await s.send(a, "Page.getLayoutMetrics"); await s.send(b, "Page.getLayoutMetrics");
    const results = await Promise.allSettled([s.sessions.shutdown(), s.turnEnd()]);
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled"]);
    expect(detachCount(s.f, a)).toBe(1); expect(detachCount(s.f, b)).toBe(1);
    expect(s.f.attached.size).toBe(0);
  });

  it("命令进行中 shutdown：这条命令失败而不是悬挂", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.holdCommands();
    const outcome = s.send(tab, "Accessibility.getFullAXTree").then(() => "done", error => error);
    await flush();
    await s.sessions.shutdown();
    expect(await outcome).toBeInstanceOf(Error);
  });

  it("摘掉通知出口后不再向 FtAi 发通知（断线以后没有人收）", async () => {
    const s = setup(); const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.sessions.attachNotifier(null);
    s.f.emit(tab, "Page.loadEventFired", {}); await flush();
    expect(s.notes.filter(note => note.method === "debugger.event")).toEqual([]);
  });
});

describe("代理光标", () => {
  async function visibleTab(s: Setup) {
    const tab = await s.open(); s.f.activate(tab);
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockClear(); s.f.chrome.debugger.sendCommand.mockClear();
    return tab;
  }
  const cursorCalls = (f: FakeDebuggerChrome, tab: number) => f.injected(tab).filter(injection => injection.func === moveAgentCursor);

  it.each(["mouseMoved", "mousePressed", "mouseReleased"])("前台页转发鼠标命令（%s）前先移光标到同一个坐标", async type => {
    const s = setup(); const tab = await visibleTab(s);
    await s.send(tab, "Input.dispatchMouseEvent", { type, x: 120, y: 340, button: "left" });
    const cursor = cursorCalls(s.f, tab);
    expect(cursor).toHaveLength(1);
    // 样式随注入一次传入
    expect((cursor[0] as { args?: unknown[] }).args).toEqual([120, 340, AGENT_CURSOR_INJECTION_STYLE]);
    const injectOrder = s.f.chrome.scripting.executeScript.mock.invocationCallOrder[s.f.chrome.scripting.executeScript.mock.calls.findIndex(([injection]) => injection.func === moveAgentCursor)];
    const commandOrder = s.f.chrome.debugger.sendCommand.mock.invocationCallOrder[s.f.chrome.debugger.sendCommand.mock.calls.findIndex(([, method]) => method === "Input.dispatchMouseEvent")];
    expect(injectOrder).toBeLessThan(commandOrder);
  });

  it("非鼠标命令不动光标", async () => {
    const s = setup(); const tab = await visibleTab(s);
    for (const method of ["Page.captureScreenshot", "Input.dispatchKeyEvent", "Accessibility.getFullAXTree"]) await s.send(tab, method);
    expect(cursorCalls(s.f, tab)).toEqual([]);
  });

  it("后台页：不画光标，命令也不等光标动画（很快就返回）", async () => {
    const s = setup(); const front = await s.open(); const back = await s.open(conv, "https://b.example/");
    s.f.activate(front);
    await s.send(back, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockClear();
    const started = Date.now();
    await s.send(back, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" });
    expect(cursorCalls(s.f, back)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(100);
  });

  it("用户把标签页切到前台以后，再点击就画光标", async () => {
    const s = setup(); const front = await s.open(); const back = await s.open(conv, "https://b.example/");
    s.f.activate(front);
    await s.send(back, "Page.getLayoutMetrics");
    await s.send(back, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 2 });
    expect(cursorCalls(s.f, back)).toEqual([]);
    s.f.activate(back);
    await s.send(back, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 4 });
    expect(cursorCalls(s.f, back)).toHaveLength(1);
  });

  // 标签页是所在窗口的当前页，且窗口是普通窗口、没有最小化，才算「看得见」
  it.each([["窗口最小化", (s: Setup, window: number) => s.f.setWindowState(window, "minimized")], ["窗口不是普通窗口（弹出式小窗）", (s: Setup, window: number) => s.f.setWindowType(window, "popup")]])(
    "%s：不画光标，命令也不等光标动画", async (_label, change) => {
      const s = setup(); const tab = await visibleTab(s);
      change(s, s.f.tabs.get(tab)!.windowId);
      const started = Date.now();
      await s.send(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" });
      expect(cursorCalls(s.f, tab)).toEqual([]);
      expect(Date.now() - started).toBeLessThan(100);
      expect(s.f.methods(tab)).toContain("Input.dispatchMouseEvent");
    });

  it("窗口还原后再点击，又画光标", async () => {
    const s = setup(); const tab = await visibleTab(s); const window = s.f.tabs.get(tab)!.windowId;
    s.f.setWindowState(window, "minimized");
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 2 });
    expect(cursorCalls(s.f, tab)).toEqual([]);
    s.f.setWindowState(window, "normal");
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 3, y: 4 });
    expect(cursorCalls(s.f, tab)).toHaveLength(1);
  });

  it("光标注入失败（比如没有该网站的访问权限）不影响命令本身", async () => {
    const s = setup(); const tab = await visibleTab(s);
    s.f.chrome.scripting.executeScript.mockRejectedValue(new Error("Cannot access contents of the page."));
    s.f.responses.set("Input.dispatchMouseEvent", { ok: true });
    await expect(s.send(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 2, button: "left" })).resolves.toEqual({ ok: true });
  });

  it("鼠标命令缺坐标：不画光标，命令照转发", async () => {
    const s = setup(); const tab = await visibleTab(s);
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseReleased" });
    expect(cursorCalls(s.f, tab)).toEqual([]);
    expect(s.f.methods(tab)).toContain("Input.dispatchMouseEvent");
  });
});

describe("页面自己开的新标签页（target=_blank、window.open）", () => {
  // 协议 6 起没有 tabs.opened：新页照样收进分组，只是不通知 FtAi
  it("收进本对话分组、算 FtAi 开的（收尾时关掉），不再通知 FtAi", async () => {
    const s = setup(); const opener = await s.open();
    s.f.activate(opener);
    const popup = await s.f.pageOpensTab(opener, "https://popup.example/landing"); await flush();
    const groupId = [...s.f.groups.keys()][0];
    expect(s.f.tabs.get(popup)?.groupId).toBe(groupId);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
    expect(await s.call("group.list", conv)).toMatchObject({ tabs: expect.arrayContaining([expect.objectContaining({ id: id(popup), handedOverOrigin: null })]) });
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
  });

  // 收编新标签页时扩展不管前台，不挪到后台，也不把前台还给任何页
  it.each([
    ["opener 在前台，新页抢前台", true, true],
    ["opener 在前台，新页在后台", true, false],
    ["opener 在后台，新页抢前台", false, true],
    ["opener 在后台，新页在后台", false, false],
  ])("收编新标签页时不调用任何改变前台的接口（%s）", async (_label, openerFront, popupActive) => {
    const s = setup(); const opener = await s.open(); const other = await s.open(conv, "https://other.example/");
    s.f.activate(openerFront ? opener : other);
    s.f.chrome.tabs.update.mockClear(); s.f.chrome.windows.update.mockClear();
    const popup = await s.f.pageOpensTab(opener, "https://popup.example/", { active: popupActive }); await flush();
    expect(s.f.tabs.get(popup)?.groupId).toBe(s.f.tabs.get(opener)?.groupId);   // 照样收编
    expect(s.noteTypes("tabs.opened")).toEqual([]);                              // 协议 6 不再通知
    const activeChanges = s.f.chrome.tabs.update.mock.calls.filter(([, properties]) => properties && "active" in properties);
    expect(activeChanges).toEqual([]);
    expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
    // 前台就是 Chrome 自己决定的结果，扩展没有动过
    expect(s.f.tabs.get(popup)?.active).toBe(popupActive);
  });

  it("从用户拖进分组的页面里打开的新页，同样收进分组", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await flush();
    const popup = await s.f.pageOpensTab(mine, "https://popup.example/"); await flush();
    expect(s.f.tabs.get(popup)?.groupId).toBe([...s.f.groups.keys()][0]);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("从分组外的页面打开的新页（用户自己的操作）：不管、不通知", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    const popup = await s.f.pageOpensTab(mine, "https://popup.example/"); await flush();
    expect(s.f.tabs.get(popup)?.groupId).toBe(-1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("没有 opener 的新标签页（用户新开、FtAi 自己 tabs.open）：不当作页面开的，不重复通知", async () => {
    const s = setup(); await s.open();
    s.f.userTab("https://user.example/new"); await flush();
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  // 独立小窗原样保留（对齐 Codex），里面的页面记为本对话的页面
  describe("独立小窗（window.open 弹出的非普通窗口）", () => {
    async function withPopup(url = "https://popup.example/login") {
      const s = setup(); const opener = await s.open();
      s.f.activate(opener);
      const openerWindow = s.f.tabs.get(opener)!.windowId;
      s.f.chrome.tabs.update.mockClear(); s.f.chrome.windows.update.mockClear(); s.f.chrome.tabs.group.mockClear(); s.f.chrome.windows.remove.mockClear();
      const popup = await s.f.pageOpensPopupWindow(opener, url); await flush();
      return { s, opener, openerWindow, popup };
    }
    const listed = async (s: Setup) => (await s.call("group.list", conv)).tabs as any[];

    it("原样保留：不挪动、不关小窗、不改前台；不再发 tabs.opened", async () => {
      const { s, opener, openerWindow, popup } = await withPopup();
      expect(s.f.windows.has(popup.windowId)).toBe(true);
      expect(s.f.tabs.get(popup.tabId)?.windowId).toBe(popup.windowId);
      expect(s.f.tabs.get(popup.tabId)?.groupId).toBe(-1);
      expect(s.f.chrome.tabs.group).not.toHaveBeenCalled();
      expect(s.f.chrome.windows.remove).not.toHaveBeenCalled();
      expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
      expect(s.f.chrome.tabs.update.mock.calls.filter(([, properties]) => properties && "active" in properties)).toEqual([]);
      expect(s.f.activeTabIn(openerWindow)).toBe(opener);
      expect(s.noteTypes("tabs.opened")).toEqual([]);
    });

    it("group.list 列出它并标明是小窗（字段 isPopupWindow）；分组内的页面不带或为否；算 FtAi 开的（没有拖入站点）", async () => {
      const { s, opener, popup } = await withPopup();
      const tabs = await listed(s);
      const entry = tabs.find(tab => tab.id === id(popup.tabId));
      expect(entry).toMatchObject({ id: id(popup.tabId), url: "https://popup.example/login", handedOverOrigin: null, isPopupWindow: true });
      expect(tabs.find(tab => tab.id === id(opener))?.isPopupWindow ?? false).toBe(false);
    });

    it("「只认分组」的例外：debugger.send 放行小窗里的页面（分组边界检查），别的对话仍然不行", async () => {
      const { s, popup } = await withPopup();
      s.f.responses.set("Page.getLayoutMetrics", { ok: 1 });
      await expect(s.send(popup.tabId, "Page.getLayoutMetrics")).resolves.toEqual({ ok: 1 });
      expect(s.f.attached.has(popup.tabId)).toBe(true);
      await expect(s.send(popup.tabId, "Page.getLayoutMetrics", undefined, other)).rejects.toMatchObject({ code: "tab_not_in_group" });
    });

    // 光晕按标签、到这一轮结束才撤：读完不撤（不注入 hideAgentGlow）；光晕亮没亮由 browser-external-turn-status-extension 在假 DOM 里核对，这里不锁用哪个注入函数
    it("读正文、关闭也放行；读完光晕不撤（到这一轮结束才撤）", async () => {
      const { s, popup } = await withPopup();
      s.f.chrome.scripting.executeScript.mockClear();
      const read = await s.call("tabs.read", { ...conv, tabId: id(popup.tabId), expectedOrigin: "https://popup.example" });
      expect(read).toMatchObject({ tabId: id(popup.tabId), url: "https://popup.example/login" });
      const funcs = s.f.injected(popup.tabId).map(injection => injection.func);
      expect(funcs).not.toContain(hideAgentGlow);
    });

    it("记录和「对话 ↔ 分组」对应表存在同一处存储：扩展后台重启（重新构造对象、存储保留）后仍认得它", async () => {
      const { s, popup } = await withPopup();
      const groups2 = new ConversationGroups(s.f.chrome, info.instanceId);
      const sessions2 = new DebuggerSessions(s.f.chrome, groups2, info.instanceId);
      const methods2 = createExtensionMethods(s.f.chrome, info, groups2, sessions2);
      const tabs = (await methods2["group.list"](conv) as any).tabs as any[];
      expect(tabs.find(tab => tab.id === id(popup.tabId))).toMatchObject({ isPopupWindow: true });
      await expect(methods2["debugger.send"]({ ...conv, tabId: id(popup.tabId), method: "Page.getLayoutMetrics" })).resolves.toBeDefined();
    });

    it.each([["标签页被关掉", "tab"], ["小窗被移除", "window"]])("%s：从记录里删除，之后用它的 ID 报不在分组 / 不存在，group.list 不再列出", async (_label, how) => {
      const { s, popup } = await withPopup();
      if (how === "tab") await s.f.closeTab(popup.tabId); else await s.f.chrome.windows.remove(popup.windowId);
      await flush();
      await expect(s.send(popup.tabId, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: expect.stringMatching(/^tab_not_(in_group|found)$/) });
      expect((await listed(s)).some(tab => tab.id === id(popup.tabId))).toBe(false);
      // 记录里确实删了：收尾时只剩 opener 一个被关
      expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 1, released: 0 });
    });

    it("删除或归档对话（group.close）时把它关掉，计入 closed", async () => {
      const { s, popup } = await withPopup();
      expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
      expect(s.f.tabs.has(popup.tabId)).toBe(false);
    });

    it("每轮结束（turn.end）不关它，只按原规则卸调试器", async () => {
      const { s, popup } = await withPopup();
      await s.send(popup.tabId, "Page.getLayoutMetrics");
      await s.turnEnd();
      expect(s.f.tabs.has(popup.tabId)).toBe(true);
      expect(s.f.windows.has(popup.windowId)).toBe(true);
      expect(s.f.attached.has(popup.tabId)).toBe(false);
      expect(s.f.chrome.windows.remove).not.toHaveBeenCalled();
      expect((await listed(s)).some(tab => tab.id === id(popup.tabId))).toBe(true);
    });

    it("不画光标（小窗不是普通窗口）", async () => {
      const { s, popup } = await withPopup();
      s.f.chrome.scripting.executeScript.mockClear();
      await s.send(popup.tabId, "Input.dispatchMouseEvent", { type: "mousePressed", x: 5, y: 6, button: "left" });
      expect(s.f.injected(popup.tabId).filter(injection => injection.func === moveAgentCursor)).toEqual([]);
    });

    it("同一个小窗只记录一次，再次列表也不重复记录（协议 6 不再通知）", async () => {
      const { s, popup } = await withPopup();
      await listed(s);
      expect((await listed(s)).filter(tab => tab.id === id(popup.tabId))).toHaveLength(1);
      expect(s.noteTypes("tabs.opened")).toEqual([]);
      expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
    });

    it("从用户拖进分组的页面弹出的小窗，同样记为本对话的页面", async () => {
      const s = setup(); await s.open();
      const mine = s.f.userTab("https://user.example/inbox");
      s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await flush();
      const popup = await s.f.pageOpensPopupWindow(mine, "https://popup.example/"); await flush();
      expect(s.f.windows.has(popup.windowId)).toBe(true);
      expect((await s.call("group.list", conv)).tabs.find((tab: any) => tab.id === id(popup.tabId))).toMatchObject({ isPopupWindow: true });
    });
  });

  it("独立小窗的 opener 在分组外（用户自己的页）：不管这个小窗，不通知", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    const popup = await s.f.pageOpensPopupWindow(mine, "https://popup.example/"); await flush();
    expect(s.f.windows.has(popup.windowId)).toBe(true);
    expect(s.f.tabs.get(popup.tabId)?.groupId).toBe(-1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  // opener 已关闭时的确定行为：无法确定它属于哪个对话 → 当作没有 opener，小窗原样保留，不通知、不抛错
  it("独立小窗弹出时 opener 已经关闭：小窗原样保留，不进任何分组，不通知，不抛错", async () => {
    const s = setup(); const opener = await s.open();
    const popup = await s.f.pageOpensPopupWindow(opener, "https://popup.example/");
    s.notes.length = 0;
    // 同一时刻 opener 被关：先关 opener，再让已创建的小窗事件被处理
    await s.f.closeTab(opener); await flush();
    const late = await s.f.pageOpensPopupWindow(opener, "https://late.example/"); await flush();
    expect(s.f.windows.has(late.windowId)).toBe(true);
    expect(s.f.tabs.get(late.tabId)?.groupId).toBe(-1);
    expect(s.noteTypes("tabs.opened").filter(note => note.url === "https://late.example/")).toEqual([]);
    expect(popup.tabId).toBeDefined();
  });

  it("两个对话各开各的，新页进各自的分组", async () => {
    const s = setup(); const mine = await s.open(); const theirs = await s.open(other, "https://b.example/");
    const popupA = await s.f.pageOpensTab(mine, "https://pa.example/"); const popupB = await s.f.pageOpensTab(theirs, "https://pb.example/"); await flush();
    expect(s.f.tabs.get(popupA)?.groupId).toBe(s.f.tabs.get(mine)?.groupId);
    expect(s.f.tabs.get(popupB)?.groupId).toBe(s.f.tabs.get(theirs)?.groupId);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("新页已经被关掉或 opener 已不在：不抛错", async () => {
    const s = setup(); const opener = await s.open();
    await expect((async () => {
      const popup = await s.f.pageOpensTab(opener, "https://popup.example/");
      await s.f.closeTab(popup); await s.f.closeTab(opener); await flush();
    })()).resolves.toBeUndefined();
  });
});

// —— 链接（target=_blank）打开的新标签页没有 openerTabId，改用 webNavigation.onCreatedNavigationTarget 判断来源 ——
describe("链接打开的新标签页（没有 opener，靠 onCreatedNavigationTarget）", () => {
  it("manifest 权限列表包含 webNavigation", async () => {
    const { readFileSync } = await import("node:fs");
    expect(JSON.parse(readFileSync("apps/browser-extension/manifest.json", "utf8")).permissions).toContain("webNavigation");
  });

  // 同上，收编照旧，不发 tabs.opened
  it("来源是本对话分组里的页：收编进分组、算 FtAi 开的、不再发 tabs.opened，group.list 列出且不是拖入页", async () => {
    const s = setup(); const source = await s.open();
    const tab = await s.f.linkOpensTab(source, "https://blank.example/target"); await flush();
    expect(s.f.tabs.get(tab)?.groupId).toBe(s.f.tabs.get(source)?.groupId);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
    const listed = (await s.call("group.list", conv)).tabs as any[];
    expect(listed.find(item => item.id === id(tab))).toMatchObject({ handedOverOrigin: null });
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
  });

  it.each([["onCreated 先到", "created-first"], ["onCreatedNavigationTarget 先到", "target-first"]] as const)("两个事件的先后不影响收编（%s）", async (_label, order) => {
    const s = setup(); const source = await s.open();
    const tab = await s.f.linkOpensTab(source, "https://blank.example/", { order }); await flush();
    expect(s.f.tabs.get(tab)?.groupId).toBe(s.f.tabs.get(source)?.groupId);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("只有 onCreatedNavigationTarget、没有 tabs.onCreated 事件时也能收编（新标签页已经存在）", async () => {
    const s = setup(); const source = await s.open();
    const tab = await s.f.linkOpensTab(source, "https://blank.example/", { order: "target-first" }); await flush();
    expect(s.f.tabs.get(tab)?.groupId).toBe(s.f.tabs.get(source)?.groupId);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("来源是本对话的小窗页：同样收编（新标签页进小窗所在对话的分组）", async () => {
    const s = setup(); const opener = await s.open();
    const popup = await s.f.pageOpensPopupWindow(opener, "https://popup.example/"); await flush();
    s.notes.length = 0;
    const tab = await s.f.linkOpensTab(popup.tabId, "https://blank.example/from-popup"); await flush();
    expect(s.noteTypes("tabs.opened")).toEqual([]);
    expect(((await s.call("group.list", conv)).tabs as any[]).some(item => item.id === id(tab))).toBe(true);
  });

  it("没有 opener 的独立小窗（链接 / 脚本打开）：原样保留，里面的页面记为本对话小窗页，不再发 tabs.opened", async () => {
    const s = setup(); const source = await s.open();
    const popup = await s.f.linkOpensPopupWindow(source, "https://popup.example/login"); await flush();
    expect(s.f.windows.has(popup.windowId)).toBe(true);
    expect(s.f.tabs.get(popup.tabId)?.groupId).toBe(-1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
    expect(((await s.call("group.list", conv)).tabs as any[]).find(item => item.id === id(popup.tabId))).toMatchObject({ isPopupWindow: true });
  });

  it("来源在分组外（用户自己的页）：不收编、不通知", async () => {
    const s = setup(); await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    const tab = await s.f.linkOpensTab(mine, "https://blank.example/"); await flush();
    expect(s.f.tabs.get(tab)?.groupId).toBe(-1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("来源页已经关闭：不收编、不通知、不抛错", async () => {
    const s = setup(); const source = await s.open();
    await s.open(conv, "https://keep-group-alive.example/");
    const pending = s.f.linkOpensTab(source, "https://blank.example/", { navigationTarget: false });
    const tab = await pending; await s.f.closeTab(source);
    await expect((async () => { for (const _ of [0]) await flush(); })()).resolves.toBeUndefined();
    const second = await s.f.linkOpensTab(source, "https://late.example/").catch(() => null);
    await flush();
    expect(s.noteTypes("tabs.opened").filter(note => note.url === "https://late.example/")).toEqual([]);
    expect(tab).toBeDefined(); expect(second === null || s.f.tabs.get(second)?.groupId === -1).toBe(true);
  });

  it("同一个新标签页同时触发 tabs.onCreated（带 opener）和 onCreatedNavigationTarget：只收编一次，不再通知", async () => {
    const s = setup(); const source = await s.open();
    const tab = await s.f.linkOpensTab(source, "https://blank.example/", { withOpenerToo: true }); await flush();
    expect(s.noteTypes("tabs.opened")).toEqual([]);
    expect(((await s.call("group.list", conv)).tabs as any[]).filter(item => item.id === id(tab))).toHaveLength(1);
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
  });

  it.each([["onCreated 先到", "created-first"], ["onCreatedNavigationTarget 先到", "target-first"]] as const)("两个事件都带来源时先后不同也只收编一次、不通知（%s）", async (_label, order) => {
    const s = setup(); const source = await s.open();
    const tab = await s.f.linkOpensTab(source, "https://blank.example/", { withOpenerToo: true, order }); await flush();
    expect(((await s.call("group.list", conv)).tabs as any[]).filter(item => item.id === id(tab))).toHaveLength(1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("小窗同时有 opener 和导航目标事件：只记录一次、不通知", async () => {
    const s = setup(); const source = await s.open();
    const popup = await s.f.linkOpensPopupWindow(source, "https://popup.example/", { withOpenerToo: true }); await flush();
    expect(((await s.call("group.list", conv)).tabs as any[]).filter(item => item.id === id(popup.tabId))).toHaveLength(1);
    expect(s.noteTypes("tabs.opened")).toEqual([]);
  });

  it("不改前台：收编链接打开的新标签页也不调用任何改变前台的接口", async () => {
    const s = setup(); const source = await s.open(); s.f.activate(source);
    s.f.chrome.tabs.update.mockClear(); s.f.chrome.windows.update.mockClear();
    await s.f.linkOpensTab(source, "https://blank.example/"); await flush();
    expect(s.f.chrome.tabs.update.mock.calls.filter(([, properties]) => properties && "active" in properties)).toEqual([]);
    expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
  });
});

// —— Chrome 休眠后标签页换 ID（tabs.onReplaced），旧 ID 的全部记录要挪到新 ID ——
describe("标签页换 ID（tabs.onReplaced）", () => {
  async function dragged(s: Setup) {
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]); await flush();
    return mine;
  }
  const listed = async (s: Setup) => (await s.call("group.list", conv)).tabs as any[];

  it("FtAi 开的页被替换：新 ID 仍是 FtAi 开的（不是拖入页），旧 ID 不再列出", async () => {
    const s = setup(); const old = await s.open(); await s.open(conv, "https://other.example/");
    const next = await s.f.replaceTab(old); await flush();
    const tabs = await listed(s);
    expect(tabs.find(item => item.id === id(next))).toMatchObject({ handedOverOrigin: null });
    expect(tabs.some(item => item.id === id(old))).toBe(false);
  });

  it("FtAi 开的页被替换后归档对话：被关掉，而不是只移出分组", async () => {
    const s = setup(); const old = await s.open(); const keep = await s.open(conv, "https://other.example/");
    const next = await s.f.replaceTab(old); await flush();
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
    expect(s.f.tabs.has(next)).toBe(false); expect(s.f.tabs.has(keep)).toBe(false);
  });

  it("拖入页被替换：新 ID 仍是拖入页，拖入站点不变；收尾时移出分组而不是被关掉", async () => {
    const s = setup(); await s.open();
    const mine = await dragged(s);
    const next = await s.f.replaceTab(mine); await flush();
    expect((await listed(s)).find(item => item.id === id(next))).toMatchObject({ handedOverOrigin: "https://user.example" });
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 1, released: 1 });
    expect(s.f.tabs.has(next)).toBe(true);
  });

  it("拖入页被替换后，旧拖入站点记录不残留在旧 ID 上（旧 ID 之后被别的标签页复用也不会被误认）", async () => {
    const s = setup(); await s.open();
    const mine = await dragged(s);
    await s.f.replaceTab(mine); await flush();
    expect(JSON.stringify(s.f.local)).not.toContain(`"${mine}":`);
  });

  it("小窗页被替换：新 ID 仍记为本对话小窗页（isPopupWindow），收尾时被关掉", async () => {
    const s = setup(); const opener = await s.open();
    const popup = await s.f.pageOpensPopupWindow(opener, "https://popup.example/"); await flush();
    const next = await s.f.replaceTab(popup.tabId); await flush();
    expect((await listed(s)).find(item => item.id === id(next))).toMatchObject({ isPopupWindow: true });
    expect(await s.call("group.close", { conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
  });

  it("旧 ID 再用报「不在分组 / 不存在」，新 ID 能正常读写", async () => {
    const s = setup(); const old = await s.open();
    const next = await s.f.replaceTab(old); await flush();
    await expect(s.send(old, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: expect.stringMatching(/^tab_not_(in_group|found)$/) });
    await expect(s.call("tabs.read", { ...conv, tabId: id(old), expectedOrigin: "https://a.example" })).rejects.toMatchObject({ code: expect.stringMatching(/^tab_not_(in_group|found)$/) });
    await expect(s.send(next, "Page.getLayoutMetrics")).resolves.toBeDefined();
    await expect(s.call("tabs.read", { ...conv, tabId: id(next), expectedOrigin: "https://a.example" })).resolves.toMatchObject({ tabId: id(next) });
  });

  it("存储里的记录真的被改写：扩展后台重启（重新构造对象、存储保留）后仍认得新 ID，也仍然是 FtAi 开的", async () => {
    const s = setup(); const old = await s.open(); await s.open(conv, "https://other.example/");
    const next = await s.f.replaceTab(old); await flush();
    const groups2 = new ConversationGroups(s.f.chrome, info.instanceId);
    const sessions2 = new DebuggerSessions(s.f.chrome, groups2, info.instanceId);
    const methods2 = createExtensionMethods(s.f.chrome, info, groups2, sessions2);
    const tabs = (await methods2["group.list"](conv) as any).tabs as any[];
    expect(tabs.find(item => item.id === id(next))).toMatchObject({ handedOverOrigin: null });
    await expect(methods2["debugger.send"]({ ...conv, tabId: id(next), method: "Page.getLayoutMetrics" })).resolves.toBeDefined();
    expect(await methods2["group.close"]({ conversationId: conv.conversationId })).toEqual({ closed: 2, released: 0 });
  });

  it("与本对话无关的标签页被替换：什么都不做（存储记录一字不变，不通知，不抛错）", async () => {
    const s = setup(); await s.open();
    const stranger = s.f.userTab("https://user.example/inbox");
    const before = JSON.stringify(s.f.local); s.notes.length = 0;
    await s.f.replaceTab(stranger); await flush();
    expect(JSON.stringify(s.f.local)).toBe(before);
    expect(s.notes).toEqual([]);
    expect(await listed(s)).toHaveLength(1);
  });

  it("只改被替换标签页所在对话的记录，别的对话不受影响", async () => {
    const s = setup(); const mine = await s.open(); const theirs = await s.open(other, "https://b.example/");
    const next = await s.f.replaceTab(mine); await flush();
    const theirList = (await s.call("group.list", other)).tabs as any[];
    expect(theirList.map(item => item.id)).toEqual([id(theirs)]);
    expect(theirList[0].handedOverOrigin).toBeNull();
    expect(((await listed(s)).map(item => item.id))).toEqual([id(next)]);
  });

  it("本轮挂着调试器的标签页被替换：新 ID 可以重新挂载并转发命令；旧 ID 上没有残留的调试器会话，turn.end 不报错", async () => {
    const s = setup(); const old = await s.open();
    await s.send(old, "Page.getLayoutMetrics");
    const next = await s.f.replaceTab(old); await flush();
    await expect(s.send(old, "Page.getLayoutMetrics")).rejects.toBeInstanceOf(Error);
    await expect(s.send(next, "Page.getLayoutMetrics")).resolves.toBeDefined();
    expect(s.f.attached.has(next)).toBe(true);
    await expect(s.turnEnd()).resolves.toBeDefined();
    expect(s.f.attached.size).toBe(0);
  });

  it("连续替换两次（A→B→C）：仍然只有最新的 ID，且仍是 FtAi 开的", async () => {
    const s = setup(); const a = await s.open(); await s.open(conv, "https://other.example/");
    const b = await s.f.replaceTab(a); await flush();
    const c = await s.f.replaceTab(b); await flush();
    const tabs = await listed(s);
    expect(tabs.some(item => item.id === id(a) || item.id === id(b))).toBe(false);
    expect(tabs.find(item => item.id === id(c))).toMatchObject({ handedOverOrigin: null });
  });
});
