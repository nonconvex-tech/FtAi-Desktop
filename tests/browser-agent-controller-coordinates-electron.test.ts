import { describe, expect, it, vi } from "vitest";

// 整页截图的目标尺寸要取「整页」与「宿主窗口能容纳的尺寸」的较小者，主进程得拿到窗口尺寸。
// 取法由实现定，测试环境同时给两种（与 browser-agent-controller-failure-recovery 一致）：BrowserWindow.fromWebContents(宿主) 拿到的窗口，
// 以及在宿主页面里求值（hostWebContents.executeJavaScript）。两者都等于 PageModel.window。
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    fromWebContents: (contents: { __window?: unknown } | null | undefined) => contents?.__window ?? null,
    getAllWindows: () => [],
  },
}));

import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";
import { parseBrowserGuestEvent } from "@shared/browser/browser-guest-events";
import { browserGuestIpc } from "@shared/ipc/browser-guest";

/**
 * 内置一侧：主进程控制器发出的调试命令。
 *
 * - 坐标动作：点击（含右键、双击）、悬停、拖拽的鼠标事件序列与 CSS 坐标；横向滚动、指定落点滚动；不带编号的逐字输入；
 * - 参照：按标签记最近一次视口截图；整页 / 区域截图不改参照；截图失败不更新；标签关闭删掉；视口变了报 screenshot_required；越界报 coordinate_out_of_range；
 * - 整页：「撑大 → 截 → 恢复尺寸与滚动位置」，出错也恢复，超出窗口截断；
 * - 区域：按设备像素裁（capturePage(rect)，rect 是 CSS 像素）。
 *
 * 替身只在边界：Guest 的调试通道与 capturePage（真实 Electron 才有）、宿主窗口（收主进程推给渲染进程的 Guest 事件）。
 * 页面模型按实测建：webview 被撑大后视口变成「撑大的尺寸与窗口取小」、滚动位置被重置为 0；
 * `Runtime.evaluate` 在一个假 window 上真实求值（innerWidth、devicePixelRatio、scrollTo……），不按表达式字面量写死。
 *
 * 整页「撑大」的接缝：主进程经宿主推 Guest 事件
 * `{ type: "agent-capture-surface", guestWebContentsId, size: { width, height } | null }`——size 是要撑到的整页 CSS 尺寸，
 * 渲染进程把 webview 撑到它与窗口取小、容器透明；截完推 size: null 复原。恢复滚动位置用 `Runtime.evaluate` 的 scrollTo。
 */

const GUEST_ID = 7;
const TAB = "browser:a1b2c3";
const TARGET = { tabId: TAB, webContentsId: GUEST_ID };
const CAPTURE_SURFACE = "agent-capture-surface";

interface PageModel {
  /** 用户在右栏里看到的 CSS 视口。 */
  css: { width: number; height: number };
  dpr: number;
  content: { width: number; height: number };
  scroll: { x: number; y: number };
  /** 宿主窗口能容纳的 CSS 尺寸：撑大不超过它。 */
  window: { width: number; height: number };
  /** 渲染进程收到的撑大请求；null 表示没在撑大。 */
  surface: { width: number; height: number } | null;
  captureFails: boolean;
  /** 渲染进程收到撑大事件后过多久 webview 才真的变大（0 表示立刻）。 */
  surfaceDelayMs: number;
}

function image(width: number, height: number): any {
  return {
    // 截图结果先查空图（真实 NativeImage 有 isEmpty()）；这些图都不是空的
    isEmpty: () => width <= 0 || height <= 0,
    getSize: () => ({ width, height }),
    resize: (options: { width: number }) => image(options.width, Math.round(height * options.width / width)),
    toJPEG: () => Buffer.from("jpeg"),
  };
}

