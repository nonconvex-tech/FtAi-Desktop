type RetryKey = "info" | "description" | "reports" | "related" | "dividends";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useId, type ReactNode } from "react";
import { Button, Tooltip, TooltipTrigger, TooltipContent, useOpenInApp } from '@ftai/plugin-sdk/app'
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
} from "../lib/watchlist-format.ts";
import { watchlistDetailColumns } from "../components/watchlist-columns.ts";
import {
  sortRelatedSecurities,
  type RelatedSort,
} from "../lib/watchlist-sort.ts";
import { RelatedSortHeaderCells } from "./SortHeader.tsx";
import {
  quoteDataTimeMillis,
  type SecurityInfo,
  type SecurityStatus,
  type StockDescription,
  type StockDetail,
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
  profitBars,
  range52w,
  RANGE_FIELDS,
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
  type ProfitBar,
  type Range52w,
} from "../components/watchlist-financials.ts";
import {
  IconExternalLink,
} from "@tabler/icons-react";
import { WatchlistError } from "../services/watchlist-api.ts";
import { NewsFeed } from "./NewsFeed.tsx";
import { WatchButton } from "./WatchButton.tsx";
import { WatchGroupMenu } from "./GroupPicker.tsx";
import { cn, Skeleton } from "./status.tsx";
import { intradayReferenceClose } from '../lib/intraday-quote.ts';

