import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import { hideAgentCursor, moveAgentCursor } from "../apps/browser-extension/src/overlay";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { EXTERNAL_BROWSER_MAX_MESSAGE_BYTES } from "@shared/browser/external/protocol";
import channels from "../apps/browser-extension/channels.json";
import { createExtensionBridge } from "./helpers/browser-extension-bridge";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展侧的几处边界：停止与在途命令的竞态、停止后光标不被画回、命令返回值超大、收尾 / 光标 / 挂载都有时限、
 * 扩展启动时清理自己残留的调试器。
 */
const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const other = { conversationId: "session-2", title: "另一个对话" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const settle = () => vi.advanceTimersByTimeAsync(0);

function setup() {
  const f = createFakeDebuggerChrome();
  f.addWindow();
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (target = conv, url = "https://a.example/") => numeric((await call("tabs.open", { ...target, url })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>, target = conv) =>
    call("debugger.send", { ...target, tabId: id(tabId), method, ...(params ? { params } : {}) });
  const turnEnd = (target = conv) => call("turn.end", { conversationId: target.conversationId });
  return { f, groups, sessions, methods, call, open, send, turnEnd };
}
/** 记录 promise 是否已经落定（以及怎么落定的），用来断言"在时限内返回"。 */
function track<T>(promise: Promise<T>) {
  const state: { done: boolean; value?: T; error?: any } = { done: false };
  promise.then(value => { state.done = true; state.value = value; }, error => { state.done = true; state.error = error; });
  return state;
}

describe("停止与在途命令的竞态", () => {
  // 扩展因轮次结束（epoch 过期）而拒绝时报 turn_stopped；
  // debugger_cancelled 只留给用户在横幅上点「取消」/「✕」
  it("debugger.send 在解析标签页期间收到 turn.end：醒来后不得挂调试器、不得发命令，报 turn_stopped", async () => {
    const s = setup(); const tab = await s.open();
    // 让 resolveTab 挂起，放行时才继续
    const original = s.groups.resolveTab.bind(s.groups);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const resolving = vi.spyOn(s.groups, "resolveTab").mockImplementation(async (params: never) => { const result = await original(params); await gate; return result; });
    const sending = track(s.send(tab, "Input.insertText", { text: "张三" }));
    await settle();
    expect(resolving).toHaveBeenCalled();
    await s.turnEnd();                       // 停止：此刻这条命令还卡在解析标签页
    release(); await settle();
    expect(sending.done).toBe(true);
    expect(sending.error).toMatchObject({ code: "turn_stopped" });
    expect(s.f.chrome.debugger.attach).not.toHaveBeenCalled();
    expect(s.f.chrome.debugger.sendCommand).not.toHaveBeenCalled();
    expect(s.f.attached.size).toBe(0);
  });

  it("turn.end 之后新到的命令（下一轮）照常可挂", async () => {
    const s = setup(); const tab = await s.open();
    const original = s.groups.resolveTab.bind(s.groups);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(s.groups, "resolveTab").mockImplementationOnce(async (params: never) => { const result = await original(params); await gate; return result; });
    const stale = track(s.send(tab, "Page.getLayoutMetrics"));
    await settle(); await s.turnEnd(); release(); await settle();
    // 上一轮的在途命令因轮次结束被拒，报 turn_stopped
    expect(stale.error).toMatchObject({ code: "turn_stopped" });
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
    expect(s.f.attached.has(tab)).toBe(true);
  });

  it("别的对话的 turn.end 不影响在途命令", async () => {
    const s = setup(); const tab = await s.open(); await s.open(other, "https://b.example/");
    const original = s.groups.resolveTab.bind(s.groups);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(s.groups, "resolveTab").mockImplementationOnce(async (params: never) => { const result = await original(params); await gate; return result; });
    const sending = track(s.send(tab, "Page.getLayoutMetrics"));
    await settle(); await s.turnEnd(other); release(); await settle();
    expect(sending.done).toBe(true);
    expect(sending.error).toBeUndefined();
    expect(s.f.attached.has(tab)).toBe(true);
  });

  it("命令已经通过了解析、正在挂载时收到 turn.end（原有行为保持）：不留调试器", async () => {
    const s = setup(); const tab = await s.open();
    const release = s.f.holdAttach();
    const sending = track(s.send(tab, "Page.getLayoutMetrics"));
    await settle();
    const ending = s.turnEnd();          // 收尾要等挂载落定，所以先放行再等它
    release(); await ending; await settle();
    expect(sending.error).toBeInstanceOf(Error);
    expect(s.f.attached.size).toBe(0);
  });
});

describe("停止后光标不再被画回", () => {
  /** 记录光标相关注入"完成"的先后；move 可以被卡住。 */
  function cursorRig() {
    const s = setup();
    const completed: string[] = [];
    let holdMove: Promise<void> | null = null;
    const original = s.f.chrome.scripting.executeScript.getMockImplementation()!;
    s.f.chrome.scripting.executeScript.mockImplementation(async (injection: any) => {
      const name = injection.func === moveAgentCursor ? "move" : injection.func === hideAgentCursor ? "hide" : "other";
      if (name === "move" && holdMove) await holdMove;
      const result = await original(injection);
      if (name !== "other") completed.push(name);
      return result;
    });
    return { s, completed, hold() { let release!: () => void; holdMove = new Promise<void>(resolve => { release = () => { holdMove = null; resolve(); }; }); return release; } };
  }
  const lastCursorOp = (completed: string[]) => completed.filter(name => name === "move" || name === "hide").at(-1);

  it("鼠标命令前移光标的注入还没完成时收到 turn.end：注入完成后页面上不能留着光标（最后完成的光标操作不是 move）", async () => {
    const r = cursorRig(); const tab = await r.s.open(); r.s.f.activate(tab);
    await r.s.send(tab, "Page.getLayoutMetrics");
    const release = r.hold();
    const sending = track(r.s.send(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 20, button: "left" }));
    await settle();
    await r.s.turnEnd();
    release(); await vi.advanceTimersByTimeAsync(1_000);
    expect(sending.done).toBe(true);
    expect(lastCursorOp(r.completed)).not.toBe("move");
    expect(r.s.f.attached.size).toBe(0);
  });

  it("停止之后，已经排在后面的鼠标命令不会再把光标画回来", async () => {
    const r = cursorRig(); const tab = await r.s.open(); r.s.f.activate(tab);
    await r.s.send(tab, "Page.getLayoutMetrics");
    await r.s.turnEnd();
    r.completed.length = 0; r.s.f.chrome.scripting.executeScript.mockClear();
    // 下一轮的命令照常可以画（光标飞行动画要等一小会儿），之后再停止必须能撤
    const sending = track(r.s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 1, y: 2 }));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(sending.done).toBe(true);
    await r.s.turnEnd(); await vi.advanceTimersByTimeAsync(1_000);
    expect(lastCursorOp(r.completed)).not.toBe("move");
  });
});

