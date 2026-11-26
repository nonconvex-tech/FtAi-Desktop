import { translate } from "@/i18n";
import { cloneReviewComments } from "@/lib/review-comment";
import { genId, nowMs } from "@/lib/utils";
import type { Message, Session } from "@/types";

/** worktree 创建失败卡的正文：标题、计划的工作树名称（有的话）与失败原因。 */
export function worktreeFailureNote(worktreeName: string | undefined, detail: string): string {
  return [
    translate("worktree.createFailedCardTitle"),
    worktreeName ? translate("worktree.cardName", { name: worktreeName }) : undefined,
    detail,
  ].filter((line): line is string => !!line).join("\n");
}

/**
 * 按本机保存的创建失败状态补回用户气泡与失败卡。
 *
 * 消息只在内存里，打开会话时从宿主还原；没发出去的首条消息与失败卡（带「重试」）都不在宿主的历史里。
 * 失败未解决前输入框一直锁住，少了失败卡就没有重试入口，会话再也发不了消息。气泡在前、失败卡在后，
 * 失败卡沿用记下的消息 id，重试时据此原位更新。
 * 直接改传入的 `session`（记下新分配的气泡 id）与 `messages`，调用方传可改的副本。
 * @returns 是否补回了消息（调用方据此落盘新分配的气泡 id）。
 */
export function restoreWorktreeFailureMessages(session: Session, messages: Message[]): boolean {
  const failure = session.worktreeCreationFailure;
  if (!failure) return false;
  let restored = false;
  const request = failure.request;
  if (request && !(request.userMessageId && messages.some((message) => message.id === request.userMessageId))) {
    // 原任务尚未交给宿主，重启后也沿用已持久化的输入身份；重试不能悄悄换成另一条用户消息。
    const userMessageId = request.userMessageId || genId("m-");
    const bubble: Message = {
      id: userMessageId,
      clientUserMessageId: userMessageId,
      sessionId: session.id,
      role: "user",
      content: request.content,
      attachments: request.attachments?.map((item) => ({ ...item })),
      references: request.references?.map((item) => ({ ...item })),
      reviewComments: cloneReviewComments(request.reviewComments ?? []),
      skills: request.skills?.map((item) => ({ ...item })),
      createdAt: nowMs(),
      status: "done",
    };
    const noteIndex = messages.findIndex((message) => message.id === failure.noteMessageId);
    if (noteIndex >= 0) messages.splice(noteIndex, 0, bubble);
    else messages.push(bubble);
    request.userMessageId = userMessageId;
    restored = true;
  }
  if (!messages.some((message) => message.id === failure.noteMessageId)) {
    messages.push({
      id: failure.noteMessageId,
      sessionId: session.id,
      role: "system",
      content: worktreeFailureNote(failure.worktreeName, failure.detail),
      systemNote: { kind: "worktreeCreateFailed" },
      createdAt: nowMs(),
      status: "done",
    });
    restored = true;
  }
  return restored;
}
