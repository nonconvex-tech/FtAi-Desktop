// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";
import { applyLocale, getLocalePreference, type LocalePreference } from "./helpers/service-messages";
import {
  CHROME_TAB, SHOP, bridge, invoked, resultJson, seedSession, sendToolCall, stubPreload, turnIdOf,
} from "./helpers/browser-bridge-fixture";

/**
 * 参数校验先于要权限（不能让用户批准一个注定失败的动作），以及新参数的 IPC 载荷与截图结果形状。
 *
 * 工具注册在宿主插件上，宿主经 serve 流把调用推给界面；走真实执行接线：真实的 installBrowserToolBridge
 * 收宿主推来的调用，建真实的两个后端上下文，交给真实的工具入口；内置标签页在真实的右栏 Store 里。
 * 权限的判定与出卡都在宿主，界面只向宿主要权限（bridge.requestPermission）。替身：浏览器调用通道（browser-bridge-fixture）、
 * 预加载桥（主进程命令与 Chrome 通道）。
 *
 * 「宿主拒绝」一档（原来的「请求批准」模式出卡后拒掉）：参数合格的动作会向宿主要站点访问权限（对照用例证明这一点），
 * 不合格的必须在要权限之前就报 browser_invalid_params，details.field 指出参数，且不发任何主进程命令或 Chrome 动作。
 * 「宿主放行」一档看参数原样送到主进程 / 动作层、结果的形状。
 *
 * 编号与坐标都给或都不给时 details.field 指哪个参数不做逐项规定，这里接受相关参数中的任意一个。
 */

vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);

const BUILTIN_ACTION_CHANNELS = [
  "ftai_browser_agent_click", "ftai_browser_agent_hover", "ftai_browser_agent_scroll", "ftai_browser_agent_type",
  "ftai_browser_agent_screenshot", "ftai_browser_agent_drag", "ftai_browser_agent_snapshot",
];

/** 本对话里一个 agent 开的内置页，停在 shop.example（不是用户站点，动作要先过站点访问）。 */
function builtinTab(sessionId = "s1", webContentsId = 7): string {
  const panel = panelFixture;
  const tab = panel.openAgentBrowserTab(sessionId, turnIdOf(sessionId, 0));
  panel.updateBrowserTab(tab.id, { url: `${SHOP}/cart`, title: "购物车" });
  panel.attachBrowserGuest(tab.id, webContentsId);
  return tab.id;
}

/**
 * host 是宿主对权限请求的答复：decline 时拒绝（对应原来「请求批准」模式出卡后拒掉），allow 时放行。
 * run 交回这次调用向宿主要了几次权限（原来数的是站点卡张数）。
 */
function harness(host: "decline" | "allow" = "decline", routes: Parameters<typeof stubPreload>[0] = {}) {
  seedSession("s1");
  sessionFixture.currentSessionId = "s1";
  if (host === "decline") bridge.requestPermission.mockImplementation(async () => ({ result: "declined", decision: "decline" }));
  const { invoke } = stubPreload(routes);
  connectBrowserFixture();
  const builtin = builtinTab();
  const run = async (tool: string, args: Record<string, unknown>) => {
    const asked = bridge.requestPermission.mock.calls.length;
    const response = await sendToolCall({ sessionId: "s1", tool, args }).response();
    return { asks: bridge.requestPermission.mock.calls.length - asked, response, payload: resultJson(response) };
  };
  return { invoke, builtin, run };
}

