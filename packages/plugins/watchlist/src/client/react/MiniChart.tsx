/**
 * 小窗盯盘的图表（方案 A）：顶栏下一张可收起的大图（分时 / 日 K），下面固定一行标的信息（名称、代码、小图、现价、涨跌幅）。
 *
 * - 点大图在分时与日 K 之间切换；悬停时底部时间轴正中两个点只做指示（左分时、右日 K）。
 * - 时间轴：分时两端标所属市场的开盘、收盘时刻（A 股 09:30、15:00）；日 K 在每月第一根 K 线上标月份。
 * - 点小图开合大图。小图收起时是分时；展开时与大图相反（大图分时则小图是最近几根日 K，大图日 K 则小图是分时）。
 * - 图都用 SVG 按归一化坐标画（preserveAspectRatio="none" + 不缩放描边），宽度随小窗伸缩，不用测量元素尺寸；
 *   刻度文字是 HTML，放在图上下各留的刻度带里，线和 K 线只画在两条带之间，不被文字压住。
 * 数据与自选页同源：分时走 useSeries（含一分钟 K 兜底与实时报价），日 K 固定前复权，均线取自技术指标接口。
 */
import { marketStatusOf } from "./runtime.ts";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { IconChevronDown, IconChevronUp } from "@tabler/icons-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@ftai/plugin-sdk/app";
import { marketOfSymbol, supportsInterval, tradingMinuteOf, type MarketDefinition, type StockCandlestick } from "@ftai/market-data";
import type { Block } from "../components/watchlist-financials.ts";
import {
  seriesEmpty,
  useBlock,
  useEnvironment,
  useMessages,
  useQuote,
  useRuntimeSelector,
  useSeries,
} from "./context.tsx";
import { Spinner } from "./status.tsx";
import type { WatchlistItem } from "../services/watchlist-api.ts";
import { applyQuoteToSeries } from "../lib/realtime-quote.ts";
import {
  intradayReferenceClose,
  isBeforeOpen,
  showsIntradayVwap,
} from "../lib/intraday-quote.ts";
import {
  candleTradeDate,
  intradayPlot,
  KLINE_COUNT,
  klineRange,
  MA_PREHEAT,
  MA_WINDOWS,
  movingAverages,
  MINI_KLINE_WIDTH,
  monthTicks,
  nearestPoint,
  type IntradayPlot,
  type MovingAverages,
} from "../lib/mini-chart.ts";

/** 悬停读数的时间与日期按标的所属市场的时区格式化，不随本机时区变。 */
const minuteFormat = (timeZone: string): Intl.DateTimeFormatOptions => ({
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }),
  monthDayFormat = (timeZone: string): Intl.DateTimeFormatOptions => ({
    timeZone,
    month: "2-digit",
    day: "2-digit",
  });

