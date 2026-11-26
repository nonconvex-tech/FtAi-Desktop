import type { ChatUserInput } from "../types/index.ts";
import { cloneChatReferences } from "./chat-reference.ts";
import { cloneReviewComments } from "./review-comment.ts";

/**
 * 输入框里冻结的一次输入。排队或插话交给宿主后界面留一份：显示队列卡片、编辑时拉回输入框、
 * 宿主取出它开始运行时补上用户气泡，都用这一份，比按宿主记录还原的完整（本地附件路径、Skill 与引用来源）。
 */
export interface QueuedMessagePayload extends ChatUserInput {
  /** 保留 contenteditable 的原始序列化值，编辑拉回时才能还原 Skill chip 的准确位置。 */
  editorContent: string;
}

/** 队列卡片的一条：宿主队列里的消息，配上界面留的那份输入（没有时按宿主记录还原）。 */
export interface QueuedMessage {
  /** 宿主上的消息 id。 */
  id: string;
  clientUserMessageId?: string;
  /** 等着插进当前这一轮（插话），否则排在当前这一轮之后。 */
  steering: boolean;
  payload: QueuedMessagePayload;
}

export function cloneQueuedMessagePayload(payload: QueuedMessagePayload): QueuedMessagePayload {
  return {
    editorContent: payload.editorContent,
    content: payload.content,
    attachments: payload.attachments.map((item) => ({ ...item })),
    references: cloneChatReferences(payload.references),
    reviewComments: cloneReviewComments(payload.reviewComments),
    skills: payload.skills.map((item) => ({ ...item })),
  };
}

/**
 * 读取持久化的「运行时追加的消息」偏好（排队还是插话）。旧版把整个队列存在同一个键下，这里只取偏好：
 * 旧队列里的消息不再自动发出（队列改由宿主保存）。
 */
export function restoreQueueModeEnabled(value: unknown): boolean {
  const enabled = typeof value === "object" && value !== null ? (value as { queueModeEnabled?: unknown }).queueModeEnabled : undefined;
  return typeof enabled === "boolean" ? enabled : true;
}
