import { existsSync, readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";

/**
 * 扩展一侧：分组状态与分组名、开页、光晕与光标。
 *
 * - ⏳ 从本轮第一次对本对话做事（开页、读、截图、任何调试动作、关页；只列标签页不算）起一直保持，到 turn.end 改 ✅，
 *   用 turn.end 带来的标题；断线、心跳失联（DebuggerSessions.shutdown，连接断开时调用）也改 ✅；下一轮再用到时重新变 ⏳；
 * - 分组名「⏳ FtAi - 对话标题」/「✅ FtAi - 对话标题」，标题合并空白、超过 60 字截断加「…」；
 * - tabs.open 在后台打开：新标签不设为当前页、不拉窗口、不还原最小化窗口，没有普通窗口时新建的窗口不聚焦；
 *   有分组放进分组所在的窗口，否则放进最近聚焦的普通窗口；
 * - 光晕按标签：本轮第一次碰到（开页、读、调试命令）起一直亮，到 turn.end 撤；没碰过的标签没有；
 * - 转发 Page.captureScreenshot 之前藏起该标签的光标和光晕，截完放回；
 * - 光标换成内置的圆点样式，样式常量两边共用一处。
 *
 * 替身只在边界：内存版 Chrome（标签页、分组、窗口、调试器，helpers/fake-chrome-debugger）。
 * 注入网页的函数在每个标签页各自的假 DOM 里真正执行（按 toString 重建，和真实注入一样要求自包含），
 * 断言看的是页面上有没有可见的光标 / 光晕，而不是注入了哪个函数，不锁实现用哪几个注入函数。
 */

const info = { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" };
const conv = { conversationId: "session-1", title: "季度复盘" };
const other = { conversationId: "session-2", title: "另一个对话" };
const id = (tabId: number) => `external:${info.instanceId}:${tabId}`;
const numeric = (externalId: string) => Number(externalId.split(":")[2]);
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

// —— 每个标签页一份假 DOM：注入的函数在里面真正执行 ——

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

const HIDDEN = /display:\s*none|visibility:\s*hidden/;
function overlayState(dom: ReturnType<typeof createPageDom>, kind: "cursor" | "glow"): "absent" | "hidden" | "visible" {
  const node = [...dom.nodes.values()].find((item) => new RegExp(kind, "i").test(item.id));
  if (!node) return "absent";
  const hostStyle = `${node.style.cssText ?? ""};display:${node.style.display ?? ""};visibility:${node.style.visibility ?? ""}`;
  if (HIDDEN.test(hostStyle) || node.style.opacity === "0") return "hidden";
  if (node.inner.some((element) => HIDDEN.test(`display:${element.style.display ?? ""};visibility:${element.style.visibility ?? ""}`))) return "hidden";
  return "visible";
}

function setup() {
  const f = createFakeDebuggerChrome();
  const window = f.addWindow();
  const doms = new Map<number, ReturnType<typeof createPageDom>>();
  const domOf = (tabId: number) => { if (!doms.has(tabId)) doms.set(tabId, createPageDom()); return doms.get(tabId)!; };

  // 注入：读正文照旧（假 Chrome 返回正文）；其余函数在这个标签页的假 DOM 里执行
  const originalExecute = f.chrome.scripting.executeScript.getMockImplementation()!;
  f.chrome.scripting.executeScript.mockImplementation(async (injection: any) => {
    if (injection.func === readBrowserDocument) return originalExecute(injection);
    const dom = domOf(injection.target.tabId);
    const globals = globalThis as Record<string, unknown>;
    const saved = { document: globals.document, window: globals.window, MutationObserver: globals.MutationObserver };
    Object.assign(globals, { document: dom.document, window: dom.window, MutationObserver: FakeObserver });
    try {
      const rebuilt = new Function(`return (${injection.func.toString()})`)();
      return [{ frameId: 0, result: rebuilt(...(injection.args ?? [])) }];
    } finally { Object.assign(globals, saved); }
  });
  // 窗口：update 按参数改前台 / 状态；新建时 focused 为 true 的窗口成为前台
  f.chrome.windows.update.mockImplementation(async (windowId: number, props: { focused?: boolean; state?: string } = {}) => {
    if (props.state) f.setWindowState(windowId, props.state);
    if (props.focused) f.focusWindow(windowId);
    return { ...f.windows.get(windowId) };
  });
  const originalCreateWindow = f.chrome.windows.create.getMockImplementation()!;
  f.chrome.windows.create.mockImplementation(async (options: any) => {
    const created = await originalCreateWindow(options);
    if (options.focused) f.focusWindow(created.id!);
    return created;
  });
  // 新建标签页：active 为 true 时成为所在窗口的前台标签页
  const originalCreateTab = f.chrome.tabs.create.getMockImplementation()!;
  f.chrome.tabs.create.mockImplementation(async (properties: any) => {
    const created = await originalCreateTab(properties);
    if (properties.active) f.activate(created.id!);
    return f.chrome.tabs.get(created.id!);
  });

  const groups = new ConversationGroups(f.chrome, info.instanceId);
  const sessions = new DebuggerSessions(f.chrome, groups, info.instanceId);
  sessions.attachNotifier(() => {});
  const methods = createExtensionMethods(f.chrome, info, groups, sessions);
  const call = <T = any>(method: string, params: unknown) => methods[method](params) as Promise<T>;
  const open = async (target = conv, url = "https://a.example/") => numeric((await call("tabs.open", { ...target, url })).tabId);
  const send = (tabId: number, method: string, params?: Record<string, unknown>, target = conv) =>
    call("debugger.send", { ...target, tabId: id(tabId), method, ...(params ? { params } : {}) });
  const turnEnd = (target = conv, title: string | undefined = target.title) => call("turn.end", { conversationId: target.conversationId, ...(title !== undefined ? { title } : {}) });
  /** 本对话分组此刻的名字。 */
  const groupTitle = (target = conv) => [...f.groups.values()].map((group) => group.title ?? "")
    .find((title) => title.endsWith(target.title)) ?? [...f.groups.values()][0]?.title;
  const titlesSet = () => f.chrome.tabGroups.update.mock.calls.map(([, props]: any) => props.title).filter(Boolean) as string[];
  return { f, window, groups, sessions, methods, call, open, send, turnEnd, groupTitle, titlesSet, domOf };
}

let savedGlobals: Record<string, unknown>;
beforeEach(() => {
  const globals = globalThis as Record<string, unknown>;
  savedGlobals = { document: globals.document, window: globals.window, MutationObserver: globals.MutationObserver };
});
afterEach(() => { Object.assign(globalThis as Record<string, unknown>, savedGlobals); });

describe("分组状态 ⏳ / ✅", () => {
  it("开页：从这一刻起变成「⏳ FtAi - 对话标题」，开完仍是 ⏳（不再每个请求结束就改回 ✅）", async () => {
    const s = setup();
    await s.open();
    expect(s.groupTitle()).toBe("⏳ FtAi - 季度复盘");
    expect(s.titlesSet()).not.toContain("✅ FtAi - 季度复盘");
  });

  it("之后的读正文、调试动作、截图期间一直是 ⏳；turn.end 改为 ✅，用 turn.end 带来的标题", async () => {
    const s = setup();
    const tab = await s.open();
    await s.call("tabs.read", { ...conv, tabId: id(tab), expectedOrigin: "https://a.example" });
    await s.send(tab, "Accessibility.getFullAXTree");
    await s.send(tab, "Page.captureScreenshot", { format: "jpeg" });
    expect(s.groupTitle()).toBe("⏳ FtAi - 季度复盘");
    expect(s.titlesSet().filter((title) => title.startsWith("✅"))).toEqual([]);

    await s.turnEnd(conv, "季度复盘（终稿）");

    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘（终稿）");
  });

  it("只开过页、读过正文（没挂过调试器）的对话，turn.end 同样改 ✅", async () => {
    const s = setup();
    const tab = await s.open();
    await s.call("tabs.read", { ...conv, tabId: id(tab), expectedOrigin: "https://a.example" });

    await s.turnEnd();

    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘");
  });

  it("只列标签页不算做事：已经是 ✅ 的分组列一次仍是 ✅", async () => {
    const s = setup();
    await s.open();
    await s.turnEnd();
    s.f.chrome.tabGroups.update.mockClear();

    await s.call("group.list", conv);

    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘");
    expect(s.titlesSet().filter((title) => title.startsWith("⏳"))).toEqual([]);
  });

  it("下一轮（含目标模式自动续）第一次做事时重新变 ⏳", async () => {
    const s = setup();
    const tab = await s.open();
    await s.turnEnd();

    await s.send(tab, "Page.getLayoutMetrics");

    expect([...s.f.groups.values()][0].title).toBe("⏳ FtAi - 季度复盘");
  });

  it("关页也算做事：用户拖进来的页移出分组那一刻起 ⏳", async () => {
    const s = setup();
    await s.open();
    await s.turnEnd();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]);
    await flush();
    s.f.chrome.tabGroups.update.mockClear();

    await s.call("tabs.close", { ...conv, tabId: id(mine) });

    expect(s.titlesSet()).toContain("⏳ FtAi - 季度复盘");
  });

  it("断线、心跳失联（连接断开时的 shutdown）：⏳ 改 ✅，标题用最近一次请求带来的", async () => {
    const s = setup();
    const tab = await s.open({ ...conv, title: "改过名的对话" });
    await s.send(tab, "Page.getLayoutMetrics", undefined, { ...conv, title: "改过名的对话" });

    await s.sessions.shutdown();

    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 改过名的对话");
  });

  it("两个对话互不影响：一个在干活（⏳），另一个只是列了标签页", async () => {
    const s = setup();
    await s.open(conv);
    await s.open(other, "https://b.example/");
    await s.turnEnd(other);
    await s.call("group.list", other);

    const titles = [...s.f.groups.values()].map((group) => group.title).sort();
    expect(titles).toEqual(["⏳ FtAi - 季度复盘", "✅ FtAi - 另一个对话"].sort());
  });

  it("turn.end 没带标题（坏数据或旧调用）：照样改 ✅，沿用最近一次的标题", async () => {
    const s = setup();
    await s.open();
    await s.turnEnd(conv, undefined);
    expect([...s.f.groups.values()][0].title).toBe("✅ FtAi - 季度复盘");
  });
});