// 上游的 related 接口对指数返回的就是成分股，但最多 20 只、不能翻页、按代码排序，标题注明只是前 20 只；
// 请求的条数在行情插件的 securityListPath 里，两处一起改。
const RELATED_LIMIT = 20;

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
      className={cn("text-2xs leading-4.5 text-muted-foreground", {
        "watchlist-clamp-collapsed": !expanded,
      })}
    >
      {expanded ? (
        <>
          <span>{text}</span>
          <span aria-hidden="true">&#8288;</span>
          <Button
            variant="ghost"
            size="icon-2xs"
            className="ml-0.5 size-4.5 align-middle text-muted-foreground"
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
              size="icon-2xs"
              className="size-4.5 text-muted-foreground focus-visible:ring-inset"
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

  const { formatWatchlistValue } = createWatchlistFormat(messages);
  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  const displayName = infoData?.symbol_name ?? props.name;
  // 名称下的代码保留交易所后缀（601318.SH），与列表、图表里去掉后缀的代码区分开；symbol 是请求用的完整代码。
  const displaySymbol = symbol;
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  // 只标出与主板交易规则不同的板块；上游 board 取 sh/sz（主板）、sh_star、sz_chi_next、bj，指数与 ETF 为 null，未知取值不显示。
  const boardLabel =
    infoData?.board && SPECIAL_BOARDS.has(infoData.board)
      ? t(`detail.aside.board.${infoData.board}`)
      : null;
  const marketStatus = useRuntimeSelector((state) => state.marketStatus);
  const statusLabel = props.securityStatus
    ? t(`detail.aside.securityStatus.${props.securityStatus}`)
    : marketStatus ? t(`detail.aside.marketStatus.${marketStatus}`) : null;

  function formatUpdatedAt(value: number): string {
    return d(value, {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      timeZone: "Asia/Shanghai",
    });
  }

  return (
    <Fragment>
      <header className={cn("shrink-0 border-b border-border-subtle", props.compact ? "px-2.5 py-2" : "px-3 py-2.5")}>
        <div className="flex min-w-0 items-start justify-between gap-4">
          {/* 名称先按自身宽度排，左块（basis-0）分剩下的宽度，最窄缩到现价本身（min-content）；再窄由名称截断让位，现价不会压到名称上。 */}
          <div className="min-w-min flex-1 basis-0 tabular-nums">
            {info.status === "loading" ? (
              <div role="status">
                <span className="sr-only">{t("detail.loading")}</span>
                <div aria-hidden="true" className="flex h-7 items-center">
                  <div className="h-5 w-28 animate-pulse rounded-sm bg-muted motion-reduce:animate-none"></div>
                </div>
                <div aria-hidden="true" className="flex h-4 items-center">
                  <div className="h-2.5 w-40 animate-pulse rounded-sm bg-muted motion-reduce:animate-none"></div>
                </div>
              </div>
            ) : info.status === "error" ? (
              <div role="alert" className="py-2">
                <p className="text-xs text-destructive">{t("detail.error")}</p>
                <Button
                  variant="outline"
                  size="xs"
                  onClick={() => {
                    props.onRetry();
                  }}
                  className="mt-2"
                >
                  {t("detail.retry")}
                </Button>
              </div>
            ) : info.status === "empty" || !infoData ? (
              <div className="py-2 text-xs text-muted-foreground">
                {t("detail.empty")}
              </div>
            ) : (
              <Fragment>
                {/* 窄宽度下涨跌放不下就换到现价下面一行，不再溢出压到右侧名称上。 */}
                <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                  <strong
                    className={cn(
                      "font-semibold leading-7 tracking-tight",
                      props.compact ? "text-xl" : "text-2xl",
                      getChangeRateClass(changeRate),
                    )}
                  >
                    {formatWatchlistValue(infoData.close?.toNumber(), "number")}
                  </strong>
                  <span
                    className={cn(
                      "whitespace-nowrap text-xs font-medium",
                      getChangeRateClass(changeRate),
                    )}
                  >
                    {formatWatchlistValue(
                      infoData.change?.toNumber(),
                      "number",
                      true,
                    )}{" "}
                    {formatWatchlistValue(changeRate, "percent", true)}
                  </span>
                </div>
                <p className="text-left text-2xs leading-4 text-muted-foreground">
                  {formatUpdatedAt(quoteDataTimeMillis(infoData.updatedAtMillis))}
                  {statusLabel ? (
                    <span>
                      {" · "}
                      {statusLabel}
                    </span>
                  ) : null}
                </p>
              </Fragment>
            )}
          </div>
          {/* 名称至多占一半宽度，过长截断，悬停看全名；操作按钮在名称左侧，与名称首行对齐，名称截断时按钮不被挤走。 */}
          <div className="flex min-w-0 max-w-[50%] items-start gap-2">
          {props.action ? (
            <div className="flex h-7 shrink-0 items-center">{props.action}</div>
          ) : null}
          <div className="min-w-0 text-right">
            <h3
              className={cn(
                "truncate font-semibold leading-7",
                props.compact ? "text-base" : "text-lg",
              )}
              title={displayName}
            >
              {displayName}
            </h3>
            <p className="truncate text-2xs leading-4 text-muted-foreground">
              {boardLabel ? `${boardLabel} · ` : null}
              {displaySymbol}
            </p>
          </div>
          </div>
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
    { formatWatchlistValue } = createWatchlistFormat(messages);
  const infoData = info.status === "ready" ? info.data : undefined;
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const previousClose = infoData
    ? intradayReferenceClose(
        infoData.close,
        infoData.change,
        infoData.prev_close,
      )?.toNumber() ?? null
    : null;
  const range = useRange52w(symbol, infoData);
  if (info.status === "loading")
    return (
      <Skeleton rows={MARKET_QUOTE_FIELDS.length} className="px-2 py-2" />
    );
  if (info.status === "error")
    return (
      <div role="alert" className="flex flex-col items-center py-4">
        <p className="text-xs text-destructive">{t("detail.error")}</p>
        <Button variant="outline" size="xs" className="mt-2" onClick={onRetry}>
          {t("detail.retry")}
        </Button>
      </div>
    );
  const rows = MARKET_QUOTE_FIELDS.map((key) => {
    if (key === "high52w" || key === "low52w")
      return {
        key,
        label: t(`detail.aside.field.${key}`),
        value: formatWatchlistValue(
          key === "high52w" ? range?.high : range?.low,
          "number",
        ),
        className: "",
      };
    if (key === "close")
      return {
        key,
        label: t("columns.close"),
        value: formatWatchlistValue(infoData?.close?.toNumber(), "number"),
        className: getChangeRateClass(changeRate),
      };
    if (key === "change_rate")
      // 涨跌幅后面带上涨跌额，与行情软件的「4.02% (50.12)」一致。
      return {
        key,
        label: t("columns.change"),
        value: `${formatWatchlistValue(changeRate, "percent", true)} (${formatWatchlistValue(infoData?.change?.toNumber(), "number", true)})`,
        className: getChangeRateClass(changeRate),
      };
    const column = watchlistDetailColumns.find(
      (candidate) => candidate.key === key,
    )!;
    const value = infoData?.[key]?.toNumber() ?? null;
    return {
      key,
      label: t(column.labelKey),
      value: formatWatchlistValue(value, column.format),
      className: getDetailValueClass(
        column.colorRule,
        value,
        previousClose,
        changeRate,
      ),
    };
  });
  return (
    <dl
      className="grid min-w-0 grid-cols-1 px-2 py-2 text-xs leading-6 tabular-nums"
      aria-label={t("detail.aside.sections.trade")}
    >
      {rows.map((row) => (
        <div key={row.key} className="flex min-w-0 flex-wrap justify-between gap-x-2">
          <dt className="whitespace-nowrap text-muted-foreground">{row.label}</dt>
          <dd className={cn("ml-auto shrink-0", row.className)}>{row.value}</dd>
        </div>
      ))}
    </dl>
  );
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
  return history
    ? mergeIntraday(
        history,
        infoData?.high?.toNumber() ?? null,
        infoData?.low?.toNumber() ?? null,
      )
    : null;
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

type QuotePanelProps = {
  info: Block<SecurityInfo>;
  detail: Block<StockDetail>;
  stacked?: boolean;
} & { onRetry(): void };
/**
 * 并排盘口的 sticky 偏移：盘口放得下时贴顶（top 0）；比滚动可视区还高时 top 取负值，
 * 让它照常滚到底边贴住可视区底部再停，买四、买五不会被永远挡住。
 * 可视区高度随面板拖拽变化，所以盯住盘口与滚动容器两者的尺寸。
 */
function useStickyDepth() {
  const cleanup = useRef<(() => void) | null>(null);
  return useCallback((section: HTMLElement | null) => {
    cleanup.current?.();
    cleanup.current = null;
    if (!section) return;
    let scroller = section.parentElement;
    while (scroller && !/(auto|scroll)/.test(getComputedStyle(scroller).overflowY))
      scroller = scroller.parentElement;
    if (!scroller) return;
    const container = scroller;
    const update = () => {
      section.style.top = `${Math.min(0, container.clientHeight - section.offsetHeight)}px`;
    };
    const observer = new ResizeObserver(update);
    observer.observe(section);
    observer.observe(container);
    update();
    cleanup.current = () => observer.disconnect();
  }, []);
}

export function QuotePanel(props: QuotePanelProps) {
  const messages = useMessages(),
    { t, n } = messages;
  const { info, stacked } = props;
  const stickyDepth = useStickyDepth();
  // 挂单列的口径（量或额）全局一份：本组件在详情、底部面板与行情分栏三处共用，切换一处其余跟着变。
  const depthMeasure = useRuntimeSelector((state) => state.depthMeasure),
    { runtime } = useEnvironment();

  // 基础行情与 FTShare 的股票实时详情分两段到达：面板随基础行情显示，盘口、委差、量比、静态与动态 PE、股息率
  // 在实时详情到达前显示占位符；它失败或标的不是股票时也只留占位符，下一轮轮询照常重取。

  const { formatWatchlistValue } = createWatchlistFormat(messages);
  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  const extrasData =
    props.detail.status === "ready" ? props.detail.data : undefined;
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const previousClose = infoData ? intradayReferenceClose(infoData.close, infoData.change, infoData.prev_close)?.toNumber() ?? null : null;
  // 指数没有挂单、涨跌停、换手与个股估值：盘口与估值两段整段不画，成交一段换成 INDEX_FIELDS（三处共用本组件，一并生效）。
  const isIndex = infoData?.type === "index";
  const withRange = isIndex && !stacked;
  const range = useRange52w(infoData?.symbol ?? "", infoData, withRange);

  // 个股详情、列表底部面板与行情分栏共用这一份实现，字段顺序一致。
  // 底部面板与行情分栏高度有限，盘口与成交/估值按 4:3 并排；个股详情的资料栏高度充裕，并排会让盘口一侧下方留空，
  // 传 stacked 改为盘口、成交、估值自上而下排：成交固定两列，估值含市值类长数值，按最小单元宽度自动收成单列。
  const SELL_LEVELS = [5, 4, 3, 2, 1] as const;
  const BUY_LEVELS = [1, 2, 3, 4, 5] as const;
  const TERM_HINTS: Readonly<Record<string, string>> = {
    eps_ttm: "detail.aside.glossary.epsTtm",
    pe_ttm: "detail.aside.glossary.peTtm",
    pb: "detail.aside.glossary.pb",
    ps_ttm: "detail.aside.glossary.psTtm",
    peStatic: "detail.aside.glossary.peStatic",
    peDynamic: "detail.aside.glossary.peDynamic",
  };

  function termHint(key: string): string | undefined {
    const hintKey = TERM_HINTS[key];
    return hintKey ? t(hintKey) : undefined;
  }

  function fieldRows(fields: readonly AsideField[]) {
    return fields.map((field) => {
      if (typeof field !== "string") {
        const raw = extrasData?.[field.extra];
        const value =
          field.format === "integer" ? toLots(raw) : raw?.toNumber() ?? null;
        return {
          key: field.extra,
          label: t(`detail.aside.field.${field.extra}`),
          hint: termHint(field.extra),
          value: formatWatchlistValue(value, field.format),
          class: getDetailValueClass(
            field.colorRule,
            value,
            previousClose,
            changeRate,
          ),
        };
      }
      const column = watchlistDetailColumns.find(
        (candidate) => candidate.key === field,
      )!;
      const value = infoData?.[field]?.toNumber() ?? null;
      return {
        key: field,
        label: t(column.labelKey),
        hint: termHint(field),
        value: formatWatchlistValue(value, column.format),
        class: getDetailValueClass(
          column.colorRule,
          value,
          previousClose,
          changeRate,
        ),
      };
    });
  }

  const depthSummaryRows = DEPTH_SUMMARY_ROWS.map((pair) => {
    const [left, right] = fieldRows(pair);
    return { left: left!, right: right! };
  });

  function depthRows(side: "asks" | "bids", levels: readonly number[]) {
    return levels.map((level) => {
      // bids/asks 都从一档起（[0] 为买一/卖一）；卖盘自上而下的倒序已由 SELL_LEVELS 表达，这里不能再倒一次。
      const entry = extrasData?.[side]?.[level - 1];
      const price = entry?.price?.toNumber() ?? null;
      // 挂单列按偏好显示挂单金额（价格 × 股数，单位元）或挂单量（手），紧凑记数取整，如「296万」。
      const amount =
        depthMeasure === "volume"
          ? toLots(entry?.volume)
          : entry?.price && entry.volume
            ? entry.price.mul(entry.volume).toNumber()
            : null;
      return {
        key: `${side}${level}`,
        label: t(
          `detail.aside.field.${side === "asks" ? "ask" : "bid"}${level}`,
        ),
        price: formatWatchlistValue(price, "number"),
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
  const askRows = depthRows("asks", SELL_LEVELS);
  const bidRows = depthRows("bids", BUY_LEVELS);
  const maxDepthAmount = Math.max(
    0,
    ...askRows.map((row) => row.rawAmount ?? 0),
    ...bidRows.map((row) => row.rawAmount ?? 0),
  );
  const depthBarPercent = (rawAmount: number | null) =>
    maxDepthAmount > 0 && rawAmount !== null && rawAmount > 0
      ? Math.max(8, Math.round((rawAmount / maxDepthAmount) * 56))
      : 0;

  return (
    <Fragment>
      {info.status === "loading" ? (
        <Skeleton rows={12} className="px-2 py-2"></Skeleton>
      ) : info.status === "error" ? (
        <div role="alert" className="flex flex-col items-center py-4">
          <p className="text-xs text-destructive">{t("detail.error")}</p>
          <Button
            variant="outline"
            size="xs"
            onClick={(event) => {
              props.onRetry();
            }}
            className="mt-2"
          >
            {t("detail.retry")}
          </Button>
        </div>
      ) : (
        // 没有行情（空态）时照常画出盘口、成交、估值的标签，数值为占位符，不整块显示暂无数据。
        // 并排只在面板够宽时成立：行情分栏在 1280 宽的窗口里报价栏只剩约 160px，并排会把挂单金额挤成两行压到下一档。
        // 所以未传 stacked 时按面板自身宽度（容器查询）决定，窄于 18rem 退回与 stacked 相同的上下排。
        <div className="@container min-w-0">
        <div
          className={cn(
            "min-w-0",
            stacked || isIndex ? undefined : "@min-[18rem]:grid @min-[18rem]:grid-cols-[4fr_3fr]",
          )}
        >
          {!isIndex && (
          <section
            ref={stacked ? undefined : stickyDepth}
            aria-label={t("detail.aside.sections.depth")}
            className={cn(
              "min-w-0 border-border-subtle px-2 py-2",
              // 并排时两栏共用外层滚动容器，右栏常比盘口高：盘口 sticky，滚到底时只有右栏在动，左侧不留空白。top 见 useStickyDepth。
              stacked
                ? "border-b"
                : "border-b @min-[18rem]:sticky @min-[18rem]:self-start @min-[18rem]:-mr-px @min-[18rem]:border-r @min-[18rem]:border-b-0",
            )}
          >
            {/* 数值不换行：行高固定为 h-5，换行的第二行会叠到下一档上。右列按内容定宽（「跌停 1,361.70」），窄栏里先压缩左列的留白，不截断右列标签。 */}
            <div className="grid grid-cols-[max-content_minmax(0,1fr)_auto] items-center gap-x-2 whitespace-nowrap text-2xs leading-4 tabular-nums">
              {depthSummaryRows.map((row) => (
                <Fragment key={row.left.key}>
                  <span className="flex h-5 items-center text-muted-foreground">
                    {row.left.label}
                  </span>
                  <span
                    className={cn(
                      "flex h-5 items-center justify-end",
                      row.left.class,
                    )}
                  >
                    {row.left.value}
                  </span>
                  <span className="flex h-5 min-w-0 items-center justify-between gap-2">
                    <span className="truncate text-muted-foreground">
                      {row.right.label}
                    </span>
                    <span className={cn(row.right.class)}>
                      {row.right.value}
                    </span>
                  </span>
                </Fragment>
              ))}
              <div className="col-span-3 border-t border-border-subtle"></div>
              <div
                role="group"
                aria-label={t("detail.aside.depthMeasure.label")}
                className="col-span-3 flex h-5 items-center justify-end gap-0.5"
              >
                {(["volume", "amount"] as const).map((measure) => (
                  <Tooltip key={measure}>
                    <TooltipTrigger asChild>
                      <Button
                        size="3xs"
                        className="h-4"
                        variant={depthMeasure === measure ? "secondary" : "ghost"}
                        aria-pressed={depthMeasure === measure}
                        onClick={() => runtime.setDepthMeasure(measure)}
                      >
                        {t(`detail.aside.depthMeasure.${measure}`)}
                      </Button>
                    </TooltipTrigger>
                    <TooltipContent>{t(`detail.aside.depthMeasure.${measure}Hint`)}</TooltipContent>
                  </Tooltip>
                ))}
              </div>
              {askRows.map((row) => {
                const barPct = depthBarPercent(row.rawAmount);
                return (
                  <div key={row.key} className="watchlist-depth-row col-span-3">
                    {barPct > 0 && (
                      <span
                        aria-hidden="true"
                        className="watchlist-depth-bar is-ask"
                        style={{ width: `${barPct}%` }}
                      />
                    )}
                    <span className="flex h-5 items-center text-muted-foreground">
                      {row.label}
                    </span>
                    <span
                      className={cn(
                        "flex h-5 items-center justify-end",
                        row.priceClass,
                      )}
                    >
                      {row.price}
                    </span>
                    <span className="flex h-5 items-center justify-end">
                      {row.amount}
                    </span>
                  </div>
                );
              })}
              <div className="col-span-3 border-t border-border-subtle"></div>
              {bidRows.map((row) => {
                const barPct = depthBarPercent(row.rawAmount);
                return (
                  <div key={row.key} className="watchlist-depth-row col-span-3">
                    {barPct > 0 && (
                      <span
                        aria-hidden="true"
                        className="watchlist-depth-bar is-bid"
                        style={{ width: `${barPct}%` }}
                      />
                    )}
                    <span className="flex h-5 items-center text-muted-foreground">
                      {row.label}
                    </span>
                    <span
                      className={cn(
                        "flex h-5 items-center justify-end",
                        row.priceClass,
                      )}
                    >
                      {row.price}
                    </span>
                    <span className="flex h-5 items-center justify-end">
                      {row.amount}
                    </span>
                  </div>
                );
              })}
            </div>
          </section>
          )}
          {/* 两栏的分隔线两边各画一条、靠盘口的 -mr-px 叠成一条：盘口 self-start 后只有自身高度，哪一栏高线就跟到哪。 */}
          <div
            className={cn(
              "min-w-0 border-border-subtle",
              !stacked && !isIndex && "@min-[18rem]:border-l",
            )}
          >
            <section
              aria-label={t("detail.aside.sections.trade")}
              className={cn("min-w-0 border-border-subtle px-2 py-2", !isIndex && "border-b")}
            >
              <dl
                className={cn(
                  "watchlist-aside-quote grid text-2xs leading-4 tabular-nums",
                  // 个股详情里指数只剩这一段，按产品要求排成一列。
                  stacked && isIndex
                    ? "grid-cols-1"
                    : stacked || isIndex
                    ? "grid-cols-2 gap-x-4"
                    : "grid-cols-[repeat(auto-fit,minmax(var(--watchlist-aside-quote-min-cell),1fr))] gap-x-4 @min-[18rem]:grid-cols-1",
                )}
              >
                {[
                  ...fieldRows(isIndex ? (withRange ? [...INDEX_FIELDS, ...INDEX_RANGE_FIELDS] : INDEX_FIELDS) : TRADE_FIELDS),
                  ...(withRange
                    ? (["high52w", "low52w"] as const).map((key) => ({
                        key,
                        label: t(`detail.aside.field.${key}`),
                        hint: undefined,
                        value: formatWatchlistValue(key === "high52w" ? range?.high : range?.low, "number"),
                        class: "",
                      }))
                    : []),
                ].map((row) => (
                  // 标签不截断：栏太窄放不下「标签 数值」时，数值折到下一行靠右，而不是把标签截成「52...」。
                  <div
                    key={row.key}
                    className="flex min-w-0 flex-wrap justify-between gap-x-2"
                  >
                    <dt className="whitespace-nowrap text-muted-foreground">
                      <Term label={row.label} hint={row.hint}></Term>
                    </dt>
                    <dd className={cn("ml-auto shrink-0", row.class)}>{row.value}</dd>
                  </div>
                ))}
              </dl>
            </section>
            {!isIndex && (
            <section
              aria-label={t("detail.aside.sections.valuation")}
              className="min-w-0 px-2 py-2"
            >
              <dl
                className={cn(
                  "watchlist-aside-quote grid text-2xs leading-4 tabular-nums",
                  stacked
                    ? "grid-cols-[repeat(auto-fit,minmax(var(--watchlist-aside-quote-min-cell),1fr))] gap-x-4"
                    : "grid-cols-[repeat(auto-fit,minmax(var(--watchlist-aside-quote-min-cell),1fr))] gap-x-4 @min-[18rem]:grid-cols-1",
                )}
              >
                {fieldRows(VALUATION_FIELDS).map((row) => (
                  <div
                    key={row.key}
                    className="flex min-w-0 flex-wrap justify-between gap-x-2"
                  >
                    <dt className="whitespace-nowrap text-muted-foreground">
                      <Term label={row.label} hint={row.hint}></Term>
                    </dt>
                    <dd className={cn("ml-auto shrink-0", row.class)}>{row.value}</dd>
                  </div>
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
  detail: Block<StockDetail>;
  description: Block<StockDescription>;
  reports: Block<FinancialReport[]>;
  related: Block<RelatedSecurity[]>;
  dividends: Block<DividendRecord[]>;
  range52w: Block<Range52w>;
} & { onRetry(key: RetryKey): void };
export function DetailAside(props: DetailAsideProps) {
  const messages = useMessages(),
    { t, d } = messages;
  const openLinkInApp = useOpenInApp();
  const { symbol, name, info, detail, description, reports, related, dividends, range52w } =
    props;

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
  // 指标卡按报告期取财报里的各项。
  type IndicatorKey = "eps" | "bvps" | "netMargin" | "debtRatio";

  const { runtime, ui, logger } = useEnvironment();
  const { formatChangeRate, formatClose, formatWatchlistValue } =
    createWatchlistFormat(messages);

  const LEFT_SECTIONS: readonly SectionKey[] = ["depth", "trade", "valuation"];
  const RIGHT_SECTIONS: readonly SectionKey[] = [
    "range",
    "indicators",
    "profitChart",
    "disclosure",
    "industry",
  ];
  // 右栏参考行情终端做底部 Tab：「基本」承载财务资料、简介与相关股票，「资讯」「分红」从图表底部收编过来；
  // 三个面板始终挂载、只切 display，切换 Tab 不丢资讯已加载条目与滚动位置。
  const INDEX_RIGHT_SECTIONS: readonly SectionKey[] = ["range"];
  const ASIDE_TABS: readonly AsideTab[] = ["basic", "news", "dividends"];
  const [asideTab, setAsideTab] = useState<AsideTab>("basic");
  const asideTabsId = `watchlist-aside-${useId()}`;
  // 英文缩写型指标统一带完整名称提示；键与行情字段 key / 占位 key 一致，中文名称走 glossary 文案。
  const TERM_HINTS: Readonly<Record<string, string>> = {
    eps_ttm: "detail.aside.glossary.epsTtm",
    pe_ttm: "detail.aside.glossary.peTtm",
    pb: "detail.aside.glossary.pb",
    ps_ttm: "detail.aside.glossary.psTtm",
    peStatic: "detail.aside.glossary.peStatic",
    peDynamic: "detail.aside.glossary.peDynamic",
  };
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

  const [relatedMutationMessage, setRelatedMutationMessage] = useState<
    string | null
  >(null);
  const [chartMetric, setChartMetric] = useState<"net_profit" | "revenue">(
    "net_profit",
  );
  const infoData = props.info.status === "ready" ? props.info.data : undefined;
  const reportData = props.reports.data ?? [];
  // 相关股票（指数为成分股）表的排序只在本表内，换标的时回到上游顺序。
  const [relatedSort, setRelatedSort] = useState<RelatedSort | null>(null);
  useLayoutEffect(() => setRelatedSort(null), [symbol]);
  const relatedData = useMemo(
    () => sortRelatedSecurities(props.related.data ?? [], relatedSort),
    [props.related.data, relatedSort],
  );
  const isIndex = infoData?.type === "index";
  // 指数没有分红：不给「分红」Tab；从个股切到指数时若停在分红，回到「基本」。
  // 选中值本身也改成「基本」（渲染期调整状态），之后再切回个股停在用户最后看到的「基本」，不跳回分红。
  const asideTabs = isIndex ? ASIDE_TABS.filter((tab) => tab !== "dividends") : ASIDE_TABS;
  const currentTab = asideTabs.includes(asideTab) ? asideTab : "basic";
  if (currentTab !== asideTab) setAsideTab(currentTab);
  const displayName = infoData?.symbol_name ?? props.name;
  const displaySymbol = formatWatchlistSymbol(infoData?.symbol ?? props.symbol);
  const changeRate = infoData?.change_rate?.toNumber() ?? null;
  const prevClose = infoData?.prev_close?.toNumber() ?? null;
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
  const bars = profitBars(reportData);
  // 财报按报告期降序，首位即最新披露的一期。
  const disclosureReport = reportData[0];
  const chartMax = Math.max(
    0,
    ...bars.map((bar) => Math.abs(parseWatchlistNumber(bar[chartMetric]) ?? 0)),
  );

  // 标题栏按钮的失败提示单独放在标题下，不借相关股票那一处（它在「基本」Tab 里，切到别的 Tab 时看不见）。
  const [headerMutationMessage, setHeaderMutationMessage] = useState<
    string | null
  >(null);
  useEffect(() => {
    setRelatedMutationMessage(null);
    setHeaderMutationMessage(null);
  }, [props.symbol]);

  function relatedName(item: RelatedSecurity): string {
    return formatWatchlistName(item.name, item.symbol);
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
    const detailId = `detail:${item.symbol}`,
      detailInstance =
        typeof ui.detailInstance === "function"
          ? ui.detailInstance(detailId)
          : null;
    const adding = groupIds !== undefined || !owner.watched.has(item.symbol);
    setMessage(null);
    try {
      await runtime.mutate(
        item.symbol,
        adding,
        groupIds,
      );
      if (adding) ui.closeActiveDetail(detailId, detailInstance);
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

  // 各板块加载时的骨架条数，取数据到达后的大致行数（表格含表头一行，柱图约合五行）。
  const SKELETON_ROWS: Readonly<Partial<Record<SectionKey, number>>> = {
    range: 4,
    indicators: 5,
    profitChart: 5,
    disclosure: 5,
    industry: 3,
  };

  // 财务指标、柱图与披露来自财报，公司概况来自 FTShare 的股票基础信息，各随自己的来源显示加载与出错；其余随基础行情。
  function sectionSource(section: SectionKey): "info" | "description" | "reports" {
    if (section === "industry") return "description";
    return ["indicators", "profitChart", "disclosure"].includes(section) ? "reports" : "info";
  }

  function sectionStatus(section: SectionKey): BlockStatus {
    return props[sectionSource(section)].status;
  }

  function retrySection(section: SectionKey) {
    props.onRetry(sectionSource(section));
  }

  function sectionFields(section: SectionKey): readonly AsideField[] {
    if (section === "trade") return TRADE_FIELDS;
    if (section === "valuation") return VALUATION_FIELDS;
    if (section === "range") return RANGE_FIELDS;
    return [];
  }

  function fieldRows(fields: readonly AsideField[]) {
    const info = infoData;
    return fields.map((field) => {
      if (typeof field !== "string") {
        const raw = extrasData?.[field.extra];
        // 委差上游按股给出，展示按手。
        const value =
          field.format === "integer" ? toLots(raw) : raw?.toNumber() ?? null;
        return {
          key: field.extra,
          label: t(`detail.aside.field.${field.extra}`),
          hint: termHint(field.extra),
          value: formatWatchlistValue(value, field.format),
          class: getDetailValueClass(
            field.colorRule,
            value,
            prevClose,
            changeRate,
          ),
        };
      }
      const column = watchlistDetailColumns.find(
        (candidate) => candidate.key === field,
      )!;
      const value = info?.[field]?.toNumber() ?? null;
      return {
        key: field,
        label: t(column.labelKey),
        hint: termHint(field),
        value: formatWatchlistValue(value, column.format),
        class: getDetailValueClass(
          column.colorRule,
          value,
          prevClose,
          changeRate,
        ),
      };
    });
  }

  function termHint(key: string): string | undefined {
    const hintKey = TERM_HINTS[key];
    return hintKey ? t(hintKey) : undefined;
  }

  function rangeRows() {
    // 历史区间叠加当日实时高低；日 K 缺失时不拿单日高低冒充 52 周高低，保持占位。
    const history =
      props.range52w.status === "ready" ? props.range52w.data : undefined;
    const range =
      history &&
      mergeIntraday(
        history,
        infoData?.high?.toNumber() ?? null,
        infoData?.low?.toNumber() ?? null,
      );
    return [
      ...fieldRows(RANGE_FIELDS),
      {
        key: "high52w",
        label: t("detail.aside.field.high52w"),
        hint: undefined,
        value: formatWatchlistValue(range?.high, "number"),
        class: "",
      },
      {
        key: "low52w",
        label: t("detail.aside.field.low52w"),
        hint: undefined,
        value: formatWatchlistValue(range?.low, "number"),
        class: "",
      },
    ];
  }

  // 区间涨幅按列优先排布，行数由字段数折半得出，避免把布局顺序硬编码进数据。
  const rangeGridRows = Math.ceil(rangeRows().length / 2);


  function barValue(bar: ProfitBar): number | null {
    return parseWatchlistNumber(bar[chartMetric]);
  }

  function barHeight(bar: ProfitBar): string {
    const value = barValue(bar);
    return `${value === null || chartMax === 0 ? 0 : (Math.abs(value) / chartMax) * 100}%`;
  }

  function barClass(bar: ProfitBar): string {
    if (bar.kind === "forecast")
      return "h-full border border-dashed border-border";
    if ((barValue(bar) ?? 0) < 0) return "bg-market-down";
    return bar.kind === "interim" ? "bg-primary/50" : "bg-primary";
  }

  function barTitle(bar: ProfitBar): string {
    return formatWatchlistValue(bar[chartMetric], "compact");
  }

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

  /** `YYYY-MM-DD` 被 Date 解析为 UTC 零点，必须按上海时区输出，否则西半球会显示成前一天。 */
  function formatPeriod(value: string): string {
    return d(new Date(value), {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      timeZone: "Asia/Shanghai",
    });
  }

  /** 原文链接在应用里打开（自选借用右栏浏览器）；只放行 http(s)，其他链接不打开，记一条日志。 */
  function openLink(url: string | null | undefined) {
    if (!url) return;
    void openLinkInApp(url).catch((error: unknown) => {
      logger.warn("link not opened", { error });
    });
  }

  return (
    <Fragment>
      <div
        role="region"
        aria-label={t("detail.aside.label", {
          name: displayName,
          symbol: displaySymbol,
        })}
        // flex-1 撑满父级高度：资讯、分红为空时内容很矮，不撑满的话底部 Tab 栏会跟着上移。
        className="text-selectable flex min-h-0 min-w-0 flex-1 flex-col"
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
            <span className="inline-flex shrink-0">
              <WatchButton
                symbol={props.symbol}
                name={displayName}
                className="rounded-r-none"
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
            </span>
          }
        ></QuoteHeader>
        {headerMutationMessage ? (
          <p role="alert" className="px-2 py-1 text-2xs text-destructive">
            {headerMutationMessage}
          </p>
        ) : null}
        <div className="grid min-h-0 flex-1 grid-cols-2 divide-x divide-border-subtle">
          {/* 指数没有公司财务与公司资料：右栏只留区间涨幅与成分股，财务指标、净利润与营收、财报披露、行业与公司简介不画。 */}
          {[LEFT_SECTIONS, isIndex ? INDEX_RIGHT_SECTIONS : RIGHT_SECTIONS].map((sections, columnIndex) => (
            <div key={sections[0]} className="flex min-h-0 min-w-0 flex-col">
              <div
                id={columnIndex === 1 ? asidePanelId("basic") : undefined}
                role={columnIndex === 1 ? "tabpanel" : undefined}
                aria-labelledby={
                  columnIndex === 1 ? asideTabId("basic") : undefined
                }
                className={cn(
                  "flex min-h-0 flex-1 flex-col divide-y divide-border-subtle overflow-y-auto overscroll-contain",
                  columnIndex === 1 && "pr-2",
                )}
                style={Object.assign(
                  {},
                  columnIndex === 0 || currentTab === "basic"
                    ? {}
                    : { display: "none" },
                )}
              >
                {columnIndex === 0 ? (
                  <QuotePanel
                    stacked
                    info={info}
                    detail={detail}
                    onRetry={() => {
                      props.onRetry("info");
                    }}
                  ></QuotePanel>
                ) : (
                  <Fragment>
                    {sections.map((section) => (
                      <section
                        key={section}
                        aria-label={t(`detail.aside.sections.${section}`)}
                        className="px-2 py-2"
                      >
                        {section === "profitChart" ? (
                          <div
                            role="group"
                            aria-label={t("detail.aside.sections.profitChart")}
                            className="mb-1 flex items-center gap-1"
                          >
                            {(["net_profit", "revenue"] as const).map(
                              (metric) => (
                                <Button
                                  key={metric}
                                  variant={
                                    chartMetric === metric
                                      ? "secondary"
                                      : "ghost"
                                  }
                                  size="2xs"
                                  aria-pressed={chartMetric === metric}
                                  onClick={(event) => {
                                    setChartMetric(metric);
                                  }}
                                >
                                  {t(
                                    `detail.aside.report.${metric === "net_profit" ? "netProfit" : "revenue"}`,
                                  )}
                                </Button>
                              ),
                            )}
                          </div>
                        ) : null}
                        {sectionStatus(section) === "loading" ? (
                          <Skeleton
                            rows={SKELETON_ROWS[section] ?? 3}
                          ></Skeleton>
                        ) : sectionStatus(section) === "error" ? (
                          <div
                            role="alert"
                            className="flex flex-col items-center py-4"
                          >
                            <p className="text-xs text-destructive">
                              {t("detail.error")}
                            </p>
                            <Button
                              variant="outline"
                              size="xs"
                              onClick={(event) => {
                                retrySection(section);
                              }}
                              className="mt-2"
                            >
                              {t("detail.retry")}
                            </Button>
                          </div>
                        ) : /* 没有数据时不整块显示「暂无数据」：表格与键值类板块照常画出标签，数值为占位符；只有柱图整块显示暂无数据。 */
                        ["trade", "valuation"].includes(section) ? (
                          <dl
                            className={cn(
                              "watchlist-aside-quote grid gap-x-4 text-2xs leading-4 tabular-nums",
                              section === "valuation"
                                ? "grid-cols-[repeat(auto-fit,minmax(var(--watchlist-aside-quote-min-cell),1fr))]"
                                : "grid-cols-2",
                            )}
                          >
                            {fieldRows(sectionFields(section)).map((row) => (
                              <div
                                key={row.key}
                                className="flex min-w-0 flex-wrap justify-between gap-x-2"
                              >
                                <dt className="whitespace-nowrap text-muted-foreground">
                                  <Term
                                    label={row.label}
                                    hint={row.hint}
                                  ></Term>
                                </dt>
                                <dd className={cn("ml-auto shrink-0", row.class)}>
                                  {row.value}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        ) : section === "range" ? (
                          <dl
                            className="watchlist-aside-quote grid grid-flow-col grid-cols-2 gap-x-4 text-2xs leading-4 tabular-nums"
                            style={Object.assign(
                              {},
                              {
                                gridTemplateRows: `repeat(${rangeGridRows}, auto)`,
                              },
                            )}
                          >
                            {rangeRows().map((row) => (
                              <div
                                key={row.key}
                                className="flex min-w-0 flex-wrap justify-between gap-x-2"
                              >
                                <dt className="whitespace-nowrap text-muted-foreground">
                                  {row.label}
                                </dt>
                                <dd className={cn("ml-auto shrink-0", row.class)}>
                                  {row.value}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        ) : section === "indicators" ? (
                          <table className="watchlist-aside-table text-2xs tabular-nums">
                            <thead>
                              <tr>
                                <th></th>
                                {indicatorColumns.map((column) => (
                                  <th key={column.key} className="text-right">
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
                                    <td key={column.key} className="text-right">
                                      {column.report
                                        ? formatWatchlistValue(column.report[row.field], row.format)
                                        : t("detail.placeholder")}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        ) : section === "profitChart" && bars.length ? (
                          <div className="text-2xs tabular-nums">
                            <div className="flex h-20 items-end gap-1">
                              {bars.map((bar) => (
                                <div
                                  key={bar.reporting_period}
                                  className="flex h-full min-w-0 flex-1 items-end justify-center"
                                >
                                  <div
                                    title={barTitle(bar)}
                                    className={cn(
                                      "watchlist-profit-bar w-full max-w-8",
                                      barClass(bar),
                                    )}
                                    style={Object.assign(
                                      {},
                                      bar.kind === "forecast"
                                        ? undefined
                                        : { height: barHeight(bar) },
                                    )}
                                  ></div>
                                </div>
                              ))}
                            </div>
                            {(["label", "suffix"] as const).map((part) => (
                              <div
                                key={part}
                                className="mt-0.5 flex gap-1 text-3xs text-muted-foreground"
                              >
                                {bars.map((bar) => (
                                  <span
                                    key={bar.reporting_period}
                                    className="min-w-0 flex-1 truncate text-center"
                                  >
                                    {bar[part]}
                                  </span>
                                ))}
                              </div>
                            ))}
                          </div>
                        ) : section === "profitChart" ? (
                          <div className="py-4 text-center text-xs text-muted-foreground">
                            {t("detail.empty")}
                          </div>
                        ) : section === "industry" ? (
                          <dl className="watchlist-aside-quote grid grid-cols-[max-content_minmax(0,1fr)] gap-x-2 text-2xs leading-4">
                            {profileRows().map((row) => (
                              <Fragment key={row.key}>
                                <dt className="text-muted-foreground">{row.label}</dt>
                                {/* 行业名与日期都很短，单行截断即可；ClampText 折叠时总带展开控件，只给简介这类长文本用。 */}
                                <dd className={cn("truncate", { "text-muted-foreground": !row.value })}>
                                  {row.value ?? t("detail.placeholder")}
                                </dd>
                              </Fragment>
                            ))}
                          </dl>
                        ) : section === "disclosure" ? (
                          <dl className="watchlist-aside-quote grid grid-cols-1 text-2xs leading-4 tabular-nums">
                            {disclosureRows().map((row) => (
                              <div
                                key={row.label}
                                className="flex min-w-0 flex-wrap justify-between gap-x-2"
                              >
                                <dt className="whitespace-nowrap text-muted-foreground">
                                  {row.label}
                                </dt>
                                <dd className="ml-auto shrink-0">{row.value}</dd>
                              </div>
                            ))}
                          </dl>
                        ) : null}
                      </section>
                    ))}
                  </Fragment>
                )}
                {columnIndex === 1 ? (
                  <Fragment>
                    {!isIndex && (
                    <section className="px-2 pb-3">
                      <h3 className="flex h-7 items-center text-xs font-medium">
                        {t("detail.aside.introduction")}
                      </h3>
                      {info.status === "loading" ? (
                        <Skeleton rows={2}></Skeleton>
                      ) : info.status === "error" ? (
                        <div
                          role="alert"
                          className="flex flex-col items-center py-4"
                        >
                          <p className="text-xs text-destructive">
                            {t("detail.error")}
                          </p>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={(event) => {
                              props.onRetry("info");
                            }}
                            className="mt-2"
                          >
                            {t("detail.retry")}
                          </Button>
                        </div>
                      ) : !infoData?.introduction ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">
                          {t("detail.empty")}
                        </div>
                      ) : (
                        <ClampText text={infoData.introduction}></ClampText>
                      )}
                    </section>
                    )}
                    <section className="px-2 pb-3">
                      {isIndex ? (
                        <h3 className="flex h-7 items-center gap-1 text-xs font-medium">
                          {t("detail.aside.constituents")}
                          <span className="text-2xs font-normal text-muted-foreground">
                            {t("detail.aside.constituentsLimit", {
                              count: RELATED_LIMIT,
                            })}
                          </span>
                        </h3>
                      ) : (
                        <h3 className="flex h-7 items-center text-xs font-medium">
                          {t("detail.aside.related")}
                        </h3>
                      )}
                      {related.status === "loading" ? (
                        <Skeleton rows={4}></Skeleton>
                      ) : related.status === "error" ? (
                        <div
                          role="alert"
                          className="flex flex-col items-center py-4"
                        >
                          <p className="text-xs text-destructive">
                            {t("detail.error")}
                          </p>
                          <Button
                            variant="outline"
                            size="xs"
                            onClick={(event) => {
                              props.onRetry("related");
                            }}
                            className="mt-2"
                          >
                            {t("detail.retry")}
                          </Button>
                        </div>
                      ) : related.status === "empty" ? (
                        <div className="py-4 text-center text-xs text-muted-foreground">
                          {t("detail.empty")}
                        </div>
                      ) : (
                        <table className="watchlist-aside-table text-2xs tabular-nums">
                          <thead>
                            <tr>
                              <th scope="col" className="text-left">
                                {t("columns.name")}
                              </th>
                              <RelatedSortHeaderCells sort={relatedSort} onSort={setRelatedSort} />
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
                              <tr key={item.symbol}>
                                {/* 行尾有「查看」与「加自选」两个按钮，右栏放不下名称与代码并排：代码排到名称下面 */}
                                <td className="watchlist-aside-fill">
                                  <div className="truncate">
                                    {formatWatchlistName(
                                      item.name,
                                      item.symbol,
                                    )}
                                  </div>
                                  <div className="truncate text-3xs text-muted-foreground">
                                    {item.symbol_id}
                                  </div>
                                </td>
                                <td className="whitespace-nowrap text-right">
                                  {formatClose(item.close)}
                                </td>
                                <td
                                  className={cn(
                                    "whitespace-nowrap text-right",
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
                                        size="icon-2xs"
                                        aria-label={t("detail.open", {
                                          name: relatedName(item),
                                          symbol: formatWatchlistSymbol(
                                            item.symbol,
                                          ),
                                        })}
                                        onClick={(event) => {
                                          ui.open(item.symbol, item.name);
                                        }}
                                        className="-my-1 text-muted-foreground"
                                      >
                                        <IconExternalLink></IconExternalLink>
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
                                  <span className="inline-flex">
                                    <WatchButton
                                      symbol={item.symbol}
                                      name={relatedName(item)}
                                      onToggle={() => void toggleRelated(item)}
                                      iconOnly
                                      className="-my-1 rounded-r-none"
                                    />
                                    <WatchGroupMenu
                                      symbol={item.symbol}
                                      name={relatedName(item)}
                                      onAdd={(groupIds) =>
                                        void toggleRelated(item, setRelatedMutationMessage, groupIds)
                                      }
                                      // 跟「＋」按钮同为 20px 并同样用 -my-1 抵掉行高，否则两半一高一低。
                                      className="-my-1 h-5"
                                    />
                                  </span>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      )}
                      {relatedMutationMessage ? (
                        <p
                          role="alert"
                          className="mt-2 text-2xs text-destructive"
                        >
                          {relatedMutationMessage}
                        </p>
                      ) : null}
                    </section>
                  </Fragment>
                ) : null}
              </div>
              {columnIndex === 1 ? (
                <Fragment>
                  <NewsFeed
                    id={asidePanelId("news")}
                    role="tabpanel"
                    aria-labelledby={asideTabId("news")}
                    symbol={symbol}
                    name={name}
                    visible={currentTab === "news"}
                    className="min-h-0 flex-1"
                    style={Object.assign(
                      {},
                      currentTab === "news" ? {} : { display: "none" },
                    )}
                  ></NewsFeed>
                  <div
                    id={asidePanelId("dividends")}
                    role="tabpanel"
                    aria-labelledby={asideTabId("dividends")}
                    className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2"
                    style={Object.assign(
                      {},
                      currentTab === "dividends" ? {} : { display: "none" },
                    )}
                  >
                    {dividends.status === "loading" ? (
                      <Skeleton rows={6} className="py-1"></Skeleton>
                    ) : dividends.status === "error" ? (
                      <div
                        role="alert"
                        className="flex flex-col items-center py-4"
                      >
                        <p className="text-xs text-destructive">
                          {t("detail.error")}
                        </p>
                        <Button
                          variant="outline"
                          size="xs"
                          onClick={(event) => {
                            props.onRetry("dividends");
                          }}
                          className="mt-2"
                        >
                          {t("detail.retry")}
                        </Button>
                      </div>
                    ) : dividends.status === "empty" ? (
                      <div className="py-4 text-center text-xs text-muted-foreground">
                        {t("detail.empty")}
                      </div>
                    ) : (
                      <table className="watchlist-aside-table is-loose text-2xs tabular-nums">
                        <thead>
                          <tr>
                            <th className="text-left">
                              {t("detail.aside.dividend.period")}
                            </th>
                            <th className="text-left">
                              {t("detail.aside.dividend.plan")}
                            </th>
                            <th className="text-right">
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
                              // 上游会给同一报告期、同一方案的多条记录（如大唐发电 2010 年报），只拼这两项会撞 key；
                              // 表格按标的整份加载、不增删单行，带上下标即可唯一。是否去重要先核对上游数据，这里不做。
                              key={`${dividend.reporting_period}:${dividend.description}:${index}`}
                            >
                              <td className="whitespace-nowrap text-muted-foreground">
                                {formatPeriod(dividend.reporting_period)}
                              </td>
                              <td className="min-w-0">
                                {dividend.description}
                              </td>
                              <td
                                className={cn("whitespace-nowrap text-right", {
                                  "text-muted-foreground":
                                    dividend.ex_dividend_date === null,
                                })}
                              >
                                {dividend.ex_dividend_date === null
                                  ? t("detail.placeholder")
                                  : formatPeriod(dividend.ex_dividend_date)}
                              </td>
                              <td className="w-px whitespace-nowrap text-right">
                                {dividend.ann_url !== null ? (
                                  <Button
                                    variant="link"
                                    size="2xs"
                                    aria-label={t(
                                      "detail.aside.openAnnouncement",
                                    )}
                                    title={t("detail.aside.openAnnouncement")}
                                    onClick={(event) => {
                                      openLink(dividend.ann_url);
                                    }}
                                    className="h-auto px-0 text-2xs"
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
                  <div
                    role="tablist"
                    aria-label={t("detail.aside.tabs.label")}
                    className="flex shrink-0 items-center gap-1 border-t border-border-subtle px-2 pt-1"
                  >
                    {asideTabs.map((tab) => (
                      <Button
                        id={asideTabId(tab)}
                        key={tab}
                        type="button"
                        role="tab"
                        size="2xs"
                        variant={currentTab === tab ? "secondary" : "ghost"}
                        aria-selected={currentTab === tab}
                        aria-controls={asidePanelId(tab)}
                        onClick={(event) => {
                          setAsideTab(tab);
                        }}
                      >
                        {t(`detail.aside.tabs.${tab}`)}
                      </Button>
                    ))}
                  </div>
                </Fragment>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </Fragment>
  );
}
