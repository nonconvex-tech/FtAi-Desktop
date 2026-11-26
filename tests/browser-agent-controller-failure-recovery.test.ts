import { describe, expect, it, vi } from "vitest";
import { browserGuestIpc } from "@shared/ipc/browser-guest";

/**
 * 内置主进程控制器（BrowserAgentController）。
 *
 * - 拖拽中途出错也要松开鼠标。按下之后任何一步出错（命令失败、超时），都要尽力补发一次 mouseReleased；
 *   补发本身失败时不再报错，原错误照常返回。（「轮次被停止」在 Chrome 一侧测，见 browser-external-chrome-turn-stop。）
 * - 内置整页截图「到位」的判据。目标尺寸取「整页尺寸」和「宿主窗口能容纳的尺寸」中较小的那个；
 *   宽度比较时允许视口比目标少一条滚动条的宽度。要锁：页面比窗口大时视口一到达窗口能容纳的尺寸就立刻截、不等满 1 秒，
 *   并带 truncated: true；滚动条常驻（视口宽度比整页少 15 像素）时不等满 1 秒；复原之后等视口缩回原尺寸同样按这个判据。
 *
 * 替身只在边界：Guest 的调试通道与 capturePage（真实 Electron 才有）、宿主窗口（收主进程推给渲染进程的 Guest 事件）。
 * 页面模型按实测：webview 被撑大后视口变成「撑大的尺寸与窗口取小」、滚动位置被重置为 0；`Runtime.evaluate` 在假 window 上真实求值。
 *
 * 宿主窗口能容纳的尺寸，测试环境同时提供两种取法（取哪一种由实现定，两者给出同一个值）：
 * - `BrowserWindow.fromWebContents(guest.hostWebContents)` 拿到的窗口：getContentSize / getContentBounds / getSize / getBounds；
 * - 在宿主页面里求值：`guest.hostWebContents.executeJavaScript(...)`，求值环境里 innerWidth / innerHeight 就是这个尺寸。
 */

vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    fromWebContents: (contents: { __window?: unknown } | null | undefined) => contents?.__window ?? null,
    getAllWindows: () => [],
  },
}));

import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";

const GUEST_ID = 7;
const TAB = "browser:a1b2c3";
const TARGET = { tabId: TAB, webContentsId: GUEST_ID };
const CAPTURE_SURFACE = "agent-capture-surface";

interface PageModel {
  css: { width: number; height: number };
  dpr: number;
  content: { width: number; height: number };
  scroll: { x: number; y: number };
  /** 宿主窗口能容纳的 CSS 尺寸：撑大不超过它。 */
  window: { width: number; height: number };
  surface: { width: number; height: number } | null;
  /** 滚动条宽度：撑大期间视口宽度比撑到的宽度少这么多（滚动条常驻）。 */
  scrollbarWhileExpanded: number;
  /** 复原之后视口宽度比原来少这么多（复原后出现了滚动条）。 */
  scrollbarAfterRestore: number;
  /** capturePage 交回空图（0×0，isEmpty() 为 true）。 */
  captureEmpty: boolean;
}

function image(width: number, height: number): any {
  return {
    getSize: () => ({ width, height }),
    // 0 宽或 0 高的视图交回的是空图，真实 NativeImage 的 isEmpty() 为 true
    isEmpty: () => width <= 0 || height <= 0,
    resize: (options: { width: number }) => image(options.width, width > 0 ? Math.round(height * options.width / width) : 0),
    toJPEG: () => Buffer.from(width > 0 && height > 0 ? "jpeg" : ""),
  };
}

