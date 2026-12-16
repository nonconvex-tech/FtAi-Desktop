import type { ChatInterruptionSource, Message } from "@/types";

function finiteTimestamp(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function itemIsInProgress(item: unknown): boolean {
  return !!item && typeof item === "object" && (item as { status?: unknown }).status === "inProgress";
}

/** 进行中的条目换成失败的副本；不原地改，条目可能仍与界面上的旧快照共享（见 chat-stream-blocks.ts）。 */
function failedItem<T extends object>(item: T): T {
  return itemIsInProgress(item) ? { ...item, status: "failed" } as T : item;
}

type Step = NonNullable<Message["steps"]>[number];
type Block = NonNullable<Message["blocks"]>[number];

// 「未收尾」只在这两个谓词里定义：reconcile 的判断与中断收尾共用，两处不会漂移。
function isOpenStep(step: Step): boolean {
  return step.status === "pending" || step.status === "running";
}

function isOpenBlock(block: Block): boolean {
  return (
    (block.type === "reasoning" && !block.endedAt) ||
    (block.type === "tool" && itemIsInProgress(block.item))
  );
}

function hasOpenDetails(message: Message): boolean {
  return (
    message.steps?.some(isOpenStep) === true ||
    message.blocks?.some(isOpenBlock) === true ||
    message.items?.some(itemIsInProgress) === true
  );
}

export function lastMessageActivityAt(message: Message): number {
  const candidates = [
    finiteTimestamp(message.createdAt),
    finiteTimestamp(message.lastActivityAt),
    finiteTimestamp(message.endedAt),
    ...(message.steps ?? []).flatMap((step) => [
      finiteTimestamp(step.startedAt),
      finiteTimestamp(step.endedAt),
    ]),
    ...(message.blocks ?? []).flatMap((block) =>
      block.type === "reasoning"
        ? [finiteTimestamp(block.startedAt), finiteTimestamp(block.endedAt)]
        : [],
    ),
  ].filter((value): value is number => value !== undefined);

  return Math.max(message.createdAt, ...candidates);
}

/**
 * 将一个不会再收到事件的流式消息收敛为中断终态，同时关闭所有残留 loading 状态。
 */
export function markMessageInterrupted(
  message: Message,
  source: ChatInterruptionSource,
  endedAt?: number,
) {
  const occurredAt = Math.max(
    message.createdAt,
    finiteTimestamp(endedAt) ?? lastMessageActivityAt(message),
  );

  message.status = "stopped";
  message.endedAt = occurredAt;
  message.lastActivityAt = occurredAt;
  message.interruption = { source, occurredAt };
  message.retryState = undefined;
  message.operation ??= message.blocks?.some(
    (block) => block.type === "tool" && block.item.type === "contextCompaction",
  ) && !message.content
    ? "compaction"
    : "turn";

  // 数组按下标替换元素：调用方给的数组是可改的副本，元素可能与旧快照共享。
  const steps = message.steps ?? [];
  for (let index = 0; index < steps.length; index++) {
    const step = steps[index]!;
    if (isOpenStep(step)) steps[index] = { ...step, status: "failed", endedAt: occurredAt };
  }
  const blocks = message.blocks ?? [];
  for (let index = 0; index < blocks.length; index++) {
    const block = blocks[index]!;
    if (block.type === "reasoning" && !block.endedAt) blocks[index] = { ...block, endedAt: occurredAt };
    else if (block.type === "tool" && itemIsInProgress(block.item)) blocks[index] = { ...block, item: failedItem(block.item) };
  }
  const items = message.items ?? [];
  for (let index = 0; index < items.length; index++) items[index] = failedItem(items[index]!);
}

/** 新进程没有对应的运行时 stream，磁盘里的 streaming/sending 必须视为陈旧状态。 */
export function reconcileStaleMessages(messages: Message[]): boolean {
  let changed = false;
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    if (message.status === "streaming" || message.status === "sending") {
      markMessageInterrupted(message, "appRestart");
      changed = true;
      continue;
    }
    if (
      message.status === "stopped" &&
      (!message.endedAt || !message.interruption || !!message.retryState || hasOpenDetails(message))
    ) {
      markMessageInterrupted(
        message,
        message.interruption?.source ?? "backend",
        message.endedAt ?? message.interruption?.occurredAt,
      );
      changed = true;
    }
  }
  return changed;
}
