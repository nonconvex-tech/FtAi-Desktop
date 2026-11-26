// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture, waitForBrowserFixture } from "./helpers/react-browser-bridge";
import { applyLocale, getLocalePreference, type LocalePreference } from "./helpers/service-messages";
import { AGENT_ECHO_WINDOW_MS, isAgentInteractionEcho } from "@/lib/browser/agent/browser-user-priority";
import {
  CHROME_TAB, SHOP, bridge, invoked, resultJson, seedSession, sendToolCall, stubPreload, turnIdOf,
} from "./helpers/browser-bridge-fixture";

/**
 * 不再让路，以及坐标动作不该变的部分。
 *
 * 不再让路：用户刚操作过页面，agent 的写动作立即执行、不等待，也不报「用户正在操作」；
 * 回声窗口 AGENT_ECHO_WINDOW_MS / isAgentInteractionEcho 保留（用户站点判断还在用）。
 *
 * 不该变的：坐标动作同样受站点核对约束——审批时的站点随坐标动作一起下发（主进程 / 动作层执行前核对，跳站报 browser_page_navigated），
 * 也同样先过站点访问权限。权限的判定（请求批准 / 替我审批 / 名单、出卡）在宿主插件，界面只向宿主要权限
 * （bridge.requestPermission，缺省放行）；这里只看界面有没有为坐标动作向宿主要权限、要的是哪个站点。
 * 「侧边对话没有浏览器工具」「命令行、MCP 的审批」由既有测试覆盖，这里不重复。
 *
 * 走真实执行接线（installBrowserToolBridge）与真实的右栏 Store；替身：浏览器调用通道（browser-bridge-fixture）、预加载桥。
 */

vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);