function createGuest(overrides: Partial<PageModel> = {}, id = GUEST_ID) {
  const page: PageModel = {
    css: { width: 400, height: 600 }, dpr: 2, content: { width: 400, height: 2400 }, scroll: { x: 0, y: 0 },
    window: { width: 900, height: 760 }, surface: null, captureFails: false, surfaceDelayMs: 0, ...overrides,
  };
  /** 撑大事件与 capturePage 的时刻，用来看「等了多久才截」。 */
  const times = { expand: 0, applied: 0, capture: 0 };
  const viewport = () => (page.surface
    ? { width: Math.min(page.surface.width, page.window.width), height: Math.min(page.surface.height, page.window.height) }
    : { ...page.css });
  const clampScroll = () => {
    const v = viewport();
    page.scroll = {
      x: Math.max(0, Math.min(page.scroll.x, page.content.width - v.width)),
      y: Math.max(0, Math.min(page.scroll.y, page.content.height - v.height)),
    };
  };
  /** 假 window：Runtime.evaluate 在它上面真实求值。 */
  const fakeWindow = () => {
    const v = viewport();
    const scrollTo = (a: unknown, b?: unknown) => {
      if (a && typeof a === "object") {
        const options = a as { left?: number; top?: number; x?: number; y?: number };
        page.scroll = { x: options.left ?? options.x ?? page.scroll.x, y: options.top ?? options.y ?? page.scroll.y };
      } else page.scroll = { x: Number(a), y: Number(b) };
      clampScroll();
    };
    const element = { scrollWidth: page.content.width, scrollHeight: page.content.height, clientWidth: v.width, clientHeight: v.height, scrollLeft: page.scroll.x, scrollTop: page.scroll.y };
    const win: Record<string, unknown> = {
      innerWidth: v.width, innerHeight: v.height, devicePixelRatio: page.dpr,
      scrollX: page.scroll.x, scrollY: page.scroll.y, pageXOffset: page.scroll.x, pageYOffset: page.scroll.y,
      scrollTo, scroll: scrollTo,
      scrollBy: (dx: unknown, dy: unknown) => scrollTo(page.scroll.x + Number(dx), page.scroll.y + Number(dy)),
      visualViewport: { width: v.width, height: v.height, pageLeft: page.scroll.x, pageTop: page.scroll.y, scale: 1 },
      document: { documentElement: element, scrollingElement: element, body: element },
      JSON, Math, Number, String, Object, Array,
    };
    win.window = win;
    return win;
  };

  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const events: Record<string, any>[] = [];
  const order: string[] = [];
  const state = { attached: false };
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();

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
        const expression = String(params.expression ?? "");
        // eslint-disable-next-line no-new-func
        const value = new Function("window", "with (window) { return eval(arguments[1]); }")(fakeWindow(), expression);
        return { result: { type: typeof value, value } };
      }
      case "Accessibility.getFullAXTree":
        return { nodes: [{ nodeId: "2", backendDOMNodeId: 8, role: { value: "textbox" }, name: { value: "邮箱" } }] };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", url: "https://app.example/list" }, childFrames: [] } };
      case "DOM.getBoxModel":
        return { model: { content: [0, 0, 100, 0, 100, 40, 0, 40] } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: 8 };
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
      order.push(method);
      if (!state.attached) throw new Error("No target available");
      return respond(method, params);
    }),
    on: vi.fn(() => debuggerApi),
    removeListener: vi.fn(() => debuggerApi),
    off: vi.fn(() => debuggerApi),
  };

  const guest = {
    id,
    debugger: debuggerApi,
    hostWebContents: {
      isDestroyed: () => false,
      // 宿主窗口能容纳的尺寸（两种取法给同一个值，见文件开头的 electron 替身）
      __window: {
        isDestroyed: () => false,
        getContentSize: () => [page.window.width, page.window.height],
        getContentBounds: () => ({ x: 0, y: 0, width: page.window.width, height: page.window.height }),
        getSize: () => [page.window.width, page.window.height],
        getBounds: () => ({ x: 0, y: 0, width: page.window.width, height: page.window.height }),
      },
      executeJavaScript: vi.fn(async (expression: string) => {
        const host: Record<string, unknown> = { innerWidth: page.window.width, innerHeight: page.window.height, devicePixelRatio: page.dpr, JSON, Math };
        host.window = host;
        return new Function("window", "with (window) { return eval(arguments[1]); }")(host, expression);
      }),
      send: vi.fn((channel: string, payload: Record<string, any>) => {
        if (channel !== browserGuestIpc.guestEvent.channel) return;
        events.push(payload);
        order.push(`event:${payload.type}${payload.type === CAPTURE_SURFACE ? (payload.size ? ":expand" : ":restore") : ""}`);
        // 渲染进程按事件撑大 / 复原 webview；撑大后页面无处可滚，滚动位置被重置为 0
        if (payload.type === CAPTURE_SURFACE && payload.guestWebContentsId === id) {
          const apply = () => {
            page.surface = payload.size ?? null;
            if (payload.size) {
              page.scroll = { x: 0, y: 0 };
              times.applied = Date.now();
            }
            clampScroll();
          };
          if (payload.size) times.expand = Date.now();
          // 真实的 webview 撑大要过几帧才到位；复原立刻生效
          if (payload.size && page.surfaceDelayMs > 0) setTimeout(apply, page.surfaceDelayMs);
          else apply();
        }
      }),
    },
    on(name: string, listener: (...args: unknown[]) => void) { listeners.set(name, [...(listeners.get(name) ?? []), listener]); return guest; },
    once(name: string, listener: (...args: unknown[]) => void) { return guest.on(name, listener); },
    removeListener() { return guest; },
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => "https://app.example/list",
    getTitle: () => "列表",
    reload: vi.fn(),
    sendInputEvent: vi.fn(),
    capturePage: vi.fn(async (rect?: { x: number; y: number; width: number; height: number }) => {
      order.push(rect ? "capturePage:rect" : "capturePage");
      if (!rect) times.capture = Date.now();
      if (page.captureFails) throw new Error("UnknownVizError");
      const size = rect ? { width: rect.width, height: rect.height } : viewport();
      return image(Math.round(size.width * page.dpr), Math.round(size.height * page.dpr));
    }),
    navigationHistory: { canGoBack: () => true, canGoForward: () => true, goBack: vi.fn(), goForward: vi.fn() },
  };

  const mouse = (type?: string) => calls
    .filter((call) => call.method === "Input.dispatchMouseEvent" && (type === undefined || call.params.type === type))
    .map((call) => call.params);
  const keys = () => calls.filter((call) => call.method === "Input.dispatchKeyEvent").map((call) => call.params);
  const pointers = () => events.filter((event) => event.type === "agent-pointer");
  const surfaces = () => events.filter((event) => event.type === CAPTURE_SURFACE);
  const destroy = () => { for (const listener of listeners.get("destroyed") ?? []) listener(); };
  return { guest, page, calls, events, order, mouse, keys, pointers, surfaces, destroy, times };
}

