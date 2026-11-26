import type { ChatStreamEvent } from "@/services/chat.service";

type Waiter<T> = {
  resolve: (item: T | null) => void;
};

/**
 * 把推送式订阅转成拉取式迭代：关闭后唤醒等待者，之后的 push 被忽略。`close` 之后仍交出已经缓冲的，
 * `discard` 连缓冲一起丢掉（消费方解绑）。
 */
export function createEventQueue<T = ChatStreamEvent>() {
  let queue: T[] = [];
  let waiter: Waiter<T> | null = null;
  let closed = false;

  const close = (): void => {
    closed = true;
    if (waiter) {
      const currentWaiter = waiter;
      waiter = null;
      currentWaiter.resolve(null);
    }
  };

  return {
    push(item: T) {
      if (closed) return;
      if (waiter) {
        const currentWaiter = waiter;
        waiter = null;
        currentWaiter.resolve(item);
        return;
      }
      queue.push(item);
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
        waiter = { resolve };
      });
    },
  };
}
