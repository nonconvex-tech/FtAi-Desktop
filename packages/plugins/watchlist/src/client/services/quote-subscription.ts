import type { Context } from "cordis";
import type {} from '@ftai/plugin-sdk/remote'
import type {} from "@ftai/plugin-market/remote";
import type { JsonValue } from "@ftai/plugin-market/types";
import type { AppLogger } from "@ftai/plugin-sdk/app";
import {
  parseRealtimeQuote,
  type RealtimeQuote,
} from "../lib/realtime-quote.ts";
/**
 * 实时行情覆盖的交易所（大写短后缀）：宿主按服务端下发的行情源给出，拿不到行情源时为空。
 * 失败（宿主不在、请求出错）按没有覆盖处理，标题栏显示为定时更新，不影响拉取。
 */
export function createRealtimeExchanges(ready: (signal?: AbortSignal) => Promise<Context>) {
  return async function loadRealtimeExchanges(): Promise<string[]> {
    const ctx = await ready();
    const result = await ctx.remote.ftaiMarket.realtimeExchanges(new AbortController().signal);
    return result.ok ? result.value : [];
  };
}

/**
 * 订阅实时报价：宿主取行情源、连上并订阅这些代码，合批推来的原始 quote 消息逐条解析后交给 handler，解析失败的条目丢弃。
 * 代码为空时不订阅；宿主拿不到行情源时不建连，只剩拉取。返回停止订阅的函数；换代码时先停旧的再开新的，
 * 宿主在同一条连接上重发订阅，不重连。宿主重启时流由连接层自动重开，带着同样的代码。
 */
export function createQuoteSubscription(
  ready: (signal?: AbortSignal) => Promise<Context>,
  logger: Pick<AppLogger, "warn">,
) {
  return function watchMarketQuotes(
    symbols: string[],
    handler: (quotes: RealtimeQuote[]) => void,
  ): () => void {
    if (symbols.length === 0) return () => {};
    let stopped = false;
    const controller = new AbortController();
    let dispose: (() => Promise<void>) | undefined;
    void (async () => {
      const ctx = await ready(controller.signal);
      if (stopped) return;
      const stream = ctx.remote.$stream<JsonValue[]>({
        name: "ftai-market quotes",
        open: (signal) => ctx.remote.ftaiMarket.quotes(symbols, signal),
        ended: () => new Error("market quote stream ended"),
      });
      dispose = () => stream.dispose();
      for await (const frame of stream) {
        // 载荷按不可信数据处理：宿主只转发行情源原文，这里逐条解析
        const quotes = frame.value
          .map(parseRealtimeQuote)
          .filter((quote): quote is RealtimeQuote => quote !== null);
        if (quotes.length > 0 && !stopped) handler(quotes);
        frame.accept();
      }
    })().catch((error: unknown) => {
      if (!stopped) logger.warn("quote stream failed", { error });
    });
    return () => {
      stopped = true;
      controller.abort();
      void dispose?.().catch((error: unknown) =>
        logger.warn("quote stream disposal failed", { error }),
      );
    };
  };
}