type Fake = ReturnType<typeof createGuest>;

function controllerFor(...fakes: Fake[]) {
  const manager = { resolveManagedGuest: (id: unknown) => fakes.find((fake) => fake.guest.id === id)?.guest ?? null };
  return new BrowserAgentController(manager as never, { cdpCommandTimeoutMs: 5_000 });
}

/** 先截一张视口图作参照（Retina：图片 800×1200，CSS 400×600）。 */
async function referenceShot(controller: BrowserAgentController, target = TARGET) {
  const shot = await (controller.screenshot as (params: unknown) => Promise<any>)({ ...target });
  expect(shot.ok, "视口截图应该成功").toBe(true);
  return shot;
}

const call = (controller: BrowserAgentController, method: string, params: Record<string, unknown>) =>
  (controller as unknown as Record<string, (input: unknown) => Promise<any>>)[method]({ ...TARGET, ...params });

describe("视口截图：结果带 kind，并作为这个标签的坐标参照", () => {
  it("视口截图：kind 为 viewport，width/height 是图片像素，scale 是图片像素 / CSS 像素（Retina 保留 2 倍）", async () => {
    const fake = createGuest();
    const shot = await referenceShot(controllerFor(fake));
    expect(shot.data).toMatchObject({ kind: "viewport", width: 800, height: 1200, scale: 2 });
    expect(shot.data.dataUrl).toMatch(/^data:image\/jpeg;base64,/);
    expect(fake.surfaces(), "视口截图不撑大 webview").toEqual([]);
  });
});

