/**
 * 未登录态本机自选存储与行情补齐：
 * - 自选代码列表保存在本机插件偏好（`localSymbols`），按加入顺序去重持久化，与登录后账号云端自选彼此独立；
 * - 行情通过公开匿名接口（`ftaiMarket.security`）限并发补齐为完整的 `WatchlistItem`，单只缺失或失败不阻塞整张列表。
 * @module @ftai/plugin-watchlist/client/services/local-watchlist
 */
import { marketOfSymbol, type MarketId, type SecurityInfo } from "@ftai/market-data";
import type { AppLogger } from "@ftai/plugin-sdk/app";
import { isAbortError } from "../lib/abort.ts";
import { MINI_INDEX_DEFAULT } from "../lib/mini-index-bar.ts";
import { WatchlistError, type WatchlistItem } from "./watchlist-api.ts";

export const LOCAL_SYMBOLS_PREFERENCE = "localSymbols";
/** 未登录首次初始化写入的默认本机自选（三大指数：上证指数、深证成指、创业板指）。 */
export const DEFAULT_LOCAL_WATCHLIST_SYMBOLS: readonly string[] = MINI_INDEX_DEFAULT;
/** 本机自选列表补齐行情的并发上限，与宿主 `@ftai/plugin-market` 单主机连接上限保持一致。 */
export const LOCAL_WATCHLIST_CONCURRENCY = 6;
const MAX_SYMBOL_LENGTH = 32;

export interface LocalWatchlistPorts {
  loadSecurityInfo(
    symbol: string,
    signal: AbortSignal,
  ): Promise<SecurityInfo | null>;
  cache?: Map<string, SecurityInfo>;
  preferences: {
    get(key: string, fallback: unknown): Promise<unknown>;
    set(key: string, value: unknown): void;
  };
  logger: Pick<AppLogger, "warn">;
}

function isValidSymbol(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= MAX_SYMBOL_LENGTH &&
    trimmed !== "." &&
    trimmed !== ".."
  );
}

/** 清洗从本机偏好读出的代码列表：去空白、丢弃非法值、按首次出现顺序去重。 */
export function normalizeLocalSymbols(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const entry of value) {
    if (!isValidSymbol(entry)) continue;
    const symbol = entry.trim();
    if (seen.has(symbol)) continue;
    seen.add(symbol);
    result.push(symbol);
  }
  return result;
}

function decimalToString(
  value: { toString(): string } | null | undefined,
): string | null {
  return value == null ? null : value.toString();
}

function placeholderItem(symbol: string): WatchlistItem {
  return {
    symbol,
    name: null,
    board: null,
    close: null,
    change_rate: null,
    pinned: false,
  };
}

/** 将公开标的行情（`SecurityInfo`）映射为自选表行结构（`WatchlistItem`），缺失值保留 null 由展示层兜底。 */
export function securityInfoToWatchlistItem(
  symbol: string,
  info: SecurityInfo | null,
): WatchlistItem {
  if (!info) return placeholderItem(symbol);
  const name = info.symbol_name.trim() ? info.symbol_name : null;
  const changeRate = info.change_rate?.toNumber() ?? null;
  return {
    symbol,
    name,
    board: info.board ?? null,
    type: info.type,
    pinned: false,
    close: decimalToString(info.close),
    change_rate:
      changeRate !== null && Number.isFinite(changeRate) ? changeRate : null,
    change: decimalToString(info.change),
    prev_close: decimalToString(info.prev_close),
    open: decimalToString(info.open),
    high: decimalToString(info.high),
    low: decimalToString(info.low),
    avg: decimalToString(info.avg),
    amplitude: decimalToString(info.amplitude),
    limit_up: decimalToString(info.limit_up),
    limit_down: decimalToString(info.limit_down),
    volume: decimalToString(info.volume),
    turnover: decimalToString(info.turnover),
    turnover_rate: decimalToString(info.turnover_rate),
    bid_ask_ratio: decimalToString(info.bid_ask_ratio),
    change_rate_day5: decimalToString(info.change_rate_day5),
    change_rate_day10: decimalToString(info.change_rate_day10),
    change_rate_day20: decimalToString(info.change_rate_day20),
    change_rate_day60: decimalToString(info.change_rate_day60),
    change_rate_ytd: decimalToString(info.change_rate_ytd),
    bvps: decimalToString(info.bvps),
    eps_ttm: decimalToString(info.eps_ttm),
    pe_ttm: decimalToString(info.pe_ttm),
    pb: decimalToString(info.pb),
    ps_ttm: decimalToString(info.ps_ttm),
    roe_ttm: decimalToString(info.roe_ttm),
    market_cap: decimalToString(info.market_cap),
    float_a_market_cap: decimalToString(info.float_a_market_cap),
    shares: decimalToString(info.shares),
    float_a_shares: decimalToString(info.float_a_shares),
    ts_nanos: info.ts_nanos || null,
    capabilities: info.capabilities,
  };
}

