import type { ChatGoal } from "@/types";

/** 还没完成的 Goal：状态栏只展示这些，已完成的不进入状态栏。 */
export type OpenGoal = ChatGoal & { phase: Exclude<ChatGoal["phase"], "complete"> };

export type GoalToggleAction = "pause" | "resume";

/** 状态栏上的状态：进行中的 Goal 宿主没在安排轮次时（重启、恢复会话或出错之后）是「未激活」。 */
export type GoalDisplayStatus = "active" | "inactive" | "paused" | "blocked";

export function goalDisplayStatus(goal: OpenGoal): GoalDisplayStatus {
  if (goal.phase === "active") return goal.armed ? "active" : "inactive";
  return goal.phase;
}

/**
 * 宿主在运行的可以暂停；暂停、受阻与未激活的可以继续，轮数用完的除外（宿主要求先提高轮数上限）。
 */
export function goalToggleAction(goal: ChatGoal): GoalToggleAction | null {
  if (goal.phase === "complete") return null;
  if (goal.phase === "active" && goal.armed) return "pause";
  return goal.roundsStarted < goal.maxRounds ? "resume" : null;
}

/** 已完成的 Goal 不再占用输入框上方的状态栏。 */
export function composerVisibleGoal(goal: ChatGoal | null | undefined): OpenGoal | null {
  return goal && isOpenGoal(goal) ? goal : null;
}

function isOpenGoal(goal: ChatGoal): goal is OpenGoal {
  return goal.phase !== "complete";
}

/**
 * 界面展示的续跑轮数：宿主的 `roundsStarted` 仅统计自动续跑轮次，创建后尚未进入自动续跑
 * （例如模型在用户首轮直接调用 `create_goal` 执行期间）为 0，界面不显示「第 0 轮」或「共 0 轮」。
 */
export function goalVisibleRounds(roundsStarted: number): number | null {
  return roundsStarted > 0 ? roundsStarted : null;
}