describe("坐标点击、悬停", () => {
  it("左键单击：按参照截图换算成 CSS 坐标，按下、松开都落在换算后的点；不做遮挡检查、不滚动、不查元素", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    const result = await call(controller, "click", { x: 300, y: 501 });

    expect(result).toEqual({ ok: true, data: null });
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 150, y: 250.5, button: "left", clickCount: 1 })]);
    expect(fake.mouse("mouseReleased")).toEqual([expect.objectContaining({ x: 150, y: 250.5, button: "left", clickCount: 1 })]);
    const methods = fake.calls.map((item) => item.method);
    for (const method of ["DOM.scrollIntoViewIfNeeded", "DOM.getBoxModel", "DOM.getNodeForLocation", "Accessibility.getFullAXTree"]) {
      expect(methods, `坐标点击不该发 ${method}`).not.toContain(method);
    }
  });

  it("右键双击：button 为 right，第二下 clickCount 为 2", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    await call(controller, "click", { x: 100, y: 100, button: "right", clickCount: 2 });

    expect(fake.mouse("mousePressed")).toEqual([
      expect.objectContaining({ x: 50, y: 50, button: "right", clickCount: 1 }),
      expect.objectContaining({ x: 50, y: 50, button: "right", clickCount: 2 }),
    ]);
  });

  it("坐标点击同样显示光标：发给宿主的 agent-pointer 是 CSS 坐标", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    await call(controller, "click", { x: 300, y: 501 });

    expect(fake.pointers()).toEqual(expect.arrayContaining([expect.objectContaining({ x: 150, y: 250.5, phase: "click", guestWebContentsId: GUEST_ID })]));
  });

  it("坐标悬停：只在换算后的点上移动鼠标，不按下", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    const result = await call(controller, "hover", { x: 400, y: 600 });

    expect(result.ok).toBe(true);
    expect(fake.mouse("mouseMoved").at(-1)).toMatchObject({ x: 200, y: 300 });
    expect(fake.mouse("mousePressed")).toEqual([]);
  });
});

