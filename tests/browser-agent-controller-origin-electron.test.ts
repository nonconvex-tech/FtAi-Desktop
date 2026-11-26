import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";
import { BROWSER_READ_SCRIPT } from "@shared/browser/agent/browser-read-script";
import {
  parseAgentClickAction, parseAgentFillAction, parseAgentPressAction, parseAgentRefAction, parseAgentScrollAction,
  parseAgentSelectAction, parseAgentTarget, parseAgentTypeAction, parseAgentUploadAction, parseAgentWaitAction,
  parseAgentNavigateAction,
} from "@shared/browser/agent/browser-agent-ipc-params";

/**
 * 主进程一侧：审批后、执行前页面跳走了要能发现。
 *
 * - 页面动作的 IPC 载荷带上审批时的站点 `expectedOrigin`；主进程执行前核对页面实际站点（大小写、默认端口规范化），
 *   不一致报内部码 `page_navigated`（`browser_agent_page_navigated`），什么命令都不发；不带时照旧（about:blank 等没有站点的页）。
 * - 前进后退：`historyPeek` 查会去到哪一条记录（不导航）；导航时 `expectedOrigin` 是那条记录的站点，
 *   历史在审批期间变了就不跳（与 Chrome 的 entryId 同一用意）。
 * - 参数校验（browser-agent-ipc-params）放行合法的 `expectedOrigin`、拒绝坏值。
 */

const GUEST_ID = 7;
const TARGET = { tabId: "browser:a1b2c3", webContentsId: GUEST_ID };
const APP = "https://app.example";
const BUTTON = 8;
const TEXTBOX = 9;

function createGuest(options: { url?: string; history?: { url: string; title: string }[]; activeIndex?: number } = {}) {
  const state = {
    url: options.url ?? `${APP}/list`,
    attached: false,
    history: options.history ?? [
      { url: "https://old.example/a", title: "旧页" },
      { url: `${APP}/list`, title: "列表" },
      { url: "https://next.example/b", title: "下一页" },
    ],
    activeIndex: options.activeIndex ?? 1,
  };
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const respond = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "Accessibility.getFullAXTree":
        return { nodes: [
          { nodeId: "2", backendDOMNodeId: BUTTON, role: { value: "button" }, name: { value: "提交" } },
          { nodeId: "3", backendDOMNodeId: TEXTBOX, role: { value: "textbox" }, name: { value: "附件" } },
        ] };
      case "Page.getFrameTree": return { frameTree: { frame: { id: "main", url: state.url }, childFrames: [] } };
      case "DOM.getBoxModel": return { model: { content: [0, 0, 100, 0, 100, 40, 0, 40] } };
      case "DOM.getNodeForLocation": return { backendNodeId: params.x === undefined ? BUTTON : BUTTON };
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        if (expression === BROWSER_READ_SCRIPT) return { result: { type: "string", value: "页面正文" } };
        if (expression.includes("location.origin")) return { result: { type: "string", value: new URL(state.url).origin } };
        if (expression.includes("location")) return { result: { type: "string", value: state.url } };
        if (expression.includes("innerWidth")) return { result: { type: "number", value: 800 } };
        return { result: { type: "boolean", value: true } };
      }
      case "Runtime.callFunctionOn": {
        const declaration = String(params.functionDeclaration ?? "");
        if (declaration.includes("HTMLSelectElement")) return { result: { value: { kind: "ok", selected: "北京" } } };
        return { result: { value: true } };
      }
      case "DOM.resolveNode": return { object: { objectId: `obj-${String(params.backendNodeId)}` } };
      case "Page.getLayoutMetrics": return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      case "Page.getNavigationHistory": return { currentIndex: state.activeIndex, entries: state.history.map((entry, index) => ({ id: index + 1, ...entry })) };
      default: return {};
    }
  };
  const debuggerApi = {
    isAttached: () => state.attached,
    attach: vi.fn(() => { state.attached = true; }),
    detach: vi.fn(() => { state.attached = false; }),
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (!state.attached) throw new Error("No target available");
      return respond(method, params);
    }),
    on: vi.fn(() => debuggerApi),
    removeListener: vi.fn(() => debuggerApi),
    off: vi.fn(() => debuggerApi),
  };
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const navigationHistory = {
    canGoBack: () => state.activeIndex > 0,
    canGoForward: () => state.activeIndex < state.history.length - 1,
    getActiveIndex: () => state.activeIndex,
    length: () => state.history.length,
    getEntryAtIndex: (index: number) => state.history[index] ?? null,
    getAllEntries: () => state.history.map((entry) => ({ ...entry })),
    goBack: vi.fn(() => { state.activeIndex -= 1; state.url = state.history[state.activeIndex].url; }),
    goForward: vi.fn(() => { state.activeIndex += 1; state.url = state.history[state.activeIndex].url; }),
    goToIndex: vi.fn((index: number) => { state.activeIndex = index; state.url = state.history[index].url; }),
  };
  const guest = {
    id: GUEST_ID,
    debugger: debuggerApi,
    hostWebContents: { isDestroyed: () => false, send: vi.fn() },
    on(name: string, listener: (...args: unknown[]) => void) { listeners.set(name, [...(listeners.get(name) ?? []), listener]); return guest; },
    once(name: string, listener: (...args: unknown[]) => void) { return guest.on(name, listener); },
    removeListener(name: string, listener: (...args: unknown[]) => void) { listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== listener)); return guest; },
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => state.url,
    getTitle: () => "列表",
    reload: vi.fn(),
    // 截图结果先查空图（真实 NativeImage 有 isEmpty()）；这些图都不是空的
    capturePage: vi.fn(async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), toJPEG: () => Buffer.from("jpeg") }), toJPEG: () => Buffer.from("jpeg") })),
    sendInputEvent: vi.fn(),
    navigationHistory,
  };
  const sent = (method: string) => calls.filter((call) => call.method === method);
  const inputSent = () => calls.filter((call) => call.method.startsWith("Input.")).length + guest.sendInputEvent.mock.calls.length;
  return { guest, state, calls, sent, inputSent };
}

