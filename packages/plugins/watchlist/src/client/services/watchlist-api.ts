/**
 * 自选列表、加减自选与个股资讯经本插件的宿主一半发出（带登录头的请求在宿主，令牌不进界面）；证券搜索经宿主的行情插件，
 * 是公开接口。宿主原样给回 JSON，这里按信任边界逐条校验，坏数据不进渲染层。
 * @module @ftai/plugin-watchlist/client/services/watchlist
 */
import { stripSecurityNamePrefix } from "../lib/security-name.ts";
import type { RemoteResult } from "@ftai/plugin-sdk/remote";
import {
  isQuoteNumeric,
  parseCapabilities,
  type MarketId,
  type QuoteNumeric,
  type SecurityCapabilities,
} from "@ftai/market-data";
import type { Context } from "cordis";
import type {} from '@ftai/plugin-sdk/remote'
import type {} from "@ftai/plugin-watchlist/remote";
import type {} from "@ftai/plugin-market/remote";
import type { AppLogger, StockChartDrawing } from "@ftai/plugin-sdk/app";

const SEARCH_LIMIT = 50;

/**
 * 服务端在标的缺少行情或基础信息时，会把 name/close/change_rate 一并返回 null，
 * 客户端不能因单条缺失拒绝整张列表，由展示层各自兜底。
 */
export type WatchlistItem = {
  board: string | null;
  change_rate: number | null;
  close: string | null;
  name: string | null;
  pinned: boolean;
  symbol: string;
  /**
   * 标的类型（`stock` / `index`），只用来判断指数；不做校验，缺失或取值意外时按个股处理，不拒绝整张列表。
   */
  type?: unknown;
  change?: QuoteNumeric | undefined;
  prev_close?: QuoteNumeric | undefined;
  open?: QuoteNumeric | undefined;
  high?: QuoteNumeric | undefined;
  low?: QuoteNumeric | undefined;
  avg?: QuoteNumeric | undefined;
  amplitude?: QuoteNumeric | undefined;
  limit_up?: QuoteNumeric | undefined;
  limit_down?: QuoteNumeric | undefined;
  volume?: QuoteNumeric | undefined;
  turnover?: QuoteNumeric | undefined;
  turnover_rate?: QuoteNumeric | undefined;
  bid_ask_ratio?: QuoteNumeric | undefined;
  change_rate_day5?: QuoteNumeric | undefined;
  change_rate_day10?: QuoteNumeric | undefined;
  change_rate_day20?: QuoteNumeric | undefined;
  change_rate_day60?: QuoteNumeric | undefined;
  change_rate_ytd?: QuoteNumeric | undefined;
  bvps?: QuoteNumeric | undefined;
  eps_ttm?: QuoteNumeric | undefined;
  pe_ttm?: QuoteNumeric | undefined;
  pb?: QuoteNumeric | undefined;
  ps_ttm?: QuoteNumeric | undefined;
  roe_ttm?: QuoteNumeric | undefined;
  market_cap?: QuoteNumeric | undefined;
  float_a_market_cap?: QuoteNumeric | undefined;
  shares?: QuoteNumeric | undefined;
  float_a_shares?: QuoteNumeric | undefined;
  /** 行情时间（纳秒），随详细行情返回；实时报价与轮询结果按它取新。 */
  ts_nanos?: QuoteNumeric | undefined;
  /** 有哪些数据；没有行情的行与还没有这一项的服务端不给，按有处理。 */
  capabilities?: SecurityCapabilities | undefined;
};

const WATCHLIST_DETAIL_NUMERIC_FIELDS = [
  "change",
  "prev_close",
  "open",
  "high",
  "low",
  "avg",
  "amplitude",
  "limit_up",
  "limit_down",
  "volume",
  "turnover",
  "turnover_rate",
  "bid_ask_ratio",
  "change_rate_day5",
  "change_rate_day10",
  "change_rate_day20",
  "change_rate_day60",
  "change_rate_ytd",
  "bvps",
  "eps_ttm",
  "pe_ttm",
  "pb",
  "ps_ttm",
  "roe_ttm",
  "market_cap",
  "float_a_market_cap",
  "shares",
  "float_a_shares",
  "ts_nanos",
] as const satisfies ReadonlyArray<keyof WatchlistItem>;

export type SecuritySearchItem = {
  name: string;
  symbol_id: string;
  symbol: string;
};

