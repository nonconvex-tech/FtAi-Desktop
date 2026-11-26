import { afterEach, describe, expect, it, vi } from "vitest";
import { BrowserAgentController } from "../apps/electron/main/browser/browser-agent-controller";
import { BROWSER_READ_SCRIPT } from "@shared/browser/agent/browser-read-script";

/**
 * 控制器的调试命令超时。
 *
 * 替身按 Electron 43 的实测行为建模，不是随手写的桩：
 * - 页面死循环时调试命令一直挂着，恢复后积压的命令按序执行；
 * - 断开调试连接时，挂着的命令立刻以 "target closed while handling command" 拒绝；
 * - Page.navigate 由浏览器进程处理，页面卡死时也会立刻返回；
 * - 移除 webview 时，挂着的命令先被拒绝，下一个宏任务里 Guest 才标记为已销毁；
 * - 页面脚本与导航都必须经调试命令，executeJavaScript 与 loadURL
 *   在替身里直接拒绝，旧路径一旦被调用就会暴露出来。
 */

const TAB_ID = "browser:a1b2c3";
const GUEST_ID = 7;
const TARGET = { tabId: TAB_ID, webContentsId: GUEST_ID };
const BUTTON_BACKEND_ID = 8;
const SHORT_TIMEOUT_MS = 50;
const STILL_WAITING = "仍在等待";

type Responder = (method: string, params: Record<string, unknown>) => unknown;

interface PendingCommand {
  method: string;
  params: Record<string, unknown>;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
}

class FakeDebugger {
  attached = false;
  attachCount = 0;
  detachCount = 0;
  /** 整页卡死：除浏览器进程直接处理的命令外全部挂起。 */
  hung = false;
  /** 只让指定命令挂起，用来命中某个特定步骤。 */
  readonly hangMethods = new Set<string>();
  readonly calls: { method: string; params: Record<string, unknown> }[] = [];
  private pending: PendingCommand[] = [];

  constructor(private readonly respond: Responder) {}

  /**
   * 控制器要经 Electron 的 debugger "message" 事件监听网页弹窗。
   * 这组用例不发任何事件，替身只要提供同名接口，免得监听一挂上就因替身缺方法而报错。
   */
  on() {
    return this;
  }

  removeListener() {
    return this;
  }

  off() {
    return this;
  }

  isAttached() {
    return this.attached;
  }

  attach() {
    this.attached = true;
    this.attachCount += 1;
  }

  detach() {
    this.attached = false;
    this.detachCount += 1;
    this.rejectPending();
  }

  sendCommand(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.calls.push({ method, params });
    if (!this.attached) return Promise.reject(new Error("No target available"));
    return new Promise((resolve, reject) => {
      const entry = { method, params, resolve, reject };
      const handledByBrowserProcess = method === "Page.navigate";
      if ((this.hung && !handledByBrowserProcess) || this.hangMethods.has(method)) {
        this.pending.push(entry);
        return;
      }
      this.run(entry);
    });
  }

  /** 页面从死循环里恢复：积压的命令按顺序执行。 */
  recover() {
    this.hung = false;
    this.hangMethods.clear();
    const queued = this.pending;
    this.pending = [];
    for (const entry of queued) this.run(entry);
  }

  rejectPending() {
    const queued = this.pending;
    this.pending = [];
    for (const entry of queued) entry.reject(new Error("target closed while handling command"));
  }

  sent(method: string) {
    return this.calls.filter((call) => call.method === method);
  }

  private run(entry: PendingCommand) {
    try {
      Promise.resolve(this.respond(entry.method, entry.params)).then(entry.resolve, entry.reject);
    } catch (error) {
      entry.reject(error as Error);
    }
  }
}

/**
 * 画面拷贝的替身。
 *
 * 真实的 `capturePage` 不走调试通道，所以它的失败方式要单独建模：页面落在视口外时
 * 它既不成功也不失败地挂着，刚恢复合成的瞬间则会以 UnknownVizError 拒绝（实测约三分之一）。
 */