function harness() {
  seedSession("s1");
  sessionFixture.currentSessionId = "s1";
  const { invoke } = stubPreload();
  connectBrowserFixture();
  const panel = panelFixture;
  /** 用户自己在右栏开的页（停在用户站点上），已挂上页面。 */
  panel.openBrowser("https://user.example/inbox", false);
  const userTab = panel.activeTabId!;
  panel.attachBrowserGuest(userTab, 7);
  /** agent 开的页，停在 shop.example。 */
  const agent = panel.openAgentBrowserTab("s1", turnIdOf("s1", 0));
  panel.updateBrowserTab(agent.id, { url: `${SHOP}/cart` });
  panel.attachBrowserGuest(agent.id, 8);
  const run = async (tool: string, args: Record<string, unknown>) => {
    const response = await sendToolCall({ sessionId: "s1", tool, args }).response();
    return { response, payload: resultJson(response) };
  };
  return { invoke, panel, userTab, agentTab: agent.id, run };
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

describe("不再让路", () => {
  it("用户刚在内置页面里操作过（宿主收到焦点信号），agent 的点击立即执行，不等待、不报「用户正在操作」", async () => {
    const f = harness();
    // 旧的让路信号入口（已删除）：还在的话就照旧打上「用户刚操作过」，删了就什么都不做
    (f.panel as unknown as Record<string, ((tabId: string) => void) | undefined>).markBrowserUserInteraction?.(f.userTab);

    const started = Date.now();
    const { response, payload } = await f.run("browser_click", { tabId: f.userTab, ref: "e1" });
    const elapsed = Date.now() - started;

    expect(payload.code).not.toBe("browser_user_busy");
    expect(response.success).toBe(true);
    expect(elapsed, `点击等了 ${elapsed}ms 才执行`).toBeLessThan(1_000);
    expect(invoked(f.invoke, "ftai_browser_agent_click")).toHaveLength(1);
  });

  it("连续几次写动作（填写、按键、滚动）都不等待", async () => {
    const f = harness();
    (f.panel as unknown as Record<string, ((tabId: string) => void) | undefined>).markBrowserUserInteraction?.(f.userTab);

    const started = Date.now();
    await f.run("browser_fill", { tabId: f.userTab, ref: "e2", text: "a" });
    await f.run("browser_press", { tabId: f.userTab, key: "Enter" });
    await f.run("browser_scroll", { tabId: f.userTab, deltaY: 300 });

    expect(Date.now() - started).toBeLessThan(1_500);
  });

  it("Chrome 上同样不让路（Chrome 从来没有让路，回归）", async () => {
    const f = harness();
    const started = Date.now();
    const { response } = await f.run("browser_click", { tabId: CHROME_TAB, ref: "e1" });
    expect(response.success).toBe(true);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it("回声窗口保留：agent 动作后 1.5 秒内的宿主信号算回声（用户站点判断在用）", () => {
    expect(AGENT_ECHO_WINDOW_MS).toBe(1_500);
    expect(isAgentInteractionEcho({ lastAgentActionAtMs: 1_000, nowMs: 2_000 })).toBe(true);
    expect(isAgentInteractionEcho({ lastAgentActionAtMs: 1_000, nowMs: 2_500 })).toBe(false);
    expect(isAgentInteractionEcho({ lastAgentActionAtMs: null, nowMs: 2_000 })).toBe(false);
  });
});

describe("坐标动作同样受站点核对约束", () => {
  it("内置：坐标点击把审批时的站点随命令下发（主进程执行前核对，跳站报 browser_page_navigated）", async () => {
    const f = harness();
    await f.run("browser_click", { tabId: f.agentTab, x: 10, y: 20 });
    const [payload] = invoked(f.invoke, "ftai_browser_agent_click");
    expect(payload).toMatchObject({ x: 10, y: 20, expectedOrigin: SHOP });
  });

  it("内置：拖拽、坐标悬停、带落点的滚动同样带上站点", async () => {
    const f = harness();
    await f.run("browser_drag", { tabId: f.agentTab, fromX: 1, fromY: 2, toX: 3, toY: 4 });
    await f.run("browser_hover", { tabId: f.agentTab, x: 1, y: 2 });
    await f.run("browser_scroll", { tabId: f.agentTab, deltaX: 10, x: 1, y: 2 });
    expect(invoked(f.invoke, "ftai_browser_agent_drag")[0]).toMatchObject({ expectedOrigin: SHOP });
    expect(invoked(f.invoke, "ftai_browser_agent_hover")[0]).toMatchObject({ expectedOrigin: SHOP });
    expect(invoked(f.invoke, "ftai_browser_agent_scroll")[0]).toMatchObject({ expectedOrigin: SHOP });
  });

  it("内置：主进程核对出页面已跳到别的站点（page_navigated）→ 模型看到 browser_page_navigated", async () => {
    const f = harness();
    await waitForBrowserFixture();
    f.invoke.mockImplementation(async (channel: string) => (channel === "ftai_browser_agent_click"
      ? { ok: false, error: { code: "browser_agent_page_navigated" } }
      : { ok: true, data: {} }));
    const { payload } = await f.run("browser_click", { tabId: f.agentTab, x: 10, y: 20 });
    expect(payload.code).toBe("browser_page_navigated");
  });

  it("Chrome：坐标点击、拖拽把审批时的站点随动作下发", async () => {
    const f = harness();
    await f.run("browser_click", { tabId: CHROME_TAB, x: 10, y: 20 });
    await f.run("browser_drag", { tabId: CHROME_TAB, fromX: 1, fromY: 2, toX: 3, toY: 4 });
    const acts = invoked(f.invoke, "browser_external_act");
    expect(acts.find((params) => params.kind === "click")).toMatchObject({ x: 10, y: 20, expectedOrigin: SHOP });
    expect(acts.find((params) => params.kind === "drag")).toMatchObject({ expectedOrigin: SHOP });
  });

  // 原来按「请求批准」模式数站点卡；判定与出卡移到宿主插件后，这里改为看界面为坐标动作向宿主要的访问权限。
  // 授权按「对话 + 站点」记在宿主上，界面每次都问，所以点击与拖拽仍各自单独一条
  it("没批准过的站点上按坐标点击：先向宿主要这个站点的访问权限", async () => {
    const f = harness();
    await f.run("browser_click", { tabId: f.agentTab, x: 10, y: 20 });
    expect(bridge.requestPermission).toHaveBeenCalledTimes(1);
    expect(bridge.requestPermission.mock.calls[0]![1]).toEqual({ kind: "access", origin: SHOP, url: `${SHOP}/cart`, browser: "builtin" });
  });

  it("没批准过的站点上拖拽（Chrome）：先向宿主要这个站点的访问权限", async () => {
    const f = harness();
    await f.run("browser_drag", { tabId: CHROME_TAB, fromX: 1, fromY: 2, toX: 3, toY: 4 });
    expect(bridge.requestPermission).toHaveBeenCalledTimes(1);
    expect(bridge.requestPermission.mock.calls[0]![1]).toEqual({ kind: "access", origin: SHOP, url: `${SHOP}/cart`, browser: "chrome" });
  });

  it("用户站点上的坐标点击不问", async () => {
    const f = harness();
    await f.run("browser_click", { tabId: f.userTab, x: 10, y: 20 });
    expect(bridge.requestPermission).not.toHaveBeenCalled();
    expect(invoked(f.invoke, "ftai_browser_agent_click")).toHaveLength(1);
  });
});
