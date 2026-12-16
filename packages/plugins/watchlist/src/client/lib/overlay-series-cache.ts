import { mergeCandlesticks, type StockCandlestick } from "@ftai/market-data";

/**
 * 叠加品种数据的共享缓存。六宫格、四周期格等多张图叠加的是同一份列表，各图又在同一拍轮询：
 * 同一请求（同品种、同周期、同口径）在途时只发一次，各图等同一个结果；往前补出的历史 K 线按品种存一份，
 * 一张图翻页补到的更早数据，别的图直接用，不再各自补。
 * 在途请求不跟任何一张图的取消信号走（一张图卸载或换参数，不能断了别的图还在等的请求），调用方的信号只决定它自己还等不等。
 * 历史 K 线最多存 `limit` 份，超出时丢最久没用到的一份。
 */
export function createOverlaySeriesCache(limit = 64) {
  const inflight = new Map<string, Promise<unknown>>(),
    history = new Map<string, StockCandlestick[]>();
  return {
    /** 同 key 的请求在途时复用它，否则发起一次；结果落地后不留，下一轮再取最新的。 */
    once<T>(key: string, load: () => Promise<T>, signal: AbortSignal): Promise<T> {
      let pending = inflight.get(key) as Promise<T> | undefined;
      if (!pending) {
        pending = load().finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      return untilAborted(pending, signal);
    },
    /** 把一页 K 线并进 key 已有的历史，返回合并后的全部；同一时间的根以新取到的为准。 */
    merge(key: string, candles: readonly StockCandlestick[]): StockCandlestick[] {
      const merged = mergeCandlesticks(history.get(key) ?? [], candles);
      history.delete(key);
      history.set(key, merged);
      if (history.size > limit) history.delete(history.keys().next().value!);
      return merged;
    },
  };
}
export type OverlaySeriesCache = ReturnType<typeof createOverlaySeriesCache>;

function untilAborted<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    pending.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
  });
}
