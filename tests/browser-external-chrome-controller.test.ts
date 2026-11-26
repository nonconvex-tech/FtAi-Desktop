import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChromeAgentController } from "../apps/electron/main/browser/external/chrome-agent-controller";
import { ExternalBrowserError, EXTERNAL_BROWSER_DEBUGGER_COMMANDS } from "@shared/browser/external/protocol";
import { createFakePage, PAGE_TAB, type FakePage } from "./helpers/fake-chrome-page";

/**
 * FtAi 动作层（模拟调试通道）：
 * 内置浏览器的结构与点击逻辑在 Chrome 通道上照样跑；跳转后编号作废；点击引起跳转算成功；
 * 前进后退按历史条目；截图规格；对话框随动作结果一起交回；错误码映射。
 */
const conv = { conversationId: "session-1", title: "季度复盘" };
const target = { ...conv, tabId: PAGE_TAB };

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

/** 推进虚拟时间直到 promise 结束，返回结果和耗掉的虚拟毫秒；超过上限视为悬挂。 */
async function settle<T>(promise: Promise<T>, maxMs = 40_000): Promise<{ value: T; elapsed: number }> {
  let outcome: { value: T } | undefined;
  void promise.then(value => { outcome = { value }; }, error => { outcome = { value: error as T }; });
  let elapsed = 0;
  while (!outcome && elapsed <= maxMs) { await vi.advanceTimersByTimeAsync(25); elapsed += 25; }
  if (!outcome) throw new Error(`动作在 ${maxMs}ms 内没有结束（悬挂）`);
  return { value: outcome.value, elapsed };
}

function setup(options: Parameters<typeof createFakePage>[0] = {}) {
  const page = createFakePage(options);
  const controller = new ChromeAgentController(page.channel as never);
  const act = async (fields: Record<string, unknown>, tab = target) => (await settle(controller.act({ ...tab, ...fields } as never))).value as any;
  const timed = async (fields: Record<string, unknown>, tab = target) => settle(controller.act({ ...tab, ...fields } as never)) as Promise<{ value: any; elapsed: number }>;
  const snapshot = () => act({ kind: "snapshot" });
  return { page, controller, act, timed, snapshot };
}

describe("取结构（snapshot）", () => {
  it("返回编号清单，格式同内置：@e1 [button] \"提交\"，包含编号代数", async () => {
    const s = setup();
    const result = await s.snapshot();
    expect(result.ok).toBe(true);
    expect(result.data.text).toBe('@e1 [button] "提交"\n@e2 [textbox] "邮箱"');
    expect(result.data.generation).toEqual(expect.any(Number));
  });

  it("每条调试命令都带对话 ID、标题和标签页 ID；只发取结构需要的命令，不发任何输入事件", async () => {
    const s = setup(); await s.snapshot();
    expect(s.page.sent.length).toBeGreaterThan(0);
    for (const command of s.page.sent) expect(command).toMatchObject({ ...conv, tabId: PAGE_TAB, method: expect.any(String) });
    expect(s.page.methods()).toContain("Accessibility.getFullAXTree");
    expect(s.page.methods().some(method => method.startsWith("Input."))).toBe(false);
  });

  it("整页没有可交互元素：算成功，返回空清单", async () => {
    const s = setup(); s.page.state.nodes = [];
    expect(await s.snapshot()).toMatchObject({ ok: true, data: { text: "" } });
  });

  it("两个标签页的编号表互不串：A 页取了结构，B 页还没取就点会报 no_snapshot", async () => {
    const s = setup(); await s.snapshot();
    const other = { ...conv, tabId: "external:instance-a:43" };
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 }, other)).toMatchObject({ ok: false, error: { code: "no_snapshot" } });
  });
});

