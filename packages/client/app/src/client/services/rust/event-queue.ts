import type { ChatStreamEvent } from "@/services/chat.service";

/**
 * 把推送式订阅转成拉取式迭代：关闭后唤醒等待者，之后的 push 被忽略。`close` 之后仍交出已经缓冲的，
 * `discard` 连缓冲一起丢掉（消费方解绑）。
 */
export function createEventQueue<T = ChatStreamEvent>() {
  let queue: T[] = [];
  let waiter: ((item: T | null) => void) | null = null;
  let closed = false;

  /** 唤醒等待中的 `next`（至多一个）。 */
  const wake = (item: T | null): void => {
    const resolve = waiter;
    waiter = null;
    resolve?.(item);
  };

  const close = (): void => {
    closed = true;
    wake(null);
  };

  return {
    push(item: T) {
      if (closed) return;
      if (waiter) wake(item);
      else queue.push(item);
    },

    close,

    discard() {
      queue = [];
      close();
    },

    async next() {
      if (queue.length > 0) return queue.shift() ?? null;
      if (closed) return null;
      return new Promise<T | null>((resolve) => {
        waiter = resolve;
      });
    },
  };
}