function createGuest(overrides: Partial<PageModel> = {}) {
  const page: PageModel = {
    css: { width: 400, height: 600 }, dpr: 1, content: { width: 400, height: 2400 }, scroll: { x: 0, y: 0 },
    window: { width: 900, height: 760 }, surface: null, scrollbarWhileExpanded: 0, scrollbarAfterRestore: 0, captureEmpty: false, ...overrides,
  };
  let restored = false;
  const times = { expand: 0, capture: 0, restore: 0, scrollRestored: 0 };
  const viewport = () => {
    if (page.surface) {
      return {
        width: Math.min(page.surface.width, page.window.width) - page.scrollbarWhileExpanded,
        height: Math.min(page.surface.height, page.window.height),
      };
    }
    return { width: page.css.width - (restored ? page.scrollbarAfterRestore : 0), height: page.css.height };
  };
  const clampScroll = () => {
    const v = viewport();
    page.scroll = {
      x: Math.max(0, Math.min(page.scroll.x, page.content.width - v.width)),
      y: Math.max(0, Math.min(page.scroll.y, page.content.height - v.height)),
    };
  };
  const fakeWindow = () => {
    const v = viewport();
    const scrollTo = (a: unknown, b?: unknown) => {
      if (a && typeof a === "object") {
        const options = a as { left?: number; top?: number; x?: number; y?: number };
        page.scroll = { x: options.left ?? options.x ?? page.scroll.x, y: options.top ?? options.y ?? page.scroll.y };
      } else page.scroll = { x: Number(a), y: Number(b) };
      clampScroll();
      if (page.surface === null && restored) times.scrollRestored = Date.now();
    };
    const element = { scrollWidth: page.content.width, scrollHeight: page.content.height, clientWidth: v.width, clientHeight: v.height, scrollLeft: page.scroll.x, scrollTop: page.scroll.y };
    const win: Record<string, unknown> = {
      innerWidth: v.width, innerHeight: v.height, devicePixelRatio: page.dpr,
      scrollX: page.scroll.x, scrollY: page.scroll.y, pageXOffset: page.scroll.x, pageYOffset: page.scroll.y,
      scrollTo, scroll: scrollTo,
      visualViewport: { width: v.width, height: v.height, pageLeft: page.scroll.x, pageTop: page.scroll.y, scale: 1 },
      document: { documentElement: element, scrollingElement: element, body: element },
      JSON, Math, Number, String, Object, Array,
    };
    win.window = win;
    return win;
  };

  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const events: Record<string, any>[] = [];
  const state = { attached: false };
  /** 按方法名插一个失败（返回 undefined 表示照常执行）。 */
  const failures: Array<(method: string, params: Record<string, unknown>) => Promise<never> | undefined> = [];

  const respond = (method: string, params: Record<string, unknown>): unknown => {
    switch (method) {
      case "Page.getLayoutMetrics": {
        const v = viewport();
        const visual = { offsetX: 0, offsetY: 0, pageX: page.scroll.x, pageY: page.scroll.y, clientWidth: v.width, clientHeight: v.height, scale: 1, zoom: 1 };
        const layout = { pageX: page.scroll.x, pageY: page.scroll.y, clientWidth: v.width, clientHeight: v.height };
        const content = { x: 0, y: 0, width: page.content.width, height: page.content.height };
        return { cssLayoutViewport: layout, cssVisualViewport: visual, cssContentSize: content, layoutViewport: layout, visualViewport: visual, contentSize: content };
      }
      case "Runtime.evaluate": {
        const value = new Function("window", "with (window) { return eval(arguments[1]); }")(fakeWindow(), String(params.expression ?? ""));
        return { result: { type: typeof value, value } };
      }
      default:
        return {};
    }
  };

  const debuggerApi = {
    isAttached: () => state.attached,
    attach: vi.fn(() => { state.attached = true; }),
    detach: vi.fn(() => { state.attached = false; }),
    sendCommand: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      if (!state.attached) throw new Error("No target available");
      for (const failure of failures) {
        const injected = failure(method, params);
        if (injected) return injected;
      }
      return respond(method, params);
    }),
    on: vi.fn(() => debuggerApi), removeListener: vi.fn(() => debuggerApi), off: vi.fn(() => debuggerApi),
  };

  /** 宿主窗口：两种取法给同一个尺寸（见文件头说明）。 */
  const hostWindow = {
    isDestroyed: () => false,
    getContentSize: () => [page.window.width, page.window.height],
    getContentBounds: () => ({ x: 0, y: 0, width: page.window.width, height: page.window.height }),
    getSize: () => [page.window.width, page.window.height],
    getBounds: () => ({ x: 0, y: 0, width: page.window.width, height: page.window.height }),
  };
  const host = {
    __window: hostWindow,
    isDestroyed: () => false,
    executeJavaScript: vi.fn(async (expression: string) => {
      const win: Record<string, unknown> = { innerWidth: page.window.width, innerHeight: page.window.height, devicePixelRatio: page.dpr, JSON, Math };
      win.window = win;
      return new Function("window", "with (window) { return eval(arguments[1]); }")(win, expression);
    }),
    send: vi.fn((channel: string, payload: Record<string, any>) => {
      if (channel !== browserGuestIpc.guestEvent.channel) return;
      events.push(payload);
      if (payload.type === CAPTURE_SURFACE && payload.guestWebContentsId === GUEST_ID) {
        page.surface = payload.size ?? null;
        if (payload.size) { times.expand = Date.now(); page.scroll = { x: 0, y: 0 }; }
        else { times.restore = Date.now(); restored = true; }
        clampScroll();
      }
    }),
  };

  const guest = {
    id: GUEST_ID,
    debugger: debuggerApi,
    hostWebContents: host,
    on() { return guest; },
    once() { return guest; },
    removeListener() { return guest; },
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => "https://app.example/list",
    getTitle: () => "列表",
    reload: vi.fn(),
    sendInputEvent: vi.fn(),
    capturePage: vi.fn(async (rect?: { width: number; height: number }) => {
      if (!rect) times.capture = Date.now();
      if (page.captureEmpty) return image(0, 0);
      const size = rect ?? viewport();
      return image(Math.round(size.width * page.dpr), Math.round(size.height * page.dpr));
    }),
    navigationHistory: { canGoBack: () => true, canGoForward: () => true, goBack: vi.fn(), goForward: vi.fn() },
  };

  const mouse = (type?: string) => calls
    .filter((call) => call.method === "Input.dispatchMouseEvent" && (type === undefined || call.params.type === type))
    .map((call) => call.params);
  return { guest, page, calls, events, failures, mouse, times };
}

