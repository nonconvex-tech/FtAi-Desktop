/**
 * 三种对话流（发送、压缩、跟随）的消费方与交付位置；语义见 chat.service 的 `ChatStreamOptions`。
 */
import type { ChatStreamEvent, ChatStreamOptions } from "@/services/chat.service";
import type { createEventQueue } from "./event-queue";
import { spliceInbox, type PendingMessage } from "./inbox-splice";
import type { SessionEvent } from "./session-events";

/** 每个会话当前的消费方，值是解绑它的函数。只在本客户端服务实例里，不碰宿主上别的窗口与外部驱动端的订阅。 */
const owners = new Map<string, () => void>();

export interface StreamConsumer {
  /** 已解绑：自己的 detach 触发、同一会话的新流接手，或调用时 detach 已经 aborted。 */
  readonly detached: boolean;
  /**
   * 等一个宿主请求（会话就绪、提交等），解绑时立即不再等、返回 null：挂着的 `next()` 随即结束。被放下的请求照常完成，
   * 不撤回已经发出的提交。
   */
  wait<T>(promise: Promise<T>): Promise<{ value: T } | null>;
  /** 撤掉监听与占用；流结束时调用。 */
  release(): void;
}

/**
 * 开始消费一个会话的流。调用时 detach 已经 aborted：返回已解绑的消费方，不占用会话，原有的消费方照旧。否则占用会话
 * （原有的消费方按解绑结束），占用期间 stop 触发时调 `onStop`，解绑时调一次 `onDetach`。
 * 调用时 stop 已经 aborted 不触发 `onStop`：发送与压缩不提交，跟随照样请宿主停下，由调用方按流处理。
 */
export function attachStreamConsumer(
  sessionId: string,
  options: ChatStreamOptions | undefined,
  handlers: { onStop: () => void; onDetach: () => void },
): StreamConsumer {
  const stop = options?.stop;
  const detach = options?.detach;
  let detached = false;
  let resolveDetached = (): void => {};
  const whenDetached = new Promise<void>((resolve) => { resolveDetached = resolve; });
  // 解绑之后不再理会 stop：消费方已经交出这个会话，停止要由接手的流发出
  const onStop = (): void => {
    if (!detached) handlers.onStop();
  };
  const release = (): void => {
    stop?.removeEventListener("abort", onStop);
    detach?.removeEventListener("abort", onDetach);
    if (owners.get(sessionId) === onDetach) owners.delete(sessionId);
  };
  const onDetach = (): void => {
    if (detached) return;
    detached = true;
    release();
    resolveDetached();
    handlers.onDetach();
  };
  const consumer: StreamConsumer = {
    get detached() { return detached; },
    async wait(promise) {
      if (detached) return null;
      return Promise.race([promise.then((value) => ({ value })), whenDetached.then(() => null)]);
    },
    release,
  };
  if (detach?.aborted === true) {
    detached = true;
    resolveDetached();
    return consumer;
  }
  owners.get(sessionId)?.();
  owners.set(sessionId, onDetach);
  stop?.addEventListener("abort", onStop, { once: true });
  detach?.addEventListener("abort", onDetach, { once: true });
  return consumer;
}

/** 交付位置：宿主的一次变化翻译出的整批事件都交出之后到达的位置。 */
export interface DeliveredPosition {
  /** 翻译到的最后一个持久事件的 seq。 */
  through: number;
  /** 这时还没结束的那一轮的 turn/start 的 seq；两轮之间不给。 */
  openTurnSeq?: number;
  /** 补放起点处收件箱里用户提交的消息，空的不给：停着的排队消息可能隔很多轮才轮到，那时还要认得是哪一条。 */
  inbox?: readonly PendingMessage[];
}

/**
 * 各会话的交付位置，每个宿主实现一份。补放从 `resumeAfter` 之后开始：交付停在一轮中间时从这一轮开头重放，消费方按 id 替换，
 * 宁可重放也不漏。
 */
export function createDeliveryLog() {
  const positions = new Map<string, DeliveredPosition>();
  return {
    /**
     * 记下交付到的位置；只前进不后退：加载历史与流的交付可能交错，被接手的旧流也可能晚到。`through` 相同就是同一段日志，
     * 带着未结束轮次的那份不被不带的盖掉，补放宁可从轮首开始。
     */
    mark(sessionId: string, position: DeliveredPosition): void {
      const current = positions.get(sessionId);
      if (current !== undefined && position.through < current.through) return;
      if (current?.openTurnSeq !== undefined && position.through === current.through && position.openTurnSeq === undefined) return;
      positions.set(sessionId, position);
    },
    /** 补放的起点：只补放 seq 大于它的持久事件；没有记录时为 undefined。 */
    resumeAfter(sessionId: string): number | undefined {
      const position = positions.get(sessionId);
      if (position === undefined) return undefined;
      return position.openTurnSeq === undefined ? position.through : position.openTurnSeq - 1;
    },
    /** 补放起点处收件箱里用户提交的消息。 */
    inboxOf(sessionId: string): readonly PendingMessage[] {
      return positions.get(sessionId)?.inbox ?? [];
    },
  };
}

/**
 * 加载的历史交给界面后的交付位置：历史的末尾，最后一轮还没结束（宿主还在运行）时带上它的 turn/start，接手的跟随从
 * 这一轮开头补放，不从轮中开始。没有事件时为 undefined。轮次的开合同宿主的 `open_turn`。
 */
export function historyPosition(events: readonly SessionEvent[]): DeliveredPosition | undefined {
  const last = events[events.length - 1];
  if (last === undefined) return undefined;
  let openTurnSeq: number | undefined;
  let pending: readonly PendingMessage[] = [], turnStartPending = pending;
  for (const event of events) {
    if (event.type === "turn/start") {
      openTurnSeq = event.seq;
      turnStartPending = pending;
    } else if (event.type === "turn/end") openTurnSeq = undefined;
    else if (event.type === "agent/inbox/spliced") pending = spliceInbox(pending, event.data).pending;
  }
  const inbox = openTurnSeq === undefined ? pending : turnStartPending;
  return { through: last.seq, ...(openTurnSeq === undefined ? {} : { openTurnSeq }), ...(inbox.length === 0 ? {} : { inbox }) };
}

/** 流的缓冲：解绑时整个丢弃（`discard`）。 */
export type StreamQueue = ReturnType<typeof createEventQueue<DeliveryItem>>;

/** 流缓冲里的一项：一个事件，整批的最后一个事件带上交完这批后的交付位置；空批只有交付位置。 */
export type DeliveryItem =
  | { event: ChatStreamEvent; delivered?: DeliveredPosition }
  | { event?: undefined; delivered: DeliveredPosition };

/** 把一次变化翻译出的整批事件放进缓冲，交付位置附在最后一项上：交出最后一个事件时才推进。 */
export function pushBatch(queue: StreamQueue, events: readonly ChatStreamEvent[], delivered: DeliveredPosition): void {
  if (events.length === 0) {
    queue.push({ delivered });
    return;
  }
  events.forEach((event, index) => {
    queue.push(index === events.length - 1 ? { event, delivered } : { event });
  });
}