function createGuest(
  overrides: Partial<Record<string, Responder>> = {},
  capturePage?: () => Promise<unknown>,
) {
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const state = {
    url: "https://app.example/list",
    title: "列表",
    loading: false,
    destroyed: false,
  };

  const respond: Responder = (method, params) => {
    const override = overrides[method];
    if (override) return override(method, params);
    switch (method) {
      case "Accessibility.getFullAXTree":
        return {
          nodes: [
            { nodeId: "2", backendDOMNodeId: BUTTON_BACKEND_ID, role: { value: "button" }, name: { value: "提交" } },
          ],
        };
      case "Page.getFrameTree":
        return { frameTree: { frame: { id: "main", url: state.url }, childFrames: [] } };
      case "DOM.getBoxModel":
        return { model: { content: [0, 0, 100, 0, 100, 40, 0, 40] } };
      case "DOM.getNodeForLocation":
        return { backendNodeId: BUTTON_BACKEND_ID };
      case "Runtime.evaluate": {
        const expression = String(params.expression ?? "");
        if (expression === BROWSER_READ_SCRIPT) return { result: { type: "string", value: "页面正文" } };
        if (expression.includes("innerWidth")) return { result: { type: "number", value: 800 } };
        return { result: { type: "boolean", value: true } };
      }
      case "Page.getLayoutMetrics":
        return { cssLayoutViewport: { clientWidth: 800, clientHeight: 600 } };
      default:
        return {};
    }
  };

  const image = {
    // 截图结果先查空图（真实 NativeImage 有 isEmpty()）；这些图都不是空的
    isEmpty: () => false,
    getSize: () => ({ width: 1600, height: 1200 }),
    resize: () => image,
    toJPEG: () => Buffer.from("jpeg"),
  };

  const guest = {
    id: GUEST_ID,
    debugger: new FakeDebugger(respond),
    hostWebContents: { isDestroyed: () => false, send: vi.fn() },
    state,
    on(name: string, listener: (...args: unknown[]) => void) {
      listeners.set(name, [...(listeners.get(name) ?? []), listener]);
      return guest;
    },
    once(name: string, listener: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        guest.removeListener(name, wrapped);
        listener(...args);
      };
      return guest.on(name, wrapped);
    },
    removeListener(name: string, listener: (...args: unknown[]) => void) {
      listeners.set(name, (listeners.get(name) ?? []).filter((item) => item !== listener));
      return guest;
    },
    emit(name: string, ...args: unknown[]) {
      for (const listener of [...(listeners.get(name) ?? [])]) listener({}, ...args);
    },
    isDestroyed: () => state.destroyed,
    isLoading: () => state.loading,
    getURL: () => state.url,
    getTitle: () => state.title,
    reload: vi.fn(),
    executeJavaScript: vi.fn(() => Promise.reject(new Error("测试替身：页面脚本必须经调试命令执行"))),
    loadURL: vi.fn(() => Promise.reject(new Error("测试替身：导航必须经调试命令"))),
    capturePage: vi.fn(capturePage ?? (async () => image)),
    sendInputEvent: vi.fn(),
    navigationHistory: {
      canGoBack: () => true,
      canGoForward: () => false,
      goBack: vi.fn(),
      goForward: vi.fn(),
    },
    /** 模拟移除 webview：挂着的命令先被拒绝，下一个宏任务才标记销毁（与实测时序一致）。 */
    destroy() {
      guest.debugger.rejectPending();
      setTimeout(() => {
        state.destroyed = true;
        guest.emit("destroyed");
      }, 0);
    },
  };
  return guest;
}

type FakeGuest = ReturnType<typeof createGuest>;

function createController(guest: FakeGuest, options?: { cdpCommandTimeoutMs?: number }) {
  const manager = {
    resolveManagedGuest: (id: unknown) => (id === GUEST_ID && !guest.isDestroyed() ? guest : null),
  };
  return new BrowserAgentController(manager as never, options);
}

/** 真实计时下给调用一个观察窗口：超出窗口仍未返回，说明它挂住了。 */
async function settle<T>(promise: Promise<T>, ms = 2_000): Promise<T | typeof STILL_WAITING> {
  return await Promise.race([
    promise,
    new Promise<typeof STILL_WAITING>((resolve) => setTimeout(() => resolve(STILL_WAITING), ms)),
  ]);
}

function expectTimeout(result: unknown, method: string, timeoutMs = SHORT_TIMEOUT_MS) {
  expect(result).toMatchObject({
    ok: false,
    error: { code: "browser_agent_command_timeout", details: { method, timeoutMs } },
  });
}

afterEach(() => {
  vi.useRealTimers();
});