describe("点击（click）", () => {
  const click = { kind: "click", ref: "e1", button: "left", clickCount: 1 };

  it("单击：先滚进视口、取坐标，在目标中心按下再抬起", async () => {
    const s = setup(); await s.snapshot(); s.page.clearSent();
    const result = await s.act(click);
    expect(result.ok).toBe(true);
    const methods = s.page.methods();
    expect(methods.indexOf("DOM.scrollIntoViewIfNeeded")).toBeLessThan(methods.indexOf("DOM.getBoxModel"));
    expect(s.page.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 140, y: 220, button: "left", clickCount: 1 })]);
    expect(s.page.mouse("mouseReleased")).toEqual([expect.objectContaining({ x: 140, y: 220, button: "left", clickCount: 1 })]);
    expect(s.page.mouse().findIndex(item => item.type === "mousePressed")).toBeLessThan(s.page.mouse().findIndex(item => item.type === "mouseReleased"));
  });

  it("编号可以带 @ 前缀", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ ...click, ref: "@e1" })).ok).toBe(true);
  });

  it("右键：button 为 right", async () => {
    const s = setup(); await s.snapshot();
    await s.act({ ...click, button: "right" });
    expect(s.page.mouse("mousePressed")[0]).toMatchObject({ button: "right", clickCount: 1 });
  });

  it("双击不是发两次单击：第二下带 clickCount 2", async () => {
    const s = setup(); await s.snapshot();
    await s.act({ ...click, clickCount: 2 });
    expect(s.page.mouse("mousePressed").map(item => item.clickCount)).toEqual([1, 2]);
    expect(s.page.mouse("mouseReleased").map(item => item.clickCount)).toEqual([1, 2]);
  });

  it("还没取过结构：no_snapshot，不发任何输入事件", async () => {
    const s = setup();
    expect(await s.act(click)).toMatchObject({ ok: false, error: { code: "no_snapshot" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("编号不存在：ref_unknown，不点", async () => {
    const s = setup(); await s.snapshot();
    expect(await s.act({ ...click, ref: "e99" })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("元素已从页面移除（取坐标失败）：node_stale，不点", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.nodes[0].box = undefined;
    expect(await s.act(click)).toMatchObject({ ok: false, error: { code: "node_stale" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("命中点上是别的元素（被弹层挡住）：element_occluded，不点", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.hitOverride = 99;
    expect(await s.act(click)).toMatchObject({ ok: false, error: { code: "element_occluded" } });
    expect(s.page.mouse("mousePressed")).toEqual([]);
  });
});

describe("悬停、填写、逐字输入、按键、滚动", () => {
  it("悬停：在目标中心发 mouseMoved，不按下", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ kind: "hover", ref: "e1" })).ok).toBe(true);
    expect(s.page.mouse("mouseMoved")).toEqual([expect.objectContaining({ x: 140, y: 220 })]);
    expect(s.page.mouse("mousePressed")).toEqual([]);
  });

  it("填写：三击选中后插入文字（替换原内容）", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ kind: "fill", ref: "e2", text: "a@b.com" })).ok).toBe(true);
    expect(s.page.mouse("mousePressed")[0]).toMatchObject({ x: 200, y: 115, clickCount: 3 });
    const methods = s.page.methods();
    expect(methods.lastIndexOf("Input.dispatchMouseEvent")).toBeLessThan(methods.indexOf("Input.insertText"));
    expect(s.page.commands("Input.insertText").map(item => item.params)).toEqual([{ text: "a@b.com" }]);
  });

  it("填写空串表示清空：用退格键，不插文字", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ kind: "fill", ref: "e2", text: "" })).ok).toBe(true);
    expect(s.page.commands("Input.insertText")).toEqual([]);
    expect(s.page.keys().map(item => item.key)).toContain("Backspace");
  });

  it("逐字输入：先单击，再每个字符一组 keyDown / keyUp", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ kind: "type", ref: "e2", text: "ab" })).ok).toBe(true);
    expect(s.page.mouse("mousePressed")[0]).toMatchObject({ clickCount: 1 });
    const typed = s.page.keys().filter(item => item.type === "keyDown" && item.text);
    expect(typed.map(item => item.text)).toEqual(["a", "b"]);
  });

  it("填写 / 输入时编号不存在：ref_unknown，什么都不输入", async () => {
    const s = setup(); await s.snapshot();
    expect(await s.act({ kind: "fill", ref: "e9", text: "x" })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
    expect(await s.act({ kind: "type", ref: "e9", text: "x" })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
    expect(s.page.commands("Input.insertText")).toEqual([]);
  });

  it.each(["Enter", "Tab", "Escape", "ArrowDown"])("按键 %s：作用于当前焦点，一组 keyDown / keyUp", async key => {
    const s = setup(); await s.snapshot(); s.page.clearSent();
    expect((await s.act({ kind: "press", key, modifiers: [] })).ok).toBe(true);
    const events = s.page.keys();
    expect(events.map(item => item.type)).toEqual(["keyDown", "keyUp"]);
    expect(events.every(item => item.key === key)).toBe(true);
  });

  it("滚动：在视口中心发滚轮事件，带 deltaY", async () => {
    const s = setup();
    expect((await s.act({ kind: "scroll", deltaY: 400 })).ok).toBe(true);
    expect(s.page.mouse("mouseWheel")).toEqual([expect.objectContaining({ x: 400, y: 300, deltaY: 400 })]);
  });
});