/** 当地分钟数写成 `HH:mm`（横轴两端的开盘、收盘时刻）。 */
function clockLabel(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}
import { isAbortError } from "../lib/abort.ts";
import {
  createWatchlistFormat,
  getPriceClass,
  parseWatchlistNumber,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import { formatWatchlistSymbol } from "../lib/watchlist-symbol.ts";

export const MINI_CHART_KINDS = ["intraday", "kline"] as const;
export type MiniChartKind = (typeof MINI_CHART_KINDS)[number];

/** 均线配色与详情图同一套调色板：MA5/10/20 取第 1～3 色。 */
const MA_COLORS = {
  5: "var(--market-line-1)",
  10: "var(--market-line-2)",
  20: "var(--market-line-3)",
} as const;
const UP = "var(--market-up)";
const DOWN = "var(--market-down)";
/** 折线、影线不随 viewBox 拉伸变粗变细。 */
const LINE = { vectorEffect: "non-scaling-stroke", fill: "none" } as const;

/** 与 getChangeRateClass 同一规则：缺失为次级色，平盘为前景色。 */
const colorOf = (rate: number | null) =>
  rate === null
    ? "var(--muted-foreground)"
    : rate === 0
      ? "var(--foreground)"
      : rate > 0
        ? UP
        : DOWN;

/** 日 K 最近 KLINE_COUNT 根与各均线，叠上实时报价；复权口径跟主页面同一份；多取 MA_PREHEAT 根只用来算均线。 */
function useDailyCandles(symbol: string, enabled: boolean) {
  const { data } = useEnvironment();
  const quote = useQuote(symbol);
  const adjust = useRuntimeSelector((state) => state.candleAdjust);
  const { block } = useBlock(
    `mini-kline:${symbol}:${adjust}`,
    (signal) =>
      data.loadStockSeries(symbol, "1d", signal, {
        limit: KLINE_COUNT + MA_PREHEAT,
        adjust,
      }),
    { poll: true, empty: seriesEmpty, enabled: enabled && !!symbol },
  );
  return useMemo(() => {
    const series =
      block.data && quote
        ? applyQuoteToSeries(block.data, "1d", quote, adjust)
        : block.data;
    const candles = series?.kind === "candlesticks" ? series.candles : null;
    return {
      status: block.status,
      candles: candles?.slice(-KLINE_COUNT) ?? null,
      averages: candles ? movingAverages(candles, KLINE_COUNT) : {},
    };
  }, [block, quote, adjust]);
}

// 信息行开启 tabular-nums，数字等宽：把数字统一换成 0 后形状不变则文字宽度不变，跳过重复测量。
const widthShape = (text: string) => text.replace(/\d/g, "0");

/**
 * 信息行的几何：小图在正中、尽量宽。左右两列取「名称/代码」与「现价/涨跌幅」里较宽一边的自然宽度，两边等宽，
 * 小图占剩下的全部；放不下最窄的小图（`--watchlist-mini-spark-width`）时两侧文字截断。
 * 仅在名称、代码或价格/涨跌幅的字符宽度形状变化时重测；小窗伸缩由 ResizeObserver 触发。
 */
function useInfoRowLayout(textKey: string) {
  const row = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement>(null);
  const right = useRef<HTMLDivElement>(null);
  const spark = useRef<HTMLButtonElement>(null);
  const [layout, setLayout] = useState<{ side: number; spark: number } | null>(null);
  const measure = useRef(() => {});
  measure.current = () => {
    const [r, l, rt, sp] = [row.current, left.current, right.current, spark.current];
    if (!r || !l || !rt || !sp) return;
    const style = getComputedStyle(r);
    const inner = r.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const gap = parseFloat(style.columnGap) || 0;
    // 文字列里每行都是截断的 span：用 Range 量文字本身的宽度，不受当前列宽影响。
    // 不用 scrollWidth：它取整（57.4px 记成 57），列宽差不到 1px 也会把价格截成省略号。
    const range = r.ownerDocument.createRange();
    const natural = (element: HTMLElement) =>
      Math.max(
        0,
        ...[...element.children].map((child) => {
          range.selectNodeContents(child);
          return range.getBoundingClientRect().width;
        }),
      );
    const room = (inner - (parseFloat(getComputedStyle(sp).minWidth) || 0) - 2 * gap) / 2;
    const side = Math.max(0, Math.ceil(Math.min(Math.max(natural(l), natural(rt)), room)));
    const next = { side, spark: Math.max(0, inner - 2 * side - 2 * gap) };
    setLayout((prev) => (prev?.side === next.side && prev.spark === next.spark ? prev : next));
  };
  useLayoutEffect(() => measure.current(), [textKey]);
  useEffect(() => {
    const view = row.current?.ownerDocument.defaultView;
    if (!row.current || !view) return;
    // 用小窗自己的 ResizeObserver：主窗口那份观察不到画进小窗文档的元素
    const observer = new view.ResizeObserver(() => measure.current());
    observer.observe(row.current);
    return () => observer.disconnect();
  }, []);
  return { row, left, right, spark, layout };
}

/** 标的的大图 + 信息行。item 换了（单击列表另一行）时图种与开合不变。 */
export function MiniChartPanel({
  item,
  open,
  kind,
  onToggleOpen,
  onToggleKind,
}: {
  item: WatchlistItem;
  open: boolean;
  kind: MiniChartKind;
  onToggleOpen(): void;
  onToggleKind(): void;
}) {
  const messages = useMessages(),
    { t } = messages;
  const { formatClose, formatChangeRate, formatWatchlistValue } = createWatchlistFormat(messages);
  const formatRate = (value: number) => formatWatchlistValue(value, "percent", true);
  // 指针在大图横向的位置（0–1），不在图上时为 null；量的是第一张 SVG（价格区），与各图的横轴一致
  const [hover, setHover] = useState<number | null>(null);
  const onChartPointer = (event: PointerEvent<HTMLElement>) => {
    const rect = event.currentTarget.querySelector("svg")?.getBoundingClientRect();
    setHover(rect && rect.width > 0 ? Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)) : null);
  };
  const { symbol } = item;
  const market = marketOfSymbol(symbol);
  const name = item.name ?? symbol;
  const intraday = useSeries(symbol, "intraday", 1, true, supportsInterval(item.capabilities, "intraday")).block;
  const daily = useDailyCandles(symbol, supportsInterval(item.capabilities, "1d"));
  const plot = useMemo(() => {
    if (intraday.data?.kind !== "intraday" || !market) return null;
    const reference = intradayReferenceClose(
      item.close,
      item.change,
      item.prev_close,
    );
    return intradayPlot(
      market,
      intraday.data.points,
      reference?.toNumber() ?? null,
      showsIntradayVwap(item),
    );
  }, [market, intraday.data, item.close, item.change, item.prev_close, item.type]);
  const rate = item.change_rate;
  const symbolText = formatWatchlistSymbol(symbol);
  // 小窗的现价、分时与日 K 的十字线读数都按品种定位数。
  const digits = watchlistPriceDigits(item.symbol, item.type);
  const formatPrice = (value: string | null) => formatClose(value, digits);
  const closeText = formatPrice(item.close);
  const rateText = formatChangeRate(rate);
  // 小图：收起时是分时；展开时与大图相反
  const sparkKline = open && kind === "intraday";
  const toggleLabel = t(open ? "miniWindow.chart.hide" : "miniWindow.chart.show");
  const kindLabel = (value: MiniChartKind) => t(`miniWindow.chart.${value}`);
  const next = kind === "intraday" ? "kline" : "intraday";
  const info = useInfoRowLayout(
    `${name}\u0000${symbolText}\u0000${widthShape(closeText)}\u0000${widthShape(rateText)}`,
  );
  const onChartKey = (event: KeyboardEvent) => {
    if (event.key !== "Enter" && event.key !== " ") return;
    event.preventDefault();
    onToggleKind();
  };
  return (
    <div className="shrink-0 border-b border-border-subtle">
      {open && (
        <div
          role="button"
          // 不进 Tab 循环：键盘在列表上按空格切图种（见 MiniWindow 的按键说明），这里只留给鼠标
          tabIndex={-1}
          aria-label={t("miniWindow.chart.switch", {
            current: kindLabel(kind),
            next: kindLabel(next),
          })}
          className="watchlist-mini-chart focus-ring group relative flex cursor-default flex-col border-b border-border-subtle"
          onClick={onToggleKind}
          onKeyDown={onChartKey}
          onPointerMove={onChartPointer}
          onPointerLeave={() => setHover(null)}
        >
          {kind === "intraday" ? (
            <IntradayChart
              symbol={symbol}
              market={market}
              plot={plot}
              status={intraday.status}
              format={formatPrice}
              formatRate={formatRate}
              hover={hover}
              open={parseWatchlistNumber(item.open)}
            />
          ) : (
            <KlineChart
              market={market}
              candles={daily.candles}
              averages={daily.averages}
              status={daily.status}
              format={formatPrice}
              formatRate={formatRate}
              hover={hover}
            />
          )}
          {/* 只做指示，不可点：左分时、右日 K；与时间轴同一行、居中 */}
          <div
            aria-hidden="true"
            className="watchlist-mini-chart-dots pointer-events-none absolute inset-x-0 flex items-center justify-center gap-1.5 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
          >
            {MINI_CHART_KINDS.map((value) => (
              <span
                key={value}
                className={`size-1.5 rounded-full ${value === kind ? "bg-foreground" : "bg-muted-foreground/45"}`}
              />
            ))}
          </div>
        </div>
      )}
      <div
        ref={info.row}
        className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-2 px-3 py-1.5 tabular-nums"
        style={
          info.layout
            ? { gridTemplateColumns: `${info.layout.side}px minmax(0,1fr) ${info.layout.side}px` }
            : undefined
        }
      >
        <div ref={info.left} className="flex min-w-0 flex-col items-start gap-0.5">
          <span className="w-fit max-w-full truncate text-sm font-semibold">{name}</span>
          <span className="w-fit max-w-full truncate text-xs text-muted-foreground">
            {symbolText}
          </span>
        </div>
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              ref={info.spark}
              type="button"
              // 大图开合只用鼠标，不进 Tab 循环
              tabIndex={-1}
              aria-label={toggleLabel}
              aria-expanded={open}
              className="min-w-[var(--watchlist-mini-spark-width)] w-full focus-ring group relative cursor-default overflow-hidden rounded-md border border-border bg-muted/40"
              onClick={onToggleOpen}
            >
              {sparkKline ? (
                <MiniKline
                  candles={daily.candles}
                  count={Math.floor((info.layout?.spark ?? 0) / MINI_KLINE_WIDTH)}
                />
              ) : (
                <Sparkline plot={plot} rate={rate} />
              )}
              {/* 收起时箭头朝下（展开大图），展开时朝上（收起大图） */}
              <span
                aria-hidden="true"
                className="absolute inset-0 flex items-center justify-center text-muted-foreground opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"
              >
                {open ? <IconChevronUp className="size-4" /> : <IconChevronDown className="size-4" />}
              </span>
            </button>
          </TooltipTrigger>
          <TooltipContent side="bottom">{toggleLabel}</TooltipContent>
        </Tooltip>
        <div ref={info.right} className={`flex min-w-0 flex-col items-end gap-0.5 ${getPriceClass(item.close, rate)}`}>
          <span className="w-fit max-w-full truncate text-base font-bold leading-5">{closeText}</span>
          <span className="w-fit max-w-full truncate text-xs">{rateText}</span>
        </div>
      </div>
    </div>
  );
}

