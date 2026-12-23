/**
 * 用户提交的消息在宿主收件箱里的位置。
 *
 * 宿主按位置记收件箱的变化（`agent/inbox/spliced`，同数组的 splice），取走时不写是哪一条，所以要从插入的那条起跟着算位置。
 */
import type { ContentBlock, InboxSplice } from "./session-events";

/** 一条用户提交的消息；`requestId` 是界面提交时给的。 */
export interface SubmittedMessage {
  requestId: string;
  content: readonly ContentBlock[];
}

export interface PendingMessage extends SubmittedMessage {
  target: InboxSplice["target"];
  index: number;
}

/** 收件箱的一次变化：变化之后还在里面的，与这次移走的。宿主注入的消息不记，但照样占位置。 */
export function spliceInbox(before: readonly PendingMessage[], change: InboxSplice): { pending: PendingMessage[]; removed: SubmittedMessage[] } {
  const end = change.start + (change.removedCount ?? 0);
  const pending: PendingMessage[] = [], removed: SubmittedMessage[] = [];
  for (const message of before) {
    if (message.target !== change.target || message.index < change.start) pending.push(message);
    else if (message.index < end) removed.push({ requestId: message.requestId, content: message.content });
    else pending.push({ ...message, index: message.index + change.inserted.length - (end - change.start) });
  }
  change.inserted.forEach(({ source, content }, offset) => {
    if (source.kind === "user" && typeof source.rpcId === "string") pending.push({ requestId: source.rpcId, content, target: change.target, index: change.start + offset });
  });
  return { pending, removed };
}