describe("拖拽：移到起点 → 按下 → 分步移动 → 松开", () => {
  it("起点按下、终点松开，中间至少两步按住左键的移动，最后一步落在终点；坐标都是 CSS 像素", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    const result = await call(controller, "drag", { fromX: 100, fromY: 100, toX: 300, toY: 500 });

    expect(result).toEqual({ ok: true, data: null });
    const sequence = fake.mouse();
    const pressedAt = sequence.findIndex((event) => event.type === "mousePressed");
    const releasedAt = sequence.findIndex((event) => event.type === "mouseReleased");
    expect(pressedAt, "要有一次按下").toBeGreaterThanOrEqual(0);
    expect(releasedAt, "松开在按下之后").toBeGreaterThan(pressedAt);
    expect(sequence[pressedAt]).toMatchObject({ x: 50, y: 50, button: "left" });
    expect(sequence[releasedAt]).toMatchObject({ x: 150, y: 250, button: "left" });
    const moves = sequence.slice(pressedAt + 1, releasedAt);
    expect(moves.length, "分步移动").toBeGreaterThanOrEqual(2);
    for (const move of moves) {
      expect(move.type).toBe("mouseMoved");
      expect(move.buttons, "移动期间按住左键").toBe(1);
    }
    expect(moves.at(-1)).toMatchObject({ x: 150, y: 250 });
    expect(sequence.filter((event) => event.type === "mousePressed")).toHaveLength(1);
    expect(sequence.filter((event) => event.type === "mouseReleased")).toHaveLength(1);
  });

  it("拖动途中光标跟随：起点、终点都发了 agent-pointer", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    await call(controller, "drag", { fromX: 100, fromY: 100, toX: 300, toY: 500 });

    const points = fake.pointers().map((event) => [event.x, event.y]);
    expect(points).toContainEqual([50, 50]);
    expect(points).toContainEqual([150, 250]);
  });

  it("起点、终点分别校验：终点越界报 coordinate_out_of_range，一个鼠标事件都不发", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    const result = await call(controller, "drag", { fromX: 10, fromY: 10, toX: 800, toY: 10 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(fake.mouse()).toEqual([]);
  });

  it("终点为负数：报 coordinate_out_of_range，不发鼠标事件", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    const result = await call(controller, "drag", { fromX: 10, fromY: 10, toX: 20, toY: -1 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(fake.mouse()).toEqual([]);
  });

  it("起点越界同样报 coordinate_out_of_range", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    const result = await call(controller, "drag", { fromX: -1, fromY: 10, toX: 20, toY: 20 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
  });
});

describe("滚动：横向、指定落点", () => {
  it("只给 deltaX：在视口中心发滚轮，deltaY 为 0；不需要截图参照", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);

    const result = await call(controller, "scroll", { deltaX: 240 });

    expect(result.ok).toBe(true);
    expect(fake.mouse("mouseWheel")).toEqual([expect.objectContaining({ x: 200, y: 300, deltaX: 240, deltaY: 0 })]);
  });

  it("给了落点 x、y：滚轮落在换算后的 CSS 点上", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    const result = await call(controller, "scroll", { deltaY: 500, x: 600, y: 200 });

    expect(result.ok).toBe(true);
    expect(fake.mouse("mouseWheel")).toEqual([expect.objectContaining({ x: 300, y: 100, deltaX: 0, deltaY: 500 })]);
  });

  it("给了落点但这个标签没截过图：报 screenshot_required，不发滚轮", async () => {
    const fake = createGuest();
    const result = await call(controllerFor(fake), "scroll", { deltaY: 500, x: 10, y: 10 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
    expect(fake.mouse("mouseWheel")).toEqual([]);
  });
});

describe("不带编号的逐字输入：输入到当前焦点", () => {
  it("不点击、不查元素，逐个字符派发按键", async () => {
    const fake = createGuest();
    const result = await call(controllerFor(fake), "type", { text: "ab" });

    expect(result.ok).toBe(true);
    expect(fake.mouse("mousePressed")).toEqual([]);
    expect(fake.calls.map((item) => item.method)).not.toContain("DOM.getBoxModel");
    const typed = fake.keys().filter((event) => event.type === "keyDown").map((event) => event.text);
    expect(typed).toEqual(["a", "b"]);
  });
});