type Status = Block<unknown>["status"];
type Format = (value: string | null) => string;
type FormatRate = (value: number) => string;

/** 数据没到时大图的占位：加载中转圈，出错与空态一行说明。 */
function ChartPlaceholder({ status, emptyText }: { status: Status; emptyText?: string | undefined }) {
  const { t } = useMessages();
  return status === "loading" ? (
    <Spinner className="min-h-0 flex-1 justify-center" />
  ) : (
    <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
      {status === "error" ? t("detail.error") : emptyText ?? t("detail.empty")}
    </div>
  );
}

/** 上下刻度带：最高、最低刻度靠左，右侧可附一段说明（分时的今开）。 */
function AxisBand({ value, format, extra }: { value: number; format: Format; extra?: ReactNode }) {
  return (
    <div className="watchlist-mini-axis-band flex shrink-0 items-center justify-between gap-2 px-0.5 text-xs leading-none tabular-nums">
      <span>{format(String(value))}</span>
      {extra}
    </div>
  );
}

/** 悬停读数：占上刻度带的位置，一行放不下时截掉末尾。 */
function Readout({ children }: { children: ReactNode }) {
  return (
    <div className="watchlist-mini-axis-band flex shrink-0 items-center gap-0.5 overflow-hidden whitespace-nowrap px-0.5 text-xs leading-none tabular-nums">
      {children}
    </div>
  );
}

