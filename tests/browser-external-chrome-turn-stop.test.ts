// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";
import { applyLocale, getLocalePreference, type LocalePreference } from "./helpers/service-messages";
import {
  CHROME_TAB, completeTurn, invoked, resetHost, resultJson, seedSession, sendToolCall, stubPreload,
} from "./helpers/browser-bridge-fixture";

/**
 * Chrome 一侧的轮次收尾与中止，接在宿主推来的调用、轮末与重连上。
 *
 * - 某个对话的某一轮已经收尾、发过 turn_end 之后，同一轮再来的 Chrome 工具调用在 FtAi 侧直接拒绝，
 *   不调用扩展，报新码 browser_turn_stopped；不能重新挂上 ⏳、点亮光晕（都靠不调扩展保证），也不能重新登记「本轮用过 Chrome」；
 *   新的一轮照常放行。
 * - 用户点停止导致的中止报 browser_turn_stopped（内部码 turn_stopped，只在 Chrome 一侧——FtAi 主进程与扩展），
 *   包括主进程 endTurn 作废进行中的动作、扩展因轮次结束（epoch 过期）而拒绝；用户在横幅上点「取消」（detach 原因 canceled_by_user）
 *   与 FtAi 侧「已取消」直接拒绝，仍然报 browser_debugger_cancelled。错误码对照与提示在 browser-tool-error-codes 里锁。
 * - 拖拽中途出错的 Chrome 一侧：拖拽按下之后任何一步出错都要尽力补发一次 mouseReleased，补发失败不再报错，原错误照常返回。
 *   「轮次被停止」按这个理解锁：主进程 endTurn 时拖拽还按着，要在扩展收到 turn.end 之前就把松开发出去——
 *   不能等卡住的那条命令自己结束再补发，那时扩展已经收尾，再发命令会把调试器重新挂上。
 * - 上下文里的 isControlCancelled / isTurnEnded 返回 true 时，Chrome 工具一律拒绝。
 *
 * 替身只在边界：主进程控制器另一端的调试通道（helpers/fake-chrome-page）、扩展那头的内存版 Chrome（helpers/fake-chrome-debugger）、
 * 渲染进程的浏览器调用通道（browser-bridge-fixture，走真实执行接线 installBrowserToolBridge 时）与预加载桥。
 */

vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);

import { ChromeAgentController } from "../apps/electron/main/browser/external/chrome-agent-controller";
import { ExternalBrowserError } from "@shared/browser/external/protocol";
import { createExtensionMethods } from "../apps/browser-extension/src/methods";
import { ConversationGroups } from "../apps/browser-extension/src/groups";
import { DebuggerSessions } from "../apps/browser-extension/src/debugger";
import { createFakePage, PAGE_TAB, type FakePage } from "./helpers/fake-chrome-page";
import { createFakeDebuggerChrome } from "./helpers/fake-chrome-debugger";
import { CHROME_TAB as FIXTURE_CHROME_TAB, call, chromeContext, idleBuiltin, json, run } from "./helpers/browser-tool-fixtures";

const conv = { conversationId: "session-1", title: "季度复盘" };
const flush = () => new Promise<void>((resolveFlush) => setTimeout(resolveFlush, 0));

let previousLocale: LocalePreference = "system";
beforeEach(() => {
  resetBrowserFixture();
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  previousLocale = getLocalePreference();
  applyLocale("zh-CN");
});
afterEach(() => {
  applyLocale(previousLocale);
  resetBrowserFixture();
  vi.unstubAllGlobals();
});

// —— 主进程控制器（ChromeAgentController）——

