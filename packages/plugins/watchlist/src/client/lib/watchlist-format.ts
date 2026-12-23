import type { MessageScope } from "@ftai/plugin-sdk/features";
import { marketOfSymbol, priceDecimalsOf } from "@ftai/market-data";

export type WatchlistValueFormat =
  | "number"
  | "price"
  | "percent"
  | "compact"
  | "integer"
  | "lots";

/**
 * 报价位数按所属市场与品种取交易所的最小报价单位（见市场注册表的 priceDecimals，如 A 股 ETF 0.001 元显示三位）。
 * 接口给的是去掉末尾 0 的十进制串（如 ETF 的 2.32），位数不足时由这里补零；复权价、均价等算出来的值在这里舍入。
 * 代码不属于已登记市场时按两位。
 */
export function watchlistPriceDigits(symbol: string | null | undefined, type: unknown): number {
  const market = symbol ? marketOfSymbol(symbol) : null;
  return market ? priceDecimalsOf(market, typeof type === "string" ? type : null) : 2;
}

/** 代码所属市场的每手股数；不属于已登记市场时为 1，成交量直接按股显示。 */
export function watchlistLotSize(symbol: string | null | undefined): number {
  return (symbol ? marketOfSymbol(symbol)?.lotSize : undefined) ?? 1;
}

export function parseWatchlistNumber(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value.trim().length === 0) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** 自选列表与详情接口的成交量原始单位是股，按所属市场的每手股数换算为手。 */
export function toWatchlistLots(value: unknown, lotSize: number): number | null {
  const parsed = parseWatchlistNumber(value);
  return parsed === null ? null : Math.trunc(parsed / lotSize);
}

export type WatchlistDetailColorRule =
  | "row-change"
  | "value-change"
  | "prev-close";

// 中国股票遵循红涨绿跌；平盘用普通前景色（浅黑深白），仅数据缺失用灰色，以便区分两种状态。
export function getChangeRateClass(rate: number | null): string {
  if (rate === null) return "text-muted-foreground";
  if (rate > 0) return "text-market-up";
  if (rate < 0) return "text-market-down";
  return "text-foreground";
}

/** 现价跟着涨跌着色；有价格但没有涨跌（数据源不提供）时用正文色，不显示成灰字。 */
export function getPriceClass(close: string | null, rate: number | null): string {
  return rate === null && close !== null ? "text-foreground" : getChangeRateClass(rate);
}

/**
 * detail 字段着色：值缺失或规则所需的基准缺失时返回空串，交给容器沿用默认前景色，
 * 不返回中性色是为了避免把「没有着色规则」也渲染成灰字。
 */
export function getDetailValueClass(
  rule: WatchlistDetailColorRule | undefined,
  value: number | null,
  prevClose: number | null,
  changeRate: number | null,
): string {
  if (!rule || value === null) return "";
  if (rule === "prev-close") {
    return prevClose === null ? "" : getChangeRateClass(value - prevClose);
  }
  return getChangeRateClass(rule === "row-change" ? changeRate : value);
}

// 涨跌幅热力分档阈值（小数编码）：|x| ≥ 6% 最亮、≥ 3% 中档、其余最暗；按档跳变而不是连续渐变，一眼能数出档位。
export const WATCHLIST_HEAT_TIERS = [0.06, 0.03] as const;

// 指数的日内波动远小于个股，按个股阈值几乎全落在最暗档；市场页的行业色块改用这组阈值（2%、1%）。
export const WATCHLIST_INDEX_HEAT_TIERS = [0.02, 0.01] as const;
// 市场页色块按区间分档：区间越长常见幅度越大，阈值随之放宽，免得 20 日的色块几乎全是最深一档。
export const MARKET_PERIOD_HEAT_TIERS = {
  day: WATCHLIST_INDEX_HEAT_TIERS,
  day5: [0.05, 0.025],
  day20: [0.1, 0.05],
} as const satisfies Record<"day" | "day5" | "day20", readonly [number, number]>;

export type WatchlistHeatTier =
  | "flat"
  | "up-1"
  | "up-2"
  | "up-3"
  | "down-1"
  | "down-2"
  | "down-3";

/** 涨跌幅热力档位：缺失值返回 undefined（不铺色），平盘为 flat，其余按幅度分 1–3 档。 */
export function getWatchlistHeatTier(
  value: number | null,
  tiers: readonly [number, number] = WATCHLIST_HEAT_TIERS,
): WatchlistHeatTier | undefined {
  if (value === null) return undefined;
  if (value === 0) return "flat";
  const magnitude = Math.abs(value);
  const tier = magnitude >= tiers[0] ? 3 : magnitude >= tiers[1] ? 2 : 1;
  return `${value > 0 ? "up" : "down"}-${tier}` as WatchlistHeatTier;
}

/**
 * 自选各列表预设共用的行情数值格式化；缺失值统一显示占位符，不阻塞整张列表。
 * priceDigits 与 lotSize 是价格位数与每手股数的缺省值：单个标的的详情按它的代码与品种传
 * （watchlistPriceDigits、watchlistLotSize），列表逐行在调用时传。
 */
export function createWatchlistFormat(
  { t, n }: Pick<MessageScope, "t" | "n">,
  defaultPriceDigits: number = 2,
  defaultLotSize: number = 1,
) {
  function formatChangeRate(rate: number | null): string {
    if (rate === null) return t("detail.placeholder");
    return n(rate, {
      style: "percent",
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  /** 现价；digits 由 watchlistPriceDigits 按品种给出。 */
  function formatClose(close: string | null, digits = defaultPriceDigits): string {
    if (close === null) return t("detail.placeholder");
    const value = Number(close);
    return Number.isFinite(value)
      ? n(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })
      : close;
  }

  /**
   * detail=true 的字段按服务端编码统一转为本地化数字。
   * signed 只作用于 number、price 与 percent：正数加「+」，平盘 0 不带符号。
   * price 是价格类字段（现价、开高低、昨收、均价、涨跌额、涨跌停、档位价），按 priceDigits 定位数，其余格式忽略它。
   */
  function formatWatchlistValue(
    value: unknown,
    format: WatchlistValueFormat,
    signed = false,
    priceDigits = defaultPriceDigits,
    lotSize = defaultLotSize,
  ): string {
    const parsed = parseWatchlistNumber(value);
    if (parsed === null) return t("detail.placeholder");
    const signDisplay = signed ? "exceptZero" : "auto";
    if (format === "percent") {
      return n(parsed, {
        style: "percent",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
        signDisplay,
      });
    }
    if (format === "lots") {
      return n(toWatchlistLots(parsed, lotSize)!, {
        notation: "compact",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }
    if (format === "compact") {
      return n(parsed, {
        notation: "compact",
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      });
    }
    if (format === "integer") return n(parsed, { maximumFractionDigits: 0 });
    const digits = format === "price" ? priceDigits : 2;
    return n(parsed, {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
      signDisplay,
    });
  }

  return { formatChangeRate, formatClose, formatWatchlistValue };
}