/** 十字线：竖线贯穿价格区，横线标在悬停点的价格上；按归一化坐标画在价格区 SVG 里。 */
function Crosshair({ x, y, width, height }: { x: number; y: number | null; width: number; height: number }) {
  return (
    <g stroke="var(--market-crosshair)" strokeWidth={0.8} strokeDasharray="2 2">
      <line x1={x} x2={x} y1={0} y2={height} style={LINE} />
      {y !== null && <line x1={0} x2={width} y1={y} y2={y} style={LINE} />}
    </g>
  );
}

/** 成交量区的竖线，与价格区的竖线对齐。 */
function VolumeCursor({ x }: { x: number }) {
  return <line x1={x} x2={x} y1={0} y2={1} stroke="var(--market-crosshair)" strokeWidth={0.8} strokeDasharray="2 2" style={LINE} />;
}

function points(values: readonly (number | null)[], x: (index: number) => number, y: (value: number) => number) {
  return values
    .flatMap((value, index) => (value === null ? [] : [`${x(index)},${y(value)}`]))
    .join(" ");
}

/**
 * 分时大图：价格线、均价线、昨收虚线，下面成交量；纵轴以昨收为中线上下对称。
 * 不悬停时上刻度带右侧标今开；悬停时上刻度带换成「时间 价格 涨跌幅（相对昨收）」，并画十字线。
 */