let previousLocale: LocalePreference = "system";
beforeEach(() => {
  resetBrowserFixture();
  // 权限请求的 mock 跨用例保留（替身模块只装一次），每条用例从「宿主放行、没有记录」开始
  bridge.requestPermission.mockClear();
  bridge.requestPermission.mockImplementation(async () => ({ result: "allowed" }));
  (globalThis as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  previousLocale = getLocalePreference();
  applyLocale("zh-CN");
});
afterEach(() => {
  applyLocale(previousLocale);
  resetBrowserFixture();
  vi.unstubAllGlobals();
});

type Case = [label: string, tool: string, args: Record<string, unknown>, fields: string[]];
const cases = (tabId: string): Case[] => [
  ["点击：编号与坐标都给", "browser_click", { tabId, ref: "e1", x: 10, y: 20 }, ["ref", "x", "y"]],
  ["点击：编号与坐标都不给", "browser_click", { tabId }, ["ref", "x", "y"]],
  ["点击：只给 x 不给 y", "browser_click", { tabId, x: 10 }, ["x", "y"]],
  ["点击：x 不是数字", "browser_click", { tabId, x: "10", y: 20 }, ["x"]],
  ["悬停：编号与坐标都给", "browser_hover", { tabId, ref: "e1", x: 1, y: 2 }, ["ref", "x", "y"]],
  ["悬停：编号与坐标都不给", "browser_hover", { tabId }, ["ref", "x", "y"]],
  ["截图：fullPage 与 region 同时给", "browser_screenshot", { tabId, fullPage: true, region: { x: 0, y: 0, width: 10, height: 10 } }, ["fullPage", "region"]],
  ["截图：区域宽为 0", "browser_screenshot", { tabId, region: { x: 0, y: 0, width: 0, height: 10 } }, ["region"]],
  ["截图：区域高为负", "browser_screenshot", { tabId, region: { x: 0, y: 0, width: 10, height: -5 } }, ["region"]],
  ["截图：区域缺 height", "browser_screenshot", { tabId, region: { x: 0, y: 0, width: 10 } }, ["region"]],
  ["截图：fullPage 不是布尔值", "browser_screenshot", { tabId, fullPage: "yes" }, ["fullPage"]],
  ["滚动：deltaX、deltaY 都没给", "browser_scroll", { tabId }, ["deltaX", "deltaY"]],
  ["滚动：落点只给 x", "browser_scroll", { tabId, deltaY: 100, x: 5 }, ["x", "y"]],
  ["拖拽：缺 toY", "browser_drag", { tabId, fromX: 1, fromY: 2, toX: 3 }, ["toY"]],
  ["拖拽：fromX 不是数字", "browser_drag", { tabId, fromX: "1", fromY: 2, toX: 3, toY: 4 }, ["fromX"]],
];

describe("参数校验先于要权限：内置", () => {
  it("对照：参数合格的坐标点击会先向宿主要站点访问权限（证明下面「不要权限」不是因为本来就不要）", async () => {
    const f = harness("decline");
    const { asks } = await f.run("browser_click", { tabId: f.builtin, x: 10, y: 20 });
    expect(asks).toBe(1);
  });

  it.each(cases("BUILTIN").map(([label, tool, args, fields]) => [label, tool, args, fields] as const))(
    "%s：不要权限、不发命令，报 browser_invalid_params 并指出参数", async (_label, tool, args, fields) => {
      const f = harness("decline");
      const { asks, response, payload } = await f.run(tool, { ...args, tabId: f.builtin });
      expect(asks, "参数不合格时不能先向宿主要权限").toBe(0);
      expect(response.success).toBe(false);
      expect(payload.code).toBe("browser_invalid_params");
      expect(fields, `details.field 是 ${payload.details?.field}`).toContain(payload.details?.field);
      expect(invoked(f.invoke, ...BUILTIN_ACTION_CHANNELS), "不该发出任何主进程命令").toEqual([]);
    });
});

describe("参数校验先于要权限：Chrome", () => {
  it("对照：参数合格的坐标点击会先向宿主要站点访问权限", async () => {
    const f = harness("decline");
    const { asks } = await f.run("browser_click", { tabId: CHROME_TAB, x: 10, y: 20 });
    expect(asks).toBe(1);
  });

  it.each(cases(CHROME_TAB).map(([label, tool, args, fields]) => [label, tool, args, fields] as const))(
    "%s：不要权限、不调扩展，报 browser_invalid_params 并指出参数", async (_label, tool, args, fields) => {
      const f = harness("decline");
      const { asks, response, payload } = await f.run(tool, args);
      expect(asks).toBe(0);
      expect(response.success).toBe(false);
      expect(payload.code).toBe("browser_invalid_params");
      expect(fields, `details.field 是 ${payload.details?.field}`).toContain(payload.details?.field);
      expect(invoked(f.invoke, "browser_external_act", "browser_external_read", "browser_external_open")).toEqual([]);
    });
});

describe("新参数原样送到主进程（内置 IPC 载荷）", () => {
  it("坐标点击：载荷带 x、y 与按钮参数，不带 ref", async () => {
    const f = harness("allow");
    const { response } = await f.run("browser_click", { tabId: f.builtin, x: 10, y: 20, button: "right", clickCount: 2 });
    expect(response.success).toBe(true);
    const [payload] = invoked(f.invoke, "ftai_browser_agent_click");
    expect(payload).toMatchObject({ tabId: f.builtin, webContentsId: 7, x: 10, y: 20, button: "right", clickCount: 2 });
    expect(payload).not.toHaveProperty("ref");
  });

  it("坐标悬停：载荷带 x、y", async () => {
    const f = harness("allow");
    await f.run("browser_hover", { tabId: f.builtin, x: 3, y: 4 });
    expect(invoked(f.invoke, "ftai_browser_agent_hover")).toEqual([expect.objectContaining({ x: 3, y: 4 })]);
  });

  it("横向滚动与落点：载荷带 deltaX、x、y", async () => {
    const f = harness("allow");
    await f.run("browser_scroll", { tabId: f.builtin, deltaX: 120, x: 5, y: 6 });
    expect(invoked(f.invoke, "ftai_browser_agent_scroll")).toEqual([expect.objectContaining({ deltaX: 120, x: 5, y: 6 })]);
  });

  it("不带编号的逐字输入：载荷只有文本，不带 ref", async () => {
    const f = harness("allow");
    const { response } = await f.run("browser_type", { tabId: f.builtin, text: "你好" });
    expect(response.success).toBe(true);
    const [payload] = invoked(f.invoke, "ftai_browser_agent_type");
    expect(payload).toMatchObject({ text: "你好" });
    expect(payload).not.toHaveProperty("ref");
  });

  it("拖拽：走新命令 ftai_browser_agent_drag，载荷带起点终点", async () => {
    const f = harness("allow");
    const { response } = await f.run("browser_drag", { tabId: f.builtin, fromX: 1, fromY: 2, toX: 30, toY: 40 });
    expect(response.success).toBe(true);
    expect(invoked(f.invoke, "ftai_browser_agent_drag")).toEqual([expect.objectContaining({ tabId: f.builtin, webContentsId: 7, fromX: 1, fromY: 2, toX: 30, toY: 40 })]);
  });

  it("整页截图：载荷带 fullPage，并且发出时标签已挪进透明落点（armed）", async () => {
    let armedAtInvoke: boolean | "未调用" = "未调用";
    let tabIdForProbe = "";
    const f = harness("allow", {
      ftai_browser_agent_screenshot: () => {
        armedAtInvoke = isTabArmedForCapture(tabIdForProbe);
        return { ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 900, height: 760, scale: 1, kind: "fullPage", truncated: true, pageWidth: 1400, pageHeight: 10000 } };
      },
    });
    tabIdForProbe = f.builtin;
    await f.run("browser_screenshot", { tabId: f.builtin, fullPage: true });
    expect(invoked(f.invoke, "ftai_browser_agent_screenshot")).toEqual([expect.objectContaining({ fullPage: true })]);
    expect(armedAtInvoke).toBe(true);
  });

  it("区域截图：载荷带 region", async () => {
    const f = harness("allow");
    await f.run("browser_screenshot", { tabId: f.builtin, region: { x: 1, y: 2, width: 30, height: 40 } });
    expect(invoked(f.invoke, "ftai_browser_agent_screenshot")).toEqual([expect.objectContaining({ region: { x: 1, y: 2, width: 30, height: 40 } })]);
  });
});

