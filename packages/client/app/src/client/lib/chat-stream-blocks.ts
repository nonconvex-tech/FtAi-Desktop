import type { ChatBlock, ChatErrorInfo, ChatItem, Message, MessagePhase, ToolLifecycleEvent } from "@/types";
import { markMessageInterrupted } from "@/lib/chat-interruption";
import { nowMs } from "@/lib/utils";

/*
 * 流式事件归并成助手消息的 block 序列，普通发送、Goal 自动轮次与上下文压缩共用。
 * 按后端事件到达顺序穿插 text/reasoning/tool：同类型连续事件续拼到末尾 block，
 * 跨类型切换则新开 block，自然形成穿插。
 *
 * 这里的函数可以对传入的数组增删、按下标替换元素，但不原地修改已有元素：流式时数组是新的副本，
 * 元素仍与界面上的旧快照共享（editMessage 写时复制），没改动的 block 保持引用，渲染才能跳过它们。
 */

function lastBlock(blocks: ChatBlock[]): ChatBlock | undefined {
  return blocks[blocks.length - 1];
}

function lastIndexOf(blocks: readonly ChatBlock[], match: (block: ChatBlock) => boolean): number {
  for (let index = blocks.length - 1; index >= 0; index--) if (match(blocks[index]!)) return index;
  return -1;
}

export function clearRetryStateOnRecovery(message: Message) {
  if (message.retryState?.status !== "retrying") return;
  message.retryState = undefined;
}

export function finalizeAssistantMessage(message: Message, gotDone: boolean, aborted: boolean) {
  const fallbackEndedAt = nowMs();
  if (message.status === "streaming") {
    if (gotDone) {
      message.status = "done";
      message.endedAt = fallbackEndedAt;
      message.interruption = undefined;
    } else {
      markMessageInterrupted(message, aborted ? "user" : "streamEnded", fallbackEndedAt);
    }
  } else {
    message.endedAt ??= fallbackEndedAt;
  }

  const endedAt = message.endedAt;
  message.lastActivityAt = endedAt;
  message.hiddenReasoningStartedAt = undefined;
  const blocks = message.blocks ?? [];
  let hasUncommittedStreamingTool = false;
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.type === "reasoning" && !block.endedAt) blocks[index] = { ...block, endedAt };
    else if (block.type === "tool" && "streamingInput" in block.item && block.item.streamingInput !== undefined) {
      hasUncommittedStreamingTool = true;
    }
  }
  // 流式阶段建出、但尚未落盘为持久 tool/call 的工具占位在轮次中止或结束时移除，与历史还原保持一致。
  if (hasUncommittedStreamingTool) {
    message.blocks = blocks.filter(
      (block) => !(block.type === "tool" && "streamingInput" in block.item && block.item.streamingInput !== undefined),
    );
  }
  if (message.status === "stopped") message.retryState = undefined;
}

export function updateRetryState(
  message: Message,
  event: {
    error: ChatErrorInfo
    attempt?: number
    maxAttempts?: number
    discardItemIds?: string[]
  },
) {
  const updatedAt = nowMs();
  const previous = message.retryState;
  message.hiddenReasoningStartedAt = undefined;
  const discardItemIds = new Set(event.discardItemIds ?? []);
  if (discardItemIds.size && message.blocks) {
    message.blocks = message.blocks.filter(
      (block) =>
        !(
          ((block.type === "text" || block.type === "reasoning") &&
            block.itemId &&
            discardItemIds.has(block.itemId)) ||
          (block.type === "tool" && discardItemIds.has(block.item.id))
        ),
    );
    message.content = message.blocks
      .filter((block): block is Extract<ChatBlock, { type: "text" }> => block.type === "text")
      .map((block) => block.text)
      .join("");
    message.reasoning = message.blocks
      .filter(
        (block): block is Extract<ChatBlock, { type: "reasoning" }> => block.type === "reasoning",
      )
      .map((block) => block.text)
      .join("");
  }
  message.retryState = {
    status: "retrying",
    attempt: event.attempt ?? (previous?.attempt ? previous.attempt + 1 : 1),
    maxAttempts: event.maxAttempts ?? previous?.maxAttempts,
    error: event.error,
    startedAt: previous?.startedAt ?? updatedAt,
    updatedAt,
  };
}

export function appendTerminalError(
  message: Message,
  error: ChatErrorInfo,
) {
  const endedAt = nowMs();
  const retryCount = message.retryState?.attempt;
  if (message.retryState) {
    message.retryState = {
      ...message.retryState,
      status: "failed",
      updatedAt: endedAt,
      endedAt,
    };
  }
  message.status = "error";
  message.error = error;
  message.blocks ??= [];
  const index = lastIndexOf(message.blocks, (block) => block.type === "error");
  const previousError = message.blocks[index];
  if (previousError?.type === "error") {
    message.blocks[index] = { ...previousError, error, retryCount };
  } else {
    message.blocks.push({
      type: "error",
      error,
      retryCount,
    });
  }
}

export function appendText(blocks: ChatBlock[], delta: string, itemId?: string, phase?: MessagePhase) {
  const last = lastBlock(blocks);
  if (last && last.type === "text" && last.itemId === itemId) blocks[blocks.length - 1] = { ...last, text: last.text + delta };
  else {
    // 从思考切到正文：思考阶段结束，标记上一个 reasoning block 的结束时刻
    closeOpenReasoning(blocks);
    blocks.push({ type: "text", text: delta, itemId, ...(phase ? { phase } : {}) });
  }
}

