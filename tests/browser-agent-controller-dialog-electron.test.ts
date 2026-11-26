import { describe, expect, it, vi } from "vitest";
import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";
import { BROWSER_READ_SCRIPT } from "@shared/browser/agent/browser-read-script";

/**
 * 内置浏览器控制器（主进程）：
 * - 挂调试器时开启弹窗事件；alert / confirm / prompt 挂着时其他动作报 dialog_pending；
 *   动作中弹出时结果带弹窗；「离开此网站？」不报给 agent；用户自己关掉弹窗后不再挡；弹窗事件缺字段（坏数据）。
 * - 内置弹窗只知道、不代点——控制器上没有 dialog 方法；一轮结束（detach）不替用户关弹窗，
 *   不发 Page.handleJavaScriptDialog，直接断开并清掉弹窗状态（原生框由用户在 FtAi 窗口里点掉）。
 * - 每次挂调试器发一次焦点模拟，在第一条输入命令之前；发送失败不影响后续。
 * - 后退 / 前进没有历史时报 browser_agent_no_history。
 *
 * 替身按 Electron 的调试接口建模：事件经 `debugger.on("message", (event, method, params) => …)` 到达；
 * 网页弹窗挂着时页面被阻塞，发往页面的命令一直挂着，直到弹窗被处理（真实 Chromium 的行为）。
 */

const GUEST_ID = 7;
const TARGET = { tabId: "browser:a1b2c3", webContentsId: GUEST_ID };
const BUTTON = 8;
const STILL_WAITING = "仍在等待";
/** 页面被弹窗阻塞时，不受影响、由浏览器进程直接处理的命令。 */
const NOT_BLOCKED = new Set(["Page.handleJavaScriptDialog", "Page.enable", "Emulation.setFocusEmulationEnabled", "Page.navigate"]);

type Responder = (method: string, params: Record<string, unknown>) => unknown;
/** 替身专用：命令被页面阻塞（比如抬起鼠标的那一刻弹出了弹窗），等弹窗处理完才返回。 */
const PARK = Symbol("park");

