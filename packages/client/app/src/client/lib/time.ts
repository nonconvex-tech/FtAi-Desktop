import type { Session } from "@/types";
import type { AppLocale } from "@/i18n";

/** 一个分组：标签 + 该组会话 */
export interface SessionGroup {
  labelKey: "time.pinned" | "time.today" | "time.yesterday" | "time.earlier"
  sessions: Session[]
}

/** 取一个时间戳的「本地日」0 点毫秒数，用于按天分组 */
function startOfDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 昨天的「本地日」0 点：取今天 0 点前一毫秒所在的日子，夏令时切换日也不会差一小时。 */
function startOfYesterday(todayStart: number): number {
  return startOfDay(todayStart - 1);
}

/**
 * 把会话按 Codex 风格的时间分组：置顶 / 今天 / 昨天 / 更早。
 * 已假定传入的会话已按 pinned 优先、updatedAt 倒序排好（由 store 的 getter 保证）。
 */
export function groupSessionsByTime(sessions: Session[]): SessionGroup[] {
  if (sessions.length === 0) return [];

  const pinned = sessions.filter((s) => s.pinned);
  const rest = sessions.filter((s) => !s.pinned);

  const groups: SessionGroup[] = [];
  if (pinned.length) groups.push({ labelKey: "time.pinned", sessions: pinned });

  const todayStart = startOfDay(Date.now());
  const buckets: Record<"time.today" | "time.yesterday" | "time.earlier", Session[]> = {
    "time.today": [],
    "time.yesterday": [],
    "time.earlier": [],
  };
  for (const s of rest) {
    const day = startOfDay(s.updatedAt);
    if (day === todayStart) buckets["time.today"].push(s);
    else if (day === startOfYesterday(todayStart)) buckets["time.yesterday"].push(s);
    else buckets["time.earlier"].push(s);
  }
  for (const labelKey of ["time.today", "time.yesterday", "time.earlier"] as const) {
    if (buckets[labelKey].length) groups.push({ labelKey, sessions: buckets[labelKey] });
  }
  return groups;
}

/** 超过这个天数就不再用相对时间，直接给日期。 */
const COMMIT_ABSOLUTE_DAYS = 7;

/**
 * 提交时间的展示：一周内用相对时间，更早的给具体日期。
 *
 * 「3 周前」「5 月前」这种粒度对定位提交没有帮助，翻历史时想知道的是哪一天。
 * 当年的省掉年份（`07-27`），跨年的补上（`2025-07-27`）。
 *
 * @param authoredAt 提交时间，**秒**（git `%at`）
 * @param relative 一周内的相对时间文案，由调用方按 i18n 生成
 */
export function formatCommitDate(
  authoredAt: number,
  locale: AppLocale,
  relative: string,
): string {
  const elapsedDays = (Date.now() / 1_000 - authoredAt) / (24 * 60 * 60);
  if (elapsedDays < COMMIT_ABSOLUTE_DAYS) return relative;

  const date = new Date(authoredAt * 1_000);
  return new Intl.DateTimeFormat(locale, {
    year: date.getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}

/** 日期时间的本地化展示，供设置页和 Automation 历史共用。 */
export function formatDateTime(timestamp: number, locale: AppLocale): string {
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  }).format(timestamp);
}

/** 定时任务的运行时间：短月份、日期与时刻，不是今年的带年份。 */
export function formatShortDateTime(timestamp: number, locale: string): string {
  return new Intl.DateTimeFormat(locale, {
    year: new Date(timestamp).getFullYear() === new Date().getFullYear() ? undefined : "numeric",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(timestamp);
}

/** 上方要写发送时间的消息：每条都写，只有回答提问的回复、同一轮里接着说的不重复写。 */
export function stampedMessageIds(messages: readonly { id: string; role: string; turnId?: string }[]): Set<string> {
  const ids = new Set<string>();
  let previous: (typeof messages)[number] | undefined;
  for (const message of messages) {
    if (message.role === "system") continue;
    const follows = message.role === "assistant" && previous && (previous.role === "user" || (!!message.turnId && message.turnId === previous.turnId));
    if (!follows) ids.add(message.id);
    previous = message;
  }
  return ids;
}

/**
 * 消息发送时间的分级展示（最近时间范围内只显示更简短的格式）：
 * - 今天：HH:mm
 * - 昨天：昨天 HH:mm
 * - 今年：按界面语言的短日期加 HH:mm（不含年份）
 * - 更早：按界面语言的短日期加 HH:mm（含年份）
 */
export function formatMessageTime(ts: number, locale: AppLocale, yesterdayLabel: string): string {
  const d = new Date(ts);
  const now = new Date();
  const dayStart = startOfDay(ts);
  const todayStart = startOfDay(now.getTime());
  const time = new Intl.DateTimeFormat(locale, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);

  if (dayStart === todayStart) return time;
  if (dayStart === startOfYesterday(todayStart)) return `${yesterdayLabel} ${time}`;

  return new Intl.DateTimeFormat(locale, {
    year: d.getFullYear() === now.getFullYear() ? undefined : "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(d);
}