/** 资讯每页条数，与宿主一半的 `NEWS_FEED_PAGE_SIZE` 一致：这一页不满就是没有更多了。 */
export const STOCK_NEWS_FEED_PAGE_SIZE = 20;

/** 资讯条目只保留展示会用到的字段；`id` 可能含内部代码（如 `601318.XSHG`），只当不透明 key 用。 */
export type StockNewsFeedItem = {
  id: string;
  cursor: string;
  date_time: string;
  data: {
    title: string;
    summary: string;
    source_urls: string[];
    source_domains: Array<string | null>;
  };
};

export class WatchlistError extends Error {
  constructor(
    public readonly kind: "unauthorized" | "unavailable",
    message?: string,
  ) {
    super(message ?? kind);
    this.name = "WatchlistError";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isWatchlistItem(value: unknown): value is WatchlistItem {
  if (!isRecord(value)) return false;
  const item = value;
  return (
    (typeof item.board === "string" || item.board === null) &&
    (item.change_rate === null ||
      (typeof item.change_rate === "number" &&
        Number.isFinite(item.change_rate))) &&
    (typeof item.close === "string" || item.close === null) &&
    (typeof item.name === "string" || item.name === null) &&
    typeof item.pinned === "boolean" &&
    typeof item.symbol === "string" &&
    // detail=true 的行情字段在服务端存在字符串/数字两种编码，缺失值兼容 null。
    WATCHLIST_DETAIL_NUMERIC_FIELDS.every((key) => isQuoteNumeric(item[key]))
  );
}

const isFilled = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

/** 只留展示用的字段；数据源没有名称（`name` 为 null）的标的用代码当名称。 */
function parseSecuritySearchItem(value: unknown): SecuritySearchItem {
  if (!isRecord(value)) throw new Error("expected security search item");
  const { symbol, symbol_id } = value;
  const name = value.name === null ? symbol_id : value.name;
  if (!isFilled(name) || !isFilled(symbol_id) || !isFilled(symbol))
    throw new Error("expected security search item with valid fields");
  return { name, symbol_id, symbol };
}

/** 无权益用户会拿到脱敏后的空标题 / 空摘要，仍是合法条目，这里只校验类型不校验非空。 */
function isStockNewsFeedItem(value: unknown): value is StockNewsFeedItem {
  if (!isRecord(value) || !isRecord(value.data)) return false;
  const item = value;
  const fields = value.data;
  return (
    ["id", "cursor", "date_time"].every(
      (key) => typeof item[key] === "string",
    ) &&
    ["title", "summary"].every((key) => typeof fields[key] === "string") &&
    Array.isArray(fields.source_urls) &&
    fields.source_urls.every((url) => typeof url === "string") &&
    Array.isArray(fields.source_domains) &&
    fields.source_domains.every(
      (domain) => domain === null || typeof domain === "string",
    )
  );
}

/** 连接和日志由插件实例传入，这里只做边界解析，不持有界面状态或账号令牌。 */
export interface WatchlistServicePorts {
  watchlist(signal?: AbortSignal): Promise<Context>;
  market(signal?: AbortSignal): Promise<Context>;
  logger: Pick<AppLogger, "warn">;
}
export function createWatchlistService(ports: WatchlistServicePorts) {
  const { logger } = ports;
  /**
   * 调用一个 remote 方法并按信任边界解析：宿主的 `signed-out` 换成 unauthorized，其余失败与形状不对都是 unavailable
   * 并记日志（不含响应体）；主动取消原样抛出、不记。
   * @param request - 写进日志的请求说明。
   */
  async function call<W, T>(
    request: string,
    invoke: () => Promise<RemoteResult<W>>,
    signal: AbortSignal | undefined,
    parse: (value: W) => T,
  ): Promise<T> {
    let result: RemoteResult<W>;
    try {
      result = await invoke();
    } catch (error) {
      if (signal?.aborted) throw error;
      logger.warn("request failed", {
        request,
        error: "remote_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
      throw new WatchlistError("unavailable");
    }
    if (!result.ok) {
      if (signal?.aborted) throw signal.reason;
      const { code } = result.error;
      if (code === "ftai-watchlist/signed-out")
        throw new WatchlistError("unauthorized");
      logger.warn("request failed", { request, error: code });
      throw new WatchlistError("unavailable");
    }
    try {
      return parse(result.value);
    } catch (error) {
      logger.warn("request failed", {
        request,
        error: "invalid_schema",
        detail: error instanceof Error ? error.message : String(error),
      });
      throw new WatchlistError("unavailable");
    }
  }

  function arrayOf<T>(
    isItem: (value: unknown) => value is T,
    label: string,
  ): (value: unknown) => T[] {
    return (value) => {
      if (!Array.isArray(value) || !value.every(isItem))
        throw new Error(`expected ${label} array with valid items`);
      return value;
    };
  }

  /** `markets` 之外的自选服务端不返回，仍存在账号里。 */
  async function fetchWatchlist(
    markets: readonly MarketId[],
    signal?: AbortSignal,
  ): Promise<WatchlistItem[]> {
    const ctx = await ports.watchlist(signal);
    signal?.throwIfAborted();
    const parseItems = arrayOf(isWatchlistItem, "watchlist");
    return call(
      "watchlist",
      () => ctx.remote.ftaiWatchlist.list([...markets], signal),
      signal,
      (value) =>
        parseItems(value).map((item) => ({
          ...item,
          capabilities:
            item.capabilities === undefined
              ? undefined
              : parseCapabilities(item.capabilities),
        })),
    );
  }

  /**
   * 拉取某只股票已落库的 AI 资讯解读。`cursor` 取上一页最后一条的 `cursor` 原样回传，不解析、不改写；
   * 接口按用户校验权益，未登录映射为 unauthorized。
   */
  async function fetchStockNewsFeed(
    symbol: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<StockNewsFeedItem[]> {
    const ctx = await ports.watchlist(signal);
    signal?.throwIfAborted();
    return call(
      `news ${symbol}`,
      () => ctx.remote.ftaiWatchlist.newsFeed(symbol, cursor, signal),
      signal,
      arrayOf(isStockNewsFeedItem, "news feed"),
    );
  }

  /** 在给定市场里搜证券，经宿主的行情插件（@ftai/plugin-market）发出，它是公开接口、不带登录头。 */
  async function searchSecurities(
    query: string,
    markets: readonly MarketId[],
    signal?: AbortSignal,
  ): Promise<SecuritySearchItem[]> {
    const normalizedQuery = query.trim();
    if (!normalizedQuery) return [];
    const ctx = await ports.market(signal);
    signal?.throwIfAborted();
    const search = (text: string) =>
      call(
        "market search",
        () =>
          ctx.remote.ftaiMarket.searchSecurities(text, SEARCH_LIMIT, [...markets], signal),
        signal,
        (value) => {
          if (!Array.isArray(value)) throw new Error("expected security search array");
          return value.map(parseSecuritySearchItem);
        },
      );
    let items = await search(normalizedQuery);
    signal?.throwIfAborted();
    const unprefixed = stripSecurityNamePrefix(normalizedQuery);
    // 原名称命中时不多发请求；回退仍使用同一取消信号及边界校验。
    if (!items.length && unprefixed !== normalizedQuery) items = await search(unprefixed);
    return items;
  }

  async function addWatchlist(
    symbol: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const ctx = await ports.watchlist(signal);
    signal?.throwIfAborted();
    await call(
      `add ${symbol}`,
      () => ctx.remote.ftaiWatchlist.addSymbol(symbol, signal),
      signal,
      () => undefined,
    );
  }

  async function removeWatchlist(
    symbol: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const ctx = await ports.watchlist(signal);
    signal?.throwIfAborted();
    await call(
      `remove ${symbol}`,
      () => ctx.remote.ftaiWatchlist.removeSymbol(symbol, signal),
      signal,
      () => undefined,
    );
  }

  async function loadDrawings(symbol: string, signal: AbortSignal): Promise<StockChartDrawing[]> {
    const ctx = await ports.watchlist(signal);
    signal.throwIfAborted();
    return call(
      "load drawings",
      () => ctx.remote.ftaiWatchlist.drawings(symbol, signal),
      signal,
      (value) => {
        if (!Array.isArray(value)) throw new Error("expected drawings array");
        return value;
      },
    );
  }

  async function saveDrawings(symbol: string, drawings: StockChartDrawing[], signal: AbortSignal): Promise<void> {
    const ctx = await ports.watchlist(signal);
    signal.throwIfAborted();
    await call(
      "save drawings",
      () => ctx.remote.ftaiWatchlist.saveDrawings(symbol, drawings, signal),
      signal,
      () => undefined,
    );
  }

  return {
    loadDrawings,
    saveDrawings,
    fetchWatchlist,
    fetchStockNewsFeed,
    searchSecurities,
    addWatchlist,
    removeWatchlist,
  };
}