describe("页面卡死时各工具在时限内返回超时错误", () => {
  it("取元素清单：超时并断开调试连接", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;

    const result = await settle(controller.snapshot(TARGET));

    expectTimeout(result, "Accessibility.enable");
    expect(guest.debugger.detachCount).toBe(1);
    expect(guest.debugger.isAttached()).toBe(false);
  });

  it("读页：超时并断开调试连接", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;

    const result = await settle(controller.read(TARGET));

    expectTimeout(result, "Runtime.evaluate");
    expect(guest.debugger.detachCount).toBe(1);
  });

  it("点击：点击前的滚动原本吞错，超时仍要往外抛", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    await controller.snapshot(TARGET);
    guest.debugger.hung = true;

    const result = await settle(controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 }));

    expectTimeout(result, "DOM.scrollIntoViewIfNeeded");
  });

  it("点击：遮挡检测原本吞错，超时不能当成「没有遮挡」继续点", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    await controller.snapshot(TARGET);
    guest.debugger.hangMethods.add("DOM.getNodeForLocation");

    const result = await settle(controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 }));

    expectTimeout(result, "DOM.getNodeForLocation");
    expect(guest.debugger.sent("Input.dispatchMouseEvent")).toHaveLength(0);
  });

  it("填写：全选步骤原本吞错，超时不能继续插入文字", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    await controller.snapshot(TARGET);
    guest.debugger.hangMethods.add("Input.dispatchKeyEvent");

    const result = await settle(controller.fill({ ...TARGET, ref: "e1", text: "你好" }));

    expectTimeout(result, "Input.dispatchKeyEvent");
    expect(guest.debugger.sent("Input.insertText")).toHaveLength(0);
  });

  it("取元素清单：子 frame 原本吞错，超时不能悄悄返回缺了一块的清单", async () => {
    const guest = createGuest({
      "Page.getFrameTree": () => ({
        frameTree: {
          frame: { id: "main", url: "https://app.example/list" },
          childFrames: [{ frame: { id: "child", url: "https://app.example/embed" } }],
        },
      }),
    });
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    // 主文档的树先正常取到，卡在子 frame 那一次
    let axCalls = 0;
    const original = guest.debugger.sendCommand.bind(guest.debugger);
    guest.debugger.sendCommand = (method, params) => {
      if (method === "Accessibility.getFullAXTree" && (axCalls += 1) === 2) guest.debugger.hung = true;
      return original(method, params);
    };

    const result = await settle(controller.snapshot(TARGET));

    expectTimeout(result, "Accessibility.getFullAXTree");
  });

  it("截图：取视口宽度原本吞错，超时不能拿卡死前的旧画面冒充成功", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;

    const result = await settle(controller.screenshot(TARGET));

    expectTimeout(result, "Runtime.evaluate");
  });

  it("等待文字出现：返回超时错误，而不是「等待超时」", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;

    const result = await settle(controller.waitFor({ ...TARGET, until: "text", text: "完成" }));

    expectTimeout(result, "Runtime.evaluate");
  });
});

describe("超时之后", () => {
  it("页面恢复了：再发命令自动重连并正常执行，超时前的元素引用仍可用", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    await controller.snapshot(TARGET);
    guest.debugger.hung = true;
    expectTimeout(await settle(controller.read(TARGET)), "Runtime.evaluate");

    guest.debugger.recover();
    const result = await settle(controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 }));

    expect(result).toStrictEqual({ ok: true, data: null });
    expect(guest.debugger.attachCount).toBe(2);
  });

  it("页面仍然卡死：再发命令再次超时，不挂住也不报无法附加", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;
    expectTimeout(await settle(controller.read(TARGET)), "Runtime.evaluate");

    const second = await settle(controller.read(TARGET));

    expectTimeout(second, "Runtime.evaluate");
    expect(guest.debugger.attachCount).toBe(2);
    expect(guest.debugger.detachCount).toBe(2);
  });

  it("连续超时 3 次后页面跳转一次：元素引用只作废一次", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    const first = await controller.snapshot(TARGET);
    if (!first.ok) throw new Error("前置快照失败");

    guest.debugger.hung = true;
    for (let round = 0; round < 3; round += 1) {
      expectTimeout(await settle(controller.read(TARGET)), "Runtime.evaluate");
    }
    guest.debugger.recover();
    guest.emit("did-navigate", "https://app.example/detail", 200);
    const second = await controller.snapshot(TARGET);

    expect(second.ok && second.data.generation).toBe(first.data.generation + 1);
  });
});

describe("时限本身", () => {
  it("默认时限是 20 秒：差 1 毫秒时仍在等，到点返回超时", async () => {
    vi.useFakeTimers();
    const guest = createGuest();
    const controller = createController(guest);
    guest.debugger.hung = true;

    let settled: unknown = STILL_WAITING;
    void controller.read(TARGET).then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(19_999);
    expect(settled).toBe(STILL_WAITING);

    await vi.advanceTimersByTimeAsync(1);
    expectTimeout(settled, "Runtime.evaluate", 20_000);
  });

  it("一条耗时 2 秒的正常命令不受超时影响", async () => {
    vi.useFakeTimers();
    const guest = createGuest({
      "Runtime.evaluate": () => new Promise((resolve) => {
        setTimeout(() => resolve({ result: { type: "string", value: "页面正文" } }), 2_000);
      }),
    });
    const controller = createController(guest);

    const pending = controller.read(TARGET);
    await vi.advanceTimersByTimeAsync(2_000);

    expect(await pending).toStrictEqual({ ok: true, data: { text: "页面正文" } });
  });
});