function IntradayChart({
  symbol,
  market,
  plot,
  status,
  format,
  formatRate,
  hover,
  open,
}: {
  symbol: string;
  /** 代码所属市场；不属于已登记市场时为 null，plot 也为 null。 */
  market: MarketDefinition | null;
  plot: IntradayPlot | null;
  status: Status;
  format: Format;
  formatRate: FormatRate;
  hover: number | null;
  open: number | null;
}) {
  const { t, d } = useMessages(),
    marketStatus = useRuntimeSelector((state) => marketStatusOf(state, symbol));
  if (!plot || !market)
    return (
      <ChartPlaceholder
        status={status === "ready" ? "empty" : status}
        emptyText={isBeforeOpen(marketStatus) ? t("detail.beforeOpen") : undefined}
      />
    );
  const { reference, span, slots } = plot;
  const y = (value: number) => 50 - ((value - reference) / span) * 50;
  const x = (index: number) => plot.xs[index]! + 0.5;
  const volumeMax = Math.max(...plot.volumes) || 1;
  const last = plot.prices[plot.prices.length - 1]!;
  const active = hover === null ? null : nearestPoint(plot.xs, slots, hover);
  const price = active === null ? null : plot.prices[active]!;
  return (
    <>
      {active !== null && price !== null ? (
        <Readout>
          {/* 取该点所属分钟 K 的收盘时刻（向上取整到整分、两段之间并入前一段收盘），与横轴两端的开盘、收盘同口径 */}
          <span>{d(tradingMinuteOf(market, plot.times[active]!).closeTimeMillis, minuteFormat(market.timeZone))}</span>
          <span style={{ color: colorOf(price - reference) }}>{format(String(price))}</span>
          <span style={{ color: colorOf(price - reference) }}>{formatRate((price - reference) / reference)}</span>
        </Readout>
      ) : (
        <AxisBand
          value={reference + span}
          format={format}
          extra={open !== null && <span>{t("miniWindow.chart.open", { value: format(String(open)) })}</span>}
        />
      )}
      <svg viewBox={`0 0 ${slots} 100`} preserveAspectRatio="none" aria-hidden="true" className="min-h-0 w-full flex-1">
        <line x1={0} x2={slots} y1={50} y2={50} stroke="var(--muted-foreground)" strokeWidth={0.8} strokeDasharray="3 3" style={LINE} />
        {plot.vwap.some((value) => value !== null) && (
          <polyline points={points(plot.vwap, x, y)} stroke="var(--market-vwap)" strokeWidth={1} style={LINE} />
        )}
        <polyline points={points(plot.prices, x, y)} stroke={colorOf(last - reference)} strokeWidth={1.3} style={LINE} />
        {active !== null && price !== null && <Crosshair x={x(active)} y={y(price)} width={slots} height={100} />}
      </svg>
      <AxisBand value={reference - span} format={format} />
      <svg viewBox={`0 0 ${slots} 1`} preserveAspectRatio="none" aria-hidden="true" className="watchlist-mini-volume w-full shrink-0">
        {plot.volumes.map((volume, index) => (
          <rect
            key={index}
            x={plot.xs[index]! + 0.15}
            width={0.7}
            y={1 - volume / volumeMax}
            height={volume / volumeMax}
            fill={plot.rising[index] ? UP : DOWN}
            opacity={0.7}
          />
        ))}
        {active !== null && <VolumeCursor x={x(active)} />}
      </svg>
      {/* 横轴按所属市场一天的交易分钟铺满，两端就是开盘与收盘 */}
      <div className="watchlist-mini-axis-band flex shrink-0 items-center justify-between px-0.5 text-xs leading-none tabular-nums">
        <span>{clockLabel(market.sessions[0]!.open)}</span>
        <span>{clockLabel(market.sessions[market.sessions.length - 1]!.close)}</span>
      </div>
    </>
  );
}

