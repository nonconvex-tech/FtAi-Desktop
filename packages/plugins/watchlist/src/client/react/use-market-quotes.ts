import type { MarketId, SecurityInfo } from "@ftai/market-data";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { isAbortError } from "../lib/abort.ts";
import { applyQuoteToSecurityInfo } from "../lib/realtime-quote.ts";
import { useEnvironment, useOwnership, useRuntimeSelector } from "./context.tsx";

/** 一个代码的行情：缺键为首次加载中；null 为没有数据或首次加载失败，界面显示占位符。 */
export type MarketQuotes = Readonly<Record<string, SecurityInfo | null>>;

// 同时在途的报价请求上限：指数子页首次要拉约 500 只，不一次性压给宿主与上游。
const MAX_CONCURRENT_REQUESTS = 8;
// 只重拉一部分时，每轮另外轮转补拉的只数：约 500 只大致 2 分钟刷完一遍。
const ROLLING_REFRESH_SIZE = 40;
// 陆续到达的结果攒一小段再渲染：指数子页首次约 500 只，逐只 setState 就是约 500 次整页渲染。
// 不用 requestAnimationFrame：主窗口收进托盘时它会停，小窗里的指数条还要照常刷新。
export const MARKET_QUOTES_FLUSH_MS = 50;

export interface MarketQuotesOptions {
  /** 每轮轮询必拉的代码（如排在前面的行）；不传时每轮重拉全部。传了时其余代码按轮转每轮补拉一段。 */
  refresh?: () => readonly string[];
  /** 实时推送订阅的代码；不传时订阅全部。 */
  realtime?: () => readonly string[];
  /** 排队时先发的代码（如当前看得见的行）；只调整发出顺序，不改变拉取范围。 */
  priority?: () => readonly string[];
  /**
   * 用批量接口 `/markets/{market}/indices` 取该市场全部指数（一次请求，写入共享 marketQuoteCache）；
   * 旧后端回 404 时自动回退到逐只请求。市场页与小窗都传 `cn`。
   */
  market?: MarketId;
}

function sameSymbolList(
  a: readonly string[] | null,
  b: readonly string[],
): boolean {
  if (a === b) return true;
  if (!a || a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] !== b[index]) return false;
  }
  return true;
}

/**
 * 按上限并发执行；取消后不再发出排队中的请求。
 * 每次取下一项时先问 priority：排队中的优先项先发（如综合页当前分组与首屏行），切换分组后新的优先项立即插到队首。
 */
function runLimited(
  symbols: readonly string[],
  signal: AbortSignal,
  run: (symbol: string) => Promise<void>,
  priority?: () => readonly string[],
) {
  const queue = new Set(symbols);
  const take = () => {
    for (const symbol of priority?.() ?? []) if (queue.delete(symbol)) return symbol;
    const first = queue.values().next();
    if (first.done) return undefined;
    queue.delete(first.value);
    return first.value;
  };
  const next = async (): Promise<void> => {
    if (signal.aborted) return;
    const symbol = take();
    if (symbol === undefined) return;
    await run(symbol);
    return next();
  };
  // 工作者数先算好：每个工作者启动时就同步取走一项，边取边比 queue.size 会少起一半。
  const workers = Math.min(MAX_CONCURRENT_REQUESTS, queue.size);
  for (let index = 0; index < workers; index += 1) void next();
}

/**
 * 市场子页一组固定标的的报价，复用自选页已有的两路刷新，不另起轮询：
 * - 交易时段轮询（pollTick）每轮后台重拉，失败保留已展示的数据；
 * - 实时报价：把要推送的代码报给 runtime 的本页报价流，到达后叠加到报价上。
 * 首次加载与轮询各用一个控制器：下一轮开始时取消上一轮的轮询，但不打断还没拉完的首次加载；卸载时全部取消。
 * 上一次拿到的报价按代码跨子页共用（marketQuoteCache）：切走再回来先显示旧值、后台重拉，不必再等一遍首次加载。
 * symbols 可能随目录加载从空列表变为已加载代码；变化时从共享缓存同步补齐已有行情，缺的再发请求。
 * 刷新与订阅范围随排序变化，所以 options 取最新一次渲染的。
 */
