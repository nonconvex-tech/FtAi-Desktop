import type {
  StockIndicator,
  StockIndicatorLine,
} from "@/lib/stock-chart-data";

/**
 * 两个图表基座（ECharts、KLineChart）共用的行情配色：颜色只在 index.css 的 `--market-*` token 里定义一次，
 * 各基座按这里的规则取色后再转成自己的样式配置，切换基座时涨跌、均线与指标线的颜色含义不变。
 */

// MACD 柱的不透明度，对齐 KLineChart 的指标柱（0.7）。成交量、成交额柱不透明，与 K 线同色。
export const MARKET_BAR_OPACITY = 0.7;
// 十字线虚线段长，同 KLineChart 的 dashedValue [4, 2]。
export const CROSSHAIR_DASH = [4, 2];
// MACD 金叉、死叉三角的边长与离 DIF 线的距离（px），两个基座一致。
export const MACD_CROSS_SIZE = 7;
export const MACD_CROSS_OFFSET = 7;

// 指标线按 KLineChart 的规则取调色板（--market-line-1…7）：同一指标内第几条线取第几色，
// 与当前开着几条线无关，开关别的指标时颜色不跳。均线按周期排位（5/10/20/30/60/120/250 依次取第 1–7 色）；
// 只有一条线的指标取第 1 色。成交量均线同样按周期取色。
const MOVING_AVERAGE_LINE_SLOTS: Partial<Record<StockIndicator, number>> = {
  MA5: 1,
  MA10: 2,
  MA20: 3,
  MA30: 4,
  MA60: 5,
  MA120: 6,
  MA250: 7,
  EMA5: 1,
  EMA10: 2,
  EMA20: 3,
  EMA60: 5,
  EMA250: 7,
};
const INDICATOR_LINE_SLOTS: Partial<Record<StockIndicatorLine["line"], number>> =
  {
    middle: 2,
    lower: 3,
    dea: 2,
    rsi12: 2,
    rsi24: 3,
    d: 2,
    j: 3,
    wr10: 2,
    di2: 2,
    adx: 3,
    adxr: 4,
    ama: 2,
  };

export function lineColorVariable(
  indicator: StockIndicatorLine["indicator"],
  line: StockIndicatorLine["line"] = "value",
): string {
  const slot =
    MOVING_AVERAGE_LINE_SLOTS[indicator] ?? INDICATOR_LINE_SLOTS[line] ?? 1;
  return `--market-line-${slot}`;
}

/**
 * 读 CSS 变量的当前值并转成 canvas 认得的 rgba：token 里有 oklch、color-mix 等写法，
 * 图表库自己解析不了，借 1px canvas 让浏览器换算。深浅模式切换后重新调用即取到新值。
 */
// 换算用的 1px canvas 全模块共用一张：每次新建会在逐帧调用时耗尽 GPU 的画布表面，整页白屏。
let probe: CanvasRenderingContext2D | null | undefined;

export function cssColor(variable: string, opacity = 1): string {
  const source = getComputedStyle(document.documentElement)
    .getPropertyValue(variable)
    .trim();
  if (probe === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = 1;
    canvas.height = 1;
    probe = canvas.getContext("2d", { willReadFrequently: true });
  }
  const context = probe;
  if (!context) return source;
  context.clearRect(0, 0, 1, 1);
  context.fillStyle = source;
  context.fillRect(0, 0, 1, 1);
  const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
  return `rgba(${red}, ${green}, ${blue}, ${(alpha / 255) * opacity})`;
}
