/**
 * 跟踪用户提交的消息在宿主收件箱里的去向。
 *
 * 宿主按位置记收件箱的变化（`agent/inbox/spliced`，同数组的 splice），取走时不写是哪一条，所以要从插入的那条起跟着算位置。
 * 只跟踪看着插入的消息：起点之前就在队列里的不认识，也不影响算位置。
 */
import type { ContentBlock, InboxSplice } from "./session-events";

/** 一条用户提交的消息；`requestId` 是界面提交时给的。 */
export interface ClaimedMessage {
  requestId: string;
  content: readonly ContentBlock[];
}

export class InboxClaims {
  /** 还在收件箱里的，键是 requestId。 */
  private readonly pending = new Map<string, { target: InboxSplice["target"]; index: number; content: readonly ContentBlock[] }>();
  /** 已经离开收件箱的；放回来时去掉。 */
  private readonly gone = new Set<string>();
  /** 离开收件箱、交给了某一轮的（不含用户删掉的）。 */
  private readonly claimed = new Map<string, ClaimedMessage>();

  splice(change: InboxSplice): void {
    const removed = change.removedCount ?? 0;
    for (const [requestId, place] of this.pending) {
      if (place.target !== change.target || place.index < change.start) continue;
      if (place.index >= change.start + removed) {
        place.index += change.inserted.length - removed;
        continue;
      }
      this.pending.delete(requestId);
      this.gone.add(requestId);
      if (change.outcome !== "canceled") this.claimed.set(requestId, { requestId, content: place.content });
    }
    change.inserted.forEach(({ source, content }, offset) => {
      if (source.kind !== "user" || typeof source.rpcId !== "string") return;
      this.pending.set(source.rpcId, { target: change.target, index: change.start + offset, content });
      this.gone.delete(source.rpcId);
      this.claimed.delete(source.rpcId);
    });
  }

  /** 这条消息进过收件箱，现在不在里面了。 */
  left(requestId: string): boolean {
    return this.gone.has(requestId);
  }

  /** 取出这一轮认领的，下一轮重新记。 */
  takeClaimed(): ClaimedMessage[] {
    const messages = [...this.claimed.values()];
    this.claimed.clear();
    return messages;
  }
}