describe("读页改走调试命令", () => {
  it("在页面里执行固定读页脚本并按值取回，结果原样返回", async () => {
    const guest = createGuest();
    const controller = createController(guest);

    const result = await controller.read(TARGET);

    expect(result).toStrictEqual({ ok: true, data: { text: "页面正文" } });
    expect(guest.debugger.sent("Runtime.evaluate")[0]?.params).toMatchObject({
      expression: BROWSER_READ_SCRIPT,
      returnByValue: true,
    });
    expect(guest.executeJavaScript).not.toHaveBeenCalled();
  });

  it("读页脚本在页面里抛错：返回命令失败，不误报超时", async () => {
    const guest = createGuest({
      "Runtime.evaluate": () => ({
        result: { type: "object", subtype: "error", description: "TypeError: boom" },
        exceptionDetails: { text: "Uncaught", exception: { description: "TypeError: boom" } },
      }),
    });
    const controller = createController(guest);

    const result = await controller.read(TARGET);

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_command_failed" } });
    expect(guest.debugger.sent("Runtime.evaluate")).toHaveLength(1);
  });
});

describe("打开网址改走 Page.navigate", () => {
  it("经调试命令导航，返回到达页面的地址、标题与状态码", async () => {
    const guest = createGuest({
      "Page.navigate": (_method, params) => {
        guest.state.url = String(params.url);
        guest.state.title = "详情";
        setTimeout(() => guest.emit("did-navigate", params.url, 200), 0);
        return { frameId: "main", loaderId: "L1" };
      },
    });
    const controller = createController(guest);

    const result = await controller.navigate({ ...TARGET, action: "open", url: "https://app.example/detail" });

    expect(result).toStrictEqual({
      ok: true,
      data: { url: "https://app.example/detail", title: "详情", httpStatus: 200 },
    });
    expect(guest.debugger.sent("Page.navigate")[0]?.params).toMatchObject({ url: "https://app.example/detail" });
    expect(guest.loadURL).not.toHaveBeenCalled();
  });

  it("打不开的网址报导航失败", async () => {
    const guest = createGuest({
      "Page.navigate": () => ({ frameId: "main", loaderId: "L1", errorText: "net::ERR_NAME_NOT_RESOLVED" }),
    });
    const controller = createController(guest);

    const result = await controller.navigate({ ...TARGET, action: "open", url: "https://missing.example/" });

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_navigation_failed" } });
    expect(guest.debugger.sent("Page.navigate")).toHaveLength(1);
  });

  it("触发下载的网址不算失败", async () => {
    const guest = createGuest({
      "Page.navigate": () => ({ frameId: "main", loaderId: "L1", errorText: "net::ERR_ABORTED", isDownload: true }),
    });
    const controller = createController(guest);

    const result = await controller.navigate({ ...TARGET, action: "open", url: "https://app.example/report.zip" });

    expect(result).toMatchObject({ ok: true, data: { url: "https://app.example/list" } });
  });

  it("页面卡死时打开同站网址：不挂住，加载等待到上限后如实返回原地址", async () => {
    vi.useFakeTimers();
    const guest = createGuest({
      // 实测：同站复用卡死进程，导航发出即返回，但页面并没有跳走，一直处于加载中
      "Page.navigate": () => {
        guest.state.loading = true;
        return { frameId: "main", loaderId: "L1" };
      },
    });
    const controller = createController(guest);
    guest.debugger.hung = true;

    let settled: unknown = STILL_WAITING;
    void controller.navigate({ ...TARGET, action: "open", url: "https://app.example/other" })
      .then((result) => { settled = result; });
    await vi.advanceTimersByTimeAsync(16_000);

    expect(settled).toMatchObject({ ok: true, data: { url: "https://app.example/list" } });
  });

  it("页面卡死时打开另一个网站的网址：正常打开新页面", async () => {
    const guest = createGuest({
      // 实测：跨站换了新的渲染进程，卡死的旧页面被甩开
      "Page.navigate": (_method, params) => {
        guest.debugger.hung = false;
        guest.state.url = String(params.url);
        guest.state.title = "Other";
        return { frameId: "main", loaderId: "L1" };
      },
    });
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });
    guest.debugger.hung = true;

    const result = await settle(controller.navigate({ ...TARGET, action: "open", url: "https://other.example/" }));

    expect(result).toMatchObject({ ok: true, data: { url: "https://other.example/", title: "Other" } });
  });
});

