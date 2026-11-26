// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrowserFixture, sessionFixture, panelFixture, connectBrowserFixture, browserFixture, isTabArmedForCapture } from "./helpers/react-browser-bridge";
import { applyLocale, getLocalePreference, type LocalePreference } from "./helpers/service-messages";
import {
  CHROME_TAB, SHOP, callTool, completeTurn, invoked, resetHost, seedSession, stubPreload, turnIdOf,
} from "./helpers/browser-bridge-fixture";

/**
 * 轮次收尾的 store 与接线部分，以及 FtAi 侧的分组标题；接在宿主推来的轮末与重连上。
 *
 * - 宿主重启或连接断开后重新连上（新一代 serve 流）时：所有对话的内置 agent 标签按「这一轮结束」处理——断开调试、
 *   清掉 agentTurnId 与 agentControlling（光标、光晕、图标随之撤掉）；同时对用过 Chrome、那一轮还没收尾的对话做 Chrome 的
 *   一轮收尾（turn_end，带对话标题）。
 * - 一轮结束（宿主推来轮末）时内置所有用过的标签都释放，含 agent 自己开的页。
 * - 分组标题：Chrome 调用与 turn_end 带对话当前标题；取不到时用 session.newSession 的文案（中文「新会话」、英文 New chat）；
 *   标题在下一次 ⏳ / ✅ 切换时刷新（这一轮结束时用当时的标题）。
 *
 * 走真实接线：installBrowserToolBridge 订阅宿主推来的调用、轮末与重连；内置标签页在真实的右栏 Store 里。
 * 替身：浏览器调用通道（browser-bridge-fixture）、预加载桥。
 */

vi.mock("@/services/browser-tool-bridge.service", async () => (await import("./helpers/browser-bridge-stub")).bridgeModule);


const DETACH = "ftai_browser_agent_detach";
const TURN_END = "browser_external_turn_end";

/** 一个 agent 开的内置页（已挂上页面），停在 shop.example。 */
function agentTab(sessionId: string, webContentsId: number, turnId = turnIdOf(sessionId, 0)): string {
  const panel = panelFixture;
  const tab = panel.openAgentBrowserTab(sessionId, turnId);
  panel.updateBrowserTab(tab.id, { url: `${SHOP}/cart`, title: "购物车" });
  panel.attachBrowserGuest(tab.id, webContentsId);
  return tab.id;
}

function harness(sessions: Array<[string, string]> = [["s1", "季度复盘"], ["s2", "周报"]]) {
  for (const [id, title] of sessions) seedSession(id, { title });
  sessionFixture.currentSessionId = sessions[0]![0];
  const { invoke } = stubPreload();
  connectBrowserFixture();
  return { invoke, panel: panelFixture };
}

const controlState = (tabId: string) => {
  const tab = panelFixture.findBrowserTab(tabId);
  return { agentTurnId: tab?.agentTurnId, agentControlling: tab?.agentControlling ?? false };
};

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

describe("一轮结束：内置所有用过的标签都释放（含 agent 开的页）", () => {
  it("轮末后，本轮 agent 开的页与用过的用户页都不再处于 agent 控制状态", async () => {
    const { panel } = harness();
    const opened = agentTab("s1", 7, turnIdOf("s1", 1));
    panel.openBrowser("https://user.example/inbox", false);
    const userTab = panel.activeTabId!;
    panel.attachBrowserGuest(userTab, 8);
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_snapshot", args: { tabId: userTab } });
    expect(controlState(userTab).agentControlling).toBe(true);

    completeTurn("s1", 1);

    expect(controlState(opened)).toEqual({ agentTurnId: undefined, agentControlling: false });
    expect(controlState(userTab)).toEqual({ agentTurnId: undefined, agentControlling: false });
  });
});