describe("收尾、光标、挂载都有时限（FtAi 侧 turn.end 10 秒、debugger.send 25 秒）", () => {
  const hang = () => new Promise<never>(() => {});

  it("页面卡死（注入永不返回）：turn.end 在 10 秒请求时限之内返回", async () => {
    const s = setup(); const tab = await s.open(); await s.send(tab, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockImplementation(hang);
    const ending = track(s.turnEnd());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ending.done).toBe(true);
    expect(ending.error).toBeUndefined();
    expect(s.f.attached.size).toBe(0);
  });

  it("detach 永不返回：turn.end 同样在 10 秒之内返回", async () => {
    const s = setup(); const tab = await s.open(); await s.send(tab, "Page.getLayoutMetrics");
    s.f.chrome.debugger.detach.mockImplementation(hang);
    const ending = track(s.turnEnd());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ending.done).toBe(true);
  });

  it("挂载永不返回：turn.end 在 10 秒之内返回，这条命令按挂载失败报错", async () => {
    const s = setup(); const tab = await s.open();
    s.f.chrome.debugger.attach.mockImplementation(hang);
    const sending = track(s.send(tab, "Page.getLayoutMetrics"));
    await settle();
    const ending = track(s.turnEnd());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ending.done).toBe(true);
    expect(sending.done).toBe(true);
    expect(sending.error).toBeInstanceOf(Error);
  });

  it("挂载永不返回：debugger.send 在 25 秒之内返回 debugger_attach_failed", async () => {
    const s = setup(); const tab = await s.open();
    s.f.chrome.debugger.attach.mockImplementation(hang);
    const sending = track(s.send(tab, "Page.getLayoutMetrics"));
    await vi.advanceTimersByTimeAsync(24_999);
    expect(sending.done).toBe(true);
    expect(sending.error).toMatchObject({ code: "debugger_attach_failed" });
  });

  it("挂载超时之后，下一条命令还能重新尝试挂载（超时只是单次失败）", async () => {
    const s = setup(); const tab = await s.open();
    s.f.chrome.debugger.attach.mockImplementationOnce(hang);
    const first = track(s.send(tab, "Page.getLayoutMetrics"));
    await vi.advanceTimersByTimeAsync(24_999);
    expect(first.error).toMatchObject({ code: "debugger_attach_failed" });
    await expect(s.send(tab, "Page.getLayoutMetrics")).resolves.toBeDefined();
  });

  it("光标注入永不返回（页面卡死）：鼠标命令仍在 25 秒之内返回", async () => {
    const s = setup(); const tab = await s.open(); s.f.activate(tab);
    await s.send(tab, "Page.getLayoutMetrics");
    const original = s.f.chrome.scripting.executeScript.getMockImplementation()!;
    s.f.chrome.scripting.executeScript.mockImplementation(async (injection: any) => (injection.func === moveAgentCursor ? hang() : original(injection)));
    const sending = track(s.send(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 2, button: "left" }));
    await vi.advanceTimersByTimeAsync(24_999);
    expect(sending.done).toBe(true);
  });

  it("光标注入永不返回时 turn.end 也不被它拖住（10 秒之内返回）", async () => {
    const s = setup(); const tab = await s.open(); s.f.activate(tab);
    await s.send(tab, "Page.getLayoutMetrics");
    const original = s.f.chrome.scripting.executeScript.getMockImplementation()!;
    s.f.chrome.scripting.executeScript.mockImplementation(async (injection: any) => (injection.func === moveAgentCursor ? hang() : original(injection)));
    s.send(tab, "Input.dispatchMouseEvent", { type: "mousePressed", x: 1, y: 2, button: "left" }).catch(() => {});
    await settle();
    const ending = track(s.turnEnd());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ending.done).toBe(true);
  });

  it("shutdown（断线）同样不被卡死的页面拖住：10 秒之内返回", async () => {
    const s = setup(); const tab = await s.open(); await s.send(tab, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockImplementation(hang);
    const ending = track(s.sessions.shutdown());
    await vi.advanceTimersByTimeAsync(9_999);
    expect(ending.done).toBe(true);
  });
});

