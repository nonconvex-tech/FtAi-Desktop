import dayjs from "dayjs";
import relativeTime from "dayjs/plugin/relativeTime";
import "dayjs/locale/zh-cn";

dayjs.extend(relativeTime);

/** 将 Unix 毫秒时间戳按应用当前语言格式化为自然相对时间（如「1 小时前」「an hour ago」）。 */
export function formatRelativeTime(
  timestampMs: number,
  locale: string,
  nowMs?: number,
): string {
  const dayjsLocale = locale.toLowerCase().startsWith("zh") ? "zh-cn" : "en";
  const target = dayjs(timestampMs).locale(dayjsLocale);
  return nowMs === undefined ? target.fromNow() : target.from(dayjs(nowMs).locale(dayjsLocale));
}
