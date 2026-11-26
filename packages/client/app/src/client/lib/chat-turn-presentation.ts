import type { ChatBlock, Message } from "@/types";

/** 有 MCP App：mcpToolCall 条目只给带界面的调用（见 ChatItem）。 */
export function hasMcpAppBlocks(blocks: readonly ChatBlock[]): boolean {
  return blocks.some((block) => block.type === "tool" && block.item.type === "mcpToolCall");
}

/** 只依据明确阶段标记提前折叠；若后续又出现工具等活动，恢复完整轨迹以免隐藏工作。 */
export function canCollapseStreamingTrajectory(message: Message): boolean {
  const blocks = message.blocks ?? [];
  const last = blocks[blocks.length - 1];
  return message.status === "streaming"
    && last?.type === "text"
    && last.phase === "final_answer"
    && last.text.trim().length > 0
    // MCP App 的 Surface 不能因切换展示分支而卸载，否则 iframe 状态会丢失。
    && !hasMcpAppBlocks(blocks);
}

export interface PresentedChatMessage {
  message: Message;
  /** 最终回答开始或 turn 结束时，折入最终回答详情的前置片段。 */
  turnHistory: Message[];
  /** 同一 turn 仍在继续，当前片段不能显示时间、Fork 或独立“已处理”。 */
  turnContinues: boolean;
  /** 运行中 turn 的首段助手消息承载唯一“已处理”入口，并从整个 turn 起点持续计时。 */
  turnProgressAnchor: boolean;
  /** 折叠后的最终回答仍使用整个后端 turn 的起点计算处理时长。 */
  turnStartedAt?: number;
}

/**
 * 将持久消息投影成对话展示项。
 *
 * 持久层仍逐条保留 user/assistant 边界，确保引用、编辑和历史合并使用稳定 ID；只有展示层在
 * 最终回答开始或 turn 结束后把中间输入和前置输出折入最终回答，避免把一次运行误画成多个 turn。
 */
export function presentMessagesByBackendTurn(
  messages: readonly Message[],
): PresentedChatMessage[] {
  const indicesByTurn = new Map<string, number[]>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (!message?.turnId || (message.role !== "user" && message.role !== "assistant")) continue;
    const indices = indicesByTurn.get(message.turnId) ?? [];
    indices.push(index);
    indicesByTurn.set(message.turnId, indices);
  }

  const hidden = new Set<number>();
  const turnHistoryByFinalIndex = new Map<number, Message[]>();
  const turnStartedAtByIndex = new Map<number, number>();
  const continuingAssistantIndices = new Set<number>();
  const progressAnchorIndices = new Set<number>();

  for (const indices of indicesByTurn.values()) {
    const userIndices = indices.filter((index) => messages[index]?.role === "user");
    const assistantIndices = indices.filter((index) => messages[index]?.role === "assistant");
    if (userIndices.length < 2 || assistantIndices.length === 0) continue;

    const finalAssistantIndex = assistantIndices[assistantIndices.length - 1]!;
    const finalAssistant = messages[finalAssistantIndex]!;
    // 跨消息折叠会重建历史组件；任一片段含 MCP App 时，沿用整轮结束后再归并的行为。
    const collapseWhileStreaming = canCollapseStreamingTrajectory(finalAssistant)
      && !assistantIndices.some((index) => hasMcpAppBlocks(messages[index]!.blocks ?? []));
    if (finalAssistant.status === "streaming" && !collapseWhileStreaming) {
      for (const index of assistantIndices) continuingAssistantIndices.add(index);
      // 后续 userMessage 只改变输出目标，不创建新的处理状态。首段助手留在首条用户消息后，
      // 作为整个 active turn 唯一的“已处理”入口并持续计时。
      const firstFollowupUserIndex = userIndices[1]!;
      const progressAnchorIndex = assistantIndices.find((index) => index < firstFollowupUserIndex);
      if (progressAnchorIndex !== undefined) {
        progressAnchorIndices.add(progressAnchorIndex);
        turnStartedAtByIndex.set(
          progressAnchorIndex,
          Math.min(...indices.map((index) => messages[index]!.createdAt)),
        );
      }
      continue;
    }

    const openerUserIndex = userIndices[0]!;
    const historyIndices = indices.filter(
      (index) => index !== openerUserIndex && index !== finalAssistantIndex,
    );
    // 只改变展示投影；最终回答仍保持真实 streaming 状态，中间边界原样保存在 session.messages 中。
    for (const index of historyIndices) hidden.add(index);
    turnHistoryByFinalIndex.set(
      finalAssistantIndex,
      historyIndices.map((index) => messages[index]!),
    );
    turnStartedAtByIndex.set(
      finalAssistantIndex,
      Math.min(...indices.map((index) => messages[index]!.createdAt)),
    );
  }

  return messages.flatMap((message, index) => {
    if (hidden.has(index)) return [];
    return [{
      message,
      turnHistory: turnHistoryByFinalIndex.get(index) ?? [],
      turnContinues: continuingAssistantIndices.has(index),
      turnProgressAnchor: progressAnchorIndices.has(index),
      turnStartedAt: turnStartedAtByIndex.get(index),
    }];
  });
}
