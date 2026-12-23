import { ReportMatrix } from "./ReportMatrix.tsx";
type RetryKey = "info" | "description" | "reports" | "related" | "dividends";
import { marketStatusOf } from "./runtime.ts";
import { Fragment, useMemo, useState, useId, type ReactNode } from "react";
import {
  cn,
  Button,
  Notice,
  SegmentedControl,
  SplitButton,
  StatusDot,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  useOpenInApp,
} from '@ftai/plugin-sdk/app'
import { useBlock, useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";
import {
  createWatchlistFormat,
  getChangeRateClass,
  getDetailValueClass,
  parseWatchlistNumber,
  type WatchlistValueFormat,
  watchlistLotSize,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import { watchlistDetailColumns } from "../components/watchlist-columns.ts";
import {
  sortRelatedSecurities,
  type RelatedSort,
} from "../lib/watchlist-sort.ts";
import { RelatedSortHeaderCells } from "./SortHeader.tsx";
import {
  HOME_MARKET,
  marketOfSymbol,
  providesQuoteField,
  quoteDataTimeMillis,
  supportsInterval,
  type SecurityCapabilities,
  type SecurityInfo,
  type SecurityStatus,
  type SecurityDetail,
  type SecurityProfile,
  type FinancialReport,
  type RelatedSecurity,
  type DividendRecord,
} from "@ftai/market-data";
import {
  annualizedPe,
  indicatorPeriods,
  MAX_INDICATOR_PERIODS,
  mergeIntraday,
  priorYearReport,
  range52w,
  RANGE_FIELDS,
  matrixReports,
  reportPeriodLabel,
  reportType,
  toLots,
  TRADE_FIELDS,
  VALUATION_FIELDS,
  DEPTH_SUMMARY_ROWS,
  yoy,
  type AsideField,
  type Block,
  type BlockStatus,
  type Range52w,
} from "../components/watchlist-financials.ts";
import {
  IconExternalLink,
} from "@tabler/icons-react";
import { WatchlistError } from "../services/watchlist-api.ts";
import { NewsFeed } from "./NewsFeed.tsx";
import { WatchButton } from "./WatchButton.tsx";
import { WatchGroupMenu } from "./GroupPicker.tsx";
import { Skeleton } from "./status.tsx";
import { intradayReferenceClose } from '../lib/intraday-quote.ts';

// 上游的 related 接口对指数返回的就是成分股，但最多 20 只、不能翻页、按代码排序，标题注明只是前 20 只；
// 请求的条数在行情插件的 securityListPath 里，两处一起改。
const RELATED_LIMIT = 20;

type Translate = ReturnType<typeof useMessages>["t"];
type FormatValue = ReturnType<typeof createWatchlistFormat>["formatWatchlistValue"];

// 英文缩写型指标统一带完整名称提示；键与行情字段 key / 占位 key 一致，中文名称走 glossary 文案。
const TERM_HINTS: Readonly<Record<string, string>> = {
  eps_ttm: "detail.aside.glossary.epsTtm",
  pe_ttm: "detail.aside.glossary.peTtm",
  pb: "detail.aside.glossary.pb",
  ps_ttm: "detail.aside.glossary.psTtm",
  peStatic: "detail.aside.glossary.peStatic",
  peDynamic: "detail.aside.glossary.peDynamic",
};

/** 标的有没有这个字段：行情字段看声明，实时详情里的委差随盘口、其余几项随估值。能力还没到时都按有，先画占位。 */
function hasAsideField(capabilities: SecurityCapabilities | undefined, field: AsideField): boolean {
  if (typeof field === "string") return providesQuoteField(capabilities, field);
  return !capabilities || (field.extra === "orderDiff" ? capabilities.orderBookLevels > 0 : capabilities.valuation);
}

/** 盘口、成交、估值与区间涨幅各面板共用的字段行，只列标的有的字段；取值上下文由调用方给出，两处的昨收口径因此一致。 */
function asideFieldRows(
  fields: readonly AsideField[],
  ctx: {
    t: Translate;
    formatWatchlistValue: FormatValue;
    infoData: SecurityInfo | undefined;
    extrasData: SecurityDetail | undefined;
    previousClose: number | null;
    changeRate: number | null;
  },
): AsideRow[] {
  const { t, formatWatchlistValue, infoData, extrasData, previousClose, changeRate } = ctx;
  const hintOf = (key: string) => {
    const hintKey = TERM_HINTS[key];
    return hintKey ? t(hintKey) : undefined;
  };
  return fields.filter((field) => hasAsideField(infoData?.capabilities, field)).map((field) => {
    if (typeof field !== "string") {
      const raw = extrasData?.[field.extra];
      // 委差上游按股给出，展示按手。
      const value = field.format === "integer" ? toLots(raw, watchlistLotSize(infoData?.symbol)) : raw?.toNumber() ?? null;
      return {
        key: field.extra,
        label: t(`detail.aside.field.${field.extra}`),
        hint: hintOf(field.extra),
        value: formatWatchlistValue(value, field.format),
        class: getDetailValueClass(field.colorRule, value, previousClose, changeRate),
      };
    }
    const column = watchlistDetailColumns.find((candidate) => candidate.key === field)!;
    const value = infoData?.[field]?.toNumber() ?? null;
    return {
      key: field,
      label: t(column.labelKey),
      hint: hintOf(field),
      value: formatWatchlistValue(value, column.format),
      class: getDetailValueClass(column.colorRule, value, previousClose, changeRate),
    };
  });
}

/** 昨收取分时参考收盘价（盘中以现价与涨跌额反推），缺失时退回原始昨收。 */
function previousCloseOf(infoData: SecurityInfo | undefined): number | null {
  return infoData
    ? intradayReferenceClose(infoData.close, infoData.change, infoData.prev_close)?.toNumber() ?? null
    : null;
}

type SectionKey =
  | "depth"
  | "trade"
  | "valuation"
  | "range"
  | "indicators"
  | "profitChart"
  | "disclosure"
  | "industry";
type AsideTab = "basic" | "news" | "dividends";
type IndicatorKey = "eps" | "bvps" | "netMargin" | "debtRatio";

const RIGHT_SECTIONS: readonly SectionKey[] = ["range", "indicators", "profitChart", "disclosure", "industry"];
/** 右栏板块依赖的数据能力；没写的板块随基础行情，总是画。 */
const SECTION_CAPABILITY: Partial<Record<SectionKey, "financialReports" | "profile">> = {
  indicators: "financialReports",
  profitChart: "financialReports",
  disclosure: "financialReports",
  industry: "profile",
};
// 右栏参考行情终端做底部 Tab：「基本」承载财务资料、简介与相关股票，「资讯」「分红」从图表底部收编过来；
// 三个面板始终挂载、只切显示，切换 Tab 不丢资讯已加载条目与滚动位置。
const ASIDE_TABS: readonly AsideTab[] = ["basic", "news", "dividends"];

// 各板块加载时的骨架条数，取数据到达后的大致行数（表格含表头一行，柱图约合五行）。
const SKELETON_ROWS: Readonly<Partial<Record<SectionKey, number>>> = {
  range: 4,
  indicators: 5,
  profitChart: 5,
  disclosure: 5,
  industry: 3,
};

// 财务指标、柱图与披露来自财报，公司概况来自 FTShare 的股票基础信息，各随自己的来源显示加载与出错；其余随基础行情。
const SECTION_SOURCE = {
  depth: "info",
  trade: "info",
  valuation: "info",
  range: "info",
  indicators: "reports",
  profitChart: "reports",
  disclosure: "reports",
  industry: "description",
} as const satisfies Record<SectionKey, "info" | "description" | "reports">;

const INDICATOR_ROWS: ReadonlyArray<{
  key: IndicatorKey;
  field: "eps" | "bvps" | "net_profit_margin" | "debt_to_asset_ratio";
  label: string;
  hint?: string;
  format: WatchlistValueFormat;
}> = [
  { key: "eps", field: "eps", label: "detail.aside.report.eps", hint: "detail.aside.glossary.eps", format: "number" },
  { key: "bvps", field: "bvps", label: "detail.aside.field.bps", hint: "detail.aside.glossary.bps", format: "number" },
  { key: "netMargin", field: "net_profit_margin", label: "detail.aside.field.netMargin", format: "percent" },
  { key: "debtRatio", field: "debt_to_asset_ratio", label: "detail.aside.field.debtRatio", format: "percent" },
];

/** 数据能力还没到（标的信息加载中）时盘口占位的档数，与 A 股一致，免得加载完成时版面跳动。 */
const PLACEHOLDER_DEPTH_LEVELS = 5;
/** 挂单量能微条占行宽的最大与最小百分比：最大档留出右侧数字位置，最小档保证有挂单时可见。 */
const DEPTH_BAR_MAX_PERCENT = 56;
const DEPTH_BAR_MIN_PERCENT = 8;

/** 并排布局下的键值网格：按单元最小宽度自动分列，窄于 18rem 的容器收成单列。 */
const AUTO_FIT_GRID =
  "grid-cols-[repeat(auto-fit,minmax(var(--watchlist-aside-quote-min-cell),1fr))] gap-x-4 @min-[18rem]:grid-cols-1";

/** 「标签 数值」键值对，委比、委差与涨跌停中轴条共用。 */
function LabelValue({ row }: { row: Pick<AsideRow, "label" | "value" | "class"> }) {
  return (
    <span className="inline-flex items-baseline gap-1">
      <span className="text-muted-foreground">{row.label}</span>
      <span className={cn("font-medium", row.class)}>{row.value}</span>
    </span>
  );
}

type DepthRow = {
  key: string;
  label: string;
  price: string;
  priceClass: string;
  rawAmount: number | null;
  amount: string;
};

/** 一侧五档挂单：每行价格、挂单量（额）与按最大挂单归一化的量能微条。 */
function DepthRows({
  rows,
  side,
  barPercent,
}: {
  rows: readonly DepthRow[];
  side: "ask" | "bid";
  barPercent(rawAmount: number | null): number;
}) {
  return rows.map((row) => {
    const percent = barPercent(row.rawAmount);
    return (
      <div key={row.key} className="watchlist-depth-row col-span-3">
        {percent > 0 && (
          <span
            aria-hidden="true"
            className={cn("watchlist-depth-bar", side === "ask" ? "is-ask" : "is-bid")}
            style={{ width: `${percent}%` }}
          />
        )}
        <span className="flex h-5 items-center text-muted-foreground">{row.label}</span>
        <span className={cn("flex h-5 items-center justify-end font-medium", row.priceClass)}>{row.price}</span>
        <span className="flex h-5 items-center justify-end">{row.amount}</span>
      </div>
    );
  });
}

export function Term({
  label,
  hint,
}: {
  label: string;
  hint?: string | undefined;
}) {
  return hint ? (
    <Tooltip>
      <TooltipTrigger asChild>
        <span className="watchlist-aside-term">{label}</span>
      </TooltipTrigger>
      <TooltipContent side="top">{hint}</TooltipContent>
    </Tooltip>
  ) : (
    <>{label}</>
  );
}
/** 右区长文本（公司简介、主营业务）：折叠态只露两行，行尾内嵌展开控件；换了文本就回到折叠态。 */
export function ClampText({ text }: { text: string }) {
  // 展开态只认展开时的那段文本：换文本在同一次渲染里就按折叠态画出，不会先闪一帧展开的新文本。
  const [expandedText, setExpandedText] = useState<string | null>(null),
    expanded = expandedText === text,
    { t } = useMessages();
  return (
    <p
      className={cn("text-xs leading-4.5 text-muted-foreground", !expanded && "watchlist-clamp-collapsed")}
    >
      {expanded ? (
        <>
          <span>{text}</span>
          <span aria-hidden="true">&#8288;</span>
          <Button
            variant="ghost"
            size="icon-xs"
            className="ml-0.5 size-4.5 align-middle"
            title={t("detail.aside.collapseIntroduction")}
            aria-label={t("detail.aside.collapseIntroduction")}
            aria-expanded={true}
            onClick={() => setExpandedText(null)}
          >
            <span
              aria-hidden="true"
              className="watchlist-clamp-toggle-shape is-expanded"
            />
          </Button>
        </>
      ) : (
        <>
          <span className="sr-only">{text}</span>
          <span className="watchlist-clamp-collapsed-tail">
            <span aria-hidden="true">…</span>
            <Button
              variant="ghost"
              size="icon-xs"
              className="size-4.5 focus-visible:-outline-offset-2"
              title={t("detail.aside.expandIntroduction")}
              aria-label={t("detail.aside.expandIntroduction")}
              aria-expanded={false}
              onClick={() => setExpandedText(text)}
            >
              <span aria-hidden="true" className="watchlist-clamp-toggle-shape" />
            </Button>
          </span>
          <span aria-hidden="true">{text}</span>
        </>
      )}
    </p>
  );
}

type QuoteHeaderProps = {
  name: string;
  symbol: string;
  info: Block<SecurityInfo>;
  /** 标的停牌/退市状态优先于全市场状态，补充资料尚未到达时沿用市场状态。 */
  securityStatus?: SecurityStatus | null | undefined;
  /** 市场页右区较窄，现价与名称用小一档的字号。 */
  compact?: boolean | undefined;
  /** 名称左侧的操作按钮（详情右栏放加自选按钮），其他用处不传。 */
  action?: ReactNode;
} & { onRetry(): void };
const SPECIAL_BOARDS: ReadonlySet<string> = new Set(["sh_star", "sz_chi_next", "bj"]);

export function QuoteHeader(props: QuoteHeaderProps) {
  const messages = useMessages(),
    { t, d } = messages;
  const { name, symbol, info } = props;

  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  const { formatWatchlistValue } = createWatchlistFormat(
    messages,
    watchlistPriceDigits(infoData?.symbol, infoData?.type),
    watchlistLotSize(infoData?.symbol),
  );
  const displayName = infoData?.symbol_name ?? props.name;
  // 名称下的代码保留交易所后缀（601318.SH），与列表、图表里去掉后缀的代码区分开；symbol 是请求用的完整代码。
  const displaySymbol = symbol;
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  // 只标出与主板交易规则不同的板块；上游 board 取 sh/sz（主板）、sh_star、sz_chi_next、bj，指数与 ETF 为 null，未知取值不显示。
  const boardLabel =
    infoData?.board && SPECIAL_BOARDS.has(infoData.board)
      ? t(`detail.aside.board.${infoData.board}`)
      : null;
  const marketStatus = useRuntimeSelector((state) => marketStatusOf(state, symbol));
  const market = marketOfSymbol(symbol);
  const statusLabel = props.securityStatus
    ? t(`detail.aside.securityStatus.${props.securityStatus}`)
    : marketStatus ? t(`detail.aside.marketStatus.${marketStatus}`) : null;

  /** 按市场当地时间；本土市场以外的带上时区名，免得当成北京时间。 */
  function formatUpdatedAt(value: number): string {
    const text = d(value, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      ...(market ? { timeZone: market.timeZone } : {}),
    });
    return market && market.id !== HOME_MARKET.id ? t(`detail.marketTime.${market.id}`, { time: text }) : text;
  }

  const isLiveMarket =
    !props.securityStatus &&
    (marketStatus === "open" || marketStatus === "open_call_auction");

  return (
    <Fragment>
      <header
        className={cn(
          "shrink-0 border-b border-border-subtle",
          "px-2.5",
          props.compact ? "py-1.5" : "py-2",
        )}
      >
        {/* 两段式专业抬头：首行展示完整标的名称、交易所代码与加自选按钮，避免窄栏截断标的名。 */}
        <div className="flex min-w-0 items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
            <h3
              className={cn(
                "truncate font-semibold tracking-tight text-foreground",
                props.compact ? "text-sm leading-5" : "text-base leading-6",
              )}
              title={displayName}
            >
              {displayName}
            </h3>
            <span className="shrink-0 text-xs leading-4 text-muted-foreground tabular-nums">
              {boardLabel ? `${boardLabel} · ` : null}
              {displaySymbol}
            </span>
          </div>
          {props.action ? (
            <div className="flex shrink-0 items-center">{props.action}</div>
          ) : null}
        </div>
        {/* 次行展示大号等宽现价、语义涨跌额/涨跌幅与单行不折行的交易状态时间。 */}
        <div className="mt-1 min-w-0 tabular-nums">
          {info.status === "loading" ? (
            <Skeleton rows={2} />
          ) : info.status === "error" ? (
            <Notice
              tone="danger"
              title={t("detail.error")}
              action={
                <Button variant="outline" size="xs" onClick={props.onRetry}>
                  {t("detail.retry")}
                </Button>
              }
            />
          ) : info.status === "empty" || !infoData ? (
            <div className="py-1.5 text-xs text-muted-foreground">
              {t("detail.empty")}
            </div>
          ) : (
            <div className="flex min-w-0 flex-col gap-0.5">
              <div className="flex min-w-0 flex-wrap items-baseline gap-2">
                <strong
                  className={cn(
                    "font-semibold leading-7 tracking-tight",
                    props.compact ? "text-xl" : "text-2xl",
                    // 灰色表示涨跌暂缺；本来就不提供涨跌的标的用普通前景色。
                    providesQuoteField(infoData.capabilities, "change_rate") ? getChangeRateClass(changeRate) : "text-foreground",
                  )}
                >
                  {formatWatchlistValue(infoData.close?.toNumber(), "price")}
                </strong>
                <span
                  className={cn(
                    "inline-flex items-baseline gap-1.5 whitespace-nowrap text-xs font-medium",
                    getChangeRateClass(changeRate),
                  )}
                >
                  {providesQuoteField(infoData.capabilities, "change") && (
                    <span>
                      {formatWatchlistValue(
                        infoData.change?.toNumber(),
                        "price",
                        true,
                      )}
                    </span>
                  )}
                  {providesQuoteField(infoData.capabilities, "change_rate") && (
                    <span>
                      {formatWatchlistValue(changeRate, "percent", true)}
                    </span>
                  )}
                </span>
              </div>
              <p className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap text-xs leading-4 text-muted-foreground">
                {statusLabel ? <StatusDot tone={isLiveMarket ? "success" : "neutral"} /> : null}
                {statusLabel ? <span>{statusLabel}</span> : null}
                {statusLabel ? <span aria-hidden="true">·</span> : null}
                <span className="truncate">
                  {formatUpdatedAt(market ? quoteDataTimeMillis(market, infoData.updatedAtMillis) : infoData.updatedAtMillis)}
                </span>
              </p>
            </div>
          )}
        </div>
      </header>
    </Fragment>
  );
}

const MARKET_QUOTE_FIELDS = [
  "close",
  "change_rate",
  "turnover",
  "volume",
  "open",
  "high",
  "low",
  "pe_ttm",
  "pb",
  "change_rate_ytd",
  "high52w",
  "low52w",
  "market_cap",
] as const;

/**
 * 市场页右区的精简行情：看指数用不上盘口，只列一列常用数据（现价、涨跌幅、成交、开高低、估值、年初与 52 周高低、总市值）。
 * 指数没有估值与市值时显示占位符。52 周高低取未复权日 K（约一年 250 根）的极值，再叠加当日实时高低，与个股详情一致。
 */
export function MarketQuoteList({
  symbol,
  info,
  onRetry,
}: {
  symbol: string;
  info: Block<SecurityInfo>;
  onRetry(): void;
}) {
  const messages = useMessages(),
    { t } = messages,
    infoData = info.status === "ready" ? info.data : undefined,
    { formatWatchlistValue } = createWatchlistFormat(
    messages,
    watchlistPriceDigits(infoData?.symbol, infoData?.type),
    watchlistLotSize(infoData?.symbol),
  );
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const previousClose = previousCloseOf(infoData);
  const capabilities = infoData?.capabilities;
  // 52 周高低由日 K 算出。
  const hasDaily = supportsInterval(capabilities, "1d");
  const range = useRange52w(symbol, infoData, hasDaily);
  if (info.status === "loading")
    return (
      <Skeleton rows={MARKET_QUOTE_FIELDS.length} className="px-2.5 py-2" />
    );
  if (info.status === "error")
    return (
      <Notice
        tone="danger"
        title={t("detail.error")}
        className="m-2.5"
        action={
          <Button variant="outline" size="xs" onClick={onRetry}>
            {t("detail.retry")}
          </Button>
        }
      />
    );
  const extremes = range52wRows(range, t, formatWatchlistValue);
  const rows = MARKET_QUOTE_FIELDS.filter((key) =>
    key === "high52w" || key === "low52w" ? hasDaily : providesQuoteField(capabilities, key),
  ).map((key) => {
    if (key === "high52w" || key === "low52w")
      return extremes.find((row) => row.key === key)!;
    if (key === "close")
      return {
        key,
        label: t("columns.close"),
        value: formatWatchlistValue(infoData?.close?.toNumber(), "price"),
        class: getChangeRateClass(changeRate),
      };
    if (key === "change_rate")
      // 涨跌幅后面带上涨跌额，与行情软件的「4.02% (50.12)」一致。
      return {
        key,
        label: t("columns.change"),
        value:
          formatWatchlistValue(changeRate, "percent", true) +
          (providesQuoteField(capabilities, "change")
            ? ` (${formatWatchlistValue(infoData?.change?.toNumber(), "price", true)})`
            : ""),
        class: getChangeRateClass(changeRate),
      };
    const column = watchlistDetailColumns.find(
      (candidate) => candidate.key === key,
    )!;
    const value = infoData?.[key]?.toNumber() ?? null;
    return {
      key,
      label: t(column.labelKey),
      value: formatWatchlistValue(value, column.format),
      class: getDetailValueClass(
        column.colorRule,
        value,
        previousClose,
        changeRate,
      ),
    };
  });
  return (
    <dl
      className="grid w-fit min-w-0 max-w-full grid-cols-1 px-2.5 py-2 text-xs leading-6 tabular-nums"
      aria-label={t("detail.aside.sections.trade")}
    >
      {rows.map((row) => (
        <div key={row.key} className="flex min-w-0 flex-wrap justify-between gap-x-2">
          <dt className="whitespace-nowrap text-muted-foreground">{row.label}</dt>
          <dd className={cn("ml-auto shrink-0", row.class)}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}

/** 历史区间叠加当日实时高低；日 K 缺失时不拿单日高低冒充 52 周高低，保持占位。 */
function withIntradayExtremes(history: Range52w | null | undefined, infoData: SecurityInfo | undefined) {
  return history
    ? mergeIntraday(history, infoData?.high?.toNumber() ?? null, infoData?.low?.toNumber() ?? null)
    : undefined;
}

type AsideRow = { key: string; label: string; hint: string | undefined; value: string; class: string };

/** 52 周高低两行：个股详情右栏、指数面板与市场页行情列表共用。 */
function range52wRows(
  range: Range52w | null | undefined,
  t: Translate,
  formatWatchlistValue: FormatValue,
): AsideRow[] {
  return (["high52w", "low52w"] as const).map((key) => ({
    key,
    label: t(`detail.aside.field.${key}`),
    hint: undefined,
    value: formatWatchlistValue(key === "high52w" ? range?.high : range?.low, "price"),
    class: "",
  }));
}

/**
 * 52 周高低：未复权日 K（约一年 250 根）的极值叠加当日实时高低，与个股详情一致。
 * 失败或没有日 K 时返回 null 保持占位，不拿单日高低冒充 52 周高低。enabled 为 false 时不发请求。
 */
function useRange52w(symbol: string, infoData: SecurityInfo | undefined, enabled = true) {
  const { data } = useEnvironment();
  const history = useBlock(
    `market-range52w:${symbol}`,
    async (signal) => {
      const value = await data.loadStockSeries(symbol, "1d", signal, {
        limit: 250,
        adjust: "None",
      });
      return value?.kind === "candlesticks" ? range52w(value.candles) : null;
    },
    { enabled },
  ).block.data;
  return withIntradayExtremes(history, infoData) ?? null;
}

/**
 * 指数的行情面板：没有盘口、换手与个股估值，只列成交、开高低、昨收与 PE、PB；
 * 底部面板与行情分栏再加区间涨幅与 52 周高低。个股详情（stacked）的右栏已有区间涨幅一节，不重复。
 * PE、PB 按产品要求保留：2026-11-13 实测上证指数、中证1000 上游都是空，显示占位符，上游补上后自然有值。
 */
const INDEX_FIELDS = [
  "turnover", "volume", "open", "prev_close", "high", "low", "pe_ttm", "pb",
] as const satisfies readonly AsideField[];
const INDEX_RANGE_FIELDS = [
  "change_rate_day5", "change_rate_day20", "change_rate_day60", "change_rate_ytd",
] as const satisfies readonly AsideField[];

/** 按盘口能力决定预设信息区的宽度与内容，能力尚未返回时为盘口占位。 */
export function presetQuoteLayout(info: Block<SecurityInfo>) {
  const capabilities = info.status === "ready" ? info.data?.capabilities : undefined;
  return !capabilities || capabilities.orderBookLevels > 0 ? "depth" : "trade";
}

type QuotePanelProps = {
  info: Block<SecurityInfo>;
  detail: Block<SecurityDetail>;
  stacked?: boolean;
} & { onRetry(): void };
/** 标签不截断：栏太窄放不下「标签 数值」时，数值折到下一行靠右，而不是把标签截成「52...」。 */
function AsideKeyValue({ row }: { row: AsideRow }) {
  return (
    <div className="flex min-w-0 break-inside-avoid flex-wrap justify-between gap-x-2">
      <dt className="whitespace-nowrap text-muted-foreground">
        <Term label={row.label} hint={row.hint} />
      </dt>
      <dd className={cn("ml-auto shrink-0 font-medium", row.class)}>{row.value}</dd>
    </div>
  );
}

export function QuotePanel(props: QuotePanelProps) {
  const messages = useMessages(),
    { t, n } = messages;
  const { info, stacked } = props;
  // 挂单列的口径（量或额）全局一份：本组件在详情、底部面板与行情分栏三处共用，切换一处其余跟着变。
  const depthMeasure = useRuntimeSelector((state) => state.depthMeasure),
    { runtime } = useEnvironment();

  // 基础行情与 FTShare 的股票实时详情分两段到达：面板随基础行情显示，盘口、委差、量比、静态与动态 PE、股息率
  // 在实时详情到达前显示占位符；它失败或标的不是股票时也只留占位符，下一轮轮询照常重取。

  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  // 挂单档位价、开高低、涨跌停与 52 周区间都按品种定位数（ETF 三位）。
  const { formatWatchlistValue } = createWatchlistFormat(
    messages,
    watchlistPriceDigits(infoData?.symbol, infoData?.type),
    watchlistLotSize(infoData?.symbol),
  );
  const extrasData =
    props.detail.status === "ready" ? props.detail.data : undefined;
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const previousClose = previousCloseOf(infoData);
  // 盘口与估值两段按数据能力画：没有盘口（如 A 股指数）不画盘口，没有估值不画估值；能力还没到时两段都画出占位。
  // 两段都没有时只剩成交一段。成交字段按标的类型取：指数没有换手与个股字段，换成 INDEX_FIELDS（三处共用本组件，一并生效）。
  const capabilities = infoData?.capabilities;
  const showDepth = presetQuoteLayout(info) === "depth";
  const depthLevels = capabilities?.orderBookLevels ?? PLACEHOLDER_DEPTH_LEVELS;
  const isIndex = infoData?.type === "index";
  // 52 周高低由日 K 算出，没有日 K 就不列。
  const withRange = isIndex && !stacked && supportsInterval(capabilities, "1d");
  const range = useRange52w(infoData?.symbol ?? "", infoData, withRange);

  // 个股详情、列表底部面板与行情分栏共用这一份实现，字段顺序一致。
  // 底部面板与行情分栏按 4:3 并排，成交/估值列达到上限后剩余宽度给盘口。个股详情的资料栏高度充裕，
  // 传 stacked 改为盘口、成交、估值自上而下排：成交固定两列，估值含市值类长数值，按最小单元宽度自动收成单列。
  const fieldRows = (fields: readonly AsideField[]) =>
    asideFieldRows(fields, { t, formatWatchlistValue, infoData, extrasData, previousClose, changeRate });

  const tradeRows = [
    ...fieldRows(isIndex ? (stacked ? INDEX_FIELDS : [...INDEX_FIELDS, ...INDEX_RANGE_FIELDS]) : TRADE_FIELDS),
    ...(withRange ? range52wRows(range, t, formatWatchlistValue) : []),
  ];
  const valuationRows = !capabilities || capabilities.valuation ? fieldRows(VALUATION_FIELDS) : [];
  const showValuation = valuationRows.length > 0;
  const onlyTrade = !showDepth && !showValuation;
  // 第一行为「委比 / 委差」，第二行为「涨停 / 跌停」（移到买卖五档中轴条，视觉节奏更清晰）。
  const [ratioSummaryRows, limitSummaryRows] = DEPTH_SUMMARY_ROWS.map((pair) => fieldRows(pair)) as [AsideRow[], AsideRow[]];
  const bidAskRatio = infoData?.bid_ask_ratio?.toNumber() ?? null;
  // 委比 = (委买 - 委卖) / (委买 + 委卖) ∈ [-1, 1]，换算买盘占比 = (ratio + 1) / 2；先夹住比值，换算后自然落在 0~100。
  const bidPowerPercent =
    bidAskRatio !== null && Number.isFinite(bidAskRatio)
      ? Math.round(((Math.max(-1, Math.min(1, bidAskRatio)) + 1) / 2) * 100)
      : null;

  function depthRows(side: "asks" | "bids", levels: readonly number[]) {
    return levels.map((level) => {
      // bids/asks 都从一档起（[0] 为买一/卖一）；卖盘自上而下的倒序已由传入的档位顺序表达，这里不能再倒一次。
      const entry = extrasData?.[side]?.[level - 1];
      const price = entry?.price?.toNumber() ?? null;
      // 挂单列按偏好显示挂单金额（价格 × 股数，单位元）或挂单量（手），紧凑记数取整，如「296万」。
      const amount =
        depthMeasure === "volume"
          ? toLots(entry?.volume, watchlistLotSize(infoData?.symbol))
          : entry?.price && entry.volume
            ? entry.price.mul(entry.volume).toNumber()
            : null;
      return {
        key: `${side}${level}`,
        label: t(
          `detail.aside.field.${side === "asks" ? "ask" : "bid"}${level}`,
        ),
        price: formatWatchlistValue(price, "price"),
        priceClass: getDetailValueClass(
          "prev-close",
          price,
          previousClose,
          changeRate,
        ),
        rawAmount: amount,
        amount:
          amount === null
            ? t("detail.placeholder")
            : n(amount, { notation: "compact", maximumFractionDigits: 0 }),
      };
    });
  }

  // 十档挂单统一按最大挂单金额归一化，右侧铺极轻红/绿量能微条，不增行高也不影响列对齐。
  // 卖盘自上而下从卖 N 到卖一，买盘从买一到买 N。
  const buyLevels = Array.from({ length: depthLevels }, (_, index) => index + 1);
  const askRows = depthRows("asks", [...buyLevels].reverse());
  const bidRows = depthRows("bids", buyLevels);
  const maxDepthAmount = Math.max(
    0,
    ...askRows.map((row) => row.rawAmount ?? 0),
    ...bidRows.map((row) => row.rawAmount ?? 0),
  );
  const depthBarPercent = (rawAmount: number | null) =>
    maxDepthAmount > 0 && rawAmount !== null && rawAmount > 0
      ? Math.max(DEPTH_BAR_MIN_PERCENT, Math.round((rawAmount / maxDepthAmount) * DEPTH_BAR_MAX_PERCENT))
      : 0;

  return (
    <Fragment>
      {info.status === "loading" ? (
        <Skeleton rows={12} className="px-2.5 py-2" />
      ) : info.status === "error" ? (
        <Notice
          tone="danger"
          title={t("detail.error")}
          className="m-2.5"
          action={
            <Button variant="outline" size="xs" onClick={props.onRetry}>
              {t("detail.retry")}
            </Button>
          }
        />
      ) : !showDepth && !showValuation && tradeRows.length === 0 ? (
        // 抬头里的现价之外，标的没有别的行情数据。
        <div className="py-4 text-center text-xs text-muted-foreground">{t("detail.empty")}</div>
      ) : (
        // 没有行情（空态）时照常画出盘口、成交、估值的标签，数值为占位符，不整块显示暂无数据。
        // 并排只在面板够宽时成立：行情分栏在 1280 宽的窗口里报价栏只剩约 160px，并排会把挂单金额挤成两行压到下一档。
        // 所以未传 stacked 时按面板自身宽度（容器查询）决定，窄于 18rem 退回与 stacked 相同的上下排。
        <div className="@container min-w-0">
          <div
            className={cn(
              "min-w-0",
              stacked || !showDepth ? undefined : "watchlist-quote-depth-grid",
            )}
          >
            {showDepth && (
              <section
                aria-label={t("detail.aside.sections.depth")}
                className={cn(
                  "min-w-0 border-b border-border-subtle px-2.5 py-2",
                  !stacked && "@min-[18rem]:border-b-0",
                )}
              >
                <div className="watchlist-aside-section-head">
                  <h4 className="watchlist-aside-section-title">
                    {t("detail.aside.sections.depth")}
                  </h4>
                  <SegmentedControl
                    size="xs"
                    label={t("detail.aside.depthMeasure.label")}
                    value={depthMeasure}
                    onValueChange={(measure) => runtime.setDepthMeasure(measure)}
                    options={(["volume", "amount"] as const).map((measure) => ({
                      value: measure,
                      label: t(`detail.aside.depthMeasure.${measure}`),
                    }))}
                  />
                </div>
                {/* 委比 / 委差与双色买卖力量对比条 */}
                <div className="flex items-center justify-between gap-2 whitespace-nowrap text-xs leading-4 tabular-nums">
                  {ratioSummaryRows.map((row) => <LabelValue key={row.key} row={row} />)}
                </div>
                {bidPowerPercent !== null && (
                  <div className="watchlist-ratio-bar" aria-hidden="true">
                    <div className="watchlist-ratio-bid" style={{ width: `${bidPowerPercent}%` }} />
                    <div className="watchlist-ratio-ask" style={{ width: `${100 - bidPowerPercent}%` }} />
                  </div>
                )}
                {/* 数值不换行：行高固定，卖五~卖一与买一~买五之间嵌涨跌停中轴条。 */}
                <div className="mt-1.5 grid grid-cols-[max-content_minmax(0,1fr)_auto] items-center gap-x-2 whitespace-nowrap text-xs leading-4 tabular-nums">
                  <DepthRows rows={askRows} side="ask" barPercent={depthBarPercent} />
                  {/* 没有涨跌停的市场，中轴条只留作买卖盘的分隔。 */}
                  <div className="watchlist-depth-mid col-span-3">
                    {limitSummaryRows.map((row) => <LabelValue key={row.key} row={row} />)}
                  </div>
                  <DepthRows rows={bidRows} side="bid" barPercent={depthBarPercent} />
                </div>
              </section>
            )}
            {/* 并排时的分隔线只画在右栏左侧；右栏随网格行拉伸，线与较高的一栏等高。 */}
            <div
              className={cn(
                "min-w-0 border-border-subtle",
                !stacked && showDepth && "@min-[18rem]:border-l",
              )}
            >
              {tradeRows.length > 0 && (
                <section
                  aria-label={t("detail.aside.sections.trade")}
                  className={cn(
                    "min-w-0 border-border-subtle px-2.5 py-2",
                    showValuation && "border-b",
                  )}
                >
                  {stacked && (
                    <div className="watchlist-aside-section-head">
                      <h4 className="watchlist-aside-section-title">
                        {t("detail.aside.sections.trade")}
                      </h4>
                    </div>
                  )}
                  <dl
                    className={cn(
                      "watchlist-aside-quote grid text-xs leading-4.5 tabular-nums",
                      // 个股详情里只剩这一段时（如 A 股指数），按产品要求排成一列。
                      !stacked && showDepth
                        ? AUTO_FIT_GRID
                        : stacked && onlyTrade
                          ? "grid-cols-1"
                          : "grid-cols-2 gap-x-5",
                    )}
                  >
                    {tradeRows.map((row) => (
                      <AsideKeyValue key={row.key} row={row} />
                    ))}
                  </dl>
                </section>
              )}
              {showValuation && (
                <section
                  aria-label={t("detail.aside.sections.valuation")}
                  className="min-w-0 px-2.5 py-2"
                >
                  {stacked && (
                    <div className="watchlist-aside-section-head">
                      <h4 className="watchlist-aside-section-title">
                        {t("detail.aside.sections.valuation")}
                      </h4>
                    </div>
                  )}
                  <dl
                    className={cn(
                      "watchlist-aside-quote grid text-xs leading-4.5 tabular-nums",
                      stacked ? "watchlist-aside-valuation-grid grid-cols-2 gap-x-5" : AUTO_FIT_GRID,
                    )}
                  >
                    {valuationRows.map((row) => (
                      <AsideKeyValue key={row.key} row={row} />
                    ))}
                  </dl>
                </section>
              )}
            </div>
          </div>
        </div>
      )}
    </Fragment>
  );
}

type DetailAsideProps = {
  symbol: string;
  name: string;
  info: Block<SecurityInfo>;
  detail: Block<SecurityDetail>;
  description: Block<SecurityProfile>;
  reports: Block<FinancialReport[]>;
  related: Block<RelatedSecurity[]>;
  dividends: Block<DividendRecord[]>;
  range52w: Block<Range52w>;
} & { onRetry(key: RetryKey): void };
/** 按标的重建：Tab、排序与失败提示都随标的归位，不靠 effect 手动清。 */
export function DetailAside(props: DetailAsideProps) {
  return <DetailAsideBody key={props.symbol} {...props} />;
}

function DetailAsideBody(props: DetailAsideProps) {
  const messages = useMessages(),
    { t, d } = messages;
  const openLinkInApp = useOpenInApp();
  const { symbol, name, info, detail, description, reports, related, dividends } = props;

  const { runtime, ui, logger } = useEnvironment();
  const { formatChangeRate, formatClose, formatWatchlistValue } =
    createWatchlistFormat(
      messages,
      watchlistPriceDigits(props.info.data?.symbol, props.info.data?.type),
      watchlistLotSize(props.info.data?.symbol),
    );

  const [asideTab, setAsideTab] = useState<AsideTab>("basic");
  const asideTabsId = `watchlist-aside-${useId()}`;

  const [relatedMutationMessage, setRelatedMutationMessage] = useState<
    string | null
  >(null);
  const [chartMetric, setChartMetric] = useState<"net_profit" | "revenue">(
    "net_profit",
  );
  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  const reportData = props.reports.data ?? [];
  const validMatrixReports = matrixReports(reportData);
  // 相关股票（指数为成分股）表的排序只在本表内。
  const [relatedSort, setRelatedSort] = useState<RelatedSort | null>(null);
  const locale = messages.locale();
  const relatedData = useMemo(
    () => sortRelatedSecurities(props.related.data ?? [], relatedSort, locale),
    [props.related.data, relatedSort, locale],
  );
  const isIndex = infoData?.type === "index";
  const capabilities = infoData?.capabilities;
  // 没有分红资料（如 A 股指数）：不给「分红」Tab；停在分红时按「基本」显示。能力还没到时照常给出。
  const asideTabs = capabilities && !capabilities.dividends ? ASIDE_TABS.filter((tab) => tab !== "dividends") : ASIDE_TABS;
  const currentTab = asideTabs.includes(asideTab) ? asideTab : "basic";
  const displayName = infoData?.symbol_name ?? props.name;
  const displaySymbol = formatWatchlistSymbol(infoData?.symbol ?? props.symbol);
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const previousClose = previousCloseOf(infoData);
  const extrasData = detail.status === "ready" ? detail.data : undefined;
  const descriptionData = description.status === "ready" ? description.data : undefined;
  // 没有财报（如指数）时仍按正常形态画表：行名照常，列头与数值都是占位符，列数取 indicatorPeriods 的上限 MAX_INDICATOR_PERIODS。
  const indicatorColumns: ReadonlyArray<{
    key: string;
    label: string;
    report: FinancialReport | undefined;
  }> = (() => {
    const periods = indicatorPeriods(reportData);
    return periods.length
      ? periods.map((report) => ({
          key: report.reporting_period,
          label: reportPeriodLabel(report.reporting_period),
          report,
        }))
      : Array.from({ length: MAX_INDICATOR_PERIODS }, (_, index) => ({
          key: `placeholder-${index}`,
          label: t("detail.placeholder"),
          report: undefined,
        }));
  })();
  // 财报按报告期降序，首位即最新披露的一期。
  const disclosureReport = reportData[0];
  // 标题栏按钮的失败提示单独放在标题下，不借相关股票那一处（它在「基本」Tab 里，切到别的 Tab 时看不见）。
  const [headerMutationMessage, setHeaderMutationMessage] = useState<
    string | null
  >(null);
  function relatedName(item: RelatedSecurity): string {
    return formatWatchlistName(item.name);
  }

  // groupIds 只由标题的分组下拉给出：总是加自选并放进勾选的分组。
  async function toggleRelated(
    item: { symbol: string },
    setMessage: (message: string | null) => void = setRelatedMutationMessage,
    groupIds?: string[],
  ) {
    // 只在点击时读当前状态，不为这一个回调订阅整份运行时。
    const owner = runtime.getSnapshot();
    if (!owner.loaded || owner.pending.has(item.symbol)) return;
    const adding = groupIds !== undefined || !owner.watched.has(item.symbol);
    setMessage(null);
    try {
      await runtime.mutate(
        item.symbol,
        adding,
        groupIds,
      );
    } catch (error) {
      const current = runtime.getSnapshot();
      // 写入的确认属于 runtime；失败提示还要限定发起它的账号、代际和详情标签。
      if (
        owner.account !== current.account ||
        owner.generation !== current.generation ||
        ui.getSnapshot().active !== `detail:${props.symbol}`
      )
        return;
      setMessage(
        error instanceof WatchlistError && error.kind === "unauthorized"
          ? t("search.loginRequired")
          : t("detail.aside.relatedActions.failed"),
      );
    }
  }

  function sectionStatus(section: SectionKey): BlockStatus {
    return props[SECTION_SOURCE[section]].status;
  }

  function retrySection(section: SectionKey) {
    props.onRetry(SECTION_SOURCE[section]);
  }

  const fieldRows = (fields: readonly AsideField[]) =>
    asideFieldRows(fields, { t, formatWatchlistValue, infoData, extrasData, previousClose, changeRate });

  const mergedRange52w = withIntradayExtremes(
    props.range52w.status === "ready" ? props.range52w.data : undefined,
    infoData,
  );
  const range52wPosition = (() => {
    const close = infoData?.close?.toNumber();
    if (
      !mergedRange52w ||
      close === undefined ||
      !Number.isFinite(close) ||
      mergedRange52w.high <= mergedRange52w.low
    )
      return null;
    const raw =
      ((close - mergedRange52w.low) /
        (mergedRange52w.high - mergedRange52w.low)) *
      100;
    return Math.min(100, Math.max(0, Math.round(raw * 10) / 10));
  })();

  const rangeRows = [
    ...fieldRows(RANGE_FIELDS),
    ...(supportsInterval(capabilities, "1d") ? range52wRows(mergedRange52w, t, formatWatchlistValue) : []),
  ];

  function disclosureYoy(report: FinancialReport): number | null {
    return yoy(
      report.net_profit,
      priorYearReport(reportData, report.reporting_period)?.net_profit,
    );
  }

  /** 财报披露：最新一期财报的报告期与净利润相关三项；没有财报（如指数）时各项标签照常、数值全为占位符。 */
  function disclosureRows() {
    const report = disclosureReport;
    const type = report && reportType(report.reporting_period);
    return [
      {
        label: t("detail.aside.report.period"),
        value: report
          ? reportPeriodLabel(report.reporting_period)
          : t("detail.placeholder"),
      },
      {
        label: t("detail.aside.field.reportType"),
        value: type
          ? t(`detail.aside.reportType.${type}`)
          : t("detail.placeholder"),
      },
      {
        label: t("detail.aside.report.netProfit"),
        value: formatWatchlistValue(report?.net_profit, "compact"),
      },
      {
        label: t("detail.aside.field.netProfitYoy"),
        value: formatWatchlistValue(
          report ? disclosureYoy(report) : null,
          "percent",
        ),
      },
      {
        label: t("detail.aside.field.netProfitPe"),
        value: formatWatchlistValue(
          report
            ? annualizedPe(
                infoData?.market_cap?.toNumber(),
                report.net_profit,
                report.reporting_period,
              )
            : null,
          "number",
        ),
      },
    ];
  }

  /** 公司概况：行业、上市日期与是否融资融券标的；基础信息没到或标的不是股票（接口只覆盖 A 股股票）时数值为占位符。 */
  function profileRows() {
    return [
      { key: "industry", label: t("detail.aside.field.industry"), value: descriptionData?.industry },
      {
        key: "listingDate",
        label: t("detail.aside.field.listingDate"),
        value: descriptionData?.listingDate ? formatPeriod(descriptionData.listingDate) : undefined,
      },
      {
        key: "marginable",
        label: t("detail.aside.field.marginable"),
        value: descriptionData?.marginable == null
          ? undefined
          : t(descriptionData.marginable ? "detail.aside.field.marginableYes" : "detail.aside.field.marginableNo"),
      },
    ];
  }

  function asideTabId(tab: AsideTab): string {
    return `${asideTabsId}-${tab}-tab`;
  }

  function asidePanelId(tab: AsideTab): string {
    return `${asideTabsId}-${tab}-panel`;
  }

  /** `YYYY-MM-DD` 被 Date 解析为 UTC 零点，必须按 UTC 输出，否则西半球会显示成前一天。 */
  function formatPeriod(value: string): string {
    return d(new Date(value), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: "UTC",
    });
  }

  /** 原文链接在应用里打开（自选借用右栏浏览器）；只放行 http(s)，其他链接不打开，记一条日志。 */
  function openLink(url: string | null | undefined) {
    if (!url) return;
    void openLinkInApp(url).catch((error: unknown) => {
      logger.warn("link not opened", { error });
    });
  }

  // 财务指标、利润柱图与披露来自财报，行业来自基础信息：没有这份资料（如 A 股指数）的板块不画；能力还没到时都画出占位。
  // 区间涨幅随行情字段与日 K，一行都没有时不画。
  const rightSections = RIGHT_SECTIONS.filter((section) => {
    if (section === "range") return rangeRows.length > 0;
    return !capabilities || SECTION_CAPABILITY[section] === undefined || capabilities[SECTION_CAPABILITY[section]];
  });
  // 简介与行业、上市日期同属公司资料（A 股指数没有）。
  const showIntroduction = !capabilities || capabilities.profile;
  const showRelated = !capabilities || capabilities.related;
  const hasRightColumn = rightSections.length > 0 || showIntroduction || showRelated;

  return (
    <Fragment>
      <div
        role="region"
        aria-label={t("detail.aside.label", {
          name: displayName,
          symbol: displaySymbol,
        })}
        className="watchlist-aside-responsive-wrap text-selectable flex min-h-0 min-w-0 flex-1 flex-col"
      >
        <QuoteHeader
          name={name}
          symbol={symbol}
          info={info}
          securityStatus={descriptionData?.status}
          onRetry={() => {
            props.onRetry("info");
          }}
          action={
            <SplitButton>
              <WatchButton
                symbol={props.symbol}
                name={displayName}
                onToggle={() =>
                  void toggleRelated({ symbol: props.symbol }, setHeaderMutationMessage)
                }
              />
              <WatchGroupMenu
                symbol={props.symbol}
                name={displayName}
                onAdd={(groupIds) =>
                  void toggleRelated({ symbol: props.symbol }, setHeaderMutationMessage, groupIds)
                }
              />
            </SplitButton>
          }
        ></QuoteHeader>
        {headerMutationMessage ? (
          <Notice tone="danger" title={headerMutationMessage} className="mx-2.5 my-1.5" />
        ) : null}
        {/* 紧凑左对齐 Tab 栏：保持克制尺寸，不横向拉伸占满整栏。 */}
        <div
          role="tablist"
          aria-label={t("detail.aside.tabs.label")}
          className="flex shrink-0 items-center gap-1 border-b border-border-subtle px-2.5 py-1"
        >
          {asideTabs.map((tab) => (
            <Button
              id={asideTabId(tab)}
              key={tab}
              type="button"
              role="tab"
              size="sm"
              variant={currentTab === tab ? "secondary" : "ghost"}
              aria-selected={currentTab === tab}
              aria-controls={asidePanelId(tab)}
              onClick={() => {
                setAsideTab(tab);
              }}
            >
              {t(`detail.aside.tabs.${tab}`)}
            </Button>
          ))}
        </div>
        {/* 三个面板保持挂载仅切显示，切换 Tab 保留资讯已加载条目与滚动位置；基本面采用容器查询响应式单/双栏。 */}
        <div
          id={asidePanelId("basic")}
          role="tabpanel"
          aria-labelledby={asideTabId("basic")}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto overscroll-contain",
            currentTab !== "basic" && "hidden",
          )}
        >
          {/* 右列一项都没有时行情占满整栏，不留半边空白。 */}
          <div className={hasRightColumn ? "watchlist-aside-responsive-grid" : undefined}>
            <div className={cn("flex min-w-0 flex-col", hasRightColumn && "border-b border-border-subtle watchlist-aside-col-left")}>
              <QuotePanel
                stacked
                info={info}
                detail={detail}
                onRetry={() => {
                  props.onRetry("info");
                }}
              ></QuotePanel>
            </div>
            <div className="flex min-w-0 flex-col divide-y divide-border-subtle watchlist-aside-col-right">
              {rightSections.map((section) => (
                <section
                  key={section}
                  aria-label={t(`detail.aside.sections.${section}`)}
                  className="px-2.5 py-2"
                >
                  <div className="watchlist-aside-section-head">
                    <h4 className="watchlist-aside-section-title">
                      {t(`detail.aside.sections.${section}`)}
                    </h4>
                    {section === "profitChart" ? (
                      <SegmentedControl
                        size="xs"
                        label={t("detail.aside.sections.profitChart")}
                        value={chartMetric}
                        onValueChange={setChartMetric}
                        options={(["net_profit", "revenue"] as const).map((metric) => ({
                          value: metric,
                          label: t(
                            `detail.aside.report.${metric === "net_profit" ? "netProfit" : "revenue"}`,
                          ),
                        }))}
                      />
                    ) : null}
                  </div>
                  {sectionStatus(section) === "loading" ? (
                    <Skeleton rows={SKELETON_ROWS[section] ?? 3}></Skeleton>
                  ) : sectionStatus(section) === "error" ? (
                    <Notice
                      tone="danger"
                      title={t("detail.error")}
                      action={
                        <Button variant="outline" size="xs" onClick={() => retrySection(section)}>
                          {t("detail.retry")}
                        </Button>
                      }
                    />
                  ) : section === "range" ? (
                    <Fragment>
                      {/* 两列按列优先排布，行数由字段数自然折半。 */}
                      <dl className="watchlist-aside-quote columns-2 gap-x-5 text-xs leading-4.5 tabular-nums">
                        {rangeRows.map((row) => (
                          <AsideKeyValue key={row.key} row={row} />
                        ))}
                      </dl>
                      {range52wPosition !== null && mergedRange52w && (
                        <div className="watchlist-range52">
                          <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                            <span>{t("detail.aside.range52wLabel")}</span>
                            <span className="font-medium text-foreground">
                              {t("detail.aside.range52wPosition", {
                                percent: formatWatchlistValue(range52wPosition / 100, "percent"),
                              })}
                            </span>
                          </div>
                          <div className="watchlist-range52-track" aria-hidden="true">
                            <div
                              className="watchlist-range52-fill"
                              style={{ width: `${range52wPosition}%` }}
                            />
                            <span
                              className="watchlist-range52-thumb"
                              style={{ left: `${range52wPosition}%` }}
                            />
                          </div>
                          <div className="flex items-center justify-between text-xs text-muted-foreground tabular-nums">
                            <span>{formatWatchlistValue(mergedRange52w.low, "price")}</span>
                            <span>{formatWatchlistValue(mergedRange52w.high, "price")}</span>
                          </div>
                        </div>
                      )}
                    </Fragment>
                  ) : section === "indicators" ? (
                    <table className="watchlist-aside-table text-xs tabular-nums">
                      <thead>
                        <tr>
                          <th></th>
                          {indicatorColumns.map((column) => (
                            <th key={column.key} className="text-right text-muted-foreground">
                              {column.label}
                            </th>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {INDICATOR_ROWS.map((row) => (
                          <tr key={row.key}>
                            <td className="whitespace-nowrap text-muted-foreground">
                              <Term
                                label={t(row.label)}
                                hint={row.hint && t(row.hint)}
                              ></Term>
                            </td>
                            {indicatorColumns.map((column) => (
                              <td key={column.key} className="text-right font-medium">
                                {column.report
                                  ? formatWatchlistValue(column.report[row.field], row.format)
                                  : t("detail.placeholder")}
                              </td>
                            ))}
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : section === "profitChart" && validMatrixReports.length ? (
                    <ReportMatrix key={symbol} reports={validMatrixReports} metric={chartMetric} />
                  ) : section === "profitChart" ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">
                      {t("detail.empty")}
                    </div>
                  ) : section === "industry" ? (
                    <dl className="watchlist-aside-quote grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 text-xs leading-4.5">
                      {profileRows().map((row) => (
                        <Fragment key={row.key}>
                          <dt className="text-muted-foreground">{row.label}</dt>
                          {/* 行业名与日期都很短，单行截断即可；ClampText 折叠时总带展开控件，只给简介这类长文本用。 */}
                          <dd className={cn("truncate text-right", row.value ? "font-medium" : "text-muted-foreground")}>
                            {row.value ?? t("detail.placeholder")}
                          </dd>
                        </Fragment>
                      ))}
                    </dl>
                  ) : section === "disclosure" ? (
                    <dl className="watchlist-aside-quote grid grid-cols-1 text-xs leading-4.5 tabular-nums">
                      {disclosureRows().map((row) => (
                        <div
                          key={row.label}
                          className="flex min-w-0 flex-wrap justify-between gap-x-2"
                        >
                          <dt className="whitespace-nowrap text-muted-foreground">
                            {row.label}
                          </dt>
                          <dd className="ml-auto shrink-0 font-medium">{row.value}</dd>
                        </div>
                      ))}
                    </dl>
                  ) : null}
                </section>
              ))}
              {showIntroduction && (
                <section className="px-2.5 py-2">
                  <div className="watchlist-aside-section-head">
                    <h4 className="watchlist-aside-section-title">
                      {t("detail.aside.introduction")}
                    </h4>
                  </div>
                  {info.status === "loading" ? (
                    <Skeleton rows={2}></Skeleton>
                  ) : info.status === "error" ? (
                    <Notice
                      tone="danger"
                      title={t("detail.error")}
                      action={
                        <Button variant="outline" size="xs" onClick={() => props.onRetry("info")}>
                          {t("detail.retry")}
                        </Button>
                      }
                    />
                  ) : !infoData?.introduction ? (
                    <div className="py-4 text-center text-xs text-muted-foreground">
                      {t("detail.empty")}
                    </div>
                  ) : (
                    <ClampText text={infoData.introduction}></ClampText>
                  )}
                </section>
              )}
              {showRelated && <section className="px-2.5 py-2">
                <div className="watchlist-aside-section-head">
                  {isIndex ? (
                    <h4 className="watchlist-aside-section-title flex items-center gap-1">
                      {t("detail.aside.constituents")}
                      <span className="font-normal">
                        {t("detail.aside.constituentsLimit", {
                          count: RELATED_LIMIT,
                        })}
                      </span>
                    </h4>
                  ) : (
                    <h4 className="watchlist-aside-section-title">
                      {t("detail.aside.related")}
                    </h4>
                  )}
                </div>
                {related.status === "loading" ? (
                  <Skeleton rows={4}></Skeleton>
                ) : related.status === "error" ? (
                  <Notice
                    tone="danger"
                    title={t("detail.error")}
                    action={
                      <Button variant="outline" size="xs" onClick={() => props.onRetry("related")}>
                        {t("detail.retry")}
                      </Button>
                    }
                  />
                ) : related.status === "empty" ? (
                  <div className="py-4 text-center text-xs text-muted-foreground">
                    {t("detail.empty")}
                  </div>
                ) : (
                  <table className="watchlist-aside-table text-xs tabular-nums">
                    <thead>
                      <tr>
                        <RelatedSortHeaderCells sortableName={isIndex} sort={relatedSort} onSort={setRelatedSort} />
                        <th scope="col" className="w-px">
                          <span className="sr-only">
                            {t("detail.aside.relatedActions.view")}
                          </span>
                        </th>
                        <th scope="col" className="w-px">
                          <span className="sr-only">
                            {t("detail.aside.relatedActions.toggle")}
                          </span>
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {relatedData.map((item) => (
                        <tr
                          key={item.symbol}
                          onDoubleClick={isIndex ? (event) => {
                            // 行尾查看、加自选及其弹层各自处理点击，双击不再触发行跳转。
                            if (!(event.target as Element).closest("button, [role=menu]"))
                              ui.open(item.symbol, item.name);
                          } : undefined}
                        >
                          {/* 行尾有「查看」与「加自选」两个按钮，代码排到名称下面 */}
                          <td className="watchlist-aside-fill">
                            <div className="truncate font-medium">
                              {formatWatchlistName(item.name)}
                            </div>
                            <div className="truncate text-xs text-muted-foreground tabular-nums">
                              {item.symbol_id}
                            </div>
                          </td>
                          <td className="whitespace-nowrap text-right font-medium">
                            {/* 相关股票、成分股都是个股，接口不带品种：固定两位，不跟 ETF 详情的三位。 */}
                            {formatClose(item.close, 2)}
                          </td>
                          <td
                            className={cn(
                              "whitespace-nowrap text-right font-medium",
                              getChangeRateClass(item.change_rate),
                            )}
                          >
                            {formatChangeRate(item.change_rate)}
                          </td>
                          <td className="w-px whitespace-nowrap text-right">
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Button
                                  variant="ghost"
                                  size="icon-xs"
                                  aria-label={t("detail.open", {
                                    name: relatedName(item),
                                    symbol: formatWatchlistSymbol(
                                      item.symbol,
                                    ),
                                  })}
                                  onClick={() => {
                                    ui.open(item.symbol, item.name);
                                  }}
                                >
                                  <IconExternalLink />
                                </Button>
                              </TooltipTrigger>
                              <TooltipContent side="top">
                                {t("detail.open", {
                                  name: relatedName(item),
                                  symbol: formatWatchlistSymbol(
                                    item.symbol,
                                  ),
                                })}
                              </TooltipContent>
                            </Tooltip>
                          </td>
                          <td className="w-px whitespace-nowrap text-right">
                            <SplitButton>
                              <WatchButton
                                symbol={item.symbol}
                                name={relatedName(item)}
                                onToggle={() => void toggleRelated(item)}
                                iconOnly
                              />
                              <WatchGroupMenu
                                symbol={item.symbol}
                                name={relatedName(item)}
                                onAdd={(groupIds) =>
                                  void toggleRelated(item, setRelatedMutationMessage, groupIds)
                                }
                              />
                            </SplitButton>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                )}
                {relatedMutationMessage ? (
                  <Notice tone="danger" title={relatedMutationMessage} className="mt-2" />
                ) : null}
              </section>}
            </div>
          </div>
        </div>
        <NewsFeed
          id={asidePanelId("news")}
          role="tabpanel"
          aria-labelledby={asideTabId("news")}
          symbol={symbol}
          name={name}
          visible={currentTab === "news"}
          className={currentTab === "news" ? undefined : "hidden"}
        ></NewsFeed>
        <div
          id={asidePanelId("dividends")}
          role="tabpanel"
          aria-labelledby={asideTabId("dividends")}
          className={cn(
            "min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 py-2",
            currentTab !== "dividends" && "hidden",
          )}
        >
          {dividends.status === "loading" ? (
            <Skeleton rows={6} className="py-1"></Skeleton>
          ) : dividends.status === "error" ? (
            <Notice
              tone="danger"
              title={t("detail.error")}
              action={
                <Button variant="outline" size="xs" onClick={() => props.onRetry("dividends")}>
                  {t("detail.retry")}
                </Button>
              }
            />
          ) : dividends.status === "empty" ? (
            <div className="py-4 text-center text-xs text-muted-foreground">
              {t("detail.empty")}
            </div>
          ) : (
            <table className="watchlist-aside-table is-loose text-xs tabular-nums">
              <thead>
                <tr>
                  <th className="text-left text-muted-foreground">
                    {t("detail.aside.dividend.period")}
                  </th>
                  <th className="text-left text-muted-foreground">
                    {t("detail.aside.dividend.plan")}
                  </th>
                  <th className="text-right text-muted-foreground">
                    {t("detail.aside.dividend.exDate")}
                  </th>
                  <th className="w-px text-right">
                    <span className="sr-only">
                      {t("detail.aside.dividend.announcement")}
                    </span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {(dividends.data ?? []).map((dividend, index) => (
                  <tr
                    // 上游会给同一报告期、同一方案的多条记录，表格整份加载、不增删单行，带下标保证 key 唯一。
                    key={`${dividend.reporting_period}:${dividend.description}:${index}`}
                  >
                    <td className="whitespace-nowrap text-muted-foreground">
                      {formatPeriod(dividend.reporting_period)}
                    </td>
                    <td className="min-w-0">
                      {dividend.description}
                    </td>
                    <td
                      className={cn(
                        "whitespace-nowrap text-right",
                        dividend.ex_dividend_date === null && "text-muted-foreground",
                      )}
                    >
                      {dividend.ex_dividend_date === null
                        ? t("detail.placeholder")
                        : formatPeriod(dividend.ex_dividend_date)}
                    </td>
                    <td className="w-px whitespace-nowrap text-right">
                      {dividend.ann_url !== null ? (
                        <Button
                          variant="link"
                          size="xs"
                          aria-label={t(
                            "detail.aside.openAnnouncement",
                          )}
                          title={t("detail.aside.openAnnouncement")}
                          onClick={() => {
                            openLink(dividend.ann_url);
                          }}
                        >
                          {t("detail.aside.dividend.open")}
                        </Button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Fragment>
  );
}