describe("分组名", () => {
  it("超过 60 个字截断并加「…」；FtAi 前缀不算在 60 字里", async () => {
    const s = setup();
    const long = "长".repeat(70);
    await s.open({ ...conv, title: long });
    expect([...s.f.groups.values()][0].title).toBe(`⏳ FtAi - ${"长".repeat(60)}…`);
  });

  it("正好 60 字不截断", async () => {
    const s = setup();
    await s.open({ ...conv, title: "字".repeat(60) });
    expect([...s.f.groups.values()][0].title).toBe(`⏳ FtAi - ${"字".repeat(60)}`);
  });

  it("标题里的空白合并成一个空格、去掉首尾空白", async () => {
    const s = setup();
    await s.open({ ...conv, title: "  季度\n\n复盘\t 终稿  " });
    expect([...s.f.groups.values()][0].title).toBe("⏳ FtAi - 季度 复盘 终稿");
  });
});

// Chrome 在后台工作：新标签 active: false，不调用 windows.update 去聚焦或还原，新建窗口 focused: false；
// 有分组放进分组所在的窗口，否则放进最近聚焦的普通窗口
describe("tabs.open 在后台打开", () => {
  it("已有分组：新标签放进分组所在的窗口、在后台，不拉窗口；用户原来的当前标签照旧是当前标签", async () => {
    const s = setup();
    await s.open();
    const groupWindow = [...s.f.groups.values()][0].windowId;
    const front = s.f.userTab("https://user.example/front", groupWindow);
    s.f.activate(front);
    const elsewhere = s.f.addWindow();
    // 假 Chrome 的 tabs.group 会删掉没有标签的窗口（dropEmptyWindows），给这个窗口放一个用户的标签，免得被替身删掉
    s.f.userTab("https://user.example/x", elsewhere.id);
    s.f.focusWindow(elsewhere.id);
    s.f.chrome.windows.update.mockClear();

    const tab = await s.open(conv, "https://a.example/2");

    expect(s.f.tabs.get(tab)?.windowId).toBe(groupWindow);
    expect(s.f.tabs.get(tab)?.active).toBe(false);
    expect(s.f.tabs.get(front)?.active, "用户的当前标签没被换掉").toBe(true);
    expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
    expect((await s.f.chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id, "分组所在窗口没被拉到前面").toBe(elsewhere.id);
  });

  it("没有分组：放进最近聚焦的普通窗口（规则不变），新标签在后台，不调用 windows.update", async () => {
    const s = setup();
    const tab = await s.open();
    expect(s.f.tabs.get(tab)?.windowId).toBe(s.window.id);
    expect(s.f.chrome.tabs.create).toHaveBeenCalledWith(expect.objectContaining({ windowId: s.window.id, active: false }));
    expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
  });

  it("窗口最小化时：不还原（窗口仍是最小化），新标签照样放进去", async () => {
    const s = setup();
    await s.open();
    const groupWindow = [...s.f.groups.values()][0].windowId;
    s.f.setWindowState(groupWindow, "minimized");
    s.f.chrome.windows.update.mockClear();

    const tab = await s.open(conv, "https://a.example/2");

    expect(s.f.tabs.get(tab)?.windowId).toBe(groupWindow);
    expect((await s.f.chrome.windows.get(groupWindow)).state).toBe("minimized");
    expect(s.f.chrome.windows.update).not.toHaveBeenCalled();
  });

  it("一个普通窗口都没有：新建窗口 focused: false", async () => {
    const s = setup();
    s.f.closeAllWindows();
    await s.open();
    expect(s.f.chrome.windows.create).toHaveBeenCalledWith(expect.objectContaining({ focused: false }));
  });
});

describe("光晕按标签", () => {
  it("开页即碰到：光晕从开页起一直亮，读正文之后也不撤，到 turn.end 才撤", async () => {
    const s = setup();
    const tab = await s.open();
    expect(overlayState(s.domOf(tab), "glow")).toBe("visible");

    await s.call("tabs.read", { ...conv, tabId: id(tab), expectedOrigin: "https://a.example" });
    expect(overlayState(s.domOf(tab), "glow")).toBe("visible");

    await s.turnEnd();
    expect(overlayState(s.domOf(tab), "glow")).toBe("absent");
  });

  it("调试命令碰到的标签亮；同一分组里没碰过的标签没有光晕", async () => {
    const s = setup();
    await s.open();
    const mine = s.f.userTab("https://user.example/inbox");
    s.f.dragIntoGroup(mine, [...s.f.groups.keys()][0]);
    const untouched = s.f.userTab("https://user.example/other");
    s.f.dragIntoGroup(untouched, [...s.f.groups.keys()][0]);
    await flush();

    await s.send(mine, "Accessibility.getFullAXTree");

    expect(overlayState(s.domOf(mine), "glow")).toBe("visible");
    expect(overlayState(s.domOf(untouched), "glow")).toBe("absent");
  });

  it("断线（shutdown）同样撤掉光晕", async () => {
    const s = setup();
    const tab = await s.open();
    expect(overlayState(s.domOf(tab), "glow"), "前提：开页后光晕已亮").toBe("visible");
    await s.sessions.shutdown();
    expect(overlayState(s.domOf(tab), "glow")).toBe("absent");
  });
});

describe("截图前藏起光标和光晕，截完放回", () => {
  it("转发 Page.captureScreenshot 的那一刻页面上没有可见的光标与光晕；截完两者都回来", async () => {
    const s = setup();
    const tab = await s.open();
    s.f.activate(tab);
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 40, y: 50 });
    expect(overlayState(s.domOf(tab), "cursor"), "前提：光标已画出").toBe("visible");
    expect(overlayState(s.domOf(tab), "glow"), "前提：光晕已亮").toBe("visible");

    let atCapture: { cursor: string; glow: string } | null = null;
    s.f.responses.set("Page.captureScreenshot", () => {
      atCapture = { cursor: overlayState(s.domOf(tab), "cursor"), glow: overlayState(s.domOf(tab), "glow") };
      return { data: "AAAA" };
    });

    await expect(s.send(tab, "Page.captureScreenshot", { format: "jpeg" })).resolves.toEqual({ data: "AAAA" });

    expect(atCapture).not.toBeNull();
    expect(atCapture!.cursor).not.toBe("visible");
    expect(atCapture!.glow).not.toBe("visible");
    expect(overlayState(s.domOf(tab), "cursor")).toBe("visible");
    expect(overlayState(s.domOf(tab), "glow")).toBe("visible");
  });

  it("截图命令失败也要放回", async () => {
    const s = setup();
    const tab = await s.open();
    s.f.activate(tab);
    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 40, y: 50 });
    s.f.responses.set("Page.captureScreenshot", () => { throw new Error("Unable to capture screenshot"); });

    await expect(s.send(tab, "Page.captureScreenshot", {})).rejects.toBeDefined();

    expect(overlayState(s.domOf(tab), "glow")).toBe("visible");
    expect(overlayState(s.domOf(tab), "cursor")).toBe("visible");
  });
});

