import type {
  StockChartDrawingProps,
  StockChartOverlay,
  StockChartOverlayStyle,
  StockChartPriceScaleMode,
  StockChartStyle,
} from "@ftai/plugin-sdk/app";
import type {
  StockCandlestick,
  StockInterval,
  StockIntradayPoint,
  StockSeries,
} from "@ftai/market-data";
import type Decimal from "decimal.js";
import type {
  StockCandleRange,
  StockCandleZoomRange,
  StockChartMark,
  StockIndicator,
  StockIndicatorResult,
  IntradayPane,
  StockPane,
} from "@/lib/stock-chart-data";
export interface StockChartInput extends StockChartDrawingProps {
  series: StockSeries;
  previousClose?: Decimal | null;
  floatShares?: Decimal | null;
  /** 均价对这个品种有没有意义：指数传 false，区间统计不显示均价。缺省 true。 */
  averagePrice?: boolean;
  description: string;
  compact?: boolean;
  /** 自选列表两日图复用分时点模型，并按首日收盘基准标注次日涨跌。 */
  twoDay?: boolean;
  /** 详情多日分时使用 1–10 个等宽交易日槽位；单日继续使用时间轴。 */
  intradayDays?: number;
  /** 详情页矩阵使用可伸缩高度；列表/卡片继续沿用固定高度。 */
  fill?: boolean;
  /** 历史充足时跳过前置预热 K 线，否则绘制全部数据。 */
  candleWarmup?: number;
  indicators?: readonly StockIndicator[];
  /** 自选页传入的服务端指标；显式传 null 时不应用本地计算。 */
  indicatorData?: StockIndicatorResult | null;
  /** 自选详情启用 DOM 头部；compact/StockCard 保持原有图表行为。 */
  detail?: boolean;
  /** 仅双击打开的独立详情页启用完整 K 线头部，主分栏与六宫格保持简版。 */
  expandedCandleHeader?: boolean;
  detailName?: string;
  detailPeriod?: string;
  /** 头部注明的复权口径；不传时不写（分时是实际成交价，没有复权一说）。 */
  detailAdjust?: "None" | "Forward" | "Backward";
  /** 六宫格未聚焦的图关闭十字光标与坐标跟随；关闭时 DOM 头部固定展示最新一点。 */
  interactive?: boolean;
  /** 六宫格把滚轮交给焦点导航；单图时间范围菜单仍独立可用。 */
  gridNavigation?: boolean;
  /** 仅指定自选入口启用当日累计均价，不影响共用组件的会话与两日图。 */
  showIntradayVwap?: boolean;
  /** 量比基准：近若干交易日的 5 分钟 K 点，不参与主图绘制。 */
  intradayVolumeBasePoints?: readonly StockIntradayPoint[];
  /** 分时指标使用的分钟 K，包含展示日前置预热数据。 */
  intradayIndicatorCandles?: readonly StockCandlestick[];
  /** 量比基准 / 分时指标 K 线仍在加载：选中的副图先占位转圈，而不是因算不出值被略过、数据到了再插入。 */
  intradayVolumeBaseLoading?: boolean;
  intradayIndicatorCandlesLoading?: boolean;
  /** 详情分时副图显示的指标，可多个；图中固定按 INTRADAY_PANES 的顺序从上到下排列。 */
  intradayPanes?: readonly IntradayPane[];
  /** 详情 K 线把 VOL 作为可选副图，不再固定占一个量柱网格；仅在 detail + fill 时生效。 */
  volumePane?: boolean;
  /** 当前 K 线周期；分钟级（1 分–2 小时）的头部与十字线 X 轴显示到时分，未传时只显示日期。 */
  candleInterval?: StockInterval;
  candleRange?: StockCandleRange;
  candleZoomRange?: StockCandleZoomRange | null;
  /** 可缩放详情图没缩放过时，初始窗口显示最近这么多根，取代 candleRange 定的窗口。 */
  candleInitialCount?: number;
  /** K 线顶部的外部事件标记（如除权除息），按当前周期落到包含该时间的那根上；分钟周期不画。 */
  candleMarks?: readonly StockChartMark[];
  /** 只对 Lightweight Charts 基座生效：主图画法与价格轴模式。 */
  chartStyle?: StockChartStyle;
  priceScaleMode?: StockChartPriceScaleMode;
  /** 价格小数位数，缺省 2；ETF 传 3。 */
  pricePrecision?: number;
  /** 详情图左键拖选一段、松开弹区间统计；K 线的左键拖动随之不再平移。只对 ECharts 基座生效。 */
  rangeStats?: boolean;
  /** 叠加对比的品种；有可见品种时 K 线纵轴读涨跌幅。只对 ECharts 基座生效。 */
  overlays?: readonly StockChartOverlay[];
  overlayStyle?: StockChartOverlayStyle;
}
const defaults = {
  previousClose: null,
  pricePrecision: 2,
  floatShares: null,
  averagePrice: true,
  compact: false,
  twoDay: false,
  intradayDays: 1,
  fill: false,
  candleWarmup: 0,
  indicators: [],
  indicatorData: undefined,
  detail: false,
  expandedCandleHeader: false,
  detailName: "",
  detailPeriod: "",
  interactive: true,
  gridNavigation: false,
  showIntradayVwap: false,
  intradayVolumeBasePoints: [],
  intradayIndicatorCandles: [],
  intradayVolumeBaseLoading: false,
  intradayIndicatorCandlesLoading: false,
  intradayPanes: [],
  volumePane: false,
  candleRange: "recent60" as StockCandleRange,
  candleZoomRange: null as StockCandleZoomRange | null,
  candleMarks: [] as readonly StockChartMark[],
  chartStyle: "candles" as StockChartStyle,
  priceScaleMode: "normal" as StockChartPriceScaleMode,
  rangeStats: false,
  overlays: [] as readonly StockChartOverlay[],
  overlayStyle: "line" as StockChartOverlayStyle,
};
export type ResolvedStockChartInput = Required<
  Omit<
    StockChartInput,
    "indicatorData" | "candleInterval" | "candleInitialCount" | "detailAdjust" | keyof StockChartDrawingProps
  >
