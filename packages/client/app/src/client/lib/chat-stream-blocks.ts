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

type BlockOf<T extends ChatBlock["type"]> = Extract<ChatBlock, { type: T }>;

/** 找到第一个指定类型且满足条件的 block；找不到返回 undefined，调用处不必碰 -1 下标。 */
function findBlock<T extends ChatBlock["type"]>(
  blocks: readonly ChatBlock[],
  type: T,
  match: (block: BlockOf<T>) => boolean,
): { index: number; block: BlockOf<T> } | undefined {
  const index = blocks.findIndex((block) => block.type === type && match(block as BlockOf<T>));
  return index < 0 ? undefined : { index, block: blocks[index] as BlockOf<T> };
}

function findLastBlock<T extends ChatBlock["type"]>(
  blocks: readonly ChatBlock[],
  type: T,
): { index: number; block: BlockOf<T> } | undefined {
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!;
    if (block.type === type) return { index, block: block as BlockOf<T> };
  }
  return undefined;
}

/** 同一条记录只记一次（跟随补放时可能再收到）；新记录可选地先结束上一段思考。 */
function appendOnce(
  blocks: ChatBlock[],
  block: ChatBlock,
  isSame: (existing: ChatBlock) => boolean,
  closeReasoning: boolean,
) {
  if (blocks.some(isSame)) return;
  if (closeReasoning) closeOpenReasoning(blocks);
  blocks.push(block);
}

function isStreamingToolBlock(block: ChatBlock): boolean {
  return block.type === "tool" && "streamingInput" in block.item && block.item.streamingInput !== undefined;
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
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.type === "reasoning" && !block.endedAt) blocks[index] = { ...block, endedAt };
  }
  // 流式阶段建出、但尚未落盘为持久 tool/call 的工具占位在轮次中止或结束时移除，与历史还原保持一致。
  if (blocks.some(isStreamingToolBlock)) {
    message.blocks = blocks.filter((block) => !isStreamingToolBlock(block));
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
  const previousError = findLastBlock(message.blocks, "error");
  if (previousError) {
    message.blocks[previousError.index] = { ...previousError.block, error, retryCount };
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
  const found = findBlock(blocks, "text", (block) => block.itemId === itemId);
  if (found) blocks[found.index] = { ...found.block, phase };
}

/** 正文落盘后补上它在会话日志里的 seq；块不存在时忽略。 */
export function setTextSeq(blocks: ChatBlock[], itemId: string, seq: number) {
  const found = findBlock(blocks, "text", (block) => block.itemId === itemId);
  if (found) blocks[found.index] = { ...found.block, seq };
}

/** Orchestrator 的交回记成这一轮轨迹里的一步；同一条按 itemId 只记一次。 */
export function appendHandback(blocks: ChatBlock[], note: Omit<BlockOf<"handback">, "type">) {
  appendOnce(
    blocks,
    { type: "handback", ...note },
    (block) => block.type === "handback" && block.itemId === note.itemId,
    true,
  );
}

/** 子 agent 的回报或结束记成这一轮轨迹里的一步；同一条按 itemId 只记一次。 */
export function appendSubAgentNote(blocks: ChatBlock[], note: Omit<BlockOf<"subagentNote">, "type">) {
  appendOnce(
    blocks,
    { type: "subagentNote", ...note },
    (block) => block.type === "subagentNote" && block.itemId === note.itemId,
    true,
  );
}

/** 记下这一轮建出的子 agent；同一个子 agent 只记一次（补齐时可能再收到）。 */
export function appendSubAgent(blocks: ChatBlock[], sessionId: string, label: string | undefined) {
  appendOnce(
    blocks,
    { type: "subagent", sessionId, ...(label === undefined ? {} : { label }) },
    (block) => block.type === "subagent" && block.sessionId === sessionId,
    false,
  );
}

export function appendReasoning(blocks: ChatBlock[], itemId: string, delta: string, startedAt?: number) {
  const existing = findBlock(blocks, "reasoning", (block) => block.itemId === itemId);
  if (existing) {
    blocks[existing.index] = { ...existing.block, text: existing.block.text + delta };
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
  const existing = findBlock(blocks, "reasoning", (block) => block.itemId === itemId);
  if (existing) {
    blocks[existing.index] = {
      ...existing.block,
      text: existing.block.text || text,
      ...(startedAt !== undefined ? { startedAt } : {}),
      endedAt,
    };
    return;
  }
  if (!text) return;
  blocks.push({ type: "reasoning", itemId, text, startedAt: startedAt ?? endedAt, endedAt });
}

function findTool(blocks: readonly ChatBlock[], id: string) {
  return findBlock(blocks, "tool", (block) => block.item.id === id);
}

function appendTool(blocks: ChatBlock[], item: ChatItem) {
  if (findTool(blocks, item.id)) return;
  // 从思考切到工具调用：思考阶段结束
  closeOpenReasoning(blocks);
  blocks.push({ type: "tool", item, startedAt: nowMs() });
}

function completeTool(blocks: ChatBlock[], item: ChatItem) {
  const existing = findTool(blocks, item.id);
  if (existing) {
    blocks[existing.index] = { ...existing.block, item, endedAt: nowMs() };
  } else {
    closeOpenReasoning(blocks);
    blocks.push({ type: "tool", item, endedAt: nowMs() });
  }
}

function updateTool(blocks: ChatBlock[], item: ChatItem) {
  const existing = findTool(blocks, item.id);
  if (existing && existing.block.endedAt === undefined) blocks[existing.index] = { ...existing.block, item };
}

function discardTool(blocks: ChatBlock[], id: string) {
  const existing = findTool(blocks, id);
  if (existing) blocks.splice(existing.index, 1);
}

export function applyToolLifecycle(blocks: ChatBlock[], event: ToolLifecycleEvent) {
  if (event.stage === "started") appendTool(blocks, event.item);
  else if (event.stage === "updated") updateTool(blocks, event.item);
  else if (event.stage === "discarded") discardTool(blocks, event.id);
  else completeTool(blocks, event.item);
}
