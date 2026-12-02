import type { Decimal } from "decimal.js";

/** 图表周期：分时、分钟级 K（1 分–2 小时）与日、周、月 K。 */
export type StockChartInterval =
  | "intraday"
  | "1m"
  | "5m"
  | "15m"
  | "30m"
  | "60m"
  | "90m"
  | "2h"
  | "1d"
  | "1w"
  | "1mo";

/** 分时点；成交量单位手。 */
export interface StockChartPoint {
  timeMillis: number;
  price: Decimal;
  turnover: Decimal;
  volume: Decimal;
}

/** K 线；成交量单位手。 */
export interface StockChartCandle {
  openTimeMillis: number;
  closeTimeMillis: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  turnover: Decimal;
  volume: Decimal;
}

export type StockChartSeries =
  | { kind: "intraday"; points: StockChartPoint[] }
  | { kind: "candlesticks"; candles: StockChartCandle[] };

/** K 线副图。 */
export type StockChartPane =
  | "VOL"
  | "AMOUNT"
  | "MACD"
  | "RSI"
  | "KDJ"
  | "WR"
  | "CCI"
  | "OBV"
  | "DMI"
  | "DMA";
/** 分时副图。 */
export type StockChartIntradayPane = "volumeRatio" | "MACD" | "RSI" | "KDJ";
/** 主图叠加的指标（均线、BBI、SAR、ENE、BOLL）与副图。 */
export type StockChartIndicator =
  | "MA5"
  | "MA10"
  | "MA20"
  | "MA60"
  | "MA120"
  | "MA250"
  | "EMA5"
  | "EMA10"
  | "EMA20"
  | "EMA60"
  | "EMA250"
  | "BBI"
  | "SAR"
  | "ENE"
  | "BOLL"
  | StockChartPane;
/** K 线的时间范围；`recent60`、`recent180` 只作初始范围（最近 60 / 180 根），不在范围菜单里。 */
/** K 线的复权口径：不复权、前复权、后复权。 */
export type StockChartAdjust = "None" | "Forward" | "Backward";

export type StockChartCandleRange =
  | "ytd"
  | "1mo"
  | "3mo"
  | "6mo"
  | "1y"
  | "3y"
  | "5y"
  | "all"
  | "recent60"
  | "recent180";
/** 一条指标线：取值与 K 线逐根对齐，算不出的位置为 null。 */
export interface StockChartIndicatorLine {
  indicator: StockChartIndicator;
  line:
    | "value"
    | "upper"
    | "middle"
    | "lower"
    | "dif"
    | "dea"
    | "histogram"
    | "rsi6"
    | "rsi12"
    | "rsi24"
    | "k"
    | "d"
    | "j"
    | "wr6"
    | "wr10"
    | "di1"
    | "di2"
    | "adx"
    | "adxr"
    | "ddd"
    | "ama";
  values: Array<number | null>;
}
/** 一个副图里的指标线。 */
export interface StockChartIndicatorPane {
  indicator: StockChartPane;
  lines: StockChartIndicatorLine[];
  /** 数据还在加载时保留副图位置和头部，显示原有加载状态。 */
  loading?: boolean | undefined;
}
/** 算好的 K 线指标：主图叠加、成交量副图上的叠加与各副图。 */
export interface StockChartIndicatorResult {
  overlays: StockChartIndicatorLine[];
  volumeOverlays: StockChartIndicatorLine[];
  panes: StockChartIndicatorPane[];
}
/** K 线缩放到的区间（0–100 的百分比）。 */
export interface StockChartZoomRange {
  start: number;
  end: number;
}