> &
  Pick<
    StockChartInput,
    "indicatorData" | "candleInterval" | "candleInitialCount" | "detailAdjust"
  > & StockChartDrawingProps;
/**
 * K 线主图价格轴上下各留绘图区高度的这一比例，三个基座一致：切换基座时同一段行情落在差不多的高度上。
 * 换算成「按数据区间外扩」时是 margin / (1 - 2 * margin)（ECharts 的 min/max、KLineChart 的 gap 用这种口径）。
 */
export const PRICE_AXIS_MARGIN = 0.1;
export const PRICE_AXIS_RANGE_PAD = PRICE_AXIS_MARGIN / (1 - 2 * PRICE_AXIS_MARGIN);
/** 每根 K 线所占宽度（含间隙）的上限，三个基座一致：放大到这个宽度为止，不按屏上剩几根限制。 */
export const MAX_BAR_SPACE_PX = 30;
/** 最新一根离绘图区右缘的留白，三个基座一致。 */
export const RIGHT_OFFSET_PX = 8;
/** 绘图区左缘离图表外壳左边的距离。 */
export const PLOT_LEFT_PX = 8;
/** 视窗变化回报给调用方的去抖时长：拖动、缩放连续触发时只在停下后存一次。 */
export const ZOOM_REPORT_DELAY_MS = 150;
/** 键盘上下键每次缩放的倍数。 */
export const KEYBOARD_ZOOM_STEP = 1.25;
/** 按下到松开移动超过这么多像素算拖动；拖动或落笔后这么久内的双击不算数。 */
export const DRAG_THRESHOLD_PX = 4;
export const DRAG_DBLCLICK_GUARD_MS = 500;

export const stockChartInputKeys = [
  "series",
  "description",
  "candleInterval",
  "candleInitialCount",
  "detailAdjust",
  "drawings",
  "drawingTool",
  "selectedDrawingId",
  "drawingsEditable",
  "drawingsHidden",
  "drawingMagnet",
  ...Object.keys(defaults),
] as (keyof StockChartInput)[];
export function resolveStockChartInput(
  input: StockChartInput,
): ResolvedStockChartInput {
  // 显式 undefined 与省略等价；保留 indicatorData 的 null/undefined 两种语义。
  return {
    ...defaults,
    series: input.series,
    description: input.description,
    ...Object.fromEntries(
      Object.entries(input).filter(([, value]) => value !== undefined),
    ),
  } as ResolvedStockChartInput;
}
export type IndicatorInfoKey =
  | "MA"
  | "EMA"
  | "BBI"
  | "SAR"
  | "ENE"
  | "BOLL"
  | StockPane
  | IntradayPane;
export interface StockChartText {
  locale: string;
  t(key: string, params?: Record<string, unknown>, plural?: number): string;
}
export interface StockChartGeometry {
  container?: HTMLDivElement;
  headerHeight: number;
  paneHeaderHeights: ReadonlyMap<string, number>;
}
