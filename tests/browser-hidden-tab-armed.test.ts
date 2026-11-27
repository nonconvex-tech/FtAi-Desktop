// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { applyLocale, getLocalePreference, type LocalePreference } from "@/i18n";
import { bridge, invoked, resultJson, seedSession, sendToolCall, stubPreload, type BridgeRoute } from "./helpers/browser-bridge-fixture";

/**
 * 不可见标签上的坐标动作也先挪进 armed 落点再执行。
 *
 * 背景：右栏收起、或标签不是当前显示的那一个时，截图挪进 armed 落点去截，别的动作在 parked 落点执行（两者尺寸相同：这个标签上次的侧栏尺寸，没有就 1280×720，窗口放不下取最大 16:9）。
 * 两边视口不一样大时，坐标动作会永远报 screenshot_required，所以坐标动作（点击、悬停、带落点的滚动、拖拽）与区域截图也像截图一样
 * 先挪进 armed 落点；按编号的动作不变。
 *
 * 两层（工具调用由宿主插件经 serve 流推给界面，界面用 installBrowserToolBridge 执行）：
 * - 真实执行接线（真实的 installBrowserToolBridge、真实右栏 Store、真实的 withTabArmedForCapture）：在主进程命令到达的那一刻
 *   看这个标签是不是 armed，结束后复位；
 * - 端到端：渲染进程照上面走，主进程是真实的 IPC 注册 + 真实的 BrowserAgentController（ipcMain、控制器的 Guest 是替身），
 *   Guest 的视口由真实的落点函数 browserEntryPlacement 按「此刻 armed 没有」算出来（这里的标签没在侧栏停稳过，armed 与 parked 都按 1280×720）。
 *   先截视口图再按坐标点击，不报 screenshot_required，点在换算后的位置。
 * 替身：浏览器调用通道（browser-bridge-fixture）、预加载桥；用的是用户自己开、停在用户站点上的页，不向宿主要权限。
 */

const fixture = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
  controller: undefined as unknown,
}));

vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => fixture.handlers.set(name, fn) } }));
vi.mock("../apps/electron/main/browser/browser-runtime", () => ({ getBrowserAgentController: () => fixture.controller }));
vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);

