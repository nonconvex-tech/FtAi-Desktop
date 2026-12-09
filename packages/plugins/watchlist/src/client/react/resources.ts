import type { Block } from "../components/watchlist-financials.ts";

/** 每块独立的可替换请求。即使远端不理会 abort，控制器身份仍会阻止旧结果提交。 */
export function createBlock<T>(
  empty: (data: T) => boolean = () => false,
  options: {
    /** 后台轮询是否在出错态继续尝试（适用于不展示独立错误卡片、靠占位符静默降级的补充区块）。 */
    pollOnError?: boolean;
  } = {},
) {
  let snapshot: Block<T> = { status: "empty" },
    controller: AbortController | undefined;
  const listeners = new Set<() => void>();
  const publish = (value: Block<T>) => {
    snapshot = value;
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    stop() {
      controller?.abort();
      controller = undefined;
    },
    reset() {
      this.stop();
      publish({ status: "loading" });
    },
    /** 不发请求，换掉已就绪块的数据（K 线往前翻页）；块已回到加载态或出错时丢弃。 */
    update(data: T) {
      if (snapshot.status === "ready") publish({ status: "ready", data });
    },
    async load(
      request: (signal: AbortSignal, background: boolean) => Promise<T | null>,
      background = false,
    ) {
      const pollable = options.pollOnError
        ? ["ready", "empty", "error"]
        : ["ready", "empty"];
      if (background && !pollable.includes(snapshot.status)) return;
      controller?.abort();
      const own = new AbortController();
      controller = own;
      if (!background) publish({ status: "loading" });
      try {
        const data = await request(own.signal, background);
        if (controller !== own || own.signal.aborted) return;
        publish(
          data === null || empty(data)
            ? { status: "empty", ...(data === null ? {} : { data }) }
            : { status: "ready", data },
        );
      } catch {
        if (controller === own && !own.signal.aborted && !background)
          publish({ status: "error" });
      }
    },
  };
}
