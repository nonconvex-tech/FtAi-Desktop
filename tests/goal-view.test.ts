import { describe, expect, it } from "vitest";
import type { GoalView } from "@/services/rust/protocol";
import { chatGoal } from "@/services/rust/chat-events";

describe("宿主的 Goal 换成界面的", () => {
  it("轮数、上限、受阻原因与宿主是否在安排轮次", () => {
    const view = {
      id: "g1",
      revision: 3,
      objective: "把测试跑通",
      phase: "blocked",
      blockedReason: { code: "round-limit", message: "已用完 256 轮" },
      maxGoalRounds: 256,
      roundsStarted: 256,
      createdAt: 1,
      updatedAt: 2,
      activation: "disarmed",
    } as unknown as GoalView;
    expect(chatGoal(view)).toEqual({
      id: "g1",
      revision: 3,
      objective: "把测试跑通",
      phase: "blocked",
      blockedReason: "已用完 256 轮",
      roundsStarted: 256,
      maxRounds: 256,
      armed: false,
    });
    expect(chatGoal({ ...view, phase: "active", blockedReason: undefined, activation: "armed" } as unknown as GoalView)).toMatchObject({ phase: "active", armed: true });
  });
});