type Fake = ReturnType<typeof createGuest>;

function controllerFor(fake: Fake, cdpCommandTimeoutMs = 5_000) {
  const manager = { resolveManagedGuest: (id: unknown) => (id === GUEST_ID ? fake.guest : null) };
  return new BrowserAgentController(manager as never, { cdpCommandTimeoutMs });
}

const call = (controller: BrowserAgentController, method: string, params: Record<string, unknown>) =>
  (controller as unknown as Record<string, (input: unknown) => Promise<any>>)[method]({ ...TARGET, ...params });

/** 拖拽前先截一张视口图作参照（DPR 1：图片与 CSS 同尺寸）。 */
async function readyForDrag(fake: Fake, timeoutMs?: number) {
  const controller = controllerFor(fake, timeoutMs);
  const shot = await call(controller, "screenshot", {});
  expect(shot.ok, "参照截图应该成功").toBe(true);
  return controller;
}

/** 按住左键分步移动的第 n 步（从 1 数）出这个错。 */
function failNthDragMove(fake: Fake, n: number, fail: () => Promise<never>) {
  let moves = 0;
  fake.failures.push((method, params) => {
    if (method !== "Input.dispatchMouseEvent" || params.type !== "mouseMoved" || params.buttons !== 1) return undefined;
    moves += 1;
    return moves === n ? fail() : undefined;
  });
}

