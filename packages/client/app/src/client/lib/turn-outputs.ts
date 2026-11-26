import type { Message, TurnOutput } from "@/types";

/**
 * 一轮的产出挂在这一轮最后一条助手消息上（插话把一轮分成几段时，卡片跟在收尾的那段后面）。
 * @param messages - 会话的消息。
 * @param turnId - 轮次 id。
 * @returns 这条助手消息；还没有时为 undefined。
 */
export function assistantForTurn(messages: readonly Message[], turnId: string): Message | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "assistant" && message.turnId === turnId) return message;
  }
  return undefined;
}

/**
 * 把宿主的产出写到消息上。同一条事件可能经实时跟随与当前会话的订阅各到一次，所以按事件序号幂等：
 * 改动记录以序号大的为准（同一轮记录多次时后一条取代前一条，包括取代成空列表），交付文件按事件去重；
 * 行情卡片快照同一张卡以先到的为准（宿主也只留第一次写的）。
 * @param message - 这一轮的助手消息。
 * @param output - 产出。
 */
export function applyTurnOutput(message: Message, output: TurnOutput): void {
  if (output.kind === "stockCard") {
    const snapshots = message.stockCardSnapshots ?? [];
    if (snapshots.some((entry) => entry.cardId === output.snapshot.cardId)) return;
    message.stockCardSnapshotVersion = 1;
    message.stockCardSnapshots = [...snapshots, output.snapshot].sort((left, right) => left.cardIndex - right.cardIndex);
    return;
  }
  if (output.kind === "changes") {
    if (message.turnChanges === undefined || message.turnChanges.seq <= output.changes.seq) message.turnChanges = output.changes;
    return;
  }
  const kept = (message.presentedFiles ?? []).filter((file) => file.seq !== output.seq);
  message.presentedFiles = [...kept, ...output.files].sort((left, right) => left.seq - right.seq);
}