/** 一组蜡烛：影线用不缩放描边，实体按根宽的 70%（小图 60%）。 */
function Candles({ candles, y, body }: { candles: readonly StockCandlestick[]; y: (value: number) => number; body: number }) {
  return (
    <>
      {candles.map((candle, index) => {
        const open = candle.open.toNumber(),
          close = candle.close.toNumber();
        const color = close >= open ? UP : DOWN;
        const top = y(Math.max(open, close));
        return (
          <g key={candle.closeTimeMillis}>
            <line x1={index + 0.5} x2={index + 0.5} y1={y(candle.high.toNumber())} y2={y(candle.low.toNumber())} stroke={color} strokeWidth={1} style={LINE} />
            <rect x={index + 0.5 - body / 2} width={body} y={top} height={Math.max(y(Math.min(open, close)) - top, 0.6)} fill={color} />
          </g>
        );
      })}
    </>
  );
}

/**
 * 日 K 大图：前复权蜡烛叠 MA5/10/20，下面成交量柱（不标数值、不画量均线）。
 * 悬停时上刻度带换成「日期 开 高 低 收 涨跌幅（相对前一根收盘，第一根没有）」，并画十字线（横线在收盘价）。
 */
function KlineChart({
  market,
  candles,
  averages,
  status,
  format,
  formatRate,
  hover,
}: {
  market: MarketDefinition | null;
  candles: readonly StockCandlestick[] | null;
  averages: MovingAverages;
  status: Status;
  format: Format;
  formatRate: FormatRate;
  hover: number | null;
}) {
  const { t, d } = useMessages();
  const range = candles ? klineRange(candles, averages) : null;
  if (!candles || !range || !market) return <ChartPlaceholder status={status === "ready" ? "empty" : status} />;
  const { high, low } = range;
  const y = (value: number) => ((high - value) / (high - low)) * 100;
  const volumes = candles.map((candle) => candle.volume.toNumber());
  const volumeMax = Math.max(...volumes) || 1;
  const active = hover === null ? null : nearestPoint(candles.map((_, index) => index), candles.length, hover);
  const candle = active === null ? null : candles[active]!;
  const previous = active ? candles[active - 1]!.close.toNumber() : null;
  const rate = candle && previous ? candle.close.toNumber() / previous - 1 : null;
  const color = colorOf(rate);
  return (
    <>
      {active !== null && candle ? (
        <Readout>
          <span>{d(candle.closeTimeMillis, monthDayFormat(market.timeZone))}</span>
          {/* 涨跌幅放在日期后面：最窄的小窗放不下四位数价格的整行时，截掉的是末尾的低、收而不是涨跌幅 */}
          {rate !== null && <span style={{ color }}>{formatRate(rate)}</span>}
          {(["open", "high", "low", "close"] as const).map((field) => (
            <span key={field}>{t(`miniWindow.chart.ohlc.${field}`, { value: format(candle[field].toString()) })}</span>
          ))}
        </Readout>
      ) : (
        <AxisBand value={high} format={format} />
      )}
      <svg viewBox={`0 0 ${candles.length} 100`} preserveAspectRatio="none" aria-hidden="true" className="min-h-0 w-full flex-1">
        <Candles candles={candles} y={y} body={0.7} />
        {MA_WINDOWS.map((window) => {
          const line = averages[window];
          return line ? (
            <polyline key={window} points={points(line, (index) => index + 0.5, y)} stroke={MA_COLORS[window]} strokeWidth={1} opacity={0.85} style={LINE} />
          ) : null;
        })}
        {active !== null && candle && (
          <Crosshair x={active + 0.5} y={y(candle.close.toNumber())} width={candles.length} height={100} />
        )}
      </svg>
      <AxisBand value={low} format={format} />
      <svg viewBox={`0 0 ${candles.length} 1`} preserveAspectRatio="none" aria-hidden="true" className="watchlist-mini-volume w-full shrink-0">
        {candles.map((candle, index) => (
          <rect
            key={candle.closeTimeMillis}
            x={index + 0.15}
            width={0.7}
            y={1 - volumes[index]! / volumeMax}
            height={volumes[index]! / volumeMax}
            fill={candle.close.gte(candle.open) ? UP : DOWN}
            opacity={0.7}
          />
        ))}
        {active !== null && <VolumeCursor x={active + 0.5} />}
      </svg>
      <div className="watchlist-mini-axis-band relative shrink-0 text-xs leading-none tabular-nums">
        {monthTicks(candles.map((item) => candleTradeDate(market, item))).map(({ index, label }) => (
          <span
            key={index}
            className="absolute top-1/2 -translate-y-1/2"
            style={{ left: `${(index / candles.length) * 100}%` }}
          >
            {label}
          </span>
        ))}
      </div>
    </>
  );
}