/** 出错之后（按下之后）补发的那一次松开。 */
function releasesAfterPress(fake: Fake) {
  const pressedAt = fake.calls.findIndex((item) => item.method === "Input.dispatchMouseEvent" && item.params.type === "mousePressed");
  return fake.calls.slice(pressedAt + 1).filter((item) => item.method === "Input.dispatchMouseEvent" && item.params.type === "mouseReleased");
}

describe("拖拽中途出错也要松开鼠标——内置", () => {
  it("按下之后第 3 步移动的命令失败：补发一次 mouseReleased（左键），原错误照常返回", async () => {
    const fake = createGuest();
    const controller = await readyForDrag(fake);
    failNthDragMove(fake, 3, async () => { throw new Error("Target crashed"); });

    const result = await call(controller, "drag", { fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result.ok, "原错误照常返回").toBe(false);
    expect(result.error.code).toBe("browser_agent_command_failed");
    const releases = releasesAfterPress(fake);
    expect(releases, "按下之后出错，要补发一次松开").toHaveLength(1);
    expect(releases[0].params).toMatchObject({ type: "mouseReleased", button: "left" });
  });

  it("按下之后某一步超时：同样尽力补发一次 mouseReleased，原错误（超时）照常返回", async () => {
    const fake = createGuest();
    const controller = await readyForDrag(fake, 300);
    failNthDragMove(fake, 2, () => new Promise<never>(() => {}));

    const result = await call(controller, "drag", { fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("browser_agent_command_timeout");
    expect(releasesAfterPress(fake), "超时之后也要尽力补发一次松开（发不出去也算尽力了）").toHaveLength(1);
  });

  it("补发的松开本身也失败：不再另报错，返回的仍是原错误", async () => {
    const fake = createGuest();
    const controller = await readyForDrag(fake);
    failNthDragMove(fake, 3, async () => { throw new Error("Target crashed"); });
    fake.failures.push((method, params) => (method === "Input.dispatchMouseEvent" && params.type === "mouseReleased"
      ? Promise.reject(new Error("release failed"))
      : undefined));

    const result = await call(controller, "drag", { fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result.ok).toBe(false);
    expect(result.error.code).toBe("browser_agent_command_failed");
    expect(String(result.error.message ?? "")).not.toContain("release failed");
    expect(releasesAfterPress(fake)).toHaveLength(1);
  });

  it("对照：按下之前出错（起点越界）一个鼠标事件都不发，也不补发松开", async () => {
    const fake = createGuest();
    const controller = await readyForDrag(fake);
    fake.calls.length = 0;

    const result = await call(controller, "drag", { fromX: 9_999, fromY: 20, toX: 200, toY: 300 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(fake.mouse()).toEqual([]);
  });

  it("对照：正常拖拽只在终点松开一次", async () => {
    const fake = createGuest();
    const controller = await readyForDrag(fake);

    const result = await call(controller, "drag", { fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result.ok).toBe(true);
    expect(fake.mouse("mouseReleased")).toEqual([expect.objectContaining({ x: 200, y: 300 })]);
  });
});

describe("内置整页截图「到位」的判据", () => {
  it("页面比窗口大：视口一到达窗口能容纳的尺寸就立刻截，不等满 1 秒，并带 truncated: true", async () => {
    const fake = createGuest({ css: { width: 300, height: 600 }, content: { width: 1400, height: 10_000 }, scroll: { x: 150, y: 3000 } });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    const waited = fake.times.capture - fake.times.expand;
    expect(waited, `撑大后等了 ${waited}ms 才截；视口撑到窗口能容纳的尺寸就该截了`).toBeLessThan(400);
    expect(shot.data).toMatchObject({ kind: "fullPage", truncated: true, width: 900, height: 760, pageWidth: 1400, pageHeight: 10_000 });
    expect(fake.page.surface, "照样复原").toBeNull();
    expect(fake.page.scroll).toEqual({ x: 150, y: 3000 });
  });

  it("只有高度超出窗口（宽度装得下）：同样一到位就截，不等满 1 秒，带 truncated: true", async () => {
    const fake = createGuest({ css: { width: 300, height: 600 }, content: { width: 800, height: 5_000 } });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    const waited = fake.times.capture - fake.times.expand;
    expect(waited, `撑大后等了 ${waited}ms 才截`).toBeLessThan(400);
    expect(shot.data).toMatchObject({ kind: "fullPage", truncated: true, width: 800, height: 760 });
  });

  it("滚动条常驻：撑大后视口宽度比整页少 15 像素——算到位，不等满 1 秒", async () => {
    const fake = createGuest({ css: { width: 300, height: 600 }, content: { width: 800, height: 700 }, scrollbarWhileExpanded: 15 });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    const waited = fake.times.capture - fake.times.expand;
    expect(waited, `撑大后等了 ${waited}ms 才截；少一条滚动条的宽度也算到位`).toBeLessThan(400);
  });

  it("复原之后视口比原来少一条滚动条（15 像素）：同样算缩回原尺寸，不等满 1 秒就恢复滚动位置", async () => {
    const fake = createGuest({ css: { width: 400, height: 600 }, content: { width: 800, height: 600 }, scroll: { x: 120, y: 0 }, scrollbarAfterRestore: 15 });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    expect(fake.times.scrollRestored, "截完要恢复滚动位置").toBeGreaterThan(0);
    const waited = fake.times.scrollRestored - fake.times.restore;
    expect(waited, `复原后等了 ${waited}ms 才恢复滚动位置`).toBeLessThan(400);
    expect(fake.page.scroll.x).toBe(120);
  });

  it("对照：整页装得进窗口时，撑到整页尺寸就截，不带 truncated（回归）", async () => {
    const fake = createGuest({ css: { width: 300, height: 600 }, content: { width: 800, height: 700 } });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    expect(shot.data).toMatchObject({ kind: "fullPage", width: 800, height: 700, pageWidth: 800, pageHeight: 700 });
    expect(shot.data.truncated).not.toBe(true);
    expect(fake.times.capture - fake.times.expand).toBeLessThan(400);
  });
});

// —— 空图兜底 ——

describe("capturePage 交回空图时按失败交回，不交回 status: ok", () => {
  it("视口截图：空图（isEmpty / 宽高为 0）按命令失败交回（browser_agent_command_failed，带原因说明），不更新坐标参照", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    fake.page.captureEmpty = true;

    const shot = await call(controller, "screenshot", {});

    expect(shot.ok, JSON.stringify(shot)).toBe(false);
    expect(shot.error.code).toBe("browser_agent_command_failed");
    expect(typeof shot.error.message, "要带原因说明").toBe("string");
    expect(String(shot.error.message).trim().length).toBeGreaterThan(0);
    // 没有成功的视口截图：坐标动作仍要求先截图
    expect(await call(controller, "click", { x: 10, y: 10 })).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
  });

  it("区域截图：空图同样按命令失败交回", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    expect((await call(controller, "screenshot", {})).ok, "前提：先有一张视口截图作参照").toBe(true);
    fake.page.captureEmpty = true;

    const shot = await call(controller, "screenshot", { region: { x: 0, y: 0, width: 50, height: 50 } });

    expect(shot.ok, JSON.stringify(shot)).toBe(false);
    expect(shot.error.code).toBe("browser_agent_command_failed");
  });

  it("整页截图：空图同样按命令失败交回，照样复原 webview 尺寸与滚动位置", async () => {
    const fake = createGuest({ css: { width: 300, height: 600 }, content: { width: 800, height: 700 }, scroll: { x: 120, y: 0 } });
    fake.page.captureEmpty = true;

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok, JSON.stringify(shot)).toBe(false);
    expect(shot.error.code).toBe("browser_agent_command_failed");
    expect(fake.page.surface, "出错也要复原").toBeNull();
    expect(fake.page.scroll).toEqual({ x: 120, y: 0 });
  });
});