describe("坐标参照的规则", () => {
  it("这个标签还没有视口截图：坐标点击报 screenshot_required", async () => {
    const fake = createGuest();
    const result = await call(controllerFor(fake), "click", { x: 10, y: 10 });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
    expect(fake.mouse()).toEqual([]);
  });

  it("截图之后视口尺寸变了（用户拖窄右栏）：报 screenshot_required；重截后照常点中", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.page.css = { width: 320, height: 600 };

    expect(await call(controller, "click", { x: 100, y: 100 })).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
    expect(fake.mouse()).toEqual([]);

    await referenceShot(controller);
    expect((await call(controller, "click", { x: 100, y: 100 })).ok).toBe(true);
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 50, y: 50 })]);
  });

  it("坐标超出参照截图：报 coordinate_out_of_range", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);

    expect(await call(controller, "click", { x: 800, y: 10 })).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(await call(controller, "hover", { x: 10, y: 1200 })).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
  });

  it("坐标为负数：点击、悬停、带落点的滚动都报 coordinate_out_of_range，不发鼠标事件", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.calls.length = 0;

    expect(await call(controller, "click", { x: -1, y: 10 })).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(await call(controller, "hover", { x: 10, y: -0.5 })).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(await call(controller, "scroll", { deltaY: 100, x: -3, y: 5 })).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(fake.mouse()).toEqual([]);
  });

  it("页面滚动后参照不失效：滚动后仍按原参照换算", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.page.scroll = { x: 0, y: 900 };

    expect((await call(controller, "click", { x: 100, y: 100 })).ok).toBe(true);
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 50, y: 50 })]);
  });

  it("整页截图不改参照：只截过整页时坐标动作仍报 screenshot_required", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 } });
    const controller = controllerFor(fake);
    expect((await call(controller, "screenshot", { fullPage: true })).ok).toBe(true);

    expect(await call(controller, "click", { x: 10, y: 10 })).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
  });

  it("视口截图之后再截整页、截区域：坐标仍按那张视口图换算", async () => {
    const fake = createGuest({ dpr: 2, css: { width: 400, height: 600 }, content: { width: 400, height: 700 } });
    const controller = controllerFor(fake);
    await referenceShot(controller);
    expect((await call(controller, "screenshot", { fullPage: true })).ok).toBe(true);
    expect((await call(controller, "screenshot", { region: { x: 0, y: 0, width: 200, height: 200 } })).ok).toBe(true);

    await call(controller, "click", { x: 300, y: 501 });
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 150, y: 250.5 })]);
  });

  it("截图失败不更新参照：之后的坐标仍按上一次成功的视口图换算", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    fake.page.captureFails = true;
    expect((await call(controller, "screenshot", {})).ok).toBe(false);
    fake.page.captureFails = false;

    await call(controller, "click", { x: 700, y: 100 });
    expect(fake.mouse("mousePressed")).toEqual([expect.objectContaining({ x: 350, y: 50 })]);
  });

  it("参照按标签记：在标签甲截的图不能给标签乙用", async () => {
    const first = createGuest({}, 7);
    const second = createGuest({}, 8);
    const controller = controllerFor(first, second);
    await referenceShot(controller, { tabId: "browser:first", webContentsId: 7 });

    const result = await (controller as any).click({ tabId: "browser:second", webContentsId: 8, x: 10, y: 10 });
    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
  });

  it("标签关闭（Guest 销毁）后参照删掉：同一个编号重建出的页要重新截图", async () => {
    const fake = createGuest();
    const rebuilt = createGuest({}, 9);
    const controller = controllerFor(fake, rebuilt);
    await referenceShot(controller);
    fake.destroy();

    const result = await (controller as any).click({ tabId: TAB, webContentsId: 9, x: 10, y: 10 });
    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
  });
});