import { panelFixture as panel, sessionFixture, connectBrowserFixture, resetBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";


import { browserEntryPlacement } from "@/lib/browser/browser-capture-visibility";

import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";
import { registerBrowserAgentIpc } from "../apps/electron/main/ipc/browser-agent.ipc";

const USER_URL = "https://user.example/inbox";
const GUEST_ID = 7;
/** 宿主窗口（CSS 像素）。这里的不可见标签没在侧栏停稳过，落点按 1280×720 排版。 */
const WINDOW = { width: 1440, height: 900 };

/**
 * 这个对话里一个用户自己开的页（停在用户站点上，不向宿主要权限），已挂上页面；
 * 再开一个页并切过去，再收起右栏——这个标签既不是当前显示的、右栏也收着：不可见。
 */
function hiddenUserTab(): string {

  panel.openBrowser(USER_URL, false);
  const tabId = panel.activeTabId!;
  panel.attachBrowserGuest(tabId, GUEST_ID);
  panel.openBrowser("https://user.example/other", false);
  browserFixture().runtime.setHost(null,false);
  return tabId;
}

function harness(routes: Record<string, BridgeRoute> = {}) {
  seedSession("s1");
  sessionFixture.currentSessionId = "s1";
  const { invoke } = stubPreload(routes);
  connectBrowserFixture();
  const tabId = hiddenUserTab();
  const run = async (tool: string, args: Record<string, unknown>) => {
    const response = await sendToolCall({ sessionId: "s1", tool, args: { tabId, ...args } }).response();
    return { response, payload: resultJson(response) };
  };
  return { invoke, tabId, run };
}

/** 主进程命令到达时，记下这个标签是不是正挪在 armed 落点上。 */
function armedProbe() {
  const seen: Record<string, boolean[]> = {};
  const route = (channel: string, data: unknown = null): BridgeRoute => (params) => {
    (seen[channel] ??= []).push(isTabArmedForCapture(params.tabId));
    return { ok: true, data };
  };
  return { seen, route };
}

let previousLocale: LocalePreference = "system";
beforeEach(() => {
  resetBrowserFixture();bridge.complete.mockClear();
  fixture.handlers.clear();

  previousLocale = getLocalePreference();
  applyLocale("zh-CN");
});
afterEach(() => {
  resetBrowserFixture();applyLocale(previousLocale);
  vi.unstubAllGlobals();document.body.replaceChildren();
});

describe("经真实执行接线：不可见标签上的坐标动作先进 armed", () => {
  it("坐标点击：主进程命令到达时这个标签处于 armed，执行完复位", async () => {
    const probe = armedProbe();
    const f = harness({ ftai_browser_agent_click: probe.route("ftai_browser_agent_click") });

    const { response } = await f.run("browser_click", { x: 10, y: 20 });

    expect(response.success).toBe(true);
    expect(probe.seen.ftai_browser_agent_click).toEqual([true]);
    expect(isTabArmedForCapture(f.tabId)).toBe(false);
  });

  it("拖拽：同样在 armed 期间执行，执行完复位", async () => {
    const probe = armedProbe();
    const f = harness({ ftai_browser_agent_drag: probe.route("ftai_browser_agent_drag") });

    await f.run("browser_drag", { fromX: 1, fromY: 2, toX: 30, toY: 40 });

    expect(probe.seen.ftai_browser_agent_drag).toEqual([true]);
    expect(isTabArmedForCapture(f.tabId)).toBe(false);
  });

  it("坐标悬停、带落点的滚动：同样进 armed", async () => {
    const probe = armedProbe();
    const f = harness({
      ftai_browser_agent_hover: probe.route("ftai_browser_agent_hover"),
      ftai_browser_agent_scroll: probe.route("ftai_browser_agent_scroll"),
    });

    await f.run("browser_hover", { x: 1, y: 2 });
    await f.run("browser_scroll", { deltaY: 100, x: 3, y: 4 });

    expect(probe.seen.ftai_browser_agent_hover).toEqual([true]);
    expect(probe.seen.ftai_browser_agent_scroll).toEqual([true]);
  });

  it("区域截图：同样进 armed", async () => {
    const probe = armedProbe();
    const f = harness({
      ftai_browser_agent_screenshot: probe.route("ftai_browser_agent_screenshot", { dataUrl: "data:image/jpeg;base64,AAAA", width: 40, height: 40, scale: 2, kind: "region" }),
    });

    await f.run("browser_screenshot", { region: { x: 0, y: 0, width: 20, height: 20 } });

    expect(probe.seen.ftai_browser_agent_screenshot).toEqual([true]);
    expect(isTabArmedForCapture(f.tabId)).toBe(false);
  });

  // 工具层按常驻层发布的落点判断可不可见（落点 mode 为 visible 才算），不看 tab.active；
  // 没挂常驻层（拿不到落点）时一律按不可见处理。这里没挂常驻层，右栏展开、当前显示的标签上按坐标点击也要进 armed
  it("没挂常驻层时一律按不可见处理：右栏展开、当前显示的标签上按坐标点击，同样先进 armed", async () => {
    const probe = armedProbe();
    seedSession("s1");
    sessionFixture.currentSessionId = "s1";
    stubPreload({ ftai_browser_agent_click: probe.route("ftai_browser_agent_click") });
    connectBrowserFixture();

    browserFixture().runtime.setHost(null,true);
    panel.openBrowser(USER_URL, false);
    const tabId = panel.activeTabId!;
    panel.attachBrowserGuest(tabId, GUEST_ID);

    const response = await sendToolCall({ sessionId: "s1", tool: "browser_click", args: { tabId, x: 10, y: 20 } }).response();

    expect(response.success).toBe(true);
    expect(probe.seen.ftai_browser_agent_click, "命令到达时这个标签处于 armed").toEqual([true]);
  });

  it("按编号的点击不进 armed（行为不变）", async () => {
    const probe = armedProbe();
    const f = harness({ ftai_browser_agent_click: probe.route("ftai_browser_agent_click") });

    await f.run("browser_click", { ref: "e1" });

    expect(probe.seen.ftai_browser_agent_click).toEqual([false]);
  });

  it("坐标动作执行失败也复位 armed", async () => {
    const f = harness({ ftai_browser_agent_click: () => ({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } }) });

    const { payload } = await f.run("browser_click", { x: 9999, y: 1 });

    expect(payload.code).toBe("browser_coordinate_out_of_range");
    expect(isTabArmedForCapture(f.tabId)).toBe(false);
  });
});

// —— 端到端：真实的主进程 IPC 与控制器；Guest 的视口由真实落点函数按 armed 与否算出 ——

function image(width: number, height: number): any {
  return {
    // 截图结果先查空图（真实 NativeImage 有 isEmpty()）；这些图都不是空的
    isEmpty: () => width <= 0 || height <= 0,
    getSize: () => ({ width, height }),
    resize: (options: { width: number }) => image(options.width, Math.round(height * options.width / width)),
    toJPEG: () => Buffer.from("jpeg"),
  };
}

