import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  BROWSER_AGENT_MAX_SCROLL_DELTA,
  parseAgentClickAction,
  parseAgentDragAction,
  parseAgentHoverAction,
  parseAgentScreenshotAction,
  parseAgentScrollAction,
  parseAgentTypeAction,
} from "@shared/browser/agent/browser-agent-ipc-params";

/**
 * 内置 IPC 载荷。
 *
 * 渲染进程 → 主进程是信任边界，主进程按白名单严格校验（多余字段直接拒绝）。载荷都是「工具参数原样 + 目标标识」：
 * - 点击：ref 与 x、y 二选一（x、y 是参照截图上的像素，主进程换算），button、clickCount 不变；
 * - 悬停：ref 与 x、y 二选一（新增 parseAgentHoverAction，原来悬停用 parseAgentRefAction）；
 * - 滚动：deltaX、deltaY 至少一个（缺的按 0），可选落点 x、y（成对）；
 * - 逐字输入：ref 可选；
 * - 截图：可选 fullPage（布尔）与 region（x、y、width、height，宽高大于 0），两者互斥（新增 parseAgentScreenshotAction）；
 * - 拖拽：新命令 ftai_browser_agent_drag，fromX、fromY、toX、toY 必填（新增 parseAgentDragAction）。
 * 坐标范围（越界、没有参照）要读主进程状态，不在这里判，由控制器报 screenshot_required / coordinate_out_of_range。
 * 失败码只锁 ok: false 与 invalid-* 前缀，具体用哪个 invalid-* 由实现定（工具层已在审批前给出准确的 details.field）。
 *
 * 另外核对主进程真的按这些解析注册了处理器（ipcMain 与控制器是替身）。
 */

const TARGET = { tabId: "browser:a1b2c3", webContentsId: 7 };

function expectRejected(result: { ok: boolean; code?: string }) {
  expect(result.ok).toBe(false);
  expect((result as { code: string }).code).toMatch(/^invalid-/);
}

describe("点击", () => {
  it("只给坐标：合法，带 x、y，按钮缺省左键单击，不带 ref", () => {
    const result = parseAgentClickAction({ ...TARGET, x: 10, y: 20.5 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ ...TARGET, x: 10, y: 20.5, button: "left", clickCount: 1 });
    expect(result.value).not.toHaveProperty("ref");
  });

  it("只给编号：照旧合法（回归）", () => {
    expect(parseAgentClickAction({ ...TARGET, ref: "@e3" })).toMatchObject({ ok: true, value: { ref: "e3" } });
  });

  it.each([
    ["编号与坐标都给", { ref: "e1", x: 1, y: 2 }],
    ["都不给", {}],
    ["只给 x", { x: 1 }],
    ["x 不是数字", { x: "1", y: 2 }],
    ["x 不是有限数", { x: Number.POSITIVE_INFINITY, y: 2 }],
    ["右键三击", { x: 1, y: 2, clickCount: 3 }],
  ])("%s：拒绝", (_label, fields) => {
    expectRejected(parseAgentClickAction({ ...TARGET, ...fields }));
  });
});

describe("悬停", () => {
  it("坐标或编号二选一", () => {
    expect(parseAgentHoverAction({ ...TARGET, x: 3, y: 4 })).toMatchObject({ ok: true, value: { x: 3, y: 4 } });
    expect(parseAgentHoverAction({ ...TARGET, ref: "e2" })).toMatchObject({ ok: true, value: { ref: "e2" } });
  });

  it.each([["都给", { ref: "e1", x: 1, y: 2 }], ["都不给", {}], ["多余字段", { x: 1, y: 2, button: "left" }]])("%s：拒绝", (_label, fields) => {
    expectRejected(parseAgentHoverAction({ ...TARGET, ...fields }));
  });
});