describe("整页截图：临时撑大 webview", () => {
  it("撑大 → 截 → 复原：先请求撑到整页 CSS 尺寸，截完推 size: null 复原，滚动位置恢复到截图前", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 }, scroll: { x: 150, y: 0 } });
    const controller = controllerFor(fake);

    const shot = await call(controller, "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    expect(fake.surfaces().map((event) => event.size)).toEqual([{ width: 800, height: 600 }, null]);
    const expandAt = fake.order.indexOf(`event:${CAPTURE_SURFACE}:expand`);
    const captureAt = fake.order.indexOf("capturePage");
    const restoreAt = fake.order.indexOf(`event:${CAPTURE_SURFACE}:restore`);
    expect(expandAt).toBeGreaterThanOrEqual(0);
    expect(captureAt, "撑大之后才截").toBeGreaterThan(expandAt);
    expect(restoreAt, "截完才复原").toBeGreaterThan(captureAt);
    expect(fake.page.surface).toBeNull();
    expect(fake.page.scroll).toEqual({ x: 150, y: 0 });
    expect(shot.data).toMatchObject({ kind: "fullPage", width: 800, height: 600, scale: 1, pageWidth: 800, pageHeight: 600 });
    expect(shot.data.truncated).not.toBe(true);
  });

  it("推给宿主的撑大事件能被渲染进程的 Guest 事件解析认出（两侧契约）", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 } });
    await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(fake.surfaces().length).toBe(2);
    for (const event of fake.surfaces()) {
      expect(parseBrowserGuestEvent(event), `渲染进程认不出 ${JSON.stringify(event)}`).toEqual(event);
    }
  });

  it("超出窗口：只截窗口能容纳的部分，结果写明 truncated 与整页尺寸，滚动位置照样恢复", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 1400, height: 10_000 }, scroll: { x: 150, y: 3000 } });
    const controller = controllerFor(fake);

    const shot = await call(controller, "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    expect(shot.data).toMatchObject({ kind: "fullPage", truncated: true, pageWidth: 1400, pageHeight: 10_000, width: 900, height: 760, scale: 1 });
    expect(fake.page.surface).toBeNull();
    expect(fake.page.scroll).toEqual({ x: 150, y: 3000 });
  });

  it("按最长边 1568 缩小，结果写明缩放比例（图片像素 / CSS 像素）", async () => {
    const fake = createGuest({ dpr: 2, css: { width: 300, height: 600 }, content: { width: 880, height: 750 } });
    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    expect(Math.max(shot.data.width, shot.data.height)).toBeLessThanOrEqual(1568);
    expect(shot.data.width).toBe(1568);
    expect(shot.data.scale).toBeCloseTo(1568 / 880, 2);
    expect(shot.data).toMatchObject({ kind: "fullPage", pageWidth: 880, pageHeight: 750 });
  });

  it("截图过程中出错：照样复原 webview 尺寸与滚动位置，结果是失败", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 }, scroll: { x: 120, y: 0 } });
    fake.page.captureFails = true;

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(false);
    expect(fake.surfaces().at(-1)?.size, "出错后也要推 size: null 复原").toBeNull();
    expect(fake.page.surface).toBeNull();
    expect(fake.page.scroll).toEqual({ x: 120, y: 0 });
  });
});

describe("区域截图：按设备像素裁", () => {
  it("区域按参照截图换算成 CSS 矩形交给 capturePage(rect)，图片是设备像素，结果写明 scale；不撑大 webview", async () => {
    const fake = createGuest({ dpr: 2 });
    const controller = controllerFor(fake);
    await referenceShot(controller);
    const rectCalls = () => fake.guest.capturePage.mock.calls.filter((args) => args.length > 0 && args[0]);

    const shot = await call(controller, "screenshot", { region: { x: 100, y: 200, width: 300, height: 100 } });

    expect(shot.ok).toBe(true);
    expect(rectCalls().map(([rect]) => rect)).toEqual([{ x: 50, y: 100, width: 150, height: 50 }]);
    expect(shot.data).toMatchObject({ kind: "region", width: 300, height: 100, scale: 2 });
    expect(fake.surfaces()).toEqual([]);
  });

  it("没有视口截图参照：区域截图报 screenshot_required", async () => {
    const fake = createGuest();
    const shot = await call(controllerFor(fake), "screenshot", { region: { x: 0, y: 0, width: 10, height: 10 } });
    expect(shot).toMatchObject({ ok: false, error: { code: "browser_agent_screenshot_required" } });
  });

  it("区域落在参照截图之外：报 coordinate_out_of_range", async () => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    const shot = await call(controller, "screenshot", { region: { x: 900, y: 0, width: 10, height: 10 } });
    expect(shot).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
  });

  // 区域部分超出、区域起点为负都由控制器报越界，不截图
  it.each([
    ["只有一部分超出（x + width 超出）", { x: 700, y: 0, width: 200, height: 10 }],
    ["只有一部分超出（y + height 超出）", { x: 0, y: 1100, width: 10, height: 200 }],
    ["起点为负数", { x: -5, y: 0, width: 10, height: 10 }],
  ])("区域%s：报 coordinate_out_of_range，不调 capturePage(rect)", async (_label, region) => {
    const fake = createGuest();
    const controller = controllerFor(fake);
    await referenceShot(controller);
    const rectCalls = () => fake.guest.capturePage.mock.calls.filter((args) => args.length > 0 && args[0]);
    const shot = await call(controller, "screenshot", { region });
    expect(shot).toMatchObject({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } });
    expect(rectCalls()).toEqual([]);
  });
});

