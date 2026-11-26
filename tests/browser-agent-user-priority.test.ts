import { test, expect } from "vitest";
import {
  AGENT_ECHO_WINDOW_MS,
  isAgentInteractionEcho,
} from "@/lib/browser/agent/browser-user-priority.ts";

/**
 * 内置与 Chrome 两边都不再给用户让路（没有 checkUserPriority / USER_PRIORITY_WINDOW_MS）。
 * 这里只剩回声窗口 AGENT_ECHO_WINDOW_MS / isAgentInteractionEcho 的用例：判断页面跳转是不是用户自己去的站点还要用它。
 */

const NOW = 1_000_000;

test("Agent 刚发出写操作后到达的交互信号是回声，不算用户交互", () => {
  expect(isAgentInteractionEcho({ lastAgentActionAtMs: NOW - 200, nowMs: NOW })).toBe(true);
  expect(isAgentInteractionEcho({ lastAgentActionAtMs: NOW - AGENT_ECHO_WINDOW_MS, nowMs: NOW }))
    .toBe(false);
  expect(isAgentInteractionEcho({ lastAgentActionAtMs: null, nowMs: NOW })).toBe(false);
});