/** 一个不可见标签的 Guest：此刻挪在 armed 落点或 parked 落点（没在侧栏停稳过，都按 1280×720）。DPR 为 1。 */
function hiddenGuest(tabId: () => string) {
  const viewport = () => {
    const placement = browserEntryPlacement({
      visible: false, hostRect: null, viewport: WINDOW,
      armedForCapture: isTabArmedForCapture(tabId()),
    });
    return { width: placement.rect.width, height: placement.rect.height };
  };
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  let attached = false;
  const respond = (method: string, params: Record<string, unknown>) => {
    const v = viewport();
    if (method === "Page.getLayoutMetrics") {
      const box = { pageX: 0, pageY: 0, clientWidth: v.width, clientHeight: v.height };
      const content = { x: 0, y: 0, width: v.width, height: v.height * 3 };
      return { cssLayoutViewport: box, cssVisualViewport: { ...box, offsetX: 0, offsetY: 0, scale: 1, zoom: 1 }, cssContentSize: content, layoutViewport: box, visualViewport: box, contentSize: content };
    }
    if (method === "Runtime.evaluate") {
      const win: Record<string, unknown> = { innerWidth: v.width, innerHeight: v.height, devicePixelRatio: 1, scrollX: 0, scrollY: 0, scrollTo: () => {} };
      win.window = win;
      const value = new Function("window", "with (window) { return eval(arguments[1]); }")(win, String(params.expression ?? ""));
      return { result: { type: typeof value, value } };
    }
    return {};
  };
  const debuggerApi = {
    isAttached: () => attached,
    attach: vi.fn(() => { attached = true; }),
    detach: vi.fn(() => { attached = false; }),
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (!attached) throw new Error("No target available");
      return respond(method, params);
    }),
    on: vi.fn(() => debuggerApi), removeListener: vi.fn(() => debuggerApi), off: vi.fn(() => debuggerApi),
  };
  const guest: any = {
    id: GUEST_ID,
    debugger: debuggerApi,
    hostWebContents: { isDestroyed: () => false, send: vi.fn() },
    on: () => guest, once: () => guest, removeListener: () => guest,
    isDestroyed: () => false, isLoading: () => false,
    getURL: () => USER_URL, getTitle: () => "收件箱",
    reload: vi.fn(), sendInputEvent: vi.fn(),
    capturePage: vi.fn(async (rect?: { width: number; height: number }) => {
      const size = rect ?? viewport();
      return image(Math.round(size.width), Math.round(size.height));
    }),
    navigationHistory: { canGoBack: () => true, canGoForward: () => true, goBack: vi.fn(), goForward: vi.fn() },
  };
  const mouse = (type: string) => calls.filter((call) => call.method === "Input.dispatchMouseEvent" && call.params.type === type).map((call) => call.params);
  return { guest, mouse, viewport };
}

describe("端到端：不可见时先截视口图、再按坐标点击（参照与动作的视口一致）", () => {
  it("不报 screenshot_required，点在截图上那个位置（DPR 1，armed 按 1280×720）", async () => {
    let tabId = "";
    const fake = hiddenGuest(() => tabId);
    fixture.controller = new BrowserAgentController({ resolveManagedGuest: (id: unknown) => (id === GUEST_ID ? fake.guest : null) } as never, { cdpCommandTimeoutMs: 5_000 });
    registerBrowserAgentIpc();
    // 主进程的内置浏览器命令交给真实的 IPC 处理器（含入参校验）与真实的控制器
    const toMain: Record<string, BridgeRoute> = {};
    for (const channel of ["ftai_browser_agent_screenshot", "ftai_browser_agent_click", "ftai_browser_agent_detach"]) {
      toMain[channel] = (params) => fixture.handlers.get(channel)!({}, params);
    }
    const f = harness(toMain);
    tabId = f.tabId;

    const shot = await f.run("browser_screenshot", {});
    expect(shot.response.success, `截图失败：${JSON.stringify(shot.payload)}`).toBe(true);
    // 参照截图是在 armed 落点截的：按 1280×720（窗口 1440×900 放得下）
    expect(resultJson({ contentItems: shot.response.contentItems.slice(1) })).toMatchObject({ kind: "viewport", width: 1280, height: 720 });

    const click = await f.run("browser_click", { x: 100, y: 200 });

    expect(click.payload.code, JSON.stringify(click.payload)).not.toBe("browser_screenshot_required");
    expect(click.response.success).toBe(true);
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 100, y: 200 })]);
    expect(invoked(f.invoke, "ftai_browser_agent_click")).toHaveLength(1);
  });
});
