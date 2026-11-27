import { test, expect } from "vitest";
import { canAgentCloseTab } from "@/lib/browser/agent/browser-tab-lease.ts";

/**
 * 对话容器模型：标签页跟着对话走；agent 只能关自己开的标签页，用户的（含升级前没有来源记录的旧标签页）一律不能关。
 * 轮末收尾的规则（关哪些、只释放哪些）见 browser-turn-end-plan.test.ts。
 */

test("只有 agent 自己开的标签页能被 agent 关掉；用户的、旧数据里没有来源的都不能关", () => {
  expect(canAgentCloseTab("agent")).toBe(true);
  expect(canAgentCloseTab("user")).toBe(false);
  expect(canAgentCloseTab(undefined)).toBe(false);
});