describe("新参数原样送到 Chrome 动作层", () => {
  it.each([
    ["坐标点击", "browser_click", { x: 10, y: 20 }, { kind: "click", x: 10, y: 20 }],
    ["坐标悬停", "browser_hover", { x: 1, y: 2 }, { kind: "hover", x: 1, y: 2 }],
    ["横向滚动与落点", "browser_scroll", { deltaX: 50, x: 3, y: 4 }, { kind: "scroll", deltaX: 50, x: 3, y: 4 }],
    ["不带编号的逐字输入", "browser_type", { text: "ab" }, { kind: "type", text: "ab" }],
    ["拖拽", "browser_drag", { fromX: 1, fromY: 2, toX: 3, toY: 4 }, { kind: "drag", fromX: 1, fromY: 2, toX: 3, toY: 4 }],
    ["整页截图", "browser_screenshot", { fullPage: true }, { kind: "screenshot", fullPage: true }],
    ["区域截图", "browser_screenshot", { region: { x: 1, y: 2, width: 3, height: 4 } }, { kind: "screenshot", region: { x: 1, y: 2, width: 3, height: 4 } }],
  ] as const)("%s", async (_label, tool, args, expected) => {
    const f = harness("allow");
    const { response } = await f.run(tool, { tabId: CHROME_TAB, ...args });
    expect(response.success).toBe(true);
    const acts = invoked(f.invoke, "browser_external_act");
    expect(acts).toEqual([expect.objectContaining({ tabId: CHROME_TAB, ...expected })]);
    if (tool === "browser_click" || tool === "browser_hover" || tool === "browser_type") expect(acts[0]).not.toHaveProperty("ref");
  });
});