/** 页面视口 1000×673、没有滚动、DPR 1；截图参照与坐标同尺寸。 */
function controllerSetup() {
  const page = createFakePage();
  page.state.viewport = { width: 1000, height: 673 };
  page.overrides.set("Page.getLayoutMetrics", () => ({
    cssVisualViewport: { clientWidth: 1000, clientHeight: 673, pageX: 0, pageY: 0, offsetX: 0, offsetY: 0, scale: 1, zoom: 1 },
    cssLayoutViewport: { clientWidth: 1000, clientHeight: 673, pageX: 0, pageY: 0 },
    cssContentSize: { x: 0, y: 0, width: 1000, height: 673 },
    layoutViewport: { clientWidth: 1000, clientHeight: 673, pageX: 0, pageY: 0 },
    contentSize: { x: 0, y: 0, width: 1000, height: 673 },
  }));
  page.overrides.set("Runtime.evaluate", (params) => {
    const expression = String(params?.expression);
    if (expression.includes("devicePixelRatio")) return { result: { type: "number", value: 1 } };
    if (expression.includes("location.origin")) return { result: { value: new URL(page.state.url).origin } };
    if (expression.includes("location")) return { result: { value: page.state.url } };
    return { result: { value: undefined } };
  });
  const controller = new ChromeAgentController(page.channel as never);
  const act = (fields: Record<string, unknown>) => controller.act({ ...conv, tabId: PAGE_TAB, ...fields } as never) as Promise<any>;
  return { page, controller, act };
}

/** 按住左键分步移动的第 n 步（从 1 数）交给 respond 处理；其余鼠标事件照常成功。 */
function onNthDragMove(page: FakePage, n: number, respond: () => unknown) {
  let moves = 0;
  page.overrides.set("Input.dispatchMouseEvent", (params) => {
    if (params?.type === "mouseMoved" && params.buttons === 1) {
      moves += 1;
      if (moves === n) return respond();
    }
    return {};
  });
}

/** 按下之后发出的松开。 */
function releasesAfterPress(page: FakePage) {
  const mouse = page.mouse();
  const pressedAt = mouse.findIndex((params) => params.type === "mousePressed");
  return mouse.slice(pressedAt + 1).filter((params) => params.type === "mouseReleased");
}

describe("主进程 endTurn 作废进行中的 Chrome 动作，报 turn_stopped", () => {
  it("动作卡在一条调试命令上时用户点停止：这个动作以 turn_stopped 返回（不再是 debugger_cancelled），不等卡住的命令", async () => {
    const s = controllerSetup();
    let releaseHeld!: () => void;
    s.page.overrides.set("Accessibility.getFullAXTree", () => new Promise((resolveHeld) => { releaseHeld = () => resolveHeld({ nodes: [] }); }));

    const pending = s.act({ kind: "snapshot" });
    await vi.waitFor(() => expect(s.page.methods()).toContain("Accessibility.getFullAXTree"));
    s.controller.endTurn(conv.conversationId);

    expect(await pending).toMatchObject({ ok: false, error: { code: "turn_stopped" } });
    releaseHeld();
  });
});

