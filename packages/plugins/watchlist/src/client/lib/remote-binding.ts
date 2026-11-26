import type { Context } from "cordis";

/** 等待命名空间也属于请求寿命；页面撤销后不能保留 waiter 或在重连时补发旧调用。 */
export function createRemoteBinding(
  label: string,
  changed: () => void = () => {},
) {
  let current: Context | undefined;
  let disposed = false;
  const waiters = new Set<{
    resolve(ctx: Context): void;
    reject(reason: unknown): void;
  }>();
  return {
    connect(ctx: Context) {
      if (disposed) return;
      current = ctx;
      for (const waiter of [...waiters]) waiter.resolve(ctx);
      changed();
      ctx.effect(
        () => () => {
          if (current !== ctx) return;
          current = undefined;
          changed();
        },
        label,
      );
    },
    isConnected: () => current !== undefined,
    ready(signal?: AbortSignal): Promise<Context> {
      if (disposed || signal?.aborted)
        return Promise.reject(
          signal?.reason ?? new DOMException("Disposed", "AbortError"),
        );
      if (current) return Promise.resolve(current);
      return new Promise((resolve, reject) => {
        const finish = () => {
          waiters.delete(waiter);
          signal?.removeEventListener("abort", abort);
        };
        const waiter = {
          resolve(ctx: Context) {
            finish();
            resolve(ctx);
          },
          reject(reason: unknown) {
            finish();
            reject(reason);
          },
        };
        const abort = () => waiter.reject(signal?.reason);
        waiters.add(waiter);
        signal?.addEventListener("abort", abort, { once: true });
      });
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      current = undefined;
      for (const waiter of [...waiters])
        waiter.reject(new DOMException("Disposed", "AbortError"));
    },
  };
}
