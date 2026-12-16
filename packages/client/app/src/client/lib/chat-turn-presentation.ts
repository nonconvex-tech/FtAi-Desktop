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
  /** 插话把同一轮切成几段时，除最后一段外的助手片段：不显示复制、Fork、时间与停止标记，整轮的这些只在最后一段出现一次。 */
  turnContinues: boolean;
}

/**
 * 将持久消息投影成对话展示项。
 *
 * 插话把一轮切成「助手 → 插话 → 助手」：用户的每条消息都原样显示，不折进任何一段；每段助手各自折叠自己的过程。
 * 只有最后一段带整轮的复制、Fork 与时间。
 */
export function presentMessagesByBackendTurn(
  messages: readonly Message[],
): PresentedChatMessage[] {
  const lastAssistantByTurn = new Map<string, number>();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]!;
    if (message.turnId && message.role === "assistant") lastAssistantByTurn.set(message.turnId, index);
  }
  return messages.map((message, index) => ({
    message,
    turnContinues: message.role === "assistant" && !!message.turnId && lastAssistantByTurn.get(message.turnId) !== index,
  }));
}