type Fake = ReturnType<typeof createGuest>;

function controllerFor(fake: Fake) {
  const manager = { resolveManagedGuest: (id: unknown) => (id === GUEST_ID ? fake.guest : null) };
  return new BrowserAgentController(manager as never, { cdpCommandTimeoutMs: 5_000 });
}

/** 先取一次结构，让元素编号可用、调试器挂上。 */
async function ready(fake: Fake) {
  const controller = controllerFor(fake);
  expect(await controller.snapshot(TARGET)).toMatchObject({ ok: true });
  fake.calls.length = 0;
  fake.guest.sendInputEvent.mockClear();
  return controller;
}

const EXISTING = resolve("package.json");
type Act = [string, (controller: BrowserAgentController, expectedOrigin: string) => Promise<unknown>];
const ACTIONS: Act[] = [
  ["取结构", (c, expectedOrigin) => c.snapshot({ ...TARGET, expectedOrigin } as never)],
  ["读正文", (c, expectedOrigin) => c.read({ ...TARGET, expectedOrigin } as never)],
  ["点击", (c, expectedOrigin) => c.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1, expectedOrigin } as never)],
  ["悬停", (c, expectedOrigin) => c.hover({ ...TARGET, ref: "e1", expectedOrigin } as never)],
  ["填写", (c, expectedOrigin) => c.fill({ ...TARGET, ref: "e2", text: "x", expectedOrigin } as never)],
  ["逐字输入", (c, expectedOrigin) => c.type({ ...TARGET, ref: "e2", text: "x", expectedOrigin } as never)],
  ["按键", (c, expectedOrigin) => c.press({ ...TARGET, key: "Enter", modifiers: [], expectedOrigin } as never)],
  ["滚动", (c, expectedOrigin) => c.scroll({ ...TARGET, deltaY: 100, expectedOrigin } as never)],
  ["上传", (c, expectedOrigin) => c.upload({ ...TARGET, ref: "e2", paths: [EXISTING], expectedOrigin } as never)],
];

describe("页面动作核对 expectedOrigin（审批后页面跳走了：这次不执行）", () => {
  it.each(ACTIONS)("%s：页面已经不在审批时的站点 → browser_agent_page_navigated，不发任何输入、不读页面；还在这个站点 → 照常执行", async (_label, act) => {
    const fake = createGuest();
    const controller = await ready(fake);
    const result = await act(controller, "https://elsewhere.example");
    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(fake.inputSent()).toBe(0);
    expect(fake.sent("DOM.setFileInputFiles")).toEqual([]);
    expect(fake.sent("Runtime.evaluate").filter((call) => call.params.expression === BROWSER_READ_SCRIPT)).toEqual([]);
    // 对照：同一页、站点对得上时照常执行
    expect(await act(controller, APP)).toMatchObject({ ok: true });
  });

  it("站点按规范化后比较：https://APP.example:443 与页面 https://app.example/list 是同一站点（照常执行）；别的站点不是", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1, expectedOrigin: "https://other.example" } as never))
      .toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1, expectedOrigin: "https://APP.example:443" } as never)).toMatchObject({ ok: true });
  });

  it("http 与 https 不算同一站点", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1, expectedOrigin: "http://app.example" } as never))
      .toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
  });

  it("页面在 about:blank、却带着审批时的站点：不一致，报 page_navigated", async () => {
    const fake = createGuest({ url: "about:blank" });
    const controller = await ready(fake);
    expect(await controller.read({ ...TARGET, expectedOrigin: APP } as never)).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
  });
});