describe("光标样式", () => {
  it("Chrome 光标换成圆点：不再是 SVG 箭头；大小、外圈、扩散动画、位移时长与内置一致，颜色用浅色主题主色", async () => {
    const s = setup();
    const tab = await s.open();
    s.f.activate(tab);

    await s.send(tab, "Input.dispatchMouseEvent", { type: "mouseMoved", x: 40, y: 50 });

    const node = [...s.domOf(tab).nodes.values()].find((item) => /cursor/i.test(item.id));
    expect(node, "应画出光标").toBeDefined();
    const rendered = JSON.stringify({ html: node!.shadowHtml, host: node!.style, inner: node!.inner.map((element) => element.style) });
    expect(rendered).not.toMatch(/<svg/i);
    expect(rendered).toMatch(/12px/);
    expect(rendered).toMatch(/30px/);
    expect(rendered).toMatch(/240ms/);
    expect(rendered).toMatch(/480ms/);
    expect(rendered).toContain(lightPrimary());
  });

  it("样式常量放在 packages/shared 一处，两边共用：数值与约定一致", async () => {
    expect(existsSync(STYLE_MODULE), `缺少共用的光标样式常量模块 ${STYLE_MODULE}`).toBe(true);
    const style = await import(/* @vite-ignore */ `../${STYLE_MODULE}`);
    expect(style.AGENT_CURSOR_STYLE).toMatchObject({
      dotSizePx: 12, dotBorderPx: 2, haloSizePx: 30, haloOpacity: 0.16, clickBurstMs: 480, idleAfterMs: 2000, idleOpacity: 0.4, travelMs: 240,
    });
    expect(style.AGENT_OVERLAY_LIGHT_PRIMARY).toBe(lightPrimary());
  });

  it("内置光标组件与扩展的覆盖层都引用这份常量（不再各写一份 220ms / 240ms）", () => {
    const cursor = readFileSync("packages/client/app/src/client/stores/react/browser.ts", "utf8");
    const overlay = readFileSync("apps/browser-extension/src/overlay.ts", "utf8");
    expect(cursor).toMatch(/from\s+["']@shared\/browser\/agent\/agent-overlay-style["']/);
    expect(overlay).toMatch(/from\s+["']\.\.\/\.\.\/\.\.\/packages\/shared\/browser\/agent\/agent-overlay-style["']/);
    expect(overlay).not.toMatch(/220ms/);
  });
});

const STYLE_MODULE = "packages/shared/browser/agent/agent-overlay-style.ts";

/**
 * 浅色主题主色：src/styles/index.css 里第一个 `:root {` 之后出现的第一个 `--primary:` 的值。
 * 不按「第一个 \n}」截 :root 块：:root 里可以嵌套规则，
 * 那时第一个 \n} 出现在 --primary 之前，就找不到它。期望值仍从源码里取，不手抄 oklch 字面量。
 * 另外要求它出现在深色主题 `.dark {` 之前，免得样式表调整顺序后误取到深色主色。
 */
function lightPrimary(): string {
  const css = readFileSync("packages/client/app/src/client/styles/index.css", "utf8");
  const start = css.indexOf(":root {");
  expect(start, "index.css 里没找到 :root {").toBeGreaterThanOrEqual(0);
  const pattern = /--primary:\s*([^;]+);/g;
  pattern.lastIndex = start;
  const match = pattern.exec(css);
  expect(match, "index.css 的 :root 之后没找到 --primary").toBeTruthy();
  const dark = css.indexOf(".dark {", start);
  if (dark >= 0) expect(match!.index, "取到的 --primary 在 .dark { 之后，不是浅色主题的").toBeLessThan(dark);
  return match![1].trim();
}
