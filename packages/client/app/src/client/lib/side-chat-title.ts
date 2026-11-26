import type { Message } from "@/types";

/** 侧聊标签标题最多取的字数。 */
const SIDE_CHAT_TITLE_CHARS = 16;

/**
 * 侧聊标签的标题：第一条用户消息的前几个字（空白折成一个空格，按字符截取不拆开 emoji）。
 * 还没有发消息、或第一条消息没有文字时为空串，由标签栏显示通用名称。
 */
export function sideChatTitle(messages: readonly Message[]): string {
  const text = messages.find((message) => message.role === "user")?.content.replace(/\s+/g, " ").trim() ?? "";
  return Array.from(text).slice(0, SIDE_CHAT_TITLE_CHARS).join("");
}