// 没有站点的页面也核对。expectedOrigin: null 表示「执行时必须仍然没有站点」；
// 字段不出现（旧调用方）时维持不核对
describe("无站点页面的核对：expectedOrigin 为 null", () => {
  type NullAct = [string, (controller: BrowserAgentController) => Promise<unknown>];
  const NULL_ACTIONS: NullAct[] = ACTIONS.map(([label, act]) => [label, (controller) => act(controller, null as unknown as string)]);

  it.each(NULL_ACTIONS)("%s：带 null、页面已经跳到 http(s) 站点 → browser_agent_page_navigated，不发任何输入、不读页面", async (_label, act) => {
    const fake = createGuest({ url: "about:blank" });
    const controller = await ready(fake);
    fake.state.url = "https://jumped.example/landing";
    expect(await act(controller)).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(fake.inputSent()).toBe(0);
    expect(fake.sent("DOM.setFileInputFiles")).toEqual([]);
    expect(fake.sent("Runtime.evaluate").filter((call) => call.params.expression === BROWSER_READ_SCRIPT)).toEqual([]);
  });

  it.each(NULL_ACTIONS)("%s：带 null、页面仍然没有站点（about:blank）→ 照常执行（对照）", async (_label, act) => {
    const fake = createGuest({ url: "about:blank" });
    const controller = await ready(fake);
    expect(await act(controller)).toMatchObject({ ok: true });
  });

  it("本机文件页（file://）也算没有站点：带 null 照常执行；跳到 http 站点后不执行", async () => {
    const fake = createGuest({ url: "file:///Users/me/report.html" });
    const controller = await ready(fake);
    expect(await controller.read({ ...TARGET, expectedOrigin: null } as never)).toMatchObject({ ok: true });
    fake.state.url = "http://jumped.example/";
    expect(await controller.read({ ...TARGET, expectedOrigin: null } as never)).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
  });

  it("字段不出现（旧调用方）：维持不核对，页面在 http 站点也照常执行（回归）", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.read({ ...TARGET } as never)).toMatchObject({ ok: true });
  });

  it("前进后退：带 null、要去的那条记录有站点 → 不跳，报 page_navigated；要去的记录也没有站点 → 照常跳", async () => {
    const toSite = createGuest({ url: "about:blank", history: [{ url: "https://old.example/a", title: "旧页" }, { url: "about:blank", title: "" }], activeIndex: 1 });
    expect(await controllerFor(toSite).navigate({ ...TARGET, action: "back", expectedOrigin: null } as never))
      .toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(toSite.guest.navigationHistory.goBack).not.toHaveBeenCalled();
    const toBlank = createGuest({ url: "https://now.example/", history: [{ url: "about:blank", title: "" }, { url: "https://now.example/", title: "现在" }], activeIndex: 1 });
    expect(await controllerFor(toBlank).navigate({ ...TARGET, action: "back", expectedOrigin: null } as never)).toMatchObject({ ok: true });
    expect(toBlank.guest.navigationHistory.goBack).toHaveBeenCalledOnce();
  });
});