describe("滚动", () => {
  it("只给 deltaX：合法，deltaY 按 0", () => {
    const result = parseAgentScrollAction({ ...TARGET, deltaX: 120 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value).toMatchObject({ deltaX: 120 });
    expect((result.value as { deltaY?: number }).deltaY ?? 0).toBe(0);
  });

  it("带落点 x、y", () => {
    expect(parseAgentScrollAction({ ...TARGET, deltaY: 300, x: 5, y: 6 })).toMatchObject({ ok: true, value: { deltaY: 300, x: 5, y: 6 } });
  });

  it("只给 deltaY：照旧合法（回归）", () => {
    expect(parseAgentScrollAction({ ...TARGET, deltaY: -200 })).toMatchObject({ ok: true, value: { deltaY: -200 } });
  });

  it.each([
    ["deltaX、deltaY 都没给", {}],
    ["落点只给 x", { deltaY: 1, x: 5 }],
    ["deltaX 超上限", { deltaX: BROWSER_AGENT_MAX_SCROLL_DELTA + 1 }],
    ["deltaX 不是数字", { deltaX: "100" }],
  ])("%s：拒绝", (_label, fields) => {
    expectRejected(parseAgentScrollAction({ ...TARGET, ...fields }));
  });
});

describe("逐字输入", () => {
  it("不带编号：合法（输入到当前焦点）", () => {
    const result = parseAgentTypeAction({ ...TARGET, text: "你好" });
    expect(result).toMatchObject({ ok: true, value: { text: "你好" } });
    if (result.ok) expect(result.value).not.toHaveProperty("ref");
  });

  it("文本仍不能为空", () => {
    expectRejected(parseAgentTypeAction({ ...TARGET, text: "" }));
  });
});

describe("截图", () => {
  it("不带参数（视口）、整页、区域都合法", () => {
    expect(parseAgentScreenshotAction({ ...TARGET })).toMatchObject({ ok: true, value: TARGET });
    expect(parseAgentScreenshotAction({ ...TARGET, fullPage: true })).toMatchObject({ ok: true, value: { fullPage: true } });
    expect(parseAgentScreenshotAction({ ...TARGET, region: { x: 0, y: 0, width: 10, height: 20 } }))
      .toMatchObject({ ok: true, value: { region: { x: 0, y: 0, width: 10, height: 20 } } });
  });

  it.each([
    ["fullPage 与 region 同时给", { fullPage: true, region: { x: 0, y: 0, width: 1, height: 1 } }],
    ["区域宽为 0", { region: { x: 0, y: 0, width: 0, height: 1 } }],
    ["区域高为负", { region: { x: 0, y: 0, width: 1, height: -1 } }],
    ["区域缺字段", { region: { x: 0, y: 0, width: 1 } }],
    ["区域不是对象", { region: "0,0,1,1" }],
    ["fullPage 不是布尔", { fullPage: 1 }],
    ["多余字段", { scale: 2 }],
  ])("%s：拒绝", (_label, fields) => {
    expectRejected(parseAgentScreenshotAction({ ...TARGET, ...fields }));
  });
});

describe("拖拽", () => {
  it("四个坐标都给：合法", () => {
    expect(parseAgentDragAction({ ...TARGET, fromX: 1, fromY: 2, toX: 30, toY: 40 }))
      .toMatchObject({ ok: true, value: { ...TARGET, fromX: 1, fromY: 2, toX: 30, toY: 40 } });
  });

  it.each([
    ["缺 toY", { fromX: 1, fromY: 2, toX: 3 }],
    ["fromX 不是数字", { fromX: "1", fromY: 2, toX: 3, toY: 4 }],
    ["toX 不是有限数", { fromX: 1, fromY: 2, toX: Number.NaN, toY: 4 }],
    ["多余字段", { fromX: 1, fromY: 2, toX: 3, toY: 4, ref: "e1" }],
  ])("%s：拒绝", (_label, fields) => {
    expectRejected(parseAgentDragAction({ ...TARGET, ...fields }));
  });

  it("目标不合法：拒绝（目标校验先于业务字段）", () => {
    expectRejected(parseAgentDragAction({ tabId: "browser:a1b2c3", webContentsId: 0, fromX: 1, fromY: 2, toX: 3, toY: 4 }));
  });
});

// —— 主进程按这些解析注册处理器 ——

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, payload: unknown) => Promise<any>>(),
  controller: {} as Record<string, ReturnType<typeof vi.fn>>,
}));
vi.mock("electron", () => ({ ipcMain: { handle: (name: string, fn: any) => mocks.handlers.set(name, fn) } }));
vi.mock("../apps/electron/main/browser/browser-runtime.js", () => ({ getBrowserAgentController: () => mocks.controller }));
vi.mock("../apps/electron/main/browser/browser-runtime", () => ({ getBrowserAgentController: () => mocks.controller }));