function createGuest(id = GUEST_ID, overrides: Record<string, Responder> = {}) {
  const messageListeners: ((event: unknown, method: string, params?: unknown) => void)[] = [];
  const order: string[] = [];
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const parked: { method: string; resolve: (value: unknown) => void; reject: (error: Error) => void; params: Record<string, unknown> }[] = [];
  const state = { attached: false, attachCount: 0, detachCount: 0, dialogOpen: false, canGoBack: true, canGoForward: true };

  const respond: Responder = (method, params) => {
    const override = overrides[method];
    if (override) return override(method, params);
    switch (method) {
      case "Accessibility.getFullAXTree":
        return { nodes: [{ nodeId: "2", backendDOMNodeId: BUTTON, role: { value: "button" }, name: { value: "提交" } }] };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", url: "https://app.example/list" }, childFrames: [] } };
      case "DOM.getBoxModel":
        return { model: { content: [0, 0, 100, 0, 100, 40, 0, 40] } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: BUTTON };
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        if (expression === BROWSER_READ_SCRIPT) return { result: { type: "string", value: "页面正文" } };
        if (expression.includes("innerWidth")) return { result: { type: "number", value: 800 } };
        return { result: { type: "boolean", value: true } };
      }
      case "Page.getLayoutMetrics":
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      case "Page.handleJavaScriptDialog":
        // 弹窗被处理：页面恢复，挂着的命令按序执行
        state.dialogOpen = false;
        queueMicrotask(() => {
          for (const listener of messageListeners) listener({}, "Page.javascriptDialogClosed", { result: params.accept === true, userInput: String(params.promptText ?? "") });
          release();
        });
        return {};
      default:
        return {};
    }
  };

  function run(entry: { method: string; params: Record<string, unknown>; resolve: (value: unknown) => void; reject: (error: Error) => void }) {
    try {
      const value = respond(entry.method, entry.params);
      if (value === PARK) { parked.push(entry); return; }
      Promise.resolve(value).then(entry.resolve, entry.reject);
    } catch (error) {
      entry.reject(error as Error);
    }
  }
  function release() {
    const queued = parked.splice(0);
    for (const entry of queued) run(entry);
  }

  const debuggerApi = {
    isAttached: () => state.attached,
    attach: vi.fn(() => { state.attached = true; state.attachCount += 1; order.push("attach"); }),
    detach: vi.fn(() => {
      state.attached = false; state.detachCount += 1; order.push("detach");
      for (const entry of parked.splice(0)) entry.reject(new Error("target closed while handling command"));
    }),
    sendCommand: vi.fn((method: string, params: Record<string, unknown> = {}) => {
      calls.push({ method, params });
      order.push(method);
      if (!state.attached) return Promise.reject(new Error("No target available"));
      return new Promise((resolve, reject) => {
        const entry = { method, params, resolve, reject };
        if (state.dialogOpen && !NOT_BLOCKED.has(method)) { parked.push(entry); return; }
        run(entry);
      });
    }),
    on: vi.fn((name: string, listener: (event: unknown, method: string, params?: unknown) => void) => {
      if (name === "message") messageListeners.push(listener);
      return debuggerApi;
    }),
    removeListener: vi.fn(() => debuggerApi),
    off: vi.fn(() => debuggerApi),
  };

  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const guest = {
    id,
    debugger: debuggerApi,
    hostWebContents: { isDestroyed: () => false, send: vi.fn() },
    on(name: string, listener: (...args: unknown[]) => void) { listeners.set(name, [...(listeners.get(name) ?? []), listener]); return guest; },
    once(name: string, listener: (...args: unknown[]) => void) { return guest.on(name, listener); },
    removeListener(name: string, listener: (...args: unknown[]) => void) {
      listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== listener)); return guest;
    },
    isDestroyed: () => false,
    isLoading: () => false,
    getURL: () => "https://app.example/list",
    getTitle: () => "列表",
    reload: vi.fn(),
    // 截图结果先查空图（真实 NativeImage 有 isEmpty()）；这些图都不是空的
    capturePage: vi.fn(async () => ({ isEmpty: () => false, getSize: () => ({ width: 800, height: 600 }), resize: () => undefined, toJPEG: () => Buffer.from("jpeg") })),
    sendInputEvent: vi.fn(),
    navigationHistory: {
      canGoBack: () => state.canGoBack,
      canGoForward: () => state.canGoForward,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
  };

  /** 页面弹出网页弹窗：页面随即被阻塞。 */
  function openDialog(params: unknown) {
    state.dialogOpen = true;
    for (const listener of messageListeners) listener({}, "Page.javascriptDialogOpening", params);
  }
  /** 用户自己在界面上关掉了弹窗。 */
  function userClosesDialog() {
    state.dialogOpen = false;
    for (const listener of messageListeners) listener({}, "Page.javascriptDialogClosed", { result: false, userInput: "" });
    release();
  }
  /** 调试器已断开时用户点掉原生框：页面恢复，但断开后没有调试事件，控制器收不到 javascriptDialogClosed。 */
  function userClosesDialogUnseen() {
    state.dialogOpen = false;
    release();
  }
  function emitRaw(method: unknown, params?: unknown) {
    for (const listener of messageListeners) listener({}, method as string, params);
  }
  const sent = (method: string) => calls.filter((call) => call.method === method);
  return { guest, state, calls, order, sent, openDialog, userClosesDialog, userClosesDialogUnseen, emitRaw, parked };
}

type Fake = ReturnType<typeof createGuest>;

function controllerFor(...fakes: Fake[]) {
  const manager = { resolveManagedGuest: (id: unknown) => fakes.find((fake) => fake.guest.id === id)?.guest ?? null };
  return new BrowserAgentController(manager as never, { cdpCommandTimeoutMs: 5_000 });
}

async function settle<T>(promise: Promise<T>, ms = 1_000): Promise<T | typeof STILL_WAITING> {
  return await Promise.race([promise, new Promise<typeof STILL_WAITING>((resolve) => setTimeout(() => resolve(STILL_WAITING), ms))]);
}

const confirmDialog = { type: "confirm", message: "确定要删除吗？", url: "https://app.example/list", hasBrowserHandler: false, defaultPrompt: "" };

/** 先取一次结构，让元素编号可用、调试器挂上。 */
async function ready(fake: Fake, controller = controllerFor(fake)) {
  expect(await controller.snapshot(TARGET)).toMatchObject({ ok: true });
  return controller;
}

