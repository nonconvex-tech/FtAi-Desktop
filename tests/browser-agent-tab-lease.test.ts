import { test, expect } from "vitest";
import { canAgentCloseTab, planTurnEndCleanup } from "@/lib/browser/agent/browser-tab-lease.ts";

/**
 * 对话容器模型：标签页跟着对话走、跨轮次保留。
 * 轮次结束只挑出这一轮用过的标签页去断开调试、清掉「正在操作」，一个页面都不关；
 * agent 只能关自己开的标签页，用户的（含升级前没有来源记录的旧标签页）一律不能关。
 */

test("轮次结束：只挑出这一轮用过的标签页，不关页面，也不区分谁开的", () => {
  expect(planTurnEndCleanup([
    { tabId: "agent-used", turnId: "turn-1" },
    { tabId: "other-turn", turnId: "turn-0" },
    { tabId: "never-used", turnId: null },
    { tabId: "user-used", turnId: "turn-1" },
  ], "turn-1")).toStrictEqual(["agent-used", "user-used"]);
});

test("没有轮次 ID 时不处理任何标签页", () => {
  expect(planTurnEndCleanup([{ tabId: "a", turnId: "" }, { tabId: "b", turnId: null }], "")).toStrictEqual([]);
});

test("没有标签页时不产生动作", () => {
  expect(planTurnEndCleanup([], "turn-1")).toStrictEqual([]);
});

test("只有 agent 自己开的标签页能被 agent 关掉；用户的、旧数据里没有来源的都不能关", () => {
  expect(canAgentCloseTab("agent")).toBe(true);
  expect(canAgentCloseTab("user")).toBe(false);
  expect(canAgentCloseTab(undefined)).toBe(false);
});
