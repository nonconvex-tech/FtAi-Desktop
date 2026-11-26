import { readFileSync } from "node:fs";
import { declaredBrowserTool } from "./helpers/browser-tool-harness";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { BrowserExtensionConnection } from "../apps/browser-extension/src/connection";
import {
  AGENT_CURSOR_INJECTION_STYLE, AGENT_GLOW_INJECTION_STYLE, moveAgentCursor, setAgentOverlaysHidden, showAgentGlow,
} from "../apps/browser-extension/src/overlay";
import * as overlayModule from "../apps/browser-extension/src/overlay";
import { AGENT_CURSOR_STYLE } from "@shared/browser/agent/agent-overlay-style";
import { ExternalBrowserRpc } from "@shared/browser/external/rpc";
import { createAppMethods } from "../apps/electron/main/browser/external/methods";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import channels from "../apps/browser-extension/channels.json";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展一侧的收尾、光标与光晕。
 *
 * - 扩展后台重启后，残留的 ⏳ 和光晕要收拾掉。扩展启动（或握手成功）时，凡是扩展记录在案的 FtAi 分组，
 *   标题以「⏳ FtAi - 」开头的，都改成「✅ FtAi - …」，并撤掉这些分组里标签上的光晕；不是 FtAi 记录在案的分组不碰。
 *   这里走真实的连接对象（BrowserExtensionConnection）：新后台里新建分组对象、连接对象，start() 握手成功之后看结果。
 * - 截图前藏起光标和光晕后，放回失败也能恢复——showAgentGlow、moveAgentCursor 发现宿主元素已经存在、
 *   但处于隐藏状态时，要把它显示出来。
 * - 光标时长只定义一处——主进程按下前的停顿引用 AGENT_CURSOR_STYLE.travelMs；光标透明度过渡（360 毫秒）、
 *   点击扩散放大倍数（2.1）放进共用常量，内置与扩展都从那里取。
 * - 光标样式一次注入——moveAgentCursor(x, y, style)，样式作为第三个参数随注入一起传，不先单独注入样式，
 *   也不留兜底的字面量；一个鼠标事件只注入一次光标脚本，拖拽时也一样。
 * - 光晕的两个修正——① 某个标签的光晕注入卡住时，不能拖慢同一对话里另一个标签的第一个命令；
 *   ② 用户拖进分组的页被 browser_close 还给用户（released）之后撤掉它的光晕，并从本轮亮光晕的标签里删掉，之后页面跳转也不再点亮。
 * - 提示词里 Chrome 开页的说明不写切到前台、拉到前面，只说新页在后台打开（中英文）。
 *   扩展 tabs.open 的后台行为见 browser-external-turn-status-extension、browser-external-groups-extension。
 *
 * 替身只在边界：内存版 Chrome（helpers/fake-chrome-debugger）。注入网页的函数在每个标签页各自的假 DOM 里真正执行
 * （按 toString 重建，和真实注入一样要求自包含）；断言看页面上有没有可见的光标 / 光晕。
 */

const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);
const flush = () => new Promise<void>((resolveFlush) => setTimeout(resolveFlush, 0));

// —— 每个标签页一份假 DOM ——

interface FakeNode { id: string; style: Record<string, string>; attributes: Record<string, string>; shadowHtml: string; inner: { style: Record<string, string> }[] }
class FakeObserver { constructor(readonly callback: () => void) {} observe() {} disconnect() {} takeRecords() { return []; } }

function createPageDom() {
  const nodes = new Map<string, FakeNode & Record<string, unknown>>();
  const window: Record<string, unknown> = {};
  const make = () => {
    const node: any = {
      id: "", style: {} as Record<string, string>, attributes: {} as Record<string, string>, shadowHtml: "", inner: [] as any[],
      setAttribute(name: string, value: string) { node.attributes[name] = value; },
      remove() { nodes.delete(node.id); },
      append() {}, appendChild: (child: unknown) => child,
      attachShadow() {
        return {
          set innerHTML(value: string) { node.shadowHtml = value; },
          get innerHTML() { return node.shadowHtml; },
          querySelector: () => {
            const element: any = { style: {} as Record<string, string>, attributes: {}, setAttribute(name: string, value: string) { element.attributes[name] = value; },
              classList: { add() {}, remove() {}, toggle() {} }, animate: () => ({ cancel() {} }), append() {}, appendChild: (child: unknown) => child, remove() {} };
            node.inner.push(element);
            return element;
          },
          querySelectorAll: () => [], appendChild: (child: unknown) => child, append() {},
        };
      },
    };
    return node;
  };
  const document = {
    getElementById: (key: string) => nodes.get(key) ?? null,
    createElement: make,
    documentElement: { appendChild: (node: FakeNode & Record<string, unknown>) => { nodes.set(node.id, node); } },
    body: { appendChild: (node: FakeNode & Record<string, unknown>) => { nodes.set(node.id, node); } },
  };
  window.document = document;
  return { nodes, window, document };
}