describe("交互输入动作期间开启焦点模拟并在结束后关闭（避免后台页导航触发 Blink 崩溃）", () => {
  it("只读命令（snapshot/read）与 open 导航不开启焦点模拟", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    await controller.read(TARGET);
    expect(await controller.navigate({ ...TARGET, action: "open", url: "https://next.example/" })).toMatchObject({ ok: true });
    expect(fake.sent("Emulation.setFocusEmulationEnabled")).toEqual([]);
  });

  it("点击动作在第一条 Input 命令之前开启焦点模拟，并在结束后关闭", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: true });
    expect(fake.sent("Emulation.setFocusEmulationEnabled")).toEqual([
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } },
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } },
    ]);
    const firstInput = fake.order.findIndex((entry) => entry.startsWith("Input."));
    const lastInput = fake.order.findLastIndex((entry) => entry.startsWith("Input."));
    const firstEmulation = fake.order.indexOf("Emulation.setFocusEmulationEnabled");
    const lastEmulation = fake.order.lastIndexOf("Emulation.setFocusEmulationEnabled");
    expect(firstInput).toBeGreaterThan(-1);
    expect(firstEmulation).toBeGreaterThan(-1);
    expect(firstEmulation).toBeLessThan(firstInput);
    expect(lastEmulation).toBeGreaterThan(lastInput);
  });

  it("fill 与 type 动作同样在输入前后成对开关焦点模拟，且之后导航不会残留开启态", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.fill({ ...TARGET, ref: "e1", text: "abc" })).toMatchObject({ ok: true });
    expect(await controller.type({ ...TARGET, text: "x" })).toMatchObject({ ok: true });
    expect(fake.sent("Emulation.setFocusEmulationEnabled")).toEqual([
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } },
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } },
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: true } },
      { method: "Emulation.setFocusEmulationEnabled", params: { enabled: false } },
    ]);
    expect(await controller.navigate({ ...TARGET, action: "open", url: "https://after-input.example/" })).toMatchObject({ ok: true });
    expect(fake.sent("Emulation.setFocusEmulationEnabled")).toHaveLength(4);
  });

  it("焦点模拟发送失败：忽略，取结构与点击照常成功", async () => {
    const fake = createGuest(GUEST_ID, { "Emulation.setFocusEmulationEnabled": () => { throw new Error("'Emulation.setFocusEmulationEnabled' wasn't found"); } });
    const controller = controllerFor(fake);
    expect(await controller.snapshot(TARGET)).toMatchObject({ ok: true });
    expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: true });
    expect(fake.sent("Emulation.setFocusEmulationEnabled")).toHaveLength(2);
  });
});

describe("挂调试器时开启弹窗事件", () => {
  it("第一次挂上调试器：发 Page.enable（弹窗事件要靠它才收得到）", async () => {
    const fake = createGuest();
    await ready(fake);
    expect(fake.sent("Page.enable")).toHaveLength(1);
  });

  it("在第一条输入命令之前发出（点击时弹出的弹窗也能收到）", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 });
    const firstInput = fake.order.findIndex((entry) => entry.startsWith("Input."));
    const enable = fake.order.indexOf("Page.enable");
    expect(enable).toBeGreaterThan(-1);
    expect(enable).toBeLessThan(firstInput);
  });

  it("同一次挂载里只发一次；重新挂上时再发一次", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    await controller.read(TARGET);
    expect(fake.sent("Page.enable")).toHaveLength(1);
    expect(await controller.detach(TARGET)).toMatchObject({ ok: true });
    await controller.snapshot(TARGET);
    expect(fake.sent("Page.enable")).toHaveLength(2);
  });
});

