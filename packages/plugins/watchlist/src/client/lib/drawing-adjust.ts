import type { StockChartDrawing, StockChartDrawingPoint } from "@ftai/plugin-sdk/app";
import type { StockCandleAdjust, StockCandlestick } from "@ftai/market-data";

/**
 * 存盘的画线：在 SDK 图形上多存画（或最后改）时的复权口径，每个点多存它对所在 K 线收盘价的比例。
 * 没存口径的是开放复权前的旧画线，那时一律前复权。
 */
export type StoredDrawingPoint = StockChartDrawingPoint & { ratio?: number };
export type StoredDrawing = Omit<StockChartDrawing, "points"> & {
  adjust?: StockCandleAdjust;
  points: StoredDrawingPoint[];
};

/** 当前周期、当前口径下各根 K 线的收盘价，按收盘时间查：画线的点存的就是所在 K 线的收盘时间。 */
export function drawingCloses(candles: readonly StockCandlestick[]): Map<number, number> {
  return new Map(candles.map((candle) => [candle.closeTimeMillis, candle.close.toNumber()]));
}

const storedAdjust = (item: StoredDrawing) => item.adjust ?? "Forward";

/**
 * 换算成图表上的价格。和画时同一口径直接用存的价格：各周期都准，跨周期看也不走样。
 * 换了口径按比例乘当前那根 K 线的收盘价；有点缺比例、那根没加载（含粗周期上看细周期画的点）或收盘价 ≤ 0 时整条不显示。
 */
export function drawingForChart(
  item: StoredDrawing,
  adjust: StockCandleAdjust,
  closes: ReadonlyMap<number, number>,
): StockChartDrawing | null {
  const { adjust: _adjust, points, ...rest } = item;
  if (storedAdjust(item) === adjust)
    return { ...rest, points: points.map(({ ratio: _ratio, ...point }) => point) };
  const converted: StockChartDrawingPoint[] = [];
  for (const { ratio, ...point } of points) {
    const close = closes.get(point.timeMillis);
    if (ratio === undefined || close === undefined || !(close > 0)) return null;
    converted.push({ ...point, price: ratio * close });
  }
  return { ...rest, points: converted };
}

/**
 * 这条画线显示前要不要先把各点所在的 K 线加载出来（详情页据此往前翻页）。带时间的图形都要；
 * 水平线在画时的口径下直接用存的价格、不看 K 线，只有换了口径要按那根换算、或旧画线还缺比例要补时才要。
 */
export function drawingNeedsCandles(item: StoredDrawing, adjust: StockCandleAdjust): boolean {
  return (
    item.tool !== "horizontalLine" ||
    storedAdjust(item) !== adjust ||
    item.adjust === undefined ||
    item.points.some((point) => point.ratio === undefined)
  );
}

/** 存盘前记下口径，给能找到所在 K 线（收盘价 > 0）、还没有比例的点补上比例；已有的比例不动。 */
export function anchorDrawing(
  item: StoredDrawing,
  adjust: StockCandleAdjust,
  closes: ReadonlyMap<number, number>,
): StoredDrawing {
  return {
    ...item,
    adjust,
    points: item.points.map((point) => {
      if (point.ratio !== undefined) return point;
      const close = closes.get(point.timeMillis);
      return close !== undefined && close > 0 ? { ...point, ratio: point.price / close } : point;
    }),
  };
}

/** 同口径下有点缺比例、而它那根 K 线已加载：旧画线第一次在前复权下显示时就是这样，补上比例后别的口径才能显示。 */
export function needsAnchor(
  item: StoredDrawing,
  adjust: StockCandleAdjust,
  closes: ReadonlyMap<number, number>,
): boolean {
  return (
    storedAdjust(item) === adjust &&
    (item.adjust === undefined ||
      item.points.some((point) => point.ratio === undefined && (closes.get(point.timeMillis) ?? 0) > 0))
  );
}