describe("截图结果的形状", () => {
  it("内置整页被窗口截断：结果带 kind、width、height、scale、truncated、pageWidth、pageHeight", async () => {
    const f = harness("allow", {
      ftai_browser_agent_screenshot: () => ({ ok: true, data: { dataUrl: "data:image/jpeg;base64,AAAA", width: 900, height: 760, scale: 1, kind: "fullPage", truncated: true, pageWidth: 1400, pageHeight: 10000 } }),
    });
    const { response } = await f.run("browser_screenshot", { tabId: f.builtin, fullPage: true });
    expect(response.contentItems[0]).toMatchObject({ type: "inputImage", imageUrl: "data:image/jpeg;base64,AAAA" });
    expect(resultJson({ contentItems: response.contentItems.slice(1) })).toEqual({
      status: "ok", kind: "fullPage", width: 900, height: 760, scale: 1, truncated: true, pageWidth: 1400, pageHeight: 10000,
    });
  });

  it("Chrome 区域截图：结果带 kind 为 region 与 scale", async () => {
    const f = harness("allow", {
      browser_external_act: () => ({ ok: true, data: { dataUrl: "data:image/jpeg;base64,BBBB", width: 1440, height: 880, scale: 4, kind: "region" } }),
    });
    const { response } = await f.run("browser_screenshot", { tabId: CHROME_TAB, region: { x: 0, y: 0, width: 360, height: 220 } });
    expect(resultJson({ contentItems: response.contentItems.slice(1) })).toEqual({ status: "ok", kind: "region", width: 1440, height: 880, scale: 4 });
  });

  it("视口截图：kind 为 viewport，没有整页字段", async () => {
    const f = harness("allow");
    const { response } = await f.run("browser_screenshot", { tabId: f.builtin });
    expect(resultJson({ contentItems: response.contentItems.slice(1) })).toEqual({ status: "ok", kind: "viewport", width: 100, height: 50, scale: 1 });
  });
});

describe("主进程报的坐标错误交给模型（两个新码，不要求停下来）", () => {
  it.each([
    ["screenshot_required", "browser_screenshot_required"],
    ["coordinate_out_of_range", "browser_coordinate_out_of_range"],
  ])("内置主进程报 browser_agent_%s → %s", async (internal, expected) => {
    const f = harness("allow", { ftai_browser_agent_click: () => ({ ok: false, error: { code: `browser_agent_${internal}` } }) });
    const { payload } = await f.run("browser_click", { tabId: f.builtin, x: 10, y: 20 });
    expect(payload.code).toBe(expected);
    expect(typeof payload.hint).toBe("string");
    expect(payload).not.toHaveProperty("nextStep");
  });

  it.each([
    ["screenshot_required", "browser_screenshot_required"],
    ["coordinate_out_of_range", "browser_coordinate_out_of_range"],
  ])("Chrome 动作层报 %s → %s", async (internal, expected) => {
    const f = harness("allow", { browser_external_act: () => ({ ok: false, error: { code: internal } }) });
    const { payload } = await f.run("browser_click", { tabId: CHROME_TAB, x: 10, y: 20 });
    expect(payload.code).toBe(expected);
    expect(typeof payload.hint).toBe("string");
    expect(payload).not.toHaveProperty("nextStep");
  });
});


describe("负数坐标不在要权限前拦下：越界由控制器判", () => {
  const NEGATIVE: [string, string, Record<string, unknown>][] = [
    ["点击 x 为负", "browser_click", { x: -5, y: 10 }],
    ["拖拽终点为负", "browser_drag", { fromX: 1, fromY: 2, toX: 3, toY: -1 }],
    ["区域起点为负", "browser_screenshot", { region: { x: -1, y: 0, width: 10, height: 10 } }],
  ];

  it.each(NEGATIVE)("内置 · %s：不报 browser_invalid_params，照常先向宿主要站点访问权限", async (_label, tool, args) => {
    const f = harness("decline");
    const { asks, payload } = await f.run(tool, { tabId: f.builtin, ...args });
    expect(payload.code).not.toBe("browser_invalid_params");
    expect(asks).toBe(1);
  });

  it.each(NEGATIVE)("内置 · %s：参数原样送到主进程，由主进程报越界", async (_label, tool, args) => {
    const channel = tool === "browser_click" ? "ftai_browser_agent_click" : tool === "browser_drag" ? "ftai_browser_agent_drag" : "ftai_browser_agent_screenshot";
    const f = harness("allow", { [channel]: () => ({ ok: false, error: { code: "browser_agent_coordinate_out_of_range" } }) });
    const { payload } = await f.run(tool, { tabId: f.builtin, ...args });
    expect(invoked(f.invoke, channel)).toEqual([expect.objectContaining(args)]);
    expect(payload.code).toBe("browser_coordinate_out_of_range");
  });

  it.each(NEGATIVE)("Chrome · %s：不报 browser_invalid_params，参数原样送到动作层", async (_label, tool, args) => {
    const f = harness("allow", { browser_external_act: () => ({ ok: false, error: { code: "coordinate_out_of_range" } }) });
    const { payload } = await f.run(tool, { tabId: CHROME_TAB, ...args });
    expect(payload.code).toBe("browser_coordinate_out_of_range");
    expect(invoked(f.invoke, "browser_external_act")).toEqual([expect.objectContaining(args)]);
  });
});