describe("弹窗挂着时其他动作报 dialog_pending", () => {
  const actions: [string, (controller: BrowserAgentController) => Promise<unknown>][] = [
    ["取结构", (controller) => controller.snapshot(TARGET)],
    ["读正文", (controller) => controller.read(TARGET)],
    ["点击", (controller) => controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 })],
    ["按键", (controller) => controller.press({ ...TARGET, key: "Enter", modifiers: [] })],
    ["滚动", (controller) => controller.scroll({ ...TARGET, deltaY: 100 })],
    ["打开网址", (controller) => controller.navigate({ ...TARGET, action: "open", url: "https://b.example/" })],
  ];

  for (const type of ["alert", "confirm", "prompt"]) {
    it.each(actions)(`${type} 挂着时%s：很快报 browser_agent_dialog_pending，带弹窗类型与文字`, async (_label, act) => {
      const fake = createGuest();
      const controller = await ready(fake);
      fake.openDialog({ ...confirmDialog, type, message: `${type} 的文字` });
      const result = await settle(act(controller));
      expect(result).not.toBe(STILL_WAITING);
      expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_dialog_pending" } });
      const raw = JSON.stringify(result);
      expect(raw).toContain(type);
      expect(raw).toContain(`${type} 的文字`);
    });
  }

  it("别的标签页上的弹窗不挡这一页", async () => {
    const mine = createGuest(GUEST_ID);
    const other = createGuest(9);
    const controller = controllerFor(mine, other);
    await ready(mine, controller);
    expect(await controller.snapshot({ tabId: "browser:other", webContentsId: 9 })).toMatchObject({ ok: true });
    other.openDialog(confirmDialog);
    expect(await settle(controller.snapshot(TARGET))).toMatchObject({ ok: true });
  });
});

describe("动作执行中弹出弹窗：结果里带上弹窗信息", () => {
  it("点击抬起时页面弹出 confirm（抬起命令被阻塞）：点击很快返回成功，结果带弹窗类型与文字", async () => {
    let fake!: Fake;
    let opened = false;
    fake = createGuest(GUEST_ID, {
      "Input.dispatchMouseEvent": (_method, params) => {
        if (params.type !== "mouseReleased" || opened) return {};
        opened = true;
        fake.openDialog(confirmDialog);
        return PARK;
      },
    });
    const controller = await ready(fake);
    const result = await settle(controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 }), 2_500);
    expect(result).not.toBe(STILL_WAITING);
    expect(result).toMatchObject({ ok: true, data: { dialog: { type: "confirm", message: "确定要删除吗？" } } });
  });

  it("没有弹窗时，结果里没有 dialog（回归）", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    const result = await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 }) as { ok: true; data: unknown };
    expect(result.ok).toBe(true);
    expect(result.data ?? {}).not.toHaveProperty("dialog");
  });
});

describe("内置不代点弹窗", () => {
  it("控制器上没有处理弹窗的方法（BrowserAgentController.dialog 已删除）", () => {
    const controller = controllerFor(createGuest());
    expect((controller as unknown as Record<string, unknown>).dialog).toBeUndefined();
  });

  it("用户自己在界面上关掉了弹窗（收到 javascriptDialogClosed）：之后动作不再被挡，也不替用户再处理一次", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    fake.openDialog(confirmDialog);
    fake.userClosesDialog();
    expect(await settle(controller.snapshot(TARGET))).toMatchObject({ ok: true });
    expect(await controller.detach(TARGET)).toMatchObject({ ok: true });
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
  });
});

/** 一轮结束：不论 detach 同步还是异步返回，都要很快返回成功。 */
async function endTurn(controller: BrowserAgentController) {
  return await settle(Promise.resolve().then(() => controller.detach(TARGET)));
}