/** 信息行小图里的分时：价格线加淡色填充，以昨收为中线，不标刻度。 */
function Sparkline({ plot, rate }: { plot: IntradayPlot | null; rate: number | null }) {
  if (!plot) return <svg className="watchlist-mini-spark-svg block" aria-hidden="true" />;
  const { reference, span, slots } = plot;
  const y = (value: number) => 19 - ((value - reference) / span) * 18;
  const x = (index: number) => plot.xs[index]! + 0.5;
  const line = points(plot.prices, x, y);
  const color = colorOf(rate);
  return (
    <svg viewBox={`0 0 ${slots} 38`} preserveAspectRatio="none" aria-hidden="true" className="watchlist-mini-spark-svg block">
      <line x1={0} x2={slots} y1={19} y2={19} stroke="var(--border)" strokeWidth={1} style={LINE} />
      <polygon points={`${x(0)},38 ${line} ${x(plot.prices.length - 1)},38`} fill={color} opacity={0.12} />
      <polyline points={line} stroke={color} strokeWidth={1.2} style={LINE} />
    </svg>
  );
}

/** 信息行小图里的日 K：按小图宽度放最近 `count` 根（至少 16 根），不叠均线、成交量与刻度。 */
function MiniKline({ candles, count }: { candles: readonly StockCandlestick[] | null; count: number }) {
  const recent = candles?.slice(-Math.max(count, 16)) ?? [];
  const range = klineRange(recent);
  if (!range) return <svg className="watchlist-mini-spark-svg block" aria-hidden="true" />;
  const y = (value: number) => 3 + ((range.high - value) / (range.high - range.low)) * 32;
  return (
    <svg viewBox={`0 0 ${recent.length} 38`} preserveAspectRatio="none" aria-hidden="true" className="watchlist-mini-spark-svg block">
      <Candles candles={recent} y={y} body={0.6} />
    </svg>
  );
}
