import type { ChatAttachment, ChatReference, ChatSkill, Message, ReviewComment, Skill } from "@/types";
import { cloneChatReferences } from "./chat-reference.ts";
import { cloneReviewComments } from "./review-comment.ts";
import { resolveMessageSkills, skillGesturesToEditorTokens } from "./skill-gestures.ts";

const FORK_TITLE_SUFFIX = /^(.*)（(\d+)）$/u;

function splitForkTitle(title: string): { base: string; index: number | null } {
  const match = title.match(FORK_TITLE_SUFFIX);
  if (!match) return { base: title.trimEnd(), index: null };

  const index = Number(match[2]);
  if (!Number.isSafeInteger(index) || index < 1) {
    return { base: title.trimEnd(), index: null };
  }
  return { base: match[1].trimEnd(), index };
}

/** 为 fork 会话生成同名组内的下一个序号；从已有 fork 再分叉时仍沿用根标题。 */
export function nextForkSessionTitle(
  sourceTitle: string,
  existingTitles: readonly string[],
): string {
  const { base } = splitForkTitle(sourceTitle);
  let highestIndex = 0;

  for (const title of existingTitles) {
    const parsed = splitForkTitle(title);
    if (parsed.base === base && parsed.index !== null) {
      highestIndex = Math.max(highestIndex, parsed.index);
    }
  }

  return `${base}（${highestIndex + 1}）`;
}

function getLastUserMessage(messages: readonly Message[]): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === "user") return messages[index];
  }
  return undefined;
}

export function getLastUserMessageId(messages: readonly Message[]): string | null {
  return getLastUserMessage(messages)?.id ?? null;
}

/** 仅允许编辑当前会话中最后一条用户消息。 */
export function isLastUserMessage(messages: readonly Message[], messageId: string): boolean {
  return getLastUserMessageId(messages) === messageId;
}

/** 显示编辑按钮：最后一条用户消息，且宿主已经把它记进一轮。 */
export function showsMessageEdit(messages: readonly Message[], messageId: string): boolean {
  const last = getLastUserMessage(messages);
  return last?.id === messageId && !!last.turnId;
}

/** 历史消息编辑只复制并保留原附件，调用方不能传入一份可增删的编辑态列表。 */
export function cloneRetainedEditAttachments(
  message: Pick<Message, "attachments">,
): ChatAttachment[] {
  return message.attachments?.map((attachment) => ({ ...attachment })) ?? [];
}

/** 编辑期间只能引用目标用户消息之前的历史；自身及随后的回答不在新会话里，都拒绝。 */
export function canReferenceMessageBeforeEdit(
  messages: readonly Message[],
  editingMessageId: string,
  sourceMessageId: string,
): boolean {
  const editingIndex = messages.findIndex(
    (message) => message.id === editingMessageId && message.role === "user",
  );
  const sourceIndex = messages.findIndex((message) => message.id === sourceMessageId);
  return editingIndex >= 0 && sourceIndex >= 0 && sourceIndex < editingIndex;
}

export interface MessageEditDraft {
  content: string;
  references: ChatReference[];
  reviewComments: ReviewComment[];
  skills: ChatSkill[];
}

/** 编辑器始终从已发送消息创建独立草稿，取消时无需回滚主消息或 composer；行内 Skill 还原为可编辑 chip。 */
export function createMessageEditDraft(
  message: Message,
  availableSkills: readonly Skill[] = [],
  t: (key: string) => string = (key) => key,
): MessageEditDraft {
  const resolved = resolveMessageSkills(message.skills, availableSkills, t);
  const skills: ChatSkill[] = resolved
    .filter((item) => Boolean(item.path))
    .map((item) => ({
      id: item.path,
      name: item.name,
      displayName: item.displayName,
      path: item.path,
      scope: item.scope,
      pluginId: item.pluginId,
    }));
  return {
    content: skillGesturesToEditorTokens(message.content, resolved),
    references: cloneChatReferences(message.references ?? []),
    reviewComments: cloneReviewComments(message.reviewComments ?? []),
    skills,
  };
}

export function hasMessageEditPayload(draft: MessageEditDraft): boolean {
  return Boolean(
    draft.content.trim()
    || draft.references.length
    || draft.reviewComments.length
    || draft.skills.length,
  );
}

const forkable = new WeakMap<readonly Message[], ReadonlySet<string>>();

/**
 * 任意已完成的助手回答都可作为 fork 的历史边界；手动压缩不是一轮回答，宿主没有对应的分叉点。
 * 按消息数组缓存：每条回答都有一个分叉按钮各自来问，同一份消息只扫一遍（流式时每帧一份新数组）。
 */
export function getForkableAssistantMessageIds(messages: readonly Message[]): ReadonlySet<string> {
  const cached = forkable.get(messages);
  if (cached) return cached;
  const ids = new Set<string>();

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "assistant" && message.status === "done" && message.operation !== "compaction") {
      ids.add(message.id);
    }
  }

  forkable.set(messages, ids);
  return ids;
}