/** agentMessage 完成时补写阶段标记；块不存在（如空正文）时忽略。 */
export function setTextPhase(blocks: ChatBlock[], itemId: string, phase: MessagePhase) {
  const index = blocks.findIndex((b) => b.type === "text" && b.itemId === itemId);
  const block = blocks[index];
  if (block?.type === "text") blocks[index] = { ...block, phase };
}

/** Orchestrator 的交回记成这一轮轨迹里的一步；同一条按 itemId 只记一次（跟随补放时可能再收到）。 */
export function appendHandback(blocks: ChatBlock[], note: Omit<Extract<ChatBlock, { type: "handback" }>, "type">) {
  if (blocks.some((block) => block.type === "handback" && block.itemId === note.itemId)) return;
  closeOpenReasoning(blocks);
  blocks.push({ type: "handback", ...note });
}

/** 子 agent 的回报或结束记成这一轮轨迹里的一步；同一条按 itemId 只记一次（跟随补放时可能再收到）。 */
export function appendSubAgentNote(blocks: ChatBlock[], note: Omit<Extract<ChatBlock, { type: "subagentNote" }>, "type">) {
  if (blocks.some((block) => block.type === "subagentNote" && block.itemId === note.itemId)) return;
  closeOpenReasoning(blocks);
  blocks.push({ type: "subagentNote", ...note });
}

/** 记下这一轮建出的子 agent；同一个子 agent 只记一次（补齐时可能再收到）。 */
export function appendSubAgent(blocks: ChatBlock[], sessionId: string, label: string | undefined) {
  if (blocks.some((block) => block.type === "subagent" && block.sessionId === sessionId)) return;
  blocks.push({ type: "subagent", sessionId, ...(label === undefined ? {} : { label }) });
}

export function appendReasoning(blocks: ChatBlock[], itemId: string, delta: string, startedAt?: number) {
  const index = blocks.findIndex((block) => block.type === "reasoning" && block.itemId === itemId);
  const existing = blocks[index];
  if (existing?.type === "reasoning") {
    blocks[index] = { ...existing, text: existing.text + delta };
    return;
  }
  blocks.push({ type: "reasoning", itemId, text: delta, startedAt: startedAt ?? nowMs() });
}

/** 思考阶段告一段落：最后一个 block 若是未结束的 reasoning，标记结束时刻（出现正文/工具即思考结束） */
function closeOpenReasoning(blocks: ChatBlock[]) {
  const last = lastBlock(blocks);
  if (last && last.type === "reasoning" && !last.endedAt) blocks[blocks.length - 1] = { ...last, endedAt: nowMs() };
}

/**
 * reasoning 整块写入：仅用于「后端只发整块、未发 delta」的兜底。
 * 已有 delta 累积出的 reasoning block（last 是 reasoning 且 text 非空）则保留 delta 结果，
 * 不用 completed 时的 summary/content 覆盖——后者可能是压缩摘要（OpenAI Responses）或与
 * 流式 delta 不一致，覆盖会丢失用户亲眼看到增长的完整思考内容；多段思考时还会因 last 已
 * 切到正文而新建 block，导致 startedAt 取了思考结束时刻，耗时不准。
 */
export function setReasoning(
  blocks: ChatBlock[],
  itemId: string,
  text: string,
  startedAt: number | undefined,
  endedAt: number,
) {
  const index = blocks.findIndex((block) => block.type === "reasoning" && block.itemId === itemId);
  const existing = blocks[index];
  if (existing?.type === "reasoning") {
    blocks[index] = {
      ...existing,
      text: existing.text || text,
      ...(startedAt !== undefined ? { startedAt } : {}),
      endedAt,
    };
    return;
  }
  if (!text) return;
  blocks.push({ type: "reasoning", itemId, text, startedAt: startedAt ?? endedAt, endedAt });
}

function appendTool(blocks: ChatBlock[], item: ChatItem) {
  if (blocks.some((b) => b.type === "tool" && b.item.id === item.id)) return;
  // 从思考切到工具调用：思考阶段结束
  closeOpenReasoning(blocks);
  blocks.push({ type: "tool", item, startedAt: nowMs() });
}

function completeTool(blocks: ChatBlock[], item: ChatItem) {
  const idx = blocks.findIndex((b) => b.type === "tool" && b.item.id === item.id);
  if (idx >= 0) {
    const prev = blocks[idx];
    if (prev.type === "tool") {
      blocks[idx] = { ...prev, item, endedAt: nowMs() };
    }
  } else {
    closeOpenReasoning(blocks);
    blocks.push({ type: "tool", item, endedAt: nowMs() });
  }
}

function updateTool(blocks: ChatBlock[], item: ChatItem) {
  const idx = blocks.findIndex((b) => b.type === "tool" && b.item.id === item.id);
  const prev = blocks[idx];
  if (prev?.type === "tool" && prev.endedAt === undefined) blocks[idx] = { ...prev, item };
}

function discardTool(blocks: ChatBlock[], id: string) {
  const idx = blocks.findIndex((b) => b.type === "tool" && b.item.id === id);
  if (idx >= 0) blocks.splice(idx, 1);
}

export function applyToolLifecycle(blocks: ChatBlock[], event: ToolLifecycleEvent) {
  if (event.stage === "started") appendTool(blocks, event.item);
  else if (event.stage === "updated") updateTool(blocks, event.item);
  else if (event.stage === "discarded") discardTool(blocks, event.id);
  else completeTool(blocks, event.item);
}