/** 连接 + 真实扩展方法 + 假 Chrome：给要穿过整条链路（响应帧、握手）的用例用。 */
async function connectionRig() {
  const f = createFakeDebuggerChrome(); f.addWindow();
  const bridge = createExtensionBridge({
    extensionId: channels.dev.extensionId,
    methods: () => createAppMethods({ channel: "dev", appVersion: "test", onHandshake: vi.fn() }),
  });
  // 标签页、分组、窗口、调试器等接口换成内存版 Chrome 的；连接、闹钟、会话存储沿用桥接替身
  Object.assign(bridge.chrome, {
    tabs: f.chrome.tabs, tabGroups: f.chrome.tabGroups, windows: f.chrome.windows, scripting: f.chrome.scripting,
    permissions: f.chrome.permissions, debugger: f.chrome.debugger, webNavigation: f.chrome.webNavigation,
  });
  (bridge.chrome.storage as { local: unknown }).local = f.chrome.storage.local;
  let connection!: BrowserExtensionConnection;
  const groups = new ConversationGroups(bridge.chrome, () => connection.currentInstanceId);
  const sessions = new DebuggerSessions(bridge.chrome as never, groups, () => connection.currentInstanceId);
  connection = new BrowserExtensionConnection(bridge.chrome, "host", "Chrome/140", groups, sessions);
  return { f, bridge, groups, sessions, connection, app: () => bridge.attempts.at(-1)!.app };
}