describe("下拉选择（select，语义对齐内置）", () => {
  const select = { kind: "select", ref: "e2", value: "北京" };

  it("选中：返回选中的选项文字", async () => {
    const s = setup(); await s.snapshot();
    expect(await s.act(select)).toMatchObject({ ok: true, data: { selected: "北京" } });
    expect(s.page.commands("Runtime.callFunctionOn").length).toBeGreaterThan(0);
  });

  it("选项不存在：option_not_found，details 列出可选项", async () => {
    const s = setup(); await s.snapshot(); s.page.state.select = { kind: "not-found", options: ["上海", "广州"] };
    const result = await s.act(select);
    expect(result).toMatchObject({ ok: false, error: { code: "option_not_found" } });
    expect(JSON.stringify(result.error.details)).toContain("上海");
  });

  it("目标不是原生下拉：not_select", async () => {
    const s = setup(); await s.snapshot(); s.page.state.select = { kind: "not-select" };
    expect(await s.act(select)).toMatchObject({ ok: false, error: { code: "not_select" } });
  });

  it("还没取过结构 / 编号不存在：no_snapshot / ref_unknown，不在页面里调函数", async () => {
    const s = setup();
    expect(await s.act(select)).toMatchObject({ ok: false, error: { code: "no_snapshot" } });
    await s.snapshot();
    expect(await s.act({ ...select, ref: "e9" })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
    expect(s.page.commands("Runtime.callFunctionOn")).toEqual([]);
  });

  it("元素已从页面移除（解析节点失败）：node_stale", async () => {
    const s = setup(); await s.snapshot();
    s.page.overrides.set("DOM.resolveNode", () => { throw new Error("No node with given id found"); });
    expect(await s.act(select)).toMatchObject({ ok: false, error: { code: "node_stale" } });
  });
});

describe("等待（wait）", () => {
  it("等文字：已经出现就立即返回", async () => {
    const s = setup(); s.page.state.textPresent = true;
    const { value, elapsed } = await s.timed({ kind: "wait", until: "text", text: "完成" });
    expect(value.ok).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("等文字：过一会儿才出现，出现就返回（不干等到上限）", async () => {
    const s = setup();
    setTimeout(() => { s.page.state.textPresent = true; }, 3_000);
    const { value, elapsed } = await s.timed({ kind: "wait", until: "text", text: "完成" });
    expect(value.ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
    expect(elapsed).toBeLessThan(5_000);
  });

  it("等文字：一直不出现，到 15 秒上限报 wait_timeout", async () => {
    const s = setup();
    const { value, elapsed } = await s.timed({ kind: "wait", until: "text", text: "永远不会出现" });
    expect(value).toMatchObject({ ok: false, error: { code: "wait_timeout" } });
    expect(elapsed).toBeGreaterThanOrEqual(15_000);
    expect(elapsed).toBeLessThan(20_000);
  });

  it("等文字：缺 text / text 不是字符串：invalid_params", async () => {
    const s = setup();
    expect(await s.act({ kind: "wait", until: "text" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await s.act({ kind: "wait", until: "text", text: 5 })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await s.act({ kind: "wait", until: "later" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
  });

  it("等加载：页面加载完就返回", async () => {
    const s = setup();
    expect((await s.act({ kind: "wait", until: "load" })).ok).toBe(true);
  });
});

describe("历史条目的站点（history_peek，进站许可按要跳去的那条记录核对）", () => {
  it("后退 / 前进：返回要跳到的那条记录的地址，不真的跳转", async () => {
    const s = setup();
    expect(await s.act({ kind: "history_peek", direction: "back" })).toMatchObject({ ok: true, data: { url: "https://a.example/one" } });
    expect(await s.act({ kind: "history_peek", direction: "forward" })).toMatchObject({ ok: true, data: { url: "https://a.example/three" } });
    expect(s.page.commands("Page.navigateToHistoryEntry")).toEqual([]);
  });

  it("没有历史：no_history", async () => {
    const s = setup(); s.page.state.history.currentIndex = 0;
    expect(await s.act({ kind: "history_peek", direction: "back" })).toMatchObject({ ok: false, error: { code: "no_history" } });
    s.page.state.history.currentIndex = 2;
    expect(await s.act({ kind: "history_peek", direction: "forward" })).toMatchObject({ ok: false, error: { code: "no_history" } });
  });

  it("方向不对：invalid_params", async () => {
    const s = setup();
    expect(await s.act({ kind: "history_peek", direction: "up" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
  });
});

describe("跳转与编号", () => {
  const click = { kind: "click", ref: "e1", button: "left", clickCount: 1 };

  it("取完结构后页面自己跳转：旧编号作废，再用就报 ref_unknown，不会点到新页面", async () => {
    const s = setup(); await s.snapshot();
    s.page.navigateTo("https://other.example/"); await vi.advanceTimersByTimeAsync(100);
    s.page.clearSent();
    expect(await s.act(click)).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
    expect(s.page.mouse()).toEqual([]);
  });

  it("子框架（广告、内嵌页）的跳转不作废主页面的编号", async () => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.frameNavigated", { frame: { id: "sub", parentId: "main", url: "https://ads.example/" } });
    expect((await s.act(click)).ok).toBe(true);
  });

  it("别的标签页的跳转不影响这个标签页的编号", async () => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.frameNavigated", { frame: { id: "main", url: "https://elsewhere.example/" } }, "external:instance-a:43");
    expect((await s.act(click)).ok).toBe(true);
  });

  it("点击本身引起跳转：算成功，等新页面加载完才返回", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => {
      s.page.emitEvent("Page.frameNavigated", { frame: { id: "main", url: "https://next.example/" } });
      setTimeout(() => s.page.emitEvent("Page.loadEventFired", {}), 3_000);
    };
    const { value, elapsed } = await s.timed(click);
    expect(value.ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
    expect(elapsed).toBeLessThan(15_000);
  });

  it("点击引起跳转但新页一直不加载完：到 15 秒上限就如实返回，不悬挂", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => s.page.emitEvent("Page.frameNavigated", { frame: { id: "main", url: "https://slow.example/" } });
    const { value, elapsed } = await s.timed(click);
    expect(value.ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(15_000);
    expect(elapsed).toBeLessThan(20_000);
  });

  it("点击没有引起跳转：很快就返回，不干等加载", async () => {
    const s = setup(); await s.snapshot();
    const { value, elapsed } = await s.timed(click);
    expect(value.ok).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
  });

  it("点击引起跳转以后，旧编号也作废", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => { s.page.navigateTo("https://next.example/"); };
    await s.act(click);
    s.page.state.onMouseReleased = null;
    expect(await s.act(click)).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
  });
});

describe("导航、前进后退、刷新", () => {
  it("按地址导航：用 Page.navigate，等页面加载完，返回新地址和标题", async () => {
    const s = setup();
    const { value, elapsed } = await s.timed({ kind: "navigate", url: "https://b.example/" });
    expect(value).toMatchObject({ ok: true, data: { url: "https://b.example/", title: "新页面" } });
    expect(s.page.commands("Page.navigate").map(item => item.params)).toEqual([{ url: "https://b.example/" }]);
    expect(elapsed).toBeGreaterThanOrEqual(20);
  });

  it("ERR_ABORTED 不算失败；其他加载错误是 navigation_failed", async () => {
    const s = setup();
    s.page.state.navigateError = "net::ERR_ABORTED";
    expect((await s.act({ kind: "navigate", url: "https://b.example/" })).ok).toBe(true);
    s.page.state.navigateError = "net::ERR_NAME_NOT_RESOLVED";
    expect(await s.act({ kind: "navigate", url: "https://nope.example/" })).toMatchObject({ ok: false, error: { code: "navigation_failed" } });
  });

  it("导航后旧编号作废", async () => {
    const s = setup(); await s.snapshot();
    await s.act({ kind: "navigate", url: "https://b.example/" });
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
  });

  it("后退：按历史条目跳到上一条，等加载完，返回那一页", async () => {
    const s = setup();
    const result = await s.act({ kind: "back" });
    expect(result).toMatchObject({ ok: true, data: { url: "https://a.example/one" } });
    expect(s.page.commands("Page.navigateToHistoryEntry").map(item => item.params)).toEqual([{ entryId: 11 }]);
  });

  it("前进：跳到下一条历史条目", async () => {
    const s = setup();
    const result = await s.act({ kind: "forward" });
    expect(result).toMatchObject({ ok: true, data: { url: "https://a.example/three" } });
    expect(s.page.commands("Page.navigateToHistoryEntry").map(item => item.params)).toEqual([{ entryId: 13 }]);
  });

  it("没有历史时后退 / 前进：no_history，不假装成功、不发跳转命令（边界：第一条后退、最后一条前进）", async () => {
    const s = setup();
    s.page.state.history.currentIndex = 0;
    expect(await s.act({ kind: "back" })).toMatchObject({ ok: false, error: { code: "no_history" } });
    s.page.state.history.currentIndex = 2;
    expect(await s.act({ kind: "forward" })).toMatchObject({ ok: false, error: { code: "no_history" } });
    expect(s.page.commands("Page.navigateToHistoryEntry")).toEqual([]);
  });

  it("只有一条历史：前进后退都是 no_history", async () => {
    const s = setup(); s.page.state.history = { currentIndex: 0, entries: [{ id: 1, url: "https://a.example/", title: "唯一" }] };
    expect(await s.act({ kind: "back" })).toMatchObject({ ok: false, error: { code: "no_history" } });
    expect(await s.act({ kind: "forward" })).toMatchObject({ ok: false, error: { code: "no_history" } });
  });

  it("前进后退以后旧编号作废", async () => {
    const s = setup(); await s.snapshot();
    await s.act({ kind: "back" });
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
  });

  it("刷新：Page.reload，等加载完，旧编号作废", async () => {
    const s = setup(); await s.snapshot();
    expect((await s.act({ kind: "reload" })).ok).toBe(true);
    expect(s.page.commands("Page.reload")).toHaveLength(1);
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: false, error: { code: "ref_unknown" } });
  });

  it("在有未保存内容的页面上导航：弹出「离开此网站？」，立即返回并带上这个对话框，不干等加载", async () => {
    const s = setup(); s.page.state.beforeUnload = true;
    const { value, elapsed } = await s.timed({ kind: "navigate", url: "https://b.example/" });
    expect(value).toMatchObject({ ok: true, data: { dialog: { type: "beforeunload" } } });
    expect(elapsed).toBeLessThan(3_000);
  });
});

describe("截图规格：JPEG、质量 80、最长边 1568", () => {
  const shoot = async (width: number, height: number) => {
    const s = setup({ viewport: { width, height } });
    const result = await s.act({ kind: "screenshot" });
    const request = s.page.commands("Page.captureScreenshot")[0]?.params as { format?: string; quality?: number; clip?: { scale?: number } } | undefined;
    return { s, result, request };
  };

  it("格式 JPEG、质量 80，返回 data URL 和宽、高、缩放比例", async () => {
    const { result, request } = await shoot(800, 600);
    expect(request).toMatchObject({ format: "jpeg", quality: 80 });
    expect(result).toMatchObject({ ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 800, height: 600, scale: 1 } });
  });

  it("最长边恰好 1568：不缩放", async () => {
    const { result, request } = await shoot(1568, 900);
    expect(result.data).toMatchObject({ width: 1568, height: 900, scale: 1 });
    expect(request?.clip?.scale ?? 1).toBe(1);
  });

  it("最长边 1569（超过 1568 一个像素）：缩到最长边 1568", async () => {
    const { result } = await shoot(1569, 900);
    expect(Math.max(result.data.width, result.data.height)).toBe(1568);
    expect(result.data.scale).toBeLessThan(1);
    expect(result.data.scale).toBeGreaterThan(0.99);
  });

  it("宽屏远超上限：按最长边等比缩放", async () => {
    const { result, request } = await shoot(3136, 1200);
    expect(result.data).toMatchObject({ width: 1568, height: 600, scale: 0.5 });
    expect(request?.clip?.scale).toBeCloseTo(0.5, 3);
  });

  it("竖长页面：最长边是高", async () => {
    const { result } = await shoot(900, 3136);
    expect(result.data).toMatchObject({ width: 450, height: 1568, scale: 0.5 });
  });

  it("后台标签页也能截（命令照发，不要求页面在前台）", async () => {
    const { result } = await shoot(800, 600);
    expect(result.ok).toBe(true);
  });
});

describe("对话框与新标签页随动作结果交回", () => {
  const click = { kind: "click", ref: "e1", button: "left", clickCount: 1 };

  it("点击弹出对话框：动作成功，结果里带对话框类型与文字，不干等", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => s.page.emitEvent("Page.javascriptDialogOpening", { type: "confirm", message: "确定要删除吗？", url: s.page.state.url });
    const { value, elapsed } = await s.timed(click);
    expect(value).toMatchObject({ ok: true, data: { dialog: { type: "confirm", message: "确定要删除吗？" } } });
    expect(elapsed).toBeLessThan(3_000);
  });

  // 网页自己开的新标签页不随动作结果告诉模型，模型靠 browser_tabs 看
  it("点击打开了新标签页（已收进分组）：结果里不带新标签页（本对话的、别的对话的都不带）", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => {
      s.page.emit({ kind: "opened", conversationId: conv.conversationId, tabId: "external:instance-a:77", openerTabId: PAGE_TAB, url: "https://popup.example/" });
      s.page.emit({ kind: "opened", conversationId: "session-2", tabId: "external:instance-a:78", openerTabId: "external:instance-a:50", url: "https://not-mine.example/" });
    };
    const result = await s.act(click);
    expect(result.ok).toBe(true);
    expect(result.data ?? {}).not.toHaveProperty("openedTabs");
  });

  it("没有对话框也没有新标签页时，结果里没有这两项", async () => {
    const s = setup(); await s.snapshot();
    const result = await s.act(click);
    expect(result.data ?? {}).not.toHaveProperty("dialog");
    expect(result.data ?? {}).not.toHaveProperty("openedTabs");
  });

  it("上一个动作的新标签页不会混进下一个动作的结果", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.onMouseReleased = () => s.page.emit({ kind: "opened", conversationId: conv.conversationId, tabId: "external:instance-a:77", openerTabId: PAGE_TAB, url: "https://popup.example/" });
    await s.act(click);
    s.page.state.onMouseReleased = null;
    const second = await s.act(click);
    expect(second.data ?? {}).not.toHaveProperty("openedTabs");
  });

  // 新标签页任何时候到达都不进动作结果，见 tests/browser-page-opened-tabs.test.ts。

  // 没有读对话框状态的动作，看用户能观察到的行为：有未处理对话框时动作被挡住、结果带上它；关闭事件之后动作照常
  it("有未处理对话框时动作被挡住、结果带上它；关闭事件之后动作照常", async () => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: "https://a.example/" });
    s.page.clearSent();
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: true, data: { dialog: { type: "beforeunload" } } });
    expect(s.page.mouse()).toEqual([]);
    s.page.emitEvent("Page.javascriptDialogClosed", { result: false, userInput: "" });
    expect((await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).ok).toBe(true);
    expect(s.page.mouse("mousePressed")).toHaveLength(1);
  });

  it("dialog_state 动作已删除：按未知动作处理（invalid_params），不往页面发命令", async () => {
    const s = setup();
    s.page.emitEvent("Page.javascriptDialogOpening", { type: "alert", message: "x" });
    s.page.clearSent();
    expect(await s.act({ kind: "dialog_state" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.sent).toEqual([]);
    // 对照：别的认不出的动作同样是 invalid_params
    expect(await s.act({ kind: "nope" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
  });

  // 动作层对缺字段的对话框事件同样补默认值：缺类型 → "unknown"，缺文字 → ""
  // （通道契约：服务端已把非对象的 params 规范成 {}，所以"没有参数"到这里就是空对象）
  it.each([
    { label: "没有参数（空对象）", params: {}, type: "unknown", message: "" },
    { label: "缺类型", params: { message: "删除吗" }, type: "unknown", message: "删除吗" },
    { label: "缺文字", params: { type: "confirm" }, type: "confirm", message: "" },
    { label: "类型不是字符串", params: { type: 5, message: "x" }, type: "unknown", message: "x" },
  // 看被挡住的动作结果里带的对话框
  ])("对话框弹出事件$label：被挡住的动作结果里，对话框记为 type=$type、message=$message", async ({ params, type, message }) => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.javascriptDialogOpening", params);
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: true, data: { dialog: { type, message } } });
  });

  it("缺类型的对话框照样挡住后续动作（不往页面发输入命令，结果带上这个对话框），并且可以被 chrome_dialog 处理", async () => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.javascriptDialogOpening", {});
    s.page.clearSent();
    const blocked = await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(s.page.mouse()).toEqual([]);
    expect(blocked).toMatchObject({ ok: true, data: { dialog: { type: "unknown", message: "" } } });
    expect((await s.act({ kind: "dialog", dialogAction: "dismiss" })).ok).toBe(true);
    expect(s.page.commands("Page.handleJavaScriptDialog")).toHaveLength(1);
    // 下面「点击照常执行」说明对话框状态清掉了
    expect((await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).ok).toBe(true);
    expect(s.page.mouse("mousePressed")).toHaveLength(1);
  });

  // 这一页的动作不受别的页的对话框影响
  it("对话框按标签页分开记：别的页弹了对话框，这一页的动作照常", async () => {
    const s = setup(); await s.snapshot();
    s.page.emitEvent("Page.javascriptDialogOpening", { type: "alert", message: "x" }, "external:instance-a:43");
    const result = await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(result.ok).toBe(true);
    expect(result.data ?? {}).not.toHaveProperty("dialog");
  });

  it("accept：发 Page.handleJavaScriptDialog accept=true；prompt 带上要填的字", async () => {
    const s = setup();
    expect((await s.act({ kind: "dialog", dialogAction: "accept" })).ok).toBe(true);
    expect((await s.act({ kind: "dialog", dialogAction: "accept", text: "张三" })).ok).toBe(true);
    expect(s.page.commands("Page.handleJavaScriptDialog").map(item => item.params)).toEqual([
      expect.objectContaining({ accept: true }), expect.objectContaining({ accept: true, promptText: "张三" }),
    ]);
  });

  it("dismiss：accept=false，不带 promptText", async () => {
    const s = setup();
    await s.act({ kind: "dialog", dialogAction: "dismiss", text: "忽略" });
    const params = s.page.commands("Page.handleJavaScriptDialog")[0].params!;
    expect(params.accept).toBe(false);
    expect(params).not.toHaveProperty("promptText");
  });

  it("dialog 动作参数不对（动作名不是 accept / dismiss）：invalid_params，不发命令", async () => {
    const s = setup();
    expect(await s.act({ kind: "dialog", dialogAction: "maybe" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.commands("Page.handleJavaScriptDialog")).toEqual([]);
  });
});

describe("通道错误映射成信封，不抛出", () => {
  it.each([
    ["command_timeout"], ["debugger_cancelled"], ["debugger_attach_failed"], ["command_not_allowed"], ["tab_not_in_group"], ["tab_not_found"], ["browser_disconnected"],
  ])("扩展报 %s：原样作为错误码交回", async code => {
    const s = setup(); await s.snapshot();
    s.page.overrides.set("DOM.getBoxModel", () => { throw new ExternalBrowserError(code as never); });
    expect(await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: false, error: { code } });
  });

  it("对话框未处理：dialog_pending 连同类型和文字一起交回，模型据此改用 chrome_dialog", async () => {
    const s = setup(); await s.snapshot();
    s.page.overrides.set("DOM.getBoxModel", () => { throw new ExternalBrowserError("dialog_pending", { type: "confirm", message: "确定要删除吗？" }); });
    const result = await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(result).toMatchObject({ ok: false, error: { code: "dialog_pending" } });
    expect(JSON.stringify(result.error)).toContain("确定要删除吗？");
    expect(JSON.stringify(result.error)).toContain("confirm");
  });

  it("没预料到的异常：command_failed，不抛出", async () => {
    const s = setup();
    s.page.overrides.set("Accessibility.getFullAXTree", () => { throw new Error("boom"); });
    expect(await s.act({ kind: "snapshot" })).toMatchObject({ ok: false, error: { code: "command_failed" } });
  });

  it("未知动作 / 缺参数：invalid_params，不发命令", async () => {
    const s = setup();
    expect(await s.act({ kind: "teleport" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await s.act({ kind: "click", button: "left", clickCount: 1 })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await s.act({ kind: "click", ref: "e1", button: "middle", clickCount: 1 })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(await s.act({ kind: "scroll", deltaY: "多" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.sent).toEqual([]);
  });
});

describe("一轮结束 / 停止（endTurn）", () => {
  it("作废本对话所有标签页的编号表", async () => {
    const s = setup(); await s.snapshot();
    s.controller.endTurn(conv.conversationId);
    const result = await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 });
    expect(result.ok).toBe(false);
    expect(["no_snapshot", "ref_unknown"]).toContain(result.error.code);
  });

  it("不影响别的对话", async () => {
    const s = setup(); await s.snapshot();
    s.controller.endTurn("session-2");
    expect((await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).ok).toBe(true);
  });

  it("动作进行中收到停止：这个动作中止并返回错误，不悬挂", async () => {
    const s = setup(); await s.snapshot();
    s.page.hang("Input.dispatchMouseEvent");
    const running = settle(s.controller.act({ ...target, kind: "click", ref: "e1", button: "left", clickCount: 1 } as never));
    await vi.advanceTimersByTimeAsync(500);
    s.controller.endTurn(conv.conversationId);
    const { value } = await running;
    expect((value as any).ok).toBe(false);
  });

  it("停止之后新的一轮可以重新取结构并操作", async () => {
    const s = setup(); await s.snapshot();
    s.controller.endTurn(conv.conversationId);
    await s.snapshot();
    expect((await s.act({ kind: "click", ref: "e1", button: "left", clickCount: 1 })).ok).toBe(true);
  });
});

// —— 动作层的几处边界 ——
describe("加载标记复位", () => {
  const stuckLoading = (s: ReturnType<typeof setup>, tab = PAGE_TAB) => s.page.emitEvent("Page.frameNavigated", { frame: { id: "main", url: "https://slow.example/" } }, tab);

  it("收到主框架跳转、还没收到加载完成时调试器被摘掉（detached）：之后 wait load 立即按当前状态判断，不白等 15 秒", async () => {
    const s = setup(); stuckLoading(s);
    s.page.emit({ kind: "detached", tabId: PAGE_TAB, reason: "canceled_by_user" });
    const { value, elapsed } = await s.timed({ kind: "wait", until: "load" });
    expect(value.ok).toBe(true);
    expect(elapsed).toBeLessThan(1_000);
  });

  it("同上，导航类动作的加载等待（刷新，页面没有触发任何跳转事件）也立即返回", async () => {
    const s = setup(); stuckLoading(s);
    s.page.emit({ kind: "detached", tabId: PAGE_TAB, reason: "target_closed" });
    s.page.overrides.set("Page.reload", () => ({}));
    const { value, elapsed } = await s.timed({ kind: "reload" });
    expect(value.ok).toBe(true);
    expect(elapsed).toBeLessThan(3_000);
  });

  it("本对话 endTurn：之后的 wait load 与刷新都立即按当前状态判断", async () => {
    const s = setup(); stuckLoading(s);
    s.controller.endTurn(conv.conversationId);
    s.page.overrides.set("Page.reload", () => ({}));
    const wait = await s.timed({ kind: "wait", until: "load" });
    expect(wait.value.ok).toBe(true); expect(wait.elapsed).toBeLessThan(1_000);
    stuckLoading(s); s.controller.endTurn(conv.conversationId);
    const reload = await s.timed({ kind: "reload" });
    expect(reload.value.ok).toBe(true); expect(reload.elapsed).toBeLessThan(3_000);
  });

  it("守卫：确实还在加载（没有 detached / endTurn）时，wait load 等到加载完成事件才返回", async () => {
    const s = setup(); stuckLoading(s);
    setTimeout(() => s.page.emitEvent("Page.loadEventFired", {}), 3_000);
    const { value, elapsed } = await s.timed({ kind: "wait", until: "load" });
    expect(value.ok).toBe(true);
    expect(elapsed).toBeGreaterThanOrEqual(3_000); expect(elapsed).toBeLessThan(5_000);
  });

  it("守卫：别的标签页的 detached 不会复位这个标签页的加载标记", async () => {
    const s = setup(); stuckLoading(s);
    s.page.emit({ kind: "detached", tabId: "external:instance-a:43", reason: "target_closed" });
    setTimeout(() => s.page.emitEvent("Page.loadEventFired", {}), 3_000);
    const { elapsed } = await s.timed({ kind: "wait", until: "load" });
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
  });

  it("守卫：别的对话的 endTurn 不会复位本对话的加载标记", async () => {
    const s = setup(); stuckLoading(s);
    s.controller.endTurn("session-2");
    setTimeout(() => s.page.emitEvent("Page.loadEventFired", {}), 3_000);
    const { elapsed } = await s.timed({ kind: "wait", until: "load" });
    expect(elapsed).toBeGreaterThanOrEqual(3_000);
  });
});

describe("无编号动作也冻结审批时的站点（expectedOrigin，在动作层核对）", () => {
  const refActions = [
    { kind: "click", ref: "e1", button: "left", clickCount: 1 }, { kind: "hover", ref: "e1" },
    { kind: "fill", ref: "e2", text: "x" }, { kind: "type", ref: "e2", text: "x" }, { kind: "select", ref: "e2", value: "北京" },
  ];
  const noRefActions = [
    { kind: "snapshot" }, { kind: "screenshot" }, { kind: "scroll", deltaY: 100 }, { kind: "wait", until: "text", text: "x" },
    { kind: "wait", until: "load" }, { kind: "reload" }, { kind: "press", key: "Enter", modifiers: [] },
  ];
  /** 页面实际已经在别的站点（事件还没来得及作废编号，也没来得及通知）。 */
  const pageMovedAway = (s: ReturnType<typeof setup>) => { s.page.state.url = "https://other.example/x"; s.page.clearSent(); };
  const touched = (s: ReturnType<typeof setup>) => s.page.sent.filter(item => /^(Input\.|Page\.captureScreenshot|Page\.reload|Accessibility\.getFullAXTree|Runtime\.callFunctionOn)/.test(item.method) || (item.method === "Runtime.evaluate" && /innerText/.test(String(item.params?.expression))));

  it.each(noRefActions.map(fields => [fields.kind + (fields.kind === "wait" ? `:${(fields as any).until}` : ""), fields] as const))(
    "%s：页面实际站点与审批时冻结的不一致 → page_navigated，不执行、不返回页面内容", async (_label, fields) => {
      const s = setup(); pageMovedAway(s);
      const result = await s.act({ ...fields, expectedOrigin: "https://a.example" });
      expect(result).toMatchObject({ ok: false, error: { code: "page_navigated" } });
      expect(result).not.toHaveProperty("data");
      expect(touched(s)).toEqual([]);
    });

  it.each(refActions.map(fields => [fields.kind, fields] as const))("%s（有编号的动作）：同样先核对，站点变了不执行", async (_label, fields) => {
    const s = setup(); await s.snapshot(); pageMovedAway(s);
    const result = await s.act({ ...fields, expectedOrigin: "https://a.example" });
    expect(result).toMatchObject({ ok: false, error: { code: "page_navigated" } });
    expect(touched(s)).toEqual([]);
  });

  it.each([...noRefActions, ...refActions].map(fields => [fields.kind + (fields.kind === "wait" ? `:${(fields as any).until}` : ""), fields] as const))(
    "%s：站点一致（同站点不同路径也算一致）时照常执行", async (_label, fields) => {
      const s = setup(); s.page.state.textPresent = true; await s.snapshot();
      s.page.state.url = "https://a.example/other/path?q=1";
      const result = await s.act({ ...fields, expectedOrigin: "https://a.example" });
      expect(result.ok).toBe(true);
    });

  it("协议或端口不同也算不一致（http 与 https、不同端口）", async () => {
    const s = setup(); s.page.state.url = "http://a.example/";
    expect(await s.act({ kind: "snapshot", expectedOrigin: "https://a.example" })).toMatchObject({ ok: false, error: { code: "page_navigated" } });
    s.page.state.url = "https://a.example:8443/";
    expect(await s.act({ kind: "snapshot", expectedOrigin: "https://a.example" })).toMatchObject({ ok: false, error: { code: "page_navigated" } });
  });

  it("不带 expectedOrigin 的旧调用方式不核对（向后兼容）", async () => {
    const s = setup(); s.page.state.url = "https://other.example/";
    expect((await s.act({ kind: "snapshot" })).ok).toBe(true);
  });

  it.each(["https://a.example/path", "javascript:alert(1)", "a.example", 5, "", null])("expectedOrigin 不是规范站点（%j）：invalid_params，不发命令", async value => {
    const s = setup();
    expect(await s.act({ kind: "snapshot", expectedOrigin: value })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.sent).toEqual([]);
  });

  it("导航类动作（按网址、前进后退）和对话框动作不受 expectedOrigin 限制（它们本来就会换站点 / 与站点无关）", async () => {
    const s = setup(); s.page.state.url = "https://other.example/";
    expect((await s.act({ kind: "navigate", url: "https://b.example/", expectedOrigin: "https://a.example" })).ok).toBe(true);
    expect((await s.act({ kind: "dialog", dialogAction: "dismiss" })).ok).toBe(true);
  });
});

describe("前进后退按查到的那条记录跳", () => {
  it("history_peek 返回目标记录的 entryId", async () => {
    const s = setup();
    expect(await s.act({ kind: "history_peek", direction: "back" })).toMatchObject({ ok: true, data: { url: "https://a.example/one", entryId: 11 } });
    expect(await s.act({ kind: "history_peek", direction: "forward" })).toMatchObject({ ok: true, data: { url: "https://a.example/three", entryId: 13 } });
  });

  it("带 entryId 的后退：审批期间历史变了，仍然跳到查到的那条（不重新按当前下标 -1 算）", async () => {
    const s = setup();
    s.page.state.history.currentIndex = 2;                     // 查完之后页面又前进了两条：按下标 -1 会跳到第 12 号
    const result = await s.act({ kind: "back", entryId: 11 });
    expect(result.ok).toBe(true);
    expect(s.page.commands("Page.navigateToHistoryEntry").map(item => item.params)).toEqual([{ entryId: 11 }]);
  });

  it("带 entryId 的前进同理", async () => {
    const s = setup();
    s.page.state.history.currentIndex = 0;
    expect((await s.act({ kind: "forward", entryId: 13 })).ok).toBe(true);
    expect(s.page.commands("Page.navigateToHistoryEntry").map(item => item.params)).toEqual([{ entryId: 13 }]);
  });

  it("那条记录已经不存在：no_history，不跳到别的记录", async () => {
    const s = setup();
    s.page.state.history.entries = s.page.state.history.entries.filter(entry => entry.id !== 11);
    s.page.state.history.currentIndex = 0;
    expect(await s.act({ kind: "back", entryId: 11 })).toMatchObject({ ok: false, error: { code: "no_history" } });
    expect(await s.act({ kind: "forward", entryId: 99 })).toMatchObject({ ok: false, error: { code: "no_history" } });
    expect(s.page.commands("Page.navigateToHistoryEntry")).toEqual([]);
  });

  it("entryId 不是整数：invalid_params，不发命令", async () => {
    const s = setup();
    expect(await s.act({ kind: "back", entryId: "11" })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.sent).toEqual([]);
  });

  it("守卫：不带 entryId 时仍按当前下标前后一条（原有行为）", async () => {
    const s = setup();
    expect((await s.act({ kind: "back" })).ok).toBe(true);
    expect(s.page.commands("Page.navigateToHistoryEntry").map(item => item.params)).toEqual([{ entryId: 11 }]);
  });
});

describe("导航只允许 http / https", () => {
  it.each(["javascript:alert(1)", "file:///etc/passwd", "chrome://settings", "data:text/html,hi", "about:blank", "ftp://a.example/", "blob:https://a.example/x", "view-source:https://a.example/", "a.example", "", "//a.example/"])(
    "navigate %j：invalid_params，不发任何命令", async url => {
      const s = setup();
      expect(await s.act({ kind: "navigate", url })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
      expect(s.page.sent).toEqual([]);
    });

  it("url 不是字符串：invalid_params", async () => {
    const s = setup();
    expect(await s.act({ kind: "navigate", url: 5 })).toMatchObject({ ok: false, error: { code: "invalid_params" } });
    expect(s.page.sent).toEqual([]);
  });

  it.each(["https://b.example/", "http://b.example:8080/x?y=1#z"])("守卫：%s 正常导航", async url => {
    const s = setup();
    expect((await s.act({ kind: "navigate", url })).ok).toBe(true);
    expect(s.page.commands("Page.navigate").map(item => item.params)).toEqual([{ url }]);
  });
});

// —— 模型关页：动作层 act({kind:"close"}) 经 debugger.send 发 Page.close ——
describe("关页（close）", () => {
  it("没有未保存内容：页面关掉，结果 closed:true；走 Page.close，不发别的输入命令", async () => {
    const s = setup();
    const { value, elapsed } = await s.timed({ kind: "close" });
    expect(value).toMatchObject({ ok: true, data: { closed: true } });
    expect(elapsed).toBeLessThan(5_000);
    expect(s.page.commands("Page.close")).toHaveLength(1);
    expect(s.page.methods().some(method => method.startsWith("Input."))).toBe(false);
  });

  it("有未保存内容：这次关闭不算成功，页面保留，结果带上 beforeunload 对话框，且很快返回（不干等）", async () => {
    const s = setup(); s.page.state.unsaved = true;
    const { value, elapsed } = await s.timed({ kind: "close" });
    expect(value).toMatchObject({ ok: true, data: { closed: false, dialog: { type: "beforeunload" } } });
    expect(elapsed).toBeLessThan(5_000);
    // 接着的动作被这个对话框挡住
    expect(await s.act({ kind: "scroll", deltaY: 100 })).toMatchObject({ ok: true, data: { dialog: { type: "beforeunload" } } });
  });

  it("接着 accept：页面关掉；dismiss：页面保留，对话框状态清掉", async () => {
    const accept = setup(); accept.page.state.unsaved = true;
    await accept.act({ kind: "close" });
    expect((await accept.act({ kind: "dialog", dialogAction: "accept" })).ok).toBe(true);
    expect(accept.page.commands("Page.handleJavaScriptDialog").map(item => item.params?.accept)).toEqual([true]);
    const dismiss = setup(); dismiss.page.state.unsaved = true;
    await dismiss.act({ kind: "close" });
    expect((await dismiss.act({ kind: "dialog", dialogAction: "dismiss" })).ok).toBe(true);
    expect(dismiss.page.commands("Page.handleJavaScriptDialog").map(item => item.params?.accept)).toEqual([false]);
  });

  it("已经有对话框没处理：不再往页面发 Page.close，结果带上这个对话框", async () => {
    const s = setup();
    s.page.emitEvent("Page.javascriptDialogOpening", { type: "confirm", message: "删除吗？" });
    const result = await s.act({ kind: "close" });
    expect(result).toMatchObject({ ok: true, data: { closed: false, dialog: { type: "confirm", message: "删除吗？" } } });
    expect(s.page.commands("Page.close")).toEqual([]);
  });

  it("通道出错（标签页已经没了 / 不在分组 / 被取消）：原样作为错误码交回", async () => {
    for (const code of ["tab_not_found", "tab_not_in_group", "debugger_cancelled", "debugger_attach_failed"]) {
      const s = setup();
      s.page.overrides.set("Page.close", () => { throw new ExternalBrowserError(code as never); });
      expect(await s.act({ kind: "close" })).toMatchObject({ ok: false, error: { code } });
    }
  });
});

describe("两侧契约：动作层发出的命令都在白名单里", () => {
  it("跑一遍取结构、点击、悬停、填写、输入、按键、滚动、导航、前进后退、刷新、截图、对话框：每条命令都在协议白名单内", async () => {
    const s = setup(); await s.snapshot();
    s.page.state.textPresent = true;
    for (const fields of [
      { kind: "click", ref: "e1", button: "left", clickCount: 2 }, { kind: "hover", ref: "e1" },
      { kind: "fill", ref: "e2", text: "x" }, { kind: "fill", ref: "e2", text: "" }, { kind: "type", ref: "e2", text: "ab" },
      { kind: "press", key: "Enter", modifiers: [] }, { kind: "scroll", deltaY: 100 },
      { kind: "screenshot" }, { kind: "back" }, { kind: "forward" }, { kind: "reload" },
      { kind: "navigate", url: "https://b.example/" }, { kind: "dialog", dialogAction: "accept", text: "x" },
      { kind: "select", ref: "e2", value: "北京" }, { kind: "wait", until: "text", text: "x" }, { kind: "history_peek", direction: "back" },
    ]) {
      await s.act(fields);
      await s.snapshot();
    }
    const allowed = new Set(EXTERNAL_BROWSER_DEBUGGER_COMMANDS as readonly string[]);
    const outside = [...new Set(s.page.methods())].filter(method => !allowed.has(method));
    expect(outside).toEqual([]);
  });
});

describe("订阅管理", () => {
  it("构造时订阅通道事件（对话框状态要从第一个动作之前开始记）", () => {
    const s = setup();
    expect(s.page.channel.subscribeDebugger).toHaveBeenCalled();
    expect(s.page.listenerCount()).toBeGreaterThan(0);
  });
});

export type { FakePage };
