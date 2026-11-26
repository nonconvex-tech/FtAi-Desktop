import type {
  StockChartIndicator,
  StockChartIntradayPane,
  StockChartPane,
  StockChartOptions,
} from "@ftai/plugin-sdk/app";

// 主图叠加同一时间只保留一种；选项、顺序与详情标签页一致。
export const CANDLE_OVERLAY_OPTIONS = [
  "MA",
  "EMA",
  "BBI",
  "SAR",
  "ENE",
  "BOLL",
] as const;
export type WatchlistDetailCandleOverlay =
  (typeof CANDLE_OVERLAY_OPTIONS)[number];

const COMPACT_STOCK_MA_INDICATORS = ["MA5", "MA10", "MA20"] as const;
const COMPACT_STOCK_EMA_INDICATORS = ["EMA5", "EMA10", "EMA20"] as const;

/** 主分栏与六宫格共用的图表指标选择：三组都是单选，null 表示不画。与详情标签页的按标的状态互相独立。 */
export type WatchlistChartSelection = {
  overlay: WatchlistDetailCandleOverlay | null;
  candlePane: StockChartPane | null;
  intradayPane: StockChartIntradayPane | null;
};
export type WatchlistChartSelectionGroup = keyof WatchlistChartSelection;

/** K 线默认不选主图指标、副图保留原始 VOL；分时默认不画副图。 */
export function createDefaultChartSelection(): WatchlistChartSelection {
  return { overlay: null, candlePane: "VOL", intradayPane: null };
}

/** 图表选项由调用方传入，纯选择逻辑不加载界面运行时。 */
export function createChartSelection(stockChartOptions: StockChartOptions) {
  const CANDLE_OVERLAY_INDICATORS: Record<
    WatchlistDetailCandleOverlay,
    readonly StockChartIndicator[]
  > = {
    MA: stockChartOptions.maIndicators,
    EMA: stockChartOptions.emaIndicators,
    BBI: ["BBI"],
    SAR: ["SAR"],
    ENE: ["ENE"],
    BOLL: ["BOLL"],
  };

  /** 转成 StockChart 的 K 线指标列表：主图叠加展开成各条线，再接副图。 */
  function selectionKlineIndicators(
    selection: WatchlistChartSelection,
    compact = false,
  ): StockChartIndicator[] {
    const overlayIndicators =
      selection.overlay === "MA"
        ? compact
          ? COMPACT_STOCK_MA_INDICATORS
          : stockChartOptions.maIndicators
        : selection.overlay === "EMA"
          ? compact
            ? COMPACT_STOCK_EMA_INDICATORS
            : stockChartOptions.emaIndicators
          : selection.overlay
            ? CANDLE_OVERLAY_INDICATORS[selection.overlay]
            : [];

    return [
      ...overlayIndicators,
      ...(selection.candlePane ? [selection.candlePane] : []),
    ];
  }

  return { selectionKlineIndicators, CANDLE_OVERLAY_INDICATORS };
}

/** 单选，再点已选项取消。 */
export function toggleChartSelection(
  selection: WatchlistChartSelection,
  group: WatchlistChartSelectionGroup,
  value: string,
): WatchlistChartSelection {
  return { ...selection, [group]: selection[group] === value ? null : value };
}
