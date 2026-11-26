import { test, expect } from "vitest";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";
import {
  composerVisibleGoal,
  goalDisplayStatus,
  goalToggleAction,
} from "@/components/app/chat/goal-status.ts";
import type { ChatGoal } from "@/types";

function goal(phase: ChatGoal["phase"], overrides: Partial<ChatGoal> = {}): ChatGoal {
  return {
    id: "g1",
    revision: 1,
    objective: "ship it",
    phase,
    roundsStarted: 3,
    maxRounds: 256,
    armed: phase === "active",
    ...overrides,
  };
}

test("/goal 命令与草稿胶囊的中英文文案键集合一致", () => {
  const expectedKeys = [
    "goalCommandDescription",
    "goalCommandTitle",
    "goalDraftCancel",
    "goalDraftLabel",
    "goalDraftTooltip",
    "goalStartFailed",
    "sendAsGoal",
  ].sort();
  const goalKeys = (messages: typeof zhCN) => Object.keys(messages.chat.composer)
    .filter((key) => key.startsWith("goal") || key === "sendAsGoal")
    .sort();

  expect(goalKeys(zhCN)).toStrictEqual(expectedKeys);
  expect(goalKeys(enUS)).toStrictEqual(expectedKeys);
  expect(Object.keys(zhCN.chat.goal)).toStrictEqual(Object.keys(enUS.chat.goal));
  expect(Object.keys(zhCN.chat.goal.status)).toStrictEqual(Object.keys(enUS.chat.goal.status));
});

test("状态栏的状态：进行中的 Goal 宿主没在安排轮次时是未激活", () => {
  expect(goalDisplayStatus(goal("active"))).toBe("active");
  expect(goalDisplayStatus(goal("active", { armed: false }))).toBe("inactive");
  expect(goalDisplayStatus(goal("paused"))).toBe("paused");
  expect(goalDisplayStatus(goal("blocked"))).toBe("blocked");
});

test("宿主在运行的可以暂停；暂停、受阻与未激活的可以继续，轮数用完与已完成的不行", () => {
  expect(goalToggleAction(goal("active"))).toBe("pause");
  expect(goalToggleAction(goal("active", { armed: false }))).toBe("resume");
  expect(goalToggleAction(goal("paused"))).toBe("resume");
  expect(goalToggleAction(goal("blocked"))).toBe("resume");
  expect(goalToggleAction(goal("blocked", { roundsStarted: 256 }))).toBeNull();
  expect(goalToggleAction(goal("complete"))).toBeNull();
});

test("输入框上方不显示已完成的 Goal", () => {
  expect(composerVisibleGoal(null)).toBeNull();
  expect(composerVisibleGoal(goal("complete"))).toBeNull();
  expect(composerVisibleGoal(goal("paused"))?.phase).toBe("paused");
});