describe("宿主重启或连接断开后重新连上：两边都按「这一轮结束」收尾", () => {
  it("所有对话的内置 agent 标签都释放并断开调试", async () => {
    const { invoke } = harness();
    const first = agentTab("s1", 7, turnIdOf("s1", 1));
    const second = agentTab("s2", 9, turnIdOf("s2", 9));
    expect(controlState(first).agentControlling).toBe(true);
    expect(controlState(second).agentControlling).toBe(true);

    await resetHost();

    expect(controlState(first)).toEqual({ agentTurnId: undefined, agentControlling: false });
    expect(controlState(second)).toEqual({ agentTurnId: undefined, agentControlling: false });
    expect(invoked(invoke, DETACH).map((params) => params.webContentsId).sort()).toEqual([7, 9]);
  });

  it("一轮中途断开（收不到轮末）：用过 Chrome 的对话都收到 Chrome 收尾，带各自的标题", async () => {
    const { invoke } = harness();
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    await callTool({ sessionId: "s2", turn: 9, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    expect(invoked(invoke, TURN_END)).toEqual([]);

    await resetHost();

    await vi.waitFor(() => expect(invoked(invoke, TURN_END).length).toBe(2));
    expect(invoked(invoke, TURN_END).sort((a, b) => a.conversationId.localeCompare(b.conversationId))).toEqual([
      { conversationId: "s1", title: "季度复盘" },
      { conversationId: "s2", title: "周报" },
    ]);
  });

  it("收尾之后重新连上，下一轮再用 Chrome 照常（收尾不留下拒绝状态）", async () => {
    const { invoke } = harness();
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    await resetHost();
    await vi.waitFor(() => expect(invoked(invoke, TURN_END).length).toBe(1));

    const response = await callTool({ sessionId: "s1", turn: 2, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    expect(response.success).toBe(true);
  });
});

describe("重连时的收尾范围", () => {
  it("只给用过 Chrome、那一轮还没收尾的对话发 turn_end；已经收尾的、只用了内置的都不发；内置 agent 标签照旧全部释放", async () => {
    const { invoke } = harness([["s1", "季度复盘"], ["s2", "周报"], ["s3", "月报"]]);
    // s1：这一轮（1）用过 Chrome，还在进行
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    // s2：上一轮（9）用过 Chrome，那一轮已经收尾
    await callTool({ sessionId: "s2", turn: 9, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    completeTurn("s2", 9);
    // s3：这一轮（3）只用了内置浏览器，还在进行
    const builtin = agentTab("s3", 11, turnIdOf("s3", 3));
    await callTool({ sessionId: "s3", turn: 3, tool: "browser_snapshot", args: { tabId: builtin } });
    expect(controlState(builtin).agentControlling).toBe(true);
    await vi.waitFor(() => expect(invoked(invoke, TURN_END).length).toBeGreaterThan(0));
    invoke.mockClear();

    await resetHost();

    await vi.waitFor(() => expect(invoked(invoke, TURN_END).length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(invoked(invoke, TURN_END)).toEqual([{ conversationId: "s1", title: "季度复盘" }]);
    expect(controlState(builtin)).toEqual({ agentTurnId: undefined, agentControlling: false });
  });

  it("没有任何对话在用 Chrome：重连时一个 turn_end 都不发，内置照旧释放", async () => {
    const { invoke } = harness();
    const tab = agentTab("s1", 7, turnIdOf("s1", 1));

    await resetHost();

    await vi.waitFor(() => expect(controlState(tab).agentControlling).toBe(false));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(invoked(invoke, TURN_END)).toEqual([]);
  });
});

describe("分组标题（FtAi 一侧）", () => {
  it("Chrome 调用带对话当前标题", async () => {
    const { invoke } = harness();
    await callTool({ sessionId: "s1", tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    expect(invoked(invoke, "browser_external_act")).toEqual([expect.objectContaining({ conversationId: "s1", title: "季度复盘" })]);
  });

  it("对话还没有标题：Chrome 调用用新对话默认标题的文案（中文「新会话」）", async () => {
    const { invoke } = harness([["s1", ""]]);
    await callTool({ sessionId: "s1", tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    expect(invoked(invoke, "browser_external_act")[0]).toMatchObject({ title: "新会话" });
    expect(invoked(invoke, "browser_external_group_list")[0]).toMatchObject({ title: "新会话" });
  });

  it("英文界面：没有标题时用 New chat", async () => {
    applyLocale("en-US");
    const { invoke } = harness([["s1", ""]]);
    await callTool({ sessionId: "s1", tool: "browser_open", args: { url: `${SHOP}/`, browser: "chrome" } });
    expect(invoked(invoke, "browser_external_open")[0]).toMatchObject({ title: "New chat" });
  });

  it("一轮结束：turn_end 带对话当前标题", async () => {
    const { invoke } = harness();
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_read", args: { tabId: CHROME_TAB } });
    completeTurn("s1", 1);
    await vi.waitFor(() => expect(invoked(invoke, TURN_END)).toEqual([{ conversationId: "s1", title: "季度复盘" }]));
  });

  it("第一轮时叫「新会话」，之后自动生成了标题——这一轮结束时 turn_end 带的是新标题", async () => {
    const { invoke } = harness([["s1", ""]]);
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_snapshot", args: { tabId: CHROME_TAB } });
    expect(invoked(invoke, "browser_external_act")[0]).toMatchObject({ title: "新会话" });
    sessionFixture.getSessionById("s1")!.title = "差旅报销流程";

    completeTurn("s1", 1);

    await vi.waitFor(() => expect(invoked(invoke, TURN_END)).toEqual([{ conversationId: "s1", title: "差旅报销流程" }]));
  });

  it("没有标题的对话一轮结束：turn_end 用「新会话」", async () => {
    const { invoke } = harness([["s1", ""]]);
    await callTool({ sessionId: "s1", turn: 1, tool: "browser_read", args: { tabId: CHROME_TAB } });
    completeTurn("s1", 1);
    await vi.waitFor(() => expect(invoked(invoke, TURN_END)).toEqual([{ conversationId: "s1", title: "新会话" }]));
  });
});