import { registerBrowserAgentIpc } from "../apps/electron/main/ipc/browser-agent.ipc";

describe("主进程注册", () => {
  beforeEach(() => {
    mocks.handlers.clear();
    // 控制器替身：任何方法都返回成功的 Result，并记下收到的参数
    mocks.controller = new Proxy({} as Record<string, ReturnType<typeof vi.fn>>, {
      get: (target, key: string) => (target[key] ??= vi.fn(async () => ({ ok: true, data: null }))),
    });
    registerBrowserAgentIpc();
  });

  const invoke = (channel: string, payload: unknown) => {
    const handler = mocks.handlers.get(channel);
    expect(handler, `没有注册 ${channel}`).toBeDefined();
    return handler!({}, payload);
  };

  it("注册了拖拽命令 ftai_browser_agent_drag，解析后交给控制器的 drag", async () => {
    expect(await invoke("ftai_browser_agent_drag", { ...TARGET, fromX: 1, fromY: 2, toX: 3, toY: 4 })).toEqual({ ok: true, data: null });
    expect(mocks.controller.drag).toHaveBeenCalledWith(expect.objectContaining({ fromX: 1, fromY: 2, toX: 3, toY: 4 }));
  });

  it("拖拽载荷不合格：按 browser_agent_invalid_* 回给渲染进程，不调控制器", async () => {
    const result = await invoke("ftai_browser_agent_drag", { ...TARGET, fromX: 1 });
    expect(result.ok).toBe(false);
    expect(result.error.code).toMatch(/^browser_agent_invalid_/);
    expect(mocks.controller.drag).not.toHaveBeenCalled();
  });

  it("截图命令接受 fullPage、region（原来只认目标）", async () => {
    await invoke("ftai_browser_agent_screenshot", { ...TARGET, fullPage: true });
    await invoke("ftai_browser_agent_screenshot", { ...TARGET, region: { x: 0, y: 0, width: 5, height: 5 } });
    expect(mocks.controller.screenshot).toHaveBeenNthCalledWith(1, expect.objectContaining({ fullPage: true }));
    expect(mocks.controller.screenshot).toHaveBeenNthCalledWith(2, expect.objectContaining({ region: { x: 0, y: 0, width: 5, height: 5 } }));
  });

  it("悬停命令接受坐标（原来只认编号）", async () => {
    await invoke("ftai_browser_agent_hover", { ...TARGET, x: 3, y: 4 });
    expect(mocks.controller.hover).toHaveBeenCalledWith(expect.objectContaining({ x: 3, y: 4 }));
  });

  it("点击、滚动、逐字输入的新载荷交给控制器", async () => {
    await invoke("ftai_browser_agent_click", { ...TARGET, x: 1, y: 2 });
    await invoke("ftai_browser_agent_scroll", { ...TARGET, deltaX: 10 });
    await invoke("ftai_browser_agent_type", { ...TARGET, text: "a" });
    expect(mocks.controller.click).toHaveBeenCalledWith(expect.objectContaining({ x: 1, y: 2 }));
    expect(mocks.controller.scroll).toHaveBeenCalledWith(expect.objectContaining({ deltaX: 10 }));
    expect(mocks.controller.type).toHaveBeenCalledWith(expect.objectContaining({ text: "a" }));
  });
});