type PageDom = ReturnType<typeof createPageDom>;
const HIDDEN = /display:\s*none|visibility:\s*hidden/;
function overlayState(dom: PageDom, kind: "cursor" | "glow"): "absent" | "hidden" | "visible" {
  const node = [...dom.nodes.values()].find((item) => new RegExp(kind, "i").test(item.id));
  if (!node) return "absent";
  const hostStyle = `${node.style.cssText ?? ""};display:${node.style.display ?? ""};visibility:${node.style.visibility ?? ""}`;
  if (HIDDEN.test(hostStyle) || node.style.opacity === "0") return "hidden";
  if (node.inner.some((element) => HIDDEN.test(`display:${element.style.display ?? ""};visibility:${element.style.visibility ?? ""}`))) return "hidden";
  return "visible";
}

/** 在这个假 DOM 里执行一个注入函数（按 toString 重建，和真实注入一样）。 */
function runIn(dom: PageDom, func: (...args: any[]) => unknown, args: unknown[] = []): unknown {
  const globals = globalThis as Record<string, unknown>;
  const saved = { document: globals.document, window: globals.window, MutationObserver: globals.MutationObserver };
  Object.assign(globals, { document: dom.document, window: dom.window, MutationObserver: FakeObserver });
  try {
    const rebuilt = new Function(`return (${func.toString()})`)();
    return rebuilt(...args);
  } finally { Object.assign(globals, saved); }
}

