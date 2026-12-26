/**
 * 使用记录的时间范围。自然日一律按北京时间划分，与服务端账本切日一致，那里没有夏令时；
 * 用本机时区的话，境外用户选的「今天」会和账本差出一截。
 */
export const DATE_RANGE_TIME_ZONE = "Asia/Shanghai";
/** 一次最多查多少天，与服务端的上限相同。 */
export const DATE_RANGE_MAX_DAYS = 366;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const OFFSET_MS = 8 * HOUR_MS;

export type DateRangePreset = "today" | "last7Days" | "thisWeek" | "last30Days" | "thisMonth";
/** 自定义范围，两端都含。写法同日期输入框：`2026-12-26` 或 `2026-12-26T08:30:00`，都是北京时间。 */
export interface CustomDateRange {
  start: string;
  end: string;
}
export type DateRange = DateRangePreset | CustomDateRange;
/** 起点含、终点不含，毫秒时间戳。 */
export interface ResolvedDateRange {
  start: number;
  end: number;
}

/** 北京时间当天零点。 */
const startOfDay = (time: number) => Math.floor((time + OFFSET_MS) / DAY_MS) * DAY_MS - OFFSET_MS;

const PRESET_START: Record<DateRangePreset, (today: number) => number> = {
  today: (today) => today,
  last7Days: (today) => today - 6 * DAY_MS,
  // 一周从周一开始
  thisWeek: (today) => today - ((new Date(today + OFFSET_MS).getUTCDay() + 6) % 7) * DAY_MS,
  last30Days: (today) => today - 29 * DAY_MS,
  thisMonth: (today) => today - (new Date(today + OFFSET_MS).getUTCDate() - 1) * DAY_MS,
};

function resolveCustom({ start, end }: CustomDateRange): ResolvedDateRange {
  const parse = (value: string) => Date.parse(`${value.includes("T") ? value : `${value}T00:00`}+08:00`);
  // 终点那一天、那一秒也算在内
  return { start: parse(start), end: parse(end) + (end.includes("T") ? 1000 : DAY_MS) };
}

/** 换算成查询用的时刻。终点不晚于此刻：翻页期间新产生的记录才不会把后面的内容往后挤。 */
export function resolveDateRange(range: DateRange, now: number): ResolvedDateRange {
  if (typeof range === "string") return { start: PRESET_START[range](startOfDay(now)), end: now };
  const { start, end } = resolveCustom(range);
  return { start, end: start < now ? Math.min(end, now) : end };
}

export type DateRangeProblem = "incomplete" | "reversed" | "tooLong";
/** 自定义范围不能用的原因，可用时为 null。 */
export function checkDateRange(range: CustomDateRange): DateRangeProblem | null {
  const { start, end } = resolveCustom(range);
  if (Number.isNaN(start) || Number.isNaN(end)) return "incomplete";
  if (start >= end) return "reversed";
  return end - start > DATE_RANGE_MAX_DAYS * DAY_MS ? "tooLong" : null;
}

/** 换成日期输入框的写法，用来从现有范围接着改。 */
export function toCustomDateRange(range: DateRange, precision: "day" | "second", now: number): CustomDateRange {
  if (typeof range !== "string") return range;
  const { start, end } = resolveDateRange(range, now);
  const format = (time: number) => new Date(time + OFFSET_MS).toISOString().slice(0, precision === "day" ? 10 : 19);
  return { start: format(start), end: format(end) };
}

/** 自定义范围的一端对应的时刻，显示用。 */
export const dateRangeInstant = (value: string) => new Date(resolveCustom({ start: value, end: value }).start);