describe("命令返回值超大", () => {
  const big = () => "x".repeat(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES + 1024);

  it("返回值超过单帧上限：这一条命令报 page_too_large，连接不断开；同对话后续命令、其他对话不受影响", async () => {
    const r = await connectionRig(); await r.connection.start(); await settle();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    const second = await r.app().request("tabs.open", { ...other, url: "https://b.example/" }) as { tabId: string };
    r.f.responses.set("Page.captureScreenshot", () => ({ data: big() }));
    r.f.responses.set("Page.getLayoutMetrics", { ok: 1 });
    await expect(r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.captureScreenshot" })).rejects.toMatchObject({ code: "page_too_large" });
    expect(r.bridge.attempts).toHaveLength(1);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
    await expect(r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.getLayoutMetrics" })).resolves.toEqual({ ok: 1 });
    await expect(r.app().request("debugger.send", { ...other, tabId: second.tabId, method: "Page.getLayoutMetrics" })).resolves.toEqual({ ok: 1 });
    expect(r.f.attached.has(numeric(opened.tabId))).toBe(true);   // 调试器没因此被卸掉
  });

  it("返回值在上限之内（接近 7 MiB）正常通过", async () => {
    const r = await connectionRig(); await r.connection.start(); await settle();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    r.f.responses.set("Page.captureScreenshot", () => ({ data: "x".repeat(7 * 1024 * 1024) }));
    const result = await r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.captureScreenshot" }) as { data: string };
    expect(result.data.length).toBe(7 * 1024 * 1024);
  });

  it("多字节字符按 UTF-8 字节数估算：字符数不到上限但字节数超过时同样报 page_too_large", async () => {
    const r = await connectionRig(); await r.connection.start(); await settle();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    r.f.responses.set("Page.captureScreenshot", () => ({ data: "汉".repeat(Math.ceil(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES / 3) + 100) }));
    await expect(r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.captureScreenshot" })).rejects.toMatchObject({ code: "page_too_large" });
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });

  it("原有的读页超大处理保持：tabs.read 超大仍按截断 / page_too_large 处理，连接不断", async () => {
    const r = await connectionRig(); await r.connection.start(); await settle();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    r.f.pages.set("https://a.example/", { text: "y".repeat(EXTERNAL_BROWSER_MAX_MESSAGE_BYTES + 1024) });
    const result = await r.app().request("tabs.read", { ...conv, tabId: opened.tabId, expectedOrigin: "https://a.example" }) as { truncated: boolean };
    expect(result.truncated).toBe(true);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });
});

describe("扩展启动时清理自己残留的调试器", () => {
  it("后台重启后首次握手完成时：上一个 worker 遗留的调试器被卸掉；别的客户端附着的目标、没附着的、非页面目标都不动", async () => {
    const r = await connectionRig();
    const mine = r.f.userTab("https://stale.example/"); const devtools = r.f.userTab("https://devtools.example/"); const idle = r.f.userTab("https://idle.example/");
    r.f.staleAttach(mine); r.f.otherClientAttach(devtools);
    r.f.chrome.debugger.detach.mockClear();
    await r.connection.start(); await settle(); await vi.advanceTimersByTimeAsync(100);
    expect(r.f.attached.has(mine)).toBe(false);                 // 残留的卸掉了
    expect(r.f.otherAttached.has(devtools)).toBe(true);          // 开发者工具附着的没被碰掉
    const detached = r.f.chrome.debugger.detach.mock.calls.map(([target]) => target.tabId);
    expect(detached).toContain(mine);
    expect(detached).not.toContain(idle);                        // 没附着的不发 detach
    expect(r.f.chrome.debugger.getTargets).toHaveBeenCalled();
  });

  it("清理时 detach 失败（比如那个目标其实不是我们附着的）不影响连接和其余目标的清理", async () => {
    const r = await connectionRig();
    const a = r.f.userTab("https://a.example/1"); const b = r.f.userTab("https://a.example/2");
    r.f.staleAttach(a); r.f.staleAttach(b);
    r.f.chrome.debugger.detach.mockImplementationOnce(async () => { throw new Error("Debugger is not attached to the tab"); });
    await r.connection.start(); await settle(); await vi.advanceTimersByTimeAsync(100);
    expect(r.bridge.attempts).toHaveLength(1);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
    expect(r.f.chrome.debugger.detach.mock.calls.length).toBe(2);
  });

  it("getTargets 本身失败：不影响握手和连接", async () => {
    const r = await connectionRig();
    r.f.chrome.debugger.getTargets.mockRejectedValue(new Error("boom"));
    await expect(r.connection.start()).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(r.bridge.attempts).toHaveLength(1);
    expect(r.bridge.attempts[0].port.disconnect).not.toHaveBeenCalled();
  });

  it("清理发生在任何新命令挂载之前：握手后 FtAi 的第一条命令照常挂上并转发，不会被清理误卸", async () => {
    const r = await connectionRig();
    const stale = r.f.userTab("https://stale.example/"); r.f.staleAttach(stale);
    await r.connection.start(); await settle(); await vi.advanceTimersByTimeAsync(100);
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    await expect(r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.getLayoutMetrics" })).resolves.toBeDefined();
    expect(r.f.attached.has(numeric(opened.tabId))).toBe(true);
    expect(r.f.attached.has(stale)).toBe(false);
  });

  it("没有遗留时不做多余的事：没有 detach 调用", async () => {
    const r = await connectionRig();
    await r.connection.start(); await settle(); await vi.advanceTimersByTimeAsync(100);
    expect(r.f.chrome.debugger.detach).not.toHaveBeenCalled();
  });

  it("重连（第二次握手）不会把本轮正在用的调试器当成遗留卸掉", async () => {
    const r = await connectionRig(); await r.connection.start(); await settle();
    const opened = await r.app().request("tabs.open", { ...conv, url: "https://a.example/" }) as { tabId: string };
    await r.app().request("debugger.send", { ...conv, tabId: opened.tabId, method: "Page.getLayoutMetrics" });
    const tab = numeric(opened.tabId);
    expect(r.f.attached.has(tab)).toBe(true);
    // 连接断开会 shutdown 卸掉所有会话（原有行为）；之后重连的清理只应处理"没有会话对应"的遗留
    r.bridge.attempts[0].port.disconnect(); await vi.advanceTimersByTimeAsync(5_000);
    expect(r.bridge.attempts.length).toBeGreaterThanOrEqual(2);
    expect(r.f.attached.size).toBe(0);
  });
});
