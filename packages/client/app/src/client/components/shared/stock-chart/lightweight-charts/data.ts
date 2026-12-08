/**
 * Lightweight Charts 基座的纯数据换算，不依赖图表库，单测直接覆盖。
 */

/** A 股固定在 UTC+8、没有夏令时。 */
const MARKET_UTC_OFFSET_SECONDS = 8 * 3600;

/**
 * Lightweight Charts 只认 UTC 秒、不支持时区，坐标轴与十字线都按 UTC 读时间。
 * 把时间戳平移到上海时区再交给它，读出来的就是交易所的钟点，日界与月界也落在上海的零点。
 * 反过来换算（十字线、标记落点）一律经 fromChartTime，不在别处手写偏移。
 */
export function toChartTime(timeMillis: number): number {
  return Math.floor(timeMillis / 1000) + MARKET_UTC_OFFSET_SECONDS;
}
export function fromChartTime(time: number): number {
  return (time - MARKET_UTC_OFFSET_SECONDS) * 1000;
}

export interface ChartBar {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

function sameBar(left: ChartBar | undefined, right: ChartBar | undefined) {
  return (
    !!left &&
    !!right &&
    left.time === right.time &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume
  );
}

/**
 * 新旧两份 K 线能否只用 `update()` 推送末尾：旧序列除最后一根外原样保留，新序列只改写旧的最后一根、
 * 或在后面追加。返回要推送的起始下标（等于旧长度表示没有变化），不能增量时返回 null。
 */
export function tailUpdateStart(
  previous: readonly ChartBar[],
  next: readonly ChartBar[],
): number | null {
  if (previous.length === 0 || next.length < previous.length) return null;
  const last = previous.length - 1;
  for (let index = 0; index < last; index += 1)
    if (!sameBar(previous[index], next[index])) return null;
  if (next[last]?.time !== previous[last]!.time) return null;
  return sameBar(previous[last], next[last]) ? previous.length : last;
}

/**
 * 整体重载后视窗该平移多少根：Lightweight Charts 的视窗按下标记，往前补页或丢掉部分 K 线后
 * 同一下标指向了别的 K 线，屏幕会跳。以重载前视窗左缘那根（取不到时往右找第一根仍在的）为锚，
 * 返回它在新序列里的下标减旧下标；一根都没留下时返回 null，由调用方回到初始视窗。
 */
export function anchorShift(
  previousTimes: readonly number[],
  nextTimes: readonly number[],
  visibleFrom: number,
): number | null {
  const positions = new Map(nextTimes.map((time, index) => [time, index]));
  for (
    let index = Math.max(0, Math.ceil(visibleFrom));
    index < previousTimes.length;
    index += 1
  ) {
    const next = positions.get(previousTimes[index]!);
    if (next !== undefined) return next - index;
  }
  return null;
}

/** 视窗（逻辑下标）换算成占整条轴的百分比，与其他基座保存的缩放区间同一格式。 */
export function logicalRangeToZoom(
  range: { from: number; to: number },
  length: number,
): { start: number; end: number } | null {
  if (length < 2) return null;
  const axisEnd = length - 1;
  const start = Math.min(Math.max(range.from, 0), axisEnd);
  const end = Math.min(Math.max(range.to, start), axisEnd);
  return { start: (start / axisEnd) * 100, end: (end / axisEnd) * 100 };
}
export function zoomToLogicalRange(
  zoom: { start: number; end: number },
  length: number,
): { from: number; to: number } {
  const axisEnd = Math.max(length - 1, 1);
  return {
    from: (zoom.start / 100) * axisEnd,
    to: (zoom.end / 100) * axisEnd,
  };
}