export function useMarketQuotes(
  symbols: readonly string[],
  options: MarketQuotesOptions = {},
) {
  const { data, runtime, logger, marketQuoteCache, marketBatchUnsupported } = useEnvironment(),
    state = useOwnership(),
    market = options.market;
  // 只在这组代码里有报价换了时才重渲染：别处（自选列表、其它子页）的报价批次不影响本页。
  const quotes = useRuntimeSelector(
    (value) => value.quotes,
    (a, b) => symbols.every((symbol) => a[symbol] === b[symbol]),
  );
  const [infos, setInfos] = useState<MarketQuotes>(() =>
    Object.fromEntries(
      symbols.flatMap((symbol) => {
        const info = marketQuoteCache.get(symbol);
        return info ? [[symbol, info]] : [];
      }),
    ),
  );
  // 上游正常答复「没有这个标的」（返回 null，如已下线的指数）的代码；请求失败不算。
  // 指数子页据此隐藏写死名单里已失效的行；轮转补拉仍会重试它们，重新有数据时移出。
  const [missing, setMissing] = useState<ReadonlySet<string>>(() => new Set());
  // 异步结果先写进这份，再交给渲染：一轮里陆续到达的报价不会互相覆盖。
  // draft 是还没交给渲染的那一份：同一批里就地改，交出去之后下一次写入再复制，不改已渲染的对象。
  const current = useRef(infos),
    currentMissing = useRef(missing),
    draft = useRef<Record<string, SecurityInfo | null> | null>(null),
    syncedBatch = useRef(false),
    flushTimer = useRef<ReturnType<typeof setTimeout>>(),
    latest = useRef(options),
    rollingCursor = useRef(0),
    polling = useRef<AbortController>();
  useLayoutEffect(() => {
    latest.current = options;
  });
  // symbols 变化（目录从加载中的空列表变为已加载，或换到另一组标的）时，先把共享缓存里已有的行情同步填进本页，
  // 避免切换子页闪一帧加载占位符；缺的再交给后续请求补齐。
  useLayoutEffect(() => {
    const cached = symbols.flatMap((symbol) => {
      if (symbol in current.current) return [];
      const info = marketQuoteCache.get(symbol);
      return info ? [[symbol, info] as const] : [];
    });
    if (cached.length === 0) return;
    const merged: Record<string, SecurityInfo | null> = { ...current.current };
    for (const [symbol, info] of cached) merged[symbol] = info;
    current.current = merged;
    if (draft.current !== null) draft.current = merged;
    setInfos(merged);
  }, [symbols, marketQuoteCache]);
  // 换主体或重连后清空上一代的缺失集合，避免旧代被过滤的代码在新一代误隐藏。
  const missingOwner = useRef(`${state.account ?? ""}|${state.generation}`);
  useEffect(() => {
    const nextOwner = `${state.account ?? ""}|${state.generation}`;
    if (missingOwner.current === nextOwner) return;
    missingOwner.current = nextOwner;
    const empty = new Set<string>();
    currentMissing.current = empty;
    setMissing((previous) => (previous.size === 0 ? previous : empty));
  }, [state.account, state.generation]);
  const flush = () => {
    clearTimeout(flushTimer.current);
    flushTimer.current = undefined;
    draft.current = null;
    setInfos(current.current);
    setMissing(currentMissing.current);
    if (syncedBatch.current) {
      syncedBatch.current = false;
      runtime.markSynced?.();
    }
  };
  const schedule = () => {
    flushTimer.current ??= setTimeout(flush, MARKET_QUOTES_FLUSH_MS);
  };
  useEffect(() => () => clearTimeout(flushTimer.current), []);
  const write = (symbol: string, value: SecurityInfo | null) => {
    draft.current ??= { ...current.current };
    draft.current[symbol] = value;
    current.current = draft.current;
    schedule();
  };
  // 上游正常答复「没有这个标的」的代码集合，与报价同一批交给渲染。
  const markMissing = (symbol: string, value: SecurityInfo | null) => {
    const previous = currentMissing.current;
    if ((value === null) === previous.has(symbol)) return;
    const next = new Set(previous);
    if (value === null) next.add(symbol);
    else next.delete(symbol);
    currentMissing.current = next;
    schedule();
  };
  const load = (
    targets: readonly string[],
    background: boolean,
    signal: AbortSignal,
  ) =>
    runLimited(
      targets,
      signal,
      (symbol) =>
        data
          .loadSecurityInfo(symbol, signal)
          .then((info) => {
            const quote = runtime.getSnapshot().quotes[symbol];
            return info && quote ? applyQuoteToSecurityInfo(info, quote) : info;
          })
          .then(
            (value) => {
              if (signal.aborted) return;
              syncedBatch.current = true;
              write(symbol, value);
              if (value) marketQuoteCache.set(symbol, value);
              markMissing(symbol, value);
            },
            (error: unknown) => {
              if (signal.aborted || isAbortError(error)) return;
              logger.warn("market overview load failed", { symbol, error });
              // 后台刷新失败保留原值；首次加载失败落为占位符。
              if (!background || !(symbol in current.current))
                write(symbol, null);
            },
          ),
      () => latest.current.priority?.() ?? [],
    );
  /** 批量接口的不支持标记按主体/连接代际归属，市场放集合里；换主体或重连后旧标记失效，同代多市场互不覆盖。 */
  const batchOwnerOf = () => {
    const snapshot = runtime.getSnapshot();
    return `${snapshot.account ?? ""}|${snapshot.generation}`;
  };
  const batchUnsupportedFor = (marketId: MarketId) => {
    const owner = batchOwnerOf();
    return marketBatchUnsupported.owner === owner && marketBatchUnsupported.markets.has(marketId);
  };
  const markBatchUnsupported = (marketId: MarketId) => {
    const owner = batchOwnerOf();
    if (marketBatchUnsupported.owner !== owner) {
      marketBatchUnsupported.owner = owner;
      marketBatchUnsupported.markets = new Set();
    }
    marketBatchUnsupported.markets.add(marketId);
  };
  /**
   * 批量指数接口取回整份列表：叠加实时报价后写入本页与共享缓存；未返回的代码写 null 并按缺失隐藏。
   * 返回 false 表示旧后端没有该接口（404），调用方回退逐只请求；其他失败保留已展示的值、首次加载落占位符。
   */
  const loadBatch = async (marketId: MarketId, signal: AbortSignal): Promise<boolean> => {
    if (symbols.length === 0) return true;
    let items: SecurityInfo[] | null;
    try {
      items = await data.loadMarketIndices(marketId, undefined, signal);
    } catch (error) {
      if (signal.aborted || isAbortError(error)) return true;
      logger.warn("market overview load failed", { market: marketId, error });
      for (const symbol of symbols) {
        if (!(symbol in current.current)) write(symbol, null);
      }
      return true;
    }
    if (signal.aborted) return true;
    if (items === null) {
      markBatchUnsupported(marketId);
      return false;
    }
    const live = runtime.getSnapshot().quotes;
    const returned = new Map<string, SecurityInfo>();
    for (const info of items) {
      const quote = live[info.symbol];
      const value = quote ? applyQuoteToSecurityInfo(info, quote) : info;
      returned.set(info.symbol, value);
      marketQuoteCache.set(info.symbol, value);
    }
    syncedBatch.current = true;
    for (const symbol of symbols) {
      const value = returned.get(symbol) ?? null;
      write(symbol, value);
      markMissing(symbol, value);
    }
    flush();
    return true;
  };
  const active = state.connected && !!state.account;
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const loadIndividually = () => {
      // 有缓存的按后台刷新处理：失败时保留缓存值，不落成占位符。
      load(
        symbols.filter((symbol) => !(symbol in current.current)),
        false,
        controller.signal,
      );
      load(
        symbols.filter((symbol) => symbol in current.current),
        true,
        controller.signal,
      );
    };
    if (market !== undefined && symbols.length > 0 && !batchUnsupportedFor(market)) {
      void loadBatch(market, controller.signal).then((handled) => {
        if (!handled && !controller.signal.aborted) loadIndividually();
      });
    } else {
      loadIndividually();
    }
    return () => controller.abort();
  }, [symbols, active, state.account, state.generation, market]);
  /** 这一轮要重拉的代码：必拉的加上轮转的一段；首次还没拉到的不在这里重复请求。 */
  function refreshTargets(): readonly string[] {
    const refresh = latest.current.refresh;
    if (!refresh) return symbols;
    const targets = new Set(refresh());
    const count = Math.min(ROLLING_REFRESH_SIZE, symbols.length);
    for (let index = 0; index < count; index += 1) {
      targets.add(symbols[rollingCursor.current]!);
      rollingCursor.current = (rollingCursor.current + 1) % symbols.length;
    }
    return [...targets].filter((symbol) => symbol in current.current);
  }
  const tick = useRef(state.pollTick);
  useEffect(() => {
    if (tick.current === state.pollTick) return;
    tick.current = state.pollTick;
    polling.current?.abort();
    const controller = new AbortController();
    polling.current = controller;
    if (market !== undefined && symbols.length > 0 && !batchUnsupportedFor(market)) {
      void loadBatch(market, controller.signal).then((handled) => {
        if (!handled && !controller.signal.aborted) {
          load(refreshTargets(), true, controller.signal);
        }
      });
    } else {
      load(refreshTargets(), true, controller.signal);
    }
  }, [state.pollTick]);
  useEffect(() => () => polling.current?.abort(), []);
  // 一批报价只写一次：没变的代码保留原对象，行不重绘。实时报价不等合批窗口，当场连同攒着的结果一起交给渲染。
  const previousQuotes = useRef(quotes);
  useEffect(() => {
    let changed = false;
    for (const symbol of symbols) {
      const quote = quotes[symbol],
        info = current.current[symbol];
      if (!quote || quote === previousQuotes.current[symbol] || !info) continue;
      const applied = applyQuoteToSecurityInfo(info, quote);
      if (applied !== info) {
        write(symbol, applied);
        changed = true;
      }
    }
    previousQuotes.current = quotes;
    if (changed) flush();
  }, [quotes]);
  // 按本 hook 实例登记实时推送列表，市场页与小窗同时挂着互不覆盖；本地按签名去重，无关重渲染不重复调用 runtime.setMarketSymbols。
  const [owner] = useState(() => ({}));
  const reported = useRef<{
    runtime: typeof runtime;
    symbols: readonly string[];
  } | null>(null);
  useEffect(() => {
    const next = latest.current.realtime?.() ?? symbols;
    if (
      reported.current?.runtime === runtime &&
      sameSymbolList(reported.current.symbols, next)
    ) {
      return;
    }
    const snapshot = [...next];
    reported.current = { runtime, symbols: snapshot };
    runtime.setMarketSymbols(snapshot, owner);
  });
  useEffect(
    () => () => {
      reported.current = null;
      runtime.setMarketSymbols([], owner);
    },
    [runtime, owner],
  );
  return { infos, missing };
}