/** 一个扩展后台：分组对象 + 调试器会话 + 方法表，共用传进来的内存版 Chrome 与每页的假 DOM。 */
function backgroundOn(f: ReturnType<typeof createFakeDebuggerChrome>) {
  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  sessions.attachNotifier(() => {});
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (target = conv, url = "https://a.example/") => numeric((await call("tabs.open", { ...target, url })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>, target = conv) =>
    call("debugger.send", { ...target, tabId: id(tabId), method, ...(params ? { params } : {}) });
  return { groups, sessions, methods, call, open, send };
}

function setup() {
  const f = createFakeDebuggerChrome();
  const window = f.addWindow();
  const doms = new Map<number, PageDom>();
  const domOf = (tabId: number) => { if (!doms.has(tabId)) doms.set(tabId, createPageDom()); return doms.get(tabId)!; };
  /** 按标签挂一个注入关卡：返回 Promise 时这次注入就等它（用来制造「注入卡住」）。 */
  const injectGates: Array<(injection: any) => Promise<void> | null> = [];
  const originalExecute = f.chrome.scripting.executeScript.getMockImplementation()!;
  f.chrome.scripting.executeScript.mockImplementation(async (injection: any) => {
    if (injection.func === readBrowserDocument) return originalExecute(injection);
    for (const gate of injectGates) {
      const held = gate(injection);
      if (held) await held;
    }
    return [{ frameId: 0, result: runIn(domOf(injection.target.tabId), injection.func, injection.args ?? []) }];
  });
  return { f, window, domOf, injectGates, ...backgroundOn(f) };
}

let savedGlobals: Record<string, unknown>;
beforeEach(() => {
  const globals = globalThis as Record<string, unknown>;
  savedGlobals = { document: globals.document, window: globals.window, MutationObserver: globals.MutationObserver };
});
afterEach(() => { Object.assign(globalThis as Record<string, unknown>, savedGlobals); });

// —— 扩展后台重启后收拾残留的 ⏳ 与光晕 ——

/** 新后台里的连接对象：原生端口直接接到 FtAi 一侧的握手方法（真实的 createAppMethods）。 */
function connectionOn(f: ReturnType<typeof createFakeDebuggerChrome>, groups: ConversationGroups) {
  const session: Record<string, unknown> = {};
  const chrome = Object.assign(f.chrome, {
    runtime: {
      id: channels.dev.extensionId,
      getManifest: () => ({ version: "0.1.0" }),
      onStartup: { addListener: vi.fn() },
      connectNative: vi.fn(() => {
        const listeners: ((message: unknown) => void)[] = [];
        const disconnects: (() => void)[] = [];
        const app = new ExternalBrowserRpc((message) => { listeners.forEach((listener) => listener(structuredClone(message))); }, "app",
          createAppMethods({ channel: "dev", appVersion: "test", onHandshake: () => {} }));
        return {
          postMessage: (message: unknown) => { void app.receive(structuredClone(message)); },
          disconnect: vi.fn(() => { app.close(); disconnects.forEach((listener) => listener()); }),
          onMessage: { addListener: (listener: (message: unknown) => void) => listeners.push(listener) },
          onDisconnect: { addListener: (listener: () => void) => disconnects.push(listener) },
        };
      }),
    },
    alarms: { get: vi.fn(async () => undefined), create: vi.fn(async () => {}), clear: vi.fn(async () => true), onAlarm: { addListener: vi.fn() } },
    storage: Object.assign(f.chrome.storage, {
      session: {
        get: vi.fn(async () => structuredClone(session)),
        set: vi.fn(async (values: Record<string, unknown>) => { Object.assign(session, structuredClone(values)); }),
      },
    }),
  });
  return new BrowserExtensionConnection(chrome as never, "tech.ft.ftai.browser.dev", "Chrome/140.0.0.0", groups);
}

describe("扩展后台重启后，残留的 ⏳ 和光晕要收拾掉", () => {
  it("旧后台开过页、没收到 turn.end 就被回收：新后台握手成功后，记录在案的「⏳ FtAi - 」分组改成「✅ FtAi - …」，分组里的光晕撤掉", async () => {
    const s = setup();
    const tab = await s.open();
    const groupId = [...s.f.groups.keys()][0];
    expect(s.f.groups.get(groupId)?.title, "前提：旧后台留下了 ⏳").toBe("⏳ FtAi - 季度复盘");
    expect(overlayState(s.domOf(tab), "glow"), "前提：旧后台点亮的光晕还在页面上").toBe("visible");

    // 新后台：内存里的轮次状态全没了，只剩 storage.local 里的分组记录
    const groups = new ConversationGroups(s.f.chrome, () => connection.currentInstanceId);
    const connection = connectionOn(s.f, groups);
    await connection.start();
    // 握手成功后新后台会清理上一个后台遗留的调试器（列一次调试目标）：以此确认握手确实成功了
    await vi.waitFor(() => expect(s.f.chrome.debugger.getTargets, "前提：新后台握手成功").toHaveBeenCalled());

    await vi.waitFor(() => expect(s.f.groups.get(groupId)?.title).toBe("✅ FtAi - 季度复盘"));
    await vi.waitFor(() => expect(overlayState(s.domOf(tab), "glow")).toBe("absent"));
  });

  it("不是 FtAi 记录在案的分组（用户自己建的、标题碰巧也以「⏳ FtAi - 」开头）不碰", async () => {
    const s = setup();
    await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    const foreign = await s.f.chrome.tabs.group({ tabIds: mine, createProperties: { windowId: s.window.id } });
    await s.f.chrome.tabGroups.update(foreign, { title: "⏳ FtAi - 用户自己的分组" });
    s.f.chrome.tabGroups.update.mockClear();

    const groups = new ConversationGroups(s.f.chrome, () => connection.currentInstanceId);
    const connection = connectionOn(s.f, groups);
    await connection.start();
    await vi.waitFor(() => expect([...s.f.groups.values()].some((group) => group.title === "✅ FtAi - 季度复盘")).toBe(true));

    expect(s.f.groups.get(foreign)?.title).toBe("⏳ FtAi - 用户自己的分组");
    expect(s.f.chrome.tabGroups.update.mock.calls.filter(([groupId]) => groupId === foreign)).toEqual([]);
  });

  it("记录在案、已经是 ✅ 的分组不改名（只收拾 ⏳）", async () => {
    const s = setup();
    await s.open();
    await s.call("turn.end", { conversationId: conv.conversationId, title: conv.title });
    const groupId = [...s.f.groups.keys()][0];
    expect(s.f.groups.get(groupId)?.title, "前提：上一轮正常收尾").toBe("✅ FtAi - 季度复盘");
    s.f.chrome.tabGroups.update.mockClear();

    const groups = new ConversationGroups(s.f.chrome, () => connection.currentInstanceId);
    const connection = connectionOn(s.f, groups);
    await connection.start();
    await flush();
    await flush();

    expect(s.f.groups.get(groupId)?.title).toBe("✅ FtAi - 季度复盘");
    expect(s.f.chrome.tabGroups.update.mock.calls.filter(([id, props]) => id === groupId && (props as { title?: string }).title?.startsWith("⏳"))).toEqual([]);
  });
});

// —— 宿主元素已经存在但被藏起来时，再画要显示出来 ——

describe("截图前藏起光标和光晕后，放回失败也能恢复", () => {
  it("光晕：宿主元素还在但被藏起来（放回那一步失败）时，再注入 showAgentGlow 会把它显示出来", () => {
    const dom = createPageDom();
    runIn(dom, showAgentGlow, [AGENT_GLOW_INJECTION_STYLE]);
    runIn(dom, setAgentOverlaysHidden, [true]);
    expect(overlayState(dom, "glow"), "前提：截图前藏起来了").toBe("hidden");

    runIn(dom, showAgentGlow, [AGENT_GLOW_INJECTION_STYLE]);

    expect(overlayState(dom, "glow")).toBe("visible");
    expect([...dom.nodes.values()].filter((node) => /glow/i.test(node.id)), "不另建第二个").toHaveLength(1);
  });

  it("光标：宿主元素还在但被藏起来时，下一次 moveAgentCursor 把它显示出来，落在新坐标", () => {
    const dom = createPageDom();
    runIn(dom, moveAgentCursor, [10, 20, AGENT_CURSOR_INJECTION_STYLE]);
    runIn(dom, setAgentOverlaysHidden, [true]);
    expect(overlayState(dom, "cursor"), "前提：截图前藏起来了").toBe("hidden");

    runIn(dom, moveAgentCursor, [30, 40, AGENT_CURSOR_INJECTION_STYLE]);

    expect(overlayState(dom, "cursor")).toBe("visible");
    expect(JSON.stringify([...dom.nodes.values()].find((node) => /cursor/i.test(node.id)))).toMatch(/30px,\s*40px|30.*40/);
  });

  it("端到端：截图后「放回」那一次注入失败，下一个鼠标命令照样把光标画回来", async () => {
    const s = setup();
    const tab = await s.open();
    s.f.activate(tab);
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 40, y: 50 });
    expect(overlayState(s.domOf(tab), "cursor"), "前提：光标已画出").toBe("visible");
    // 放回（setAgentOverlaysHidden(false)）那一次注入失败
    s.injectGates.push((injection) => (injection.func === setAgentOverlaysHidden && injection.args?.[0] === false
      ? Promise.reject(new Error("Cannot access contents of the page."))
      : null));
    s.f.responses.set("Page.captureScreenshot", { data: "AAAA" });
    await s.send(tab, "Page.captureScreenshot", { format: "jpeg" });
    expect(overlayState(s.domOf(tab), "cursor"), "前提：放回失败，光标还藏着").toBe("hidden");
    s.injectGates.length = 0;

    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 60, y: 70 });

    expect(overlayState(s.domOf(tab), "cursor")).toBe("visible");
  });
});

