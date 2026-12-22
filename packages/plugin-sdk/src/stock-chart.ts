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
  | "MA30"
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
/** K 线的复权口径：不复权、前复权、后复权。 */
export type StockChartAdjust = "None" | "Forward" | "Backward";

/** K 线的时间范围；`recent60`、`recent180` 只作初始范围（最近 60 / 180 根），不在范围菜单里。 */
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
  /** 详情主图的均线（MA，可选周期的全集，画哪几条由插件决定）与指数均线（EMA）。 */
  readonly maIndicators: readonly StockChartIndicator[];
  readonly emaIndicators: readonly StockChartIndicator[];
  /** 分时副图的量比取前几个交易日为基准：`intradayVolumeBasePoints` 要这么多天的 5 分钟 K。 */
  readonly volumeRatioBaseDays: number;
}
/** 绘制 K 线的图表库：`echarts` 是缺省；`klinecharts` 与 `lightweightCharts`（TradingView Lightweight Charts）只用于详情 K 线，其余图仍按 `echarts` 画。 */
export type StockChartEngine = "echarts" | "klinecharts" | "lightweightCharts";
/** `lightweightCharts` 主图的画法：实心 K 线、空心 K 线（涨空心）、美国线、收盘折线、面积、基线（以视窗前一根的收盘为基准）。 */
export type StockChartStyle = "candles" | "hollowCandles" | "bars" | "line" | "area" | "baseline";
/** `lightweightCharts` 主图价格轴：普通、百分比（相对视窗第一根）、对数。 */
export type StockChartPriceScaleMode = "normal" | "percentage" | "logarithmic";
/** 画线锚点数与 KLineChart 的 totalStep − 1 一致。 */
export const stockChartDrawingPointCounts = {
  horizontalLine: 1,
  verticalLine: 1,
  arrowSegment: 2,
  triangle: 3,
  ellipse: 2,
  ray: 2,
  segment: 2,
  straightLine: 2,
  parallelChannel: 3,
  priceChannel: 3,
  fibonacci: 2,
  rect: 2,
  text: 1,
} as const;
export type StockChartDrawingTool = keyof typeof stockChartDrawingPointCounts;
/** 画线的上限：每只标的最多的图形数，文字图形最长的字数（按 Unicode 字符计）。图表、存储与校验共用这一份。 */
export const stockChartDrawingLimits = { perSymbol: 200, textLength: 200 } as const;
export type StockChartDrawingMagnet = "off" | "weak" | "strong";
export type StockChartDrawingChange = "create" | "move" | "remove";

export interface StockChartDrawingPoint {
  /** 落在 K 线上时存那根 K 线的收盘时间。 */
  timeMillis: number;
  price: number;
}
export interface StockChartDrawing {
  id: string;
  tool: StockChartDrawingTool;
  points: StockChartDrawingPoint[];
  locked: boolean;
  text?: string;
  style?: { color?: string };
}

export interface StockChartDrawingProps {
  drawings?: readonly StockChartDrawing[] | undefined;
  onDrawingsChange?(next: StockChartDrawing[], reason: StockChartDrawingChange): void;
  drawingTool?: StockChartDrawingTool | null | undefined;
  onDrawingToolChange?(tool: StockChartDrawingTool | null): void;
  selectedDrawingId?: string | null | undefined;
  onSelectedDrawingChange?(id: string | null): void;
  drawingsEditable?: boolean | undefined;
  drawingsHidden?: boolean | undefined;
  drawingMagnet?: StockChartDrawingMagnet | undefined;
}

/** 可选 prop 都接受 undefined（按缺省处理），插件在 `exactOptionalPropertyTypes` 下也能直接传计算出的值。 */
export interface StockChartProps extends StockChartDrawingProps {
  series: StockChartSeries;
  /** 读屏用的图表说明。 */
  description: string;
  previousClose?: Decimal | null | undefined;
  /** 价格的小数位数：头部、十字线、价格轴与最新价标签，缺省 2；ETF 等最小报价单位 0.001 元的品种传 3。 */
  pricePrecision?: number | undefined;
  /** 流通股本，算换手率用。 */
  floatShares?: Decimal | null | undefined;
  /** 均价（成交额 ÷ 成交量）对这个品种有没有意义，缺省 `true`；指数传 `false`。目前用于区间统计的均价一项。 */
  averagePrice?: boolean | undefined;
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
  /** 主图画法，只对 `lightweightCharts` 生效，缺省 `candles`。 */
  chartStyle?: StockChartStyle | undefined;
  /** 主图价格轴模式，只对 `lightweightCharts` 生效，缺省 `normal`；图下方的 % / log 开关经 `onPriceScaleModeChange` 回报，由调用方保存。 */
  priceScaleMode?: StockChartPriceScaleMode | undefined;
  onPriceScaleModeChange?(mode: StockChartPriceScaleMode): void;
  /** 区间统计：在详情图主图上按住左键拖选一段，松开弹出统计框；K 线的左键拖动随之不再平移，改用触控板左右滑、Shift+滚轮与方向键平移。只对 `echarts` 生效（分时总是 `echarts`），六宫格（`gridNavigation`）与 `compact` 图不生效。 */
  rangeStats?: boolean | undefined;
  /** 叠加对比的品种，最多 6 个。有可见品种时 K 线纵轴改成涨跌幅。只对 `echarts` 生效（分时总是 `echarts`）。 */
  overlays?: readonly StockChartOverlay[] | undefined;
  /** K 线叠加的画法：细折线（默认）或单色 K 线（涨空心、跌实心）；分时只有折线。 */
  overlayStyle?: StockChartOverlayStyle | undefined;
}

/** K 线叠加的画法：`line` 细折线，`candle` 单色 K 线（涨空心、跌实心）。 */
export type StockChartOverlayStyle = "line" | "candle";

/**
 * 叠加对比的一个品种，图表把它换算成涨跌幅画在主图上。K 线以可视区第一根的开盘价为 0，各品种各取自己那一根；
 * 单日分时以 `previousClose` 为 0；多日分时以主图第一个展示日之前它自己的最后一点为 0，所以要多带一个交易日。
 * 颜色按数组顺序取叠加色板的第 1–6 色，`hidden` 的也占位。
 */
export interface StockChartOverlay {
  /** 稳定的标识，通常是代码。 */
  key: string;
  name: string;
  /** 与主图同一种：K 线的周期、复权与主图一致。按时间与主图逐点对齐，主图有、它没有的点断开不画。 */
  series: StockChartSeries;
  previousClose?: Decimal | null | undefined;
  hidden?: boolean | undefined;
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