export function createLocalWatchlist(ports: LocalWatchlistPorts) {
  let symbols: string[] = [];
  let loaded = false;
  let loadPromise: Promise<void> | undefined;

  // 共享一次初始化加载：并发增删（如批量删除）都等本机列表就绪后再同步修改内存数组并持久化，避免相互覆盖。
  // 偏好未初始化（非数组）时写入默认三大指数；若已显式存过数组（含用户清空后的 `[]`），则原样沿用、不再回填默认项。
  function ensureLoaded(): Promise<void> {
    if (loaded) return Promise.resolve();
    loadPromise ??= ports.preferences
      .get(LOCAL_SYMBOLS_PREFERENCE, null)
      .then((raw) => {
        if (Array.isArray(raw)) {
          symbols = normalizeLocalSymbols(raw);
        } else {
          symbols = [...DEFAULT_LOCAL_WATCHLIST_SYMBOLS];
          ports.preferences.set(LOCAL_SYMBOLS_PREFERENCE, symbols);
        }
        loaded = true;
      })
      .finally(() => {
        loadPromise = undefined;
      });
    return loadPromise;
  }

  /** 已登记但不在 `markets` 里的市场（没开放）不列也不请求，代码仍留在本机。 */
  async function list(
    markets: readonly MarketId[],
    signal: AbortSignal,
  ): Promise<WatchlistItem[]> {
    await ensureLoaded();
    signal.throwIfAborted();
    const snapshot = symbols.filter((symbol) => {
      const market = marketOfSymbol(symbol);
      return !market || markets.includes(market.id);
    });
    if (!snapshot.length) return [];

    const results = new Array<WatchlistItem>(snapshot.length);
    let cursor = 0;
    let succeeded = 0;
    let failed = 0;

    const worker = async (): Promise<void> => {
      while (!signal.aborted) {
        const index = cursor++;
        if (index >= snapshot.length) return;
        const symbol = snapshot[index]!;
        try {
          const info = await ports.loadSecurityInfo(symbol, signal);
          if (signal.aborted) return;
          if (info) ports.cache?.set(symbol, info);
          results[index] = securityInfoToWatchlistItem(symbol, info);
          succeeded += 1;
        } catch (error) {
          if (signal.aborted || isAbortError(error)) return;
          failed += 1;
          ports.logger.warn("local watchlist quote failed", { symbol, error });
          // 单只标的网络失败时优先沿用本代缓存行情，没有再回退占位行，避免个别超时打坏整张表。
          const cached = ports.cache?.get(symbol) ?? null;
          results[index] = securityInfoToWatchlistItem(symbol, cached);
        }
      }
    };

    const workers = Math.min(LOCAL_WATCHLIST_CONCURRENCY, snapshot.length);
    await Promise.all(Array.from({ length: workers }, () => worker()));
    signal.throwIfAborted();

    // 所有标的均因网络/服务异常失败（且无任何成功响应）时抛出 unavailable，让界面进入错误重试或后台保留旧值。
    if (succeeded === 0 && failed === snapshot.length) {
      throw new WatchlistError("unavailable");
    }
    return results;
  }

  async function add(symbol: string, signal: AbortSignal): Promise<void> {
    if (!isValidSymbol(symbol)) {
      throw new WatchlistError("unavailable", "invalid symbol");
    }
    const normalized = symbol.trim();
    await ensureLoaded();
    signal.throwIfAborted();
    if (!symbols.includes(normalized)) {
      symbols = [...symbols, normalized];
      ports.preferences.set(LOCAL_SYMBOLS_PREFERENCE, symbols);
    }
  }

  async function remove(symbol: string, signal: AbortSignal): Promise<void> {
    await ensureLoaded();
    signal.throwIfAborted();
    const next = symbols.filter((entry) => entry !== symbol);
    if (next.length !== symbols.length) {
      symbols = next;
      ports.preferences.set(LOCAL_SYMBOLS_PREFERENCE, symbols);
    }
  }

  return { list, add, remove };
}