describe("拖拽中途出错也要松开鼠标——Chrome", () => {
  async function readyForDrag() {
    const s = controllerSetup();
    expect((await s.act({ kind: "screenshot" })).ok, "参照截图应该成功").toBe(true);
    return s;
  }

  it("按下之后第 3 步移动的命令失败：补发一次 mouseReleased，原错误照常返回", async () => {
    const s = await readyForDrag();
    onNthDragMove(s.page, 3, () => { throw new ExternalBrowserError("command_failed", { message: "Target crashed" }); });

    const result = await s.act({ kind: "drag", fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result).toMatchObject({ ok: false, error: { code: "command_failed" } });
    expect(releasesAfterPress(s.page), "按下之后出错，要补发一次松开").toHaveLength(1);
    expect(releasesAfterPress(s.page)[0]).toMatchObject({ type: "mouseReleased", button: "left" });
  });

  it("按下之后某一步超时（扩展报 command_timeout）：同样补发一次 mouseReleased，原错误照常返回", async () => {
    const s = await readyForDrag();
    onNthDragMove(s.page, 2, () => { throw new ExternalBrowserError("command_timeout"); });

    const result = await s.act({ kind: "drag", fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result).toMatchObject({ ok: false, error: { code: "command_timeout" } });
    expect(releasesAfterPress(s.page)).toHaveLength(1);
  });

  it("补发的松开本身也失败：不再另报错，返回的仍是原错误", async () => {
    const s = await readyForDrag();
    let moves = 0;
    s.page.overrides.set("Input.dispatchMouseEvent", (params) => {
      if (params?.type === "mouseReleased") throw new ExternalBrowserError("command_failed", { message: "release failed" });
      if (params?.type === "mouseMoved" && params.buttons === 1 && ++moves === 3) throw new ExternalBrowserError("command_failed", { message: "Target crashed" });
      return {};
    });

    const result = await s.act({ kind: "drag", fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result).toMatchObject({ ok: false, error: { code: "command_failed" } });
    expect(JSON.stringify(result)).not.toContain("release failed");
    expect(releasesAfterPress(s.page)).toHaveLength(1);
  });

  it("拖拽按着时用户点停止（主进程 endTurn）：不等卡住的那条命令，马上把松开发给扩展；动作以 turn_stopped 返回", async () => {
    const s = await readyForDrag();
    let releaseHeld!: () => void;
    onNthDragMove(s.page, 3, () => new Promise((resolveHeld) => { releaseHeld = () => resolveHeld({}); }));

    const pending = s.act({ kind: "drag", fromX: 10, fromY: 20, toX: 200, toY: 300 });
    await vi.waitFor(() => expect(s.page.mouse("mouseMoved").filter((params) => params.buttons === 1)).toHaveLength(3));
    s.controller.endTurn(conv.conversationId);
    await flush();

    expect(releasesAfterPress(s.page), "卡住的命令还没结束，松开已经发出去（赶在扩展收到 turn.end 之前）").toHaveLength(1);
    expect(await pending).toMatchObject({ ok: false, error: { code: "turn_stopped" } });
    releaseHeld();
    await flush();
    expect(releasesAfterPress(s.page), "卡住的命令后来结束了，也不再补发第二次").toHaveLength(1);
  });

  it("对照：正常拖拽只在终点松开一次", async () => {
    const s = await readyForDrag();

    const result = await s.act({ kind: "drag", fromX: 10, fromY: 20, toX: 200, toY: 300 });

    expect(result.ok).toBe(true);
    expect(s.page.mouse("mouseReleased")).toEqual([expect.objectContaining({ x: 200, y: 300 })]);
  });
});

// —— 扩展（DebuggerSessions）——

function extensionSetup() {
  const fake = createFakeDebuggerChrome();
  fake.addWindow();
  const groups = new ConversationGroups(fake.chrome, "inst-a");
  const sessions = new DebuggerSessions(fake.chrome, groups, "inst-a");
  sessions.attachNotifier(() => {});
  const methods = createExtensionMethods(fake.chrome, { instanceId: "inst-a", name: "Chrome", version: "140", extensionVersion: "0.1.0" }, groups, sessions);
  const open = async () => Number(((await methods["tabs.open"]({ ...conv, url: "https://a.example/" })) as { tabId: string }).tabId.split(":")[2]);
  const send = (tabId: number, method: string) => methods["debugger.send"]({ ...conv, tabId: `external:inst-a:${tabId}`, method }) as Promise<unknown>;
  const turnEnd = () => methods["turn.end"]({ conversationId: conv.conversationId, title: conv.title }) as Promise<unknown>;
  return { fake, methods, open, send, turnEnd };
}

describe("扩展因轮次结束而拒绝的命令报 turn_stopped；用户点「取消」仍是 debugger_cancelled", () => {
  it("命令在途时收到 turn.end（用户点了停止）：在途命令以 turn_stopped 失败", async () => {
    const s = extensionSetup();
    const tab = await s.open();
    s.fake.holdCommands((_tabId, method) => method === "Accessibility.getFullAXTree");

    const pending = s.send(tab, "Accessibility.getFullAXTree");
    await vi.waitFor(() => expect(s.fake.methods(tab)).toContain("Accessibility.getFullAXTree"));
    await s.turnEnd();

    await expect(pending).rejects.toMatchObject({ code: "turn_stopped" });
  });

  it("还在挂调试器时收到 turn.end：这条命令以 turn_stopped 失败", async () => {
    const s = extensionSetup();
    const tab = await s.open();
    const release = s.fake.holdAttach();

    const pending = s.send(tab, "Page.getLayoutMetrics");
    await vi.waitFor(() => expect(s.fake.order).toContain(`attach:${tab}`));
    const ended = s.turnEnd();
    release();
    await ended;

    await expect(pending).rejects.toMatchObject({ code: "turn_stopped" });
  });

  it("对照：用户在调试横幅上点「取消」时在途的命令——仍报 debugger_cancelled", async () => {
    const s = extensionSetup();
    const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.fake.holdCommands((_tabId, method) => method === "Accessibility.getFullAXTree");

    const pending = s.send(tab, "Accessibility.getFullAXTree");
    await vi.waitFor(() => expect(s.fake.methods(tab)).toContain("Accessibility.getFullAXTree"));
    s.fake.userCancelsDebugger(tab);

    await expect(pending).rejects.toMatchObject({ code: "debugger_cancelled" });
  });

  it("对照：用户点过「取消」之后，同一轮里的下一条命令仍报 debugger_cancelled", async () => {
    const s = extensionSetup();
    const tab = await s.open();
    await s.send(tab, "Page.getLayoutMetrics");
    s.fake.userCancelsDebugger(tab);
    await flush();

    await expect(s.send(tab, "Page.getLayoutMetrics")).rejects.toMatchObject({ code: "debugger_cancelled" });
  });
});

// —— 渲染进程：真实执行接线 ——

function bridgeSetup() {
  seedSession("s1");
  sessionFixture.currentSessionId = "s1";
  const { invoke } = stubPreload();
  connectBrowserFixture();
  const call = async (tool: string, args: Record<string, unknown>, turn: number) =>
    resultJson(await sendToolCall({ sessionId: "s1", tool, args, turn }).response());
  return { invoke, call };
}

const EXTENSION_CHANNELS = ["browser_external_open", "browser_external_read", "browser_external_close", "browser_external_act", "browser_external_group_list"];

describe("轮末之后迟到的同一轮 Chrome 调用", () => {
  it("轮末发过 turn_end 之后，同一轮的 Chrome 动作、截图、读取、开页在 FtAi 侧直接报 browser_turn_stopped，一个扩展请求都不发", async () => {
    const s = bridgeSetup();
    expect((await s.call("browser_snapshot", { tabId: CHROME_TAB }, 1)).code, "前提：这一轮里正常用过 Chrome").not.toBeDefined();
    completeTurn("s1", 1);
    await vi.waitFor(() => expect(invoked(s.invoke, "browser_external_turn_end")).toHaveLength(1));
    const before = invoked(s.invoke, ...EXTENSION_CHANNELS).length;

    for (const [tool, args] of [
      ["browser_click", { tabId: CHROME_TAB, ref: "e1" }],
      ["browser_screenshot", { tabId: CHROME_TAB }],
      ["browser_read", { tabId: CHROME_TAB }],
      ["browser_open", { url: "https://shop.example/late", browser: "chrome" }],
    ] as const) {
      expect((await s.call(tool, args, 1)).code, `${tool}`).toBe("browser_turn_stopped");
    }
    expect(invoked(s.invoke, ...EXTENSION_CHANNELS).length, "收尾之后没有再调扩展").toBe(before);
  });

  it("迟到的调用不重新登记「本轮用过 Chrome」：之后宿主重新连上，不再给这个对话补发 turn_end", async () => {
    const s = bridgeSetup();
    await s.call("browser_snapshot", { tabId: CHROME_TAB }, 1);
    completeTurn("s1", 1);
    await vi.waitFor(() => expect(invoked(s.invoke, "browser_external_turn_end")).toHaveLength(1));

    await s.call("browser_click", { tabId: CHROME_TAB, ref: "e1" }, 1);
    resetHost();
    await flush();

    expect(invoked(s.invoke, "browser_external_turn_end"), "宿主重新连上时不再补发").toHaveLength(1);
  });

  it("新的一轮照常放行：Chrome 动作真的发到扩展", async () => {
    const s = bridgeSetup();
    await s.call("browser_snapshot", { tabId: CHROME_TAB }, 1);
    completeTurn("s1", 1);
    const before = invoked(s.invoke, "browser_external_act").length;

    const payload = await s.call("browser_click", { tabId: CHROME_TAB, ref: "e1" }, 2);

    expect(payload.code).not.toBe("browser_turn_stopped");
    expect(invoked(s.invoke, "browser_external_act").length).toBe(before + 1);
  });
});

// —— 上下文里的闸门返回 true 时 Chrome 工具一律拒绝 ——
// 必选成员由 ChromeToolContext 的类型与 pnpm typecheck 保证，下面两条锁行为。

describe("isControlCancelled / isTurnEnded 返回 true 时 Chrome 工具一律拒绝", () => {
  // ChromeToolContext 的必选成员 isTurnEnded()：这一轮已经发过 turn_end
  it("上下文里的 isTurnEnded 返回 true：Chrome 工具一律报 browser_turn_stopped，开页、读、动作、关页都不发", async () => {
    const chrome = chromeContext();
    (chrome.context as unknown as { isTurnEnded: () => boolean }).isTurnEnded = () => true;
    for (const [tool, args] of [
      ["browser_open", { url: "https://example.com/x", browser: "chrome" }],
      ["browser_read", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_click", { tabId: FIXTURE_CHROME_TAB, ref: "e1" }],
      ["browser_screenshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_close", { tabId: FIXTURE_CHROME_TAB }],
    ] as const) {
      expect(json(await run(call(tool, args), { builtin: idleBuiltin(), chrome: chrome.context })).code, tool).toBe("browser_turn_stopped");
    }
    expect(chrome.act).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.readTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.closeTab).not.toHaveBeenCalled();
  });

  it("上下文里的 isControlCancelled 返回 true：Chrome 工具一律拒绝（browser_debugger_cancelled），开页、读、动作、关页都不发；列标签页照常", async () => {
    const chrome = chromeContext();
    (chrome.context as unknown as { isControlCancelled: () => boolean }).isControlCancelled = () => true;
    for (const [tool, args] of [
      ["browser_open", { url: "https://example.com/x", browser: "chrome" }],
      ["browser_read", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_snapshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_click", { tabId: FIXTURE_CHROME_TAB, ref: "e1" }],
      ["browser_screenshot", { tabId: FIXTURE_CHROME_TAB }],
      ["browser_drag", { tabId: FIXTURE_CHROME_TAB, fromX: 1, fromY: 2, toX: 3, toY: 4 }],
      ["browser_close", { tabId: FIXTURE_CHROME_TAB }],
    ] as const) {
      expect(json(await run(call(tool, args), { builtin: idleBuiltin(), chrome: chrome.context })).code, tool).toBe("browser_debugger_cancelled");
    }
    expect(chrome.act).not.toHaveBeenCalled();
    expect(chrome.context.browser.openTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.readTab).not.toHaveBeenCalled();
    expect(chrome.context.browser.closeTab).not.toHaveBeenCalled();

    await run(call("browser_tabs", {}), { builtin: idleBuiltin(), chrome: chrome.context });
    expect(chrome.context.browser.groupList).toHaveBeenCalled();
  });
});