// 一轮结束替用户关弹窗会在 FtAi 窗口上留下关不掉的原生框（实机），所以不替用户关：
// 不发 Page.handleJavaScriptDialog，直接断开；断开时清掉弹窗状态
describe("一轮结束（detach）不替用户关内置弹窗", () => {
  it.each(["alert", "confirm", "prompt"])("%s 挂着：不发 Page.handleJavaScriptDialog，直接断开调试连接，很快返回成功", async (type) => {
    const fake = createGuest();
    const controller = await ready(fake);
    fake.openDialog({ ...confirmDialog, type });
    const ended = await endTurn(controller);
    expect(ended).not.toBe(STILL_WAITING);
    expect(ended).toMatchObject({ ok: true });
    expect(fake.state.detachCount).toBe(1);
    expect(fake.state.attached).toBe(false);
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
  });

  // 不论弹窗是谁点出来的，一律不关，不发处理命令
  it.each(["alert", "confirm", "prompt"])(
    "agent 的动作都已结束后页面才弹出的 %s（比如用户自己点出来的）：一轮结束同样不替用户关，直接断开", async (type) => {
      const fake = createGuest();
      const controller = await ready(fake);
      expect(await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 })).toMatchObject({ ok: true });
      // agent 此刻没有任何在途命令；弹窗由页面自己（用户操作或定时器）弹出
      fake.openDialog({ ...confirmDialog, type, message: `${type}：用户点出来的` });
      const ended = await endTurn(controller);
      expect(ended).toMatchObject({ ok: true });
      expect(fake.state.detachCount).toBe(1);
      expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
    });

  it("没有弹窗：只断开，不发处理弹窗的命令（回归）", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(await controller.detach(TARGET)).toMatchObject({ ok: true });
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
    expect(fake.state.detachCount).toBe(1);
  });

  it("断开时清掉弹窗状态：断开后用户才点掉原生框（控制器收不到关闭事件），下一轮操作这一页不再报 dialog_pending", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    fake.openDialog({ ...confirmDialog, type: "alert" });
    expect(await endTurn(controller)).toMatchObject({ ok: true });
    fake.userClosesDialogUnseen();
    expect(await settle(controller.snapshot(TARGET))).toMatchObject({ ok: true });
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
  });

  it("弹窗挂着时，动作与一轮结束同时发生、一轮结束重入：都很快返回、不抛错，不发处理命令", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    fake.openDialog(confirmDialog);
    const safely = (run: () => unknown) => settle(Promise.resolve().then(run).then((value) => value, (error) => ({ threw: String(error) })));
    const results = await Promise.all([
      safely(() => controller.snapshot(TARGET)),
      safely(() => controller.detach(TARGET)),
      safely(() => controller.detach(TARGET)),
    ]);
    expect(results).not.toContain(STILL_WAITING);
    for (const result of results) expect(result).not.toHaveProperty("threw");
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
    expect(fake.state.detachCount).toBeGreaterThanOrEqual(1);
  });
});

describe("「离开此网站？」维持现状：不报给 agent", () => {
  it("beforeunload 弹窗：不当作待处理弹窗，动作不被挡；轮末也不替用户点", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    fake.emitRaw("Page.javascriptDialogOpening", { type: "beforeunload", message: "", url: "https://app.example/list", hasBrowserHandler: true });
    const result = await settle(controller.snapshot(TARGET));
    expect(result).toMatchObject({ ok: true });
    expect(await controller.detach(TARGET)).toMatchObject({ ok: true });
    expect(fake.sent("Page.handleJavaScriptDialog")).toEqual([]);
  });
});

describe("弹窗事件的坏数据", () => {
  it.each([["参数缺省", undefined], ["参数为空对象", {}], ["字段类型不对", { type: 5, message: null }]])(
    "%s：不抛错，仍按「有弹窗」挡住后续动作（宁可多挡，与 Chrome 动作层一致）", async (_label, params) => {
      const fake = createGuest();
      const controller = await ready(fake);
      expect(() => fake.openDialog(params)).not.toThrow();
      const result = await settle(controller.snapshot(TARGET));
      expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_dialog_pending" } });
    });

  it("方法名不是字符串、无关事件：忽略，不影响动作", async () => {
    const fake = createGuest();
    const controller = await ready(fake);
    expect(() => fake.emitRaw(undefined, null)).not.toThrow();
    expect(() => fake.emitRaw("Network.requestWillBeSent", { requestId: "1" })).not.toThrow();
    expect(await settle(controller.snapshot(TARGET))).toMatchObject({ ok: true });
  });
});

describe("没有历史时报 browser_agent_no_history", () => {
  it.each([["back", "canGoBack"], ["forward", "canGoForward"]] as const)("%s 没有历史：browser_agent_no_history，不导航", async (action, flag) => {
    const fake = createGuest();
    fake.state[flag] = false;
    const controller = controllerFor(fake);
    const result = await controller.navigate({ ...TARGET, action });
    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_no_history" } });
    expect(fake.guest.navigationHistory.goBack).not.toHaveBeenCalled();
    expect(fake.guest.navigationHistory.goForward).not.toHaveBeenCalled();
  });

  it("网址打不开仍报 browser_agent_navigation_failed（回归）", async () => {
    const fake = createGuest(GUEST_ID, { "Page.navigate": () => ({ errorText: "net::ERR_NAME_NOT_RESOLVED" }) });
    const controller = controllerFor(fake);
    expect(await controller.navigate({ ...TARGET, action: "open", url: "https://nope.invalid/" })).toMatchObject({ ok: false, error: { code: "browser_agent_navigation_failed" } });
  });
});