// —— 光标时长只定义一处 ——

const source = (path: string) => readFileSync(path, "utf8");

/** 共用常量里值为 value 的那个键（不锁键名，由实现定）。 */
function styleKeyOf(value: number): string | undefined {
  return Object.entries(AGENT_CURSOR_STYLE as Record<string, number>).find(([, entry]) => entry === value)?.[0];
}

describe("光标时长只定义一处", () => {
  it("共用常量里有光标透明度过渡 360 毫秒与点击扩散放大倍数 2.1（键名由实现定）", () => {
    expect(styleKeyOf(360), "AGENT_CURSOR_STYLE 里缺透明度过渡 360").toBeDefined();
    expect(styleKeyOf(2.1), "AGENT_CURSOR_STYLE 里缺扩散放大倍数 2.1").toBeDefined();
  });

  it("主进程按下前的停顿引用 AGENT_CURSOR_STYLE.travelMs，不写字面量", () => {
    const controller = source("apps/electron/main/browser/browser-agent-controller.ts");
    expect(controller).toMatch(/from\s+["']@shared\/browser\/agent\/agent-overlay-style["']/);
    expect(controller).toMatch(/AGENT_CURSOR_STYLE\.travelMs/);
    expect(controller).not.toMatch(/POINTER_TRAVEL_MS\s*=\s*\d/);
  });

  it("内置光标组件与扩展覆盖层都不再自己写 360ms、2.1", () => {
    for (const path of ["packages/client/app/src/client/stores/react/browser.ts", "apps/browser-extension/src/overlay.ts"]) {
      const text = source(path);
      expect(text, `${path} 里还有 360ms`).not.toMatch(/360ms/);
      expect(text, `${path} 里还有 2.1`).not.toMatch(/\b2\.1\b/);
    }
  });

  it("Chrome 光标的透明度过渡与扩散倍数取自随注入传进来的样式：换一组值，画出来的就跟着变", () => {
    const fadeKey = styleKeyOf(360);
    const scaleKey = styleKeyOf(2.1);
    expect(fadeKey && scaleKey, "前提：共用常量里有这两个值").toBeTruthy();
    const dom = createPageDom();
    const style = { ...AGENT_CURSOR_INJECTION_STYLE, [fadeKey!]: 777, [scaleKey!]: 3.3 };

    runIn(dom, moveAgentCursor, [10, 20, style]);

    const html = [...dom.nodes.values()].find((node) => /cursor/i.test(node.id))?.shadowHtml ?? "";
    expect(html).toMatch(/777ms/);
    expect(html).toMatch(/scale\(3\.3\)/);
    expect(html).not.toMatch(/360ms/);
  });
});

// —— 光标样式随注入一次传入 ——

describe("光标样式一次注入", () => {
  async function visibleTab() {
    const s = setup();
    const tab = await s.open();
    s.f.activate(tab);
    await s.send(tab, "Page.getLayoutMetrics");
    s.f.chrome.scripting.executeScript.mockClear();
    return { s, tab };
  }
  const cursorInjections = (s: ReturnType<typeof setup>, tab: number) => s.f.injected(tab).filter((injection) => injection.func === moveAgentCursor);
  const styleOnlyInjections = (s: ReturnType<typeof setup>, tab: number) => s.f.injected(tab).filter((injection) => injection.func?.name === "prepareAgentCursorStyle");

  it("一个鼠标事件只注入一次光标脚本：moveAgentCursor(x, y, style)，样式就是共用常量加浅色主色；不再先单独注入一次样式", async () => {
    const { s, tab } = await visibleTab();

    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 120, y: 340 });

    const injections = cursorInjections(s, tab);
    expect(injections).toHaveLength(1);
    expect((injections[0] as { args?: unknown[] }).args).toEqual([120, 340, AGENT_CURSOR_INJECTION_STYLE]);
    expect(styleOnlyInjections(s, tab)).toEqual([]);
  });

  it("拖拽也一样：按下、按住移动、松开，每个鼠标事件各注入一次，每次都带样式", async () => {
    const { s, tab } = await visibleTab();
    const events = [
      { type: "mouseMoved", x: 10, y: 10 },
      { type: "mousePressed", x: 10, y: 10, button: "left", buttons: 1, clickCount: 1 },
      { type: "mouseMoved", x: 20, y: 20, button: "left", buttons: 1 },
      { type: "mouseMoved", x: 30, y: 30, button: "left", buttons: 1 },
      { type: "mouseReleased", x: 30, y: 30, button: "left", buttons: 0, clickCount: 1 },
    ];

    for (const params of events) await s.send(tab, "Input.dispatchMouseEvent", params);

    const injections = cursorInjections(s, tab);
    expect(injections).toHaveLength(events.length);
    for (const [index, injection] of injections.entries()) {
      expect((injection as { args?: unknown[] }).args).toEqual([events[index].x, events[index].y, AGENT_CURSOR_INJECTION_STYLE]);
    }
    expect(styleOnlyInjections(s, tab)).toEqual([]);
  });

  it("注入函数里不再有兜底的样式字面量（样式是必需参数）；单独注入样式的函数不再导出", () => {
    const text = moveAgentCursor.toString();
    expect(text).not.toMatch(/oklch\(/);
    expect(text).not.toMatch(/dotSizePx:\s*12/);
    expect(text).not.toMatch(/__ftaiAgentCursorStyle\s*\?\?/);
    expect(overlayModule).not.toHaveProperty("prepareAgentCursorStyle");
  });
});

// —— 光晕的两个修正 ——

describe("光晕的两个修正", () => {
  it("① 一个标签的光晕注入卡住：同一对话里另一个标签的第一个命令不被拖慢", async () => {
    const s = setup();
    await s.open();
    const groupId = [...s.f.groups.keys()][0];
    const stuck = s.f.userTab("https://user.example/stuck");
    const other = s.f.userTab("https://user.example/other");
    s.f.dragIntoGroup(stuck, groupId);
    s.f.dragIntoGroup(other, groupId);
    await flush();
    // stuck 这一页的点亮光晕注入一直不返回（页面被扩展不知道的对话框卡住之类）
    s.injectGates.push((injection) => (injection.target.tabId === stuck && injection.func === showAgentGlow ? new Promise<void>(() => {}) : null));

    void s.send(stuck, "Accessibility.getFullAXTree").catch(() => {});
    await vi.waitFor(() => expect(s.f.injected(stuck).some((injection) => injection.func === showAgentGlow)).toBe(true));
    const started = Date.now();
    await s.send(other, "Accessibility.getFullAXTree");
    const took = Date.now() - started;

    expect(took, `另一个标签的第一个命令等了 ${took}ms`).toBeLessThan(1_000);
    expect(overlayState(s.domOf(other), "glow")).toBe("visible");
  });

  it("② 用户拖进分组的页被 browser_close 还给用户（released）：撤掉它的光晕；之后页面跳转也不再点亮", async () => {
    const s = setup();
    await s.open();
    const groupId = [...s.f.groups.keys()][0];
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, groupId);
    await flush();
    await s.send(mine, "Accessibility.getFullAXTree");
    expect(overlayState(s.domOf(mine), "glow"), "前提：碰过之后亮着").toBe("visible");

    expect(await s.call("tabs.close", { ...conv, tabId: id(mine) })).toMatchObject({ result: "released" });
    await vi.waitFor(() => expect(overlayState(s.domOf(mine), "glow")).toBe("absent"));

    // 用户在自己的页里跳到别处：这一轮仍在进行，但这一页已经不归 agent，不能重新亮起来
    s.f.userNavigates(mine, "https://user.example/next");
    await flush();
    await flush();
    expect(overlayState(s.domOf(mine), "glow")).toBe("absent");
  });
});

// —— 提示词里 Chrome 开页的说明 ——

describe("提示词里 Chrome 开页说「在后台打开」", () => {

  it("英文：不再写 active tab / comes to the front，说明新页在后台打开", () => {
    const chromeOpen = chromeOpenText("en-US");
    expect(chromeOpen, "没找到 Chrome 开页的说明").toBeTruthy();
    expect(chromeOpen).not.toMatch(/front|becomes the active tab|foreground/i);
    expect(chromeOpen).toMatch(/background/i);
  });
});

/** 提示词里 browser_open 在 Chrome 上的那段说明（"With browser set to chrome:" 起）。 */
function chromeOpenText(_locale: "zh-CN" | "en-US"): string {
  const withChrome = declaredBrowserTool("browser_open", { chromeEnabled: true }).description;
  const marker = "With browser set to chrome:";
  const idx = withChrome.indexOf(marker);
  if (idx >= 0) return withChrome.slice(idx).trim();
  const builtin = declaredBrowserTool("browser_open").description;
  return withChrome.startsWith(builtin) ? withChrome.slice(builtin.length).trim() : "";
}
