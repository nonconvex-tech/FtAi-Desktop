/**
 * Goal 服务的 Rust 宿主实现（契约见 goal.service.ts；宿主自己发起的轮次由 chat.service.rust.ts 跟随显示）。宿主的 Goal
 * （protocol.ts 的 `GoalView`）换算成界面的，共用 chat-events.ts 的 `chatGoal`。
 *
 * - 状态：`goals.watch` 先给一次当前的，之后每次变更、每开始一轮、激活状态变化时再给；会话还没建出来时是 null。
 * - 写操作按 id 与修订号比较并交换，过期的修订被宿主拒绝。
 * - 创建时带上这段运行的会话设置（同发送），之后每一轮都用会话上的设置。
 */
import type { GoalService } from "@/services/goal.service";
import type { ChatGoal } from "@/types";
import { chatGoal } from "./chat-events";
import { presetOfMode } from "./permission-presets";
import type { GoalView } from "./protocol";
import { rustRequest, rustWatch } from "./rust-client";
import { onEachDevice } from "./remote-devices";

/** 宿主给的 Goal（没有时 null）换成界面的。 */
function goalOf(view: GoalView | null): ChatGoal | null {
  return view === null ? null : chatGoal(view);
}

/** 写操作带的修订。 */
function refOf(goal: ChatGoal): { id: string; revision: number } {
  return { id: goal.id, revision: goal.revision };
}

export const goalServiceRust: GoalService = {
  async get(sessionId) {
    return goalOf(await rustRequest<GoalView | null>("goals.get", { sessionId }));
  },

  watch(sessionId, handler) {
    return rustWatch<GoalView | null>("goals.watch", { sessionId }, (view) => { handler(goalOf(view)); });
  },

  // 本机与每台远程设备各订一份：会话 id 跨设备不撞，合在一起交出
  onChanged(handler) {
    const forward = ({ sessionId }: { sessionId: string }) => { handler(sessionId); };
    const stops = [
      rustWatch<{ sessionId: string }>("goals.changes", null, forward),
      onEachDevice((device) => rustWatch<{ sessionId: string }>("goals.changes", null, forward, device)),
    ];
    return () => { for (const stop of stops) stop(); };
  },

  async create(request) {
    await rustRequest("goals.create", {
      sessionId: request.sessionId,
      objective: request.objective,
      setup: {
        ...(request.cwd === undefined ? {} : { cwd: request.cwd }),
        permissionPreset: presetOfMode(request.permissionMode),
        provider: request.providerName,
        model: request.model,
        ...(request.effort === undefined ? {} : { reasoningEffort: request.effort }),
      },
    });
  },

  async edit(sessionId, goal, objective) {
    await rustRequest("goals.edit", { sessionId, ref: refOf(goal), objective });
  },

  async pause(sessionId, goal) {
    await rustRequest("goals.pause", { sessionId, ref: refOf(goal) });
  },

  async resume(sessionId, goal) {
    await rustRequest("goals.resume", { sessionId, ref: refOf(goal) });
  },

  async clear(sessionId, goal) {
    await rustRequest("goals.clear", { sessionId, ref: refOf(goal) });
  },
};