describe("前进后退：historyPeek 查会去到哪一条记录", () => {
  it.each([["back", "https://old.example/a", "旧页"], ["forward", "https://next.example/b", "下一页"]] as const)(
    "%s：返回那条记录的网址与标题，不导航", async (direction, url, title) => {
      const fake = createGuest();
      const controller = controllerFor(fake);
      expect(await controller.historyPeek({ ...TARGET, direction })).toEqual({ ok: true, data: { url, title } });
      expect(fake.guest.navigationHistory.goBack).not.toHaveBeenCalled();
      expect(fake.guest.navigationHistory.goForward).not.toHaveBeenCalled();
      expect(fake.state.url).toBe(`${APP}/list`);
    });

  it.each([["back", 0], ["forward", 2]] as const)("没有可去的记录（%s）：browser_agent_no_history", async (direction, activeIndex) => {
    const fake = createGuest({ activeIndex });
    const controller = controllerFor(fake);
    expect(await controller.historyPeek({ ...TARGET, direction })).toMatchObject({ ok: false, error: { code: "browser_agent_no_history" } });
  });

  it("Guest 不受管：browser_agent_guest_unavailable", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    expect(await controller.historyPeek({ ...TARGET, webContentsId: 99, direction: "back" })).toMatchObject({ ok: false, error: { code: "browser_agent_guest_unavailable" } });
  });

  it("审批期间历史变了（要去的记录已不是审批的那个站点）：不后退，报 page_navigated；一致时照常后退", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    const result = await controller.navigate({ ...TARGET, action: "back", expectedOrigin: "https://approved.example" } as never);
    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(fake.guest.navigationHistory.goBack).not.toHaveBeenCalled();
    expect(fake.state.url).toBe(`${APP}/list`);
    expect(await controller.navigate({ ...TARGET, action: "back", expectedOrigin: "https://old.example" } as never)).toMatchObject({ ok: true });
    expect(fake.guest.navigationHistory.goBack).toHaveBeenCalledOnce();
  });

  it("前进同理：一致就前进，不一致不前进", async () => {
    const ok = createGuest();
    expect(await controllerFor(ok).navigate({ ...TARGET, action: "forward", expectedOrigin: "https://next.example" } as never)).toMatchObject({ ok: true });
    const changed = createGuest();
    expect(await controllerFor(changed).navigate({ ...TARGET, action: "forward", expectedOrigin: "https://old.example" } as never)).toMatchObject({ ok: false, error: { code: "browser_agent_page_navigated" } });
    expect(changed.guest.navigationHistory.goForward).not.toHaveBeenCalled();
  });
});

describe("参数校验放行 expectedOrigin（browser-agent-ipc-params）", () => {
  const base = { ...TARGET, expectedOrigin: APP };
  it.each([
    ["目标", () => parseAgentTarget(base)],
    ["点击", () => parseAgentClickAction({ ...base, ref: "e1" })],
    ["悬停", () => parseAgentRefAction({ ...base, ref: "e1" })],
    ["填写", () => parseAgentFillAction({ ...base, ref: "e1", text: "x" })],
    ["逐字输入", () => parseAgentTypeAction({ ...base, ref: "e1", text: "x" })],
    ["选择", () => parseAgentSelectAction({ ...base, ref: "e1", value: "北京" })],
    ["上传", () => parseAgentUploadAction({ ...base, ref: "e1", paths: ["/tmp/a.png"] })],
    ["按键", () => parseAgentPressAction({ ...base, key: "Enter" })],
    ["滚动", () => parseAgentScrollAction({ ...base, deltaY: 1 })],
    ["等待", () => parseAgentWaitAction({ ...base, until: "load" })],
    ["后退", () => parseAgentNavigateAction({ ...base, action: "back" })],
  ])("%s：带合法的 expectedOrigin 校验通过，值原样带过去", (_label, parse) => {
    const parsed = parse() as { ok: boolean; value?: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.value).toMatchObject({ expectedOrigin: APP });
  });

  it.each([
    ["不是字符串", 42],
    ["不是 http(s) 站点", "file:///Users/me"],
    ["带路径的网址而不是站点", "https://app.example/path"],
    ["空串", ""],
  ])("expectedOrigin %s：校验不通过，不交给控制器（对照：合法站点能通过）", (_label, value) => {
    expect(parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: value }).ok).toBe(false);
    expect(parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: APP }).ok).toBe(true);
  });

  it("不带 expectedOrigin 照旧通过（字段不出现 = 旧调用方，不核对）", () => {
    expect(parseAgentClickAction({ ...TARGET, ref: "e1" })).toMatchObject({ ok: true });
  });

  // null 是合法值，表示「执行时必须仍然没有站点」，要原样交给控制器，不能被当成没带
  it.each([
    ["目标", () => parseAgentTarget({ ...TARGET, expectedOrigin: null })],
    ["点击", () => parseAgentClickAction({ ...TARGET, ref: "e1", expectedOrigin: null })],
    ["上传", () => parseAgentUploadAction({ ...TARGET, ref: "e1", paths: ["/tmp/a.png"], expectedOrigin: null })],
    ["后退", () => parseAgentNavigateAction({ ...TARGET, action: "back", expectedOrigin: null })],
  ])("%s：expectedOrigin 为 null 校验通过，null 原样带过去", (_label, parse) => {
    const parsed = parse() as { ok: boolean; value?: Record<string, unknown> };
    expect(parsed.ok).toBe(true);
    expect(parsed.value).toHaveProperty("expectedOrigin", null);
  });
});