describe("整页截图：撑大后等视口到位（参考 Codex 的做法：轮询视口直到到位或超时）", () => {
  // 「到位」的目标是整页与窗口可容纳尺寸的较小者，视口一到窗口能容纳的尺寸就截，不等满 1 秒；
  // 等多久在 browser-agent-controller-failure-recovery 里锁，这里只锁截断与复原
  it("视口被窗口限制、到不了整页尺寸：照常截出来，按实际撑到的尺寸带 truncated: true，并恢复尺寸与滚动位置", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 1400, height: 10_000 }, scroll: { x: 150, y: 3000 } });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    const waited = fake.times.capture - fake.times.expand;
    expect(waited, `撑大后等了 ${waited}ms 才截`).toBeLessThan(2_000);
    expect(shot.data).toMatchObject({ kind: "fullPage", truncated: true, width: 900, height: 760, pageWidth: 1400, pageHeight: 10_000 });
    expect(fake.page.surface).toBeNull();
    expect(fake.page.scroll).toEqual({ x: 150, y: 3000 });
  });

  it("视口中途到位（撑大事件后 150ms 才变大）：一到位就截，不等满 1 秒；截到的是到位后的整页，不带 truncated", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 }, scroll: { x: 120, y: 0 }, surfaceDelayMs: 150 });

    const shot = await call(controllerFor(fake), "screenshot", { fullPage: true });

    expect(shot.ok).toBe(true);
    const waited = fake.times.capture - fake.times.expand;
    // 比先后，不比 150ms：事件循环被占住时定时器按旧的循环时间算，墙钟上可能早到
    expect(fake.times.capture, "应等到视口到位才截").toBeGreaterThanOrEqual(fake.times.applied);
    expect(waited, `撑大后等了 ${waited}ms，不该等满 1 秒`).toBeLessThan(700);
    expect(shot.data).toMatchObject({ kind: "fullPage", width: 800, height: 600, pageWidth: 800, pageHeight: 600 });
    expect(shot.data.truncated).not.toBe(true);
    expect(fake.page.surface).toBeNull();
    expect(fake.page.scroll).toEqual({ x: 120, y: 0 });
  });

  it("等待期间每隔十几毫秒查一次视口（不是只查一次就截）", async () => {
    const fake = createGuest({ dpr: 1, css: { width: 300, height: 600 }, content: { width: 800, height: 600 }, surfaceDelayMs: 150 });

    await call(controllerFor(fake), "screenshot", { fullPage: true });

    const expandAt = fake.order.indexOf(`event:${CAPTURE_SURFACE}:expand`);
    const captureAt = fake.order.indexOf("capturePage");
    // 用 Page.getLayoutMetrics 查，或在页面里求值（innerWidth 等）查视口，都算
    const polls = fake.order.slice(expandAt, captureAt).filter((method) => method === "Page.getLayoutMetrics" || method === "Runtime.evaluate").length;
    // 150ms 里每 16ms 查一次约 9 次；只要求明显多于一次，具体次数由实现定
    expect(polls, `撑大到截图之间查了 ${polls} 次视口`).toBeGreaterThanOrEqual(4);
  });
});