/** 图表的可选项，顺序即菜单顺序。 */
export interface StockChartOptions {
  readonly candlePanes: readonly StockChartPane[];
  readonly intradayPanes: readonly StockChartIntradayPane[];
  /** 详情主图的均线（MA）与指数均线（EMA）。 */
  readonly maIndicators: readonly StockChartIndicator[];
  readonly emaIndicators: readonly StockChartIndicator[];
  /** 分时副图的量比取前几个交易日为基准：`intradayVolumeBasePoints` 要这么多天的 5 分钟 K。 */
  readonly volumeRatioBaseDays: number;
}
/** 绘制 K 线的图表库：`echarts` 是缺省；`klinecharts` 只用于可缩放的详情 K 线，其余图仍按 `echarts` 画。 */
export type StockChartEngine = "echarts" | "klinecharts";
/** 可选 prop 都接受 undefined（按缺省处理），插件在 `exactOptionalPropertyTypes` 下也能直接传计算出的值。 */
export interface StockChartProps {
  series: StockChartSeries;
  /** 读屏用的图表说明。 */
  description: string;
  previousClose?: Decimal | null | undefined;
  /** 流通股本，算换手率用。 */
  floatShares?: Decimal | null | undefined;
  /** 列表里的小图：不画坐标轴与十字线。 */
  compact?: boolean | undefined;
  /** 两日分时，按首日收盘标注次日涨跌。 */
  twoDay?: boolean | undefined;
  /** 多日分时的天数（1–10），每天等宽。 */
  intradayDays?: number | undefined;
  /** 高度随容器伸缩；缺省是固定高度。 */
  fill?: boolean | undefined;
  /** 历史充足时跳过前面这么多根预热 K 线。 */
  candleWarmup?: number | undefined;
  indicators?: readonly StockChartIndicator[] | undefined;
  /** 调用方给出的 K 线指标（如服务端算好的），这时不再按 `indicators` 在本地计算；null 为不画指标。 */
  indicatorData?: StockChartIndicatorResult | null | undefined;
  /** 详情样式：图上方显示名称、周期与当前点的数据。 */
  detail?: boolean | undefined;
  /** 详情的完整 K 线头部。 */
  expandedCandleHeader?: boolean | undefined;
  detailName?: string | undefined;
  detailPeriod?: string | undefined;
  /** 头部注明的复权口径；不传时不写。 */
  detailAdjust?: StockChartAdjust | undefined;
  /** 关闭时没有十字线，头部固定显示最新一点。 */
  interactive?: boolean | undefined;
  /** 滚轮交给外层的格子导航。 */
  gridNavigation?: boolean | undefined;
  /** 分时图画当日累计均价线。 */
  showIntradayVwap?: boolean | undefined;
  /** 量比的基准：近几个交易日的 5 分钟 K 收成的分时点，不参与主图。 */
  intradayVolumeBasePoints?: readonly StockChartPoint[] | undefined;
  /** 分时指标用的分钟 K，含展示日之前的预热数据。 */
  intradayIndicatorCandles?: readonly StockChartCandle[] | undefined;
  /** 量比基准 / 分时指标 K 线还在加载时为 true：选中的副图先占位转圈，数据到了再画线；为 false 时算不出值的副图不画。 */
  intradayVolumeBaseLoading?: boolean | undefined;
  intradayIndicatorCandlesLoading?: boolean | undefined;
  intradayPanes?: readonly StockChartIntradayPane[] | undefined;
  /** 详情 K 线把成交量作为可选副图（只在 `detail` 与 `fill` 时生效）。 */
  volumePane?: boolean | undefined;
  /** 当前 K 线周期；分钟级的头部与十字线显示到时分。 */
  candleInterval?: StockChartInterval | undefined;
  /** K 线的时间范围，由调用方控制或使用组件内部状态。 */
  candleRange?: StockChartCandleRange | undefined;
  /** K 线缩放的区间，由调用方控制；null 为按时间范围的缺省。 */
  candleZoomRange?: StockChartZoomRange | null | undefined;
  /** 可缩放 K 线右上角的时间范围菜单，缺省显示；关掉时初始窗口仍按 `candleRange` 定。 */
  candleRangeMenu?: boolean | undefined;
  /** 正在往前加载更早的 K 线：图左缘显示小的加载提示。 */
  loadingEarlierCandles?: boolean | undefined;
  /** 可缩放 K 线没缩放过时初始显示最近这么多根，取代 `candleRange` 定的初始窗口。 */
  candleInitialCount?: number | undefined;
  /** K 线顶部的外部事件标记；分钟周期不画，早于已加载的第一根或晚于最后一根的不画。 */
  candleMarks?: readonly StockChartMark[] | undefined;
  /** 绘制详情 K 线的图表库，缺省 `echarts`；换库时图表重新挂载。 */
  engine?: StockChartEngine | undefined;
}

/** K 线顶部的外部事件标记（如除权除息）。 */
export interface StockChartMark {
  /** 事件时间；图表按当前周期落到包含它的那根 K 线（日 K 当天、周 K 当周、月 K 当月，非交易日归下一根）。 */
  timeMillis: number;
  /** 画在那根 K 线顶部事件色小方块里的字，一个字符为宜。 */
  label: string;
  /** 悬停浮层里这一事件的标题。 */
  title: string;
  /** 悬停浮层里这一事件的数据行：[名称, 值]。 */
  rows: readonly (readonly [label: string, value: string])[];
  /** 浮层里这一事件标题右侧的链接，如打开公告。 */
  link?: { label: string; open: () => void } | undefined;
}