describe("重新加载", () => {
  it("普通页面上刷新、作废元素引用，加载停下后返回地址与标题", async () => {
    const guest = createGuest();
    const controller = createController(guest);
    await controller.snapshot(TARGET);

    const result = await controller.navigate({ ...TARGET, action: "reload" });

    expect(result).toStrictEqual({ ok: true, data: { url: "https://app.example/list", title: "列表" } });
    expect(guest.reload).toHaveBeenCalledOnce();
    const click = await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 });
    expect(click).toMatchObject({ ok: false, error: { code: "browser_agent_ref_unknown" } });
  });
});

describe("页面在命令执行中被销毁", () => {
  it("挂着的命令立刻返回页面进程不可用，不等满时限", async () => {
    const guest = createGuest();
    const controller = createController(guest, { cdpCommandTimeoutMs: 5_000 });
    guest.debugger.hung = true;

    const pending = controller.read(TARGET);
    setTimeout(() => guest.destroy(), 20);
    const result = await settle(pending, 1_000);

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_guest_unavailable" } });
  });
});

describe("轮次结束断开调试连接", () => {
  it("挂着连接时断开，元素引用保留；下一条命令自动重连", async () => {
    const guest = createGuest();
    const controller = createController(guest);
    await controller.snapshot(TARGET);

    const result = controller.detach(TARGET);

    expect(result).toStrictEqual({ ok: true, data: null });
    expect(guest.debugger.isAttached()).toBe(false);
    expect(guest.debugger.detachCount).toBe(1);
    // 挂着连接时 Chromium 不做无响应检测；断开后下一轮第一条命令照常可用，旧引用也还在
    const click = await controller.click({ ...TARGET, ref: "e1", button: "left", clickCount: 1 });
    expect(click).toStrictEqual({ ok: true, data: null });
    expect(guest.debugger.attachCount).toBe(2);
  });

  it("本来就没挂连接：什么都不做，照常返回成功", () => {
    const guest = createGuest();
    const controller = createController(guest);

    expect(controller.detach(TARGET)).toStrictEqual({ ok: true, data: null });
    expect(guest.debugger.detachCount).toBe(0);
  });

  it("页面已销毁：返回页面进程不可用", () => {
    const guest = createGuest();
    guest.state.destroyed = true;
    const controller = createController(guest);

    expect(controller.detach(TARGET)).toMatchObject({ ok: false, error: { code: "browser_agent_guest_unavailable" } });
  });
});

/**
 * 画面拷贝的失败方式与调试命令不同，单独一组。
 *
 * `capturePage` 不经调试通道，所以统一时限原来包不住它：页面落在视口外时它一直挂着，
 * 而 app-server 对同一轮的工具调用是逐个下发的，前一个不回应后一个就不发——整轮对话
 * 跟着挂死十几分钟。恢复合成的瞬间它又会以 UnknownVizError 拒绝，那是瞬态的，重试就好。
 */
describe("画面拷贝", () => {
  it("一直挂着：到时限交回超时，不再无限期等下去", async () => {
    const guest = createGuest({}, () => new Promise(() => {}));
    const controller = createController(guest, { cdpCommandTimeoutMs: SHORT_TIMEOUT_MS });

    const result = await settle(controller.screenshot(TARGET));

    expectTimeout(result, "capturePage");
  });

  it("刚恢复合成时的瞬态失败：重试一次就拿到画面", async () => {
    let attempts = 0;
    const guest = createGuest({}, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("UnknownVizError");
      return {
        isEmpty: () => false,
        getSize: () => ({ width: 1600, height: 1200 }),
        resize() { return this; },
        toJPEG: () => Buffer.from("jpeg"),
      };
    });
    const controller = createController(guest);

    const result = await settle(controller.screenshot(TARGET), 5_000);

    expect(result).toMatchObject({ ok: true });
    expect(attempts).toBe(2);
  });

  it("重试用尽仍失败：交回普通命令失败，不伪装成超时", async () => {
    let attempts = 0;
    const guest = createGuest({}, async () => {
      attempts += 1;
      throw new Error("UnknownVizError");
    });
    const controller = createController(guest);

    const result = await settle(controller.screenshot(TARGET), 5_000);

    expect(result).toMatchObject({ ok: false, error: { code: "browser_agent_command_failed" } });
    expect(attempts).toBe(3);
  });
});
