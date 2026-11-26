import type { ComposerSession } from "@ftai/plugin-sdk/features";
import type { Session } from "@/types";

/**
 * 插件插槽看到的输入框会话。新对话是界面预先生成 id 的 pending 会话（发出首条消息时转正，id 不变）；
 * 侧聊按 `ephemeralKind` 认，它和新对话、主对话共用同一个输入框。
 * @param session - 输入框所属的会话。
 * @returns 只含插件需要的三个字段。
 */
export function composerSessionOf(session: Pick<Session, "id" | "pending" | "ephemeralKind">): ComposerSession {
  return { sessionId: session.id, isNew: session.pending === true, isSideChat: session.ephemeralKind === "sideChat" };
}
