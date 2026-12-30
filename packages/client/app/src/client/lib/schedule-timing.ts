/**
 * 已安排的编辑器表单与宿主规则（Rust 宿主的 schedule 插件）之间的转换，以及列表与卡片上的频率文案。
 *
 * 重复方式与宿主规则一一对应：间隔 → every，每小时 → 按分钟的 cron，每天 → daily，工作日与每周 → weekly，
 * 仅一次 → at，cron 原样。按日期的规则都带保存时的时区（新建时取系统时区），之后系统时区变了也不跟着变。
 * 模型经工具建的任务可能用表单没有的写法（如 90 秒的间隔、任意 cron），表单按最接近的方式显示，
 * 编辑器只在用户改了频率时才把规则发给宿主，没改时原规则不动。
 */
import { formatShortDateTime } from "@/lib/time";
import type { ScheduleRecord, ScheduleTimingChange } from "@/types/host/schedule";

export type ScheduleRepeat = "interval" | "hourly" | "daily" | "weekdays" | "weekly" | "once" | "cron";

export const SCHEDULE_REPEATS: readonly ScheduleRepeat[] = ["interval", "hourly", "daily", "weekdays", "weekly", "once", "cron"];

/** ISO 星期（周一 1 到周日 7）在文案键里的写法。 */
export const SCHEDULE_WEEKDAY_KEYS = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const;

/** 间隔的分钟数上限，与旧版一致。 */
export const MAX_INTERVAL_MINUTES = 999;

/** 任务名去掉首尾空白后的长度上限（按 UTF-16 码元计），与宿主 `rules.rs` 的 `MAX_TITLE_LENGTH` 相同：宿主同样拒绝，
 * 这里先在表单里拦下给出文案。两边任一改动都要同步。 */
export const MAX_SCHEDULE_TITLE_LENGTH = 120;

const WORKDAYS = [1, 2, 3, 4, 5] as const;
/** 按钟点触发的重复方式与钟点写法（HH:mm，24 小时制）。 */
const CLOCK_REPEATS: readonly ScheduleRepeat[] = ["daily", "weekly", "weekdays", "once"];
const CLOCK_TIME = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const HOURLY_CRON = /^(\d{1,2}) \* \* \* \*$/;

/**
 * 编辑器里的频率。各字段属于不同的重复方式，切换重复方式时保留其余字段的值，切回来还在。
 * 时间都是任务时区里的钟点。
 */
export interface ScheduleForm {
  repeat: ScheduleRepeat;
  /** 间隔：每几分钟。 */
  intervalMinutes: number;
  /** 每小时：第几分钟（0–59）。 */
  minute: number;
  /** 每天、工作日、每周与仅一次：HH:mm。 */
  time: string;
  /** 每周：ISO 星期，升序。 */
  weekdays: number[];
  /** 仅一次：YYYY-MM-DD。 */
  date: string;
  /** cron：五段表达式（分 时 日 月 星期）。 */
  cron: string;
}

/** 某个时刻在时区里的日历字段。 */
function zonedParts(epoch: number, timeZone: string): { date: string; time: string; weekday: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
    weekday: "short", hourCycle: "h23",
  }).formatToParts(epoch).map((part) => [part.type, part.value]));
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
    weekday: ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"].indexOf(parts.weekday ?? "") + 1,
  };
}

/** 系统当前的时区；新建任务用它。 */
export function systemTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

/** 新建任务的表单：每天 09:00；仅一次默认明天 09:00，每周默认今天是星期几。 */
export function defaultScheduleForm(now: number, timeZone: string): ScheduleForm {
  const today = zonedParts(now, timeZone);
  return {
    repeat: "daily",
    intervalMinutes: 30,
    minute: 0,
    time: "09:00",
    weekdays: [today.weekday],
    date: zonedParts(now + 86_400_000, timeZone).date,
    cron: "0 9 * * 1-5",
  };
}

/** 宿主的规则属于表单的哪种重复方式。 */
export function scheduleRepeatOf(record: ScheduleRecord): ScheduleRepeat {
  switch (record.kind) {
    case "after":
    case "at":
      return "once";
    case "every":
      return "interval";
    case "daily":
      return "daily";
    case "weekly":
      return record.weekdays.join(",") === WORKDAYS.join(",") ? "weekdays" : "weekly";
    case "cron":
      return HOURLY_CRON.test(record.expression) ? "hourly" : "cron";
  }
}

/**
 * 编辑已有任务时的表单：按任务的规则填好对应的字段，其余字段用新建时的默认值。
 * @param timeZone - 一次性任务只存了 UTC 时刻，按这个时区显示（任务时区或系统时区）。
 */
export function scheduleFormFromRecord(record: ScheduleRecord, now: number, timeZone: string): ScheduleForm {
  const form = { ...defaultScheduleForm(now, timeZone), repeat: scheduleRepeatOf(record) };
  switch (record.kind) {
    case "after":
    case "at": {
      const target = zonedParts(Date.parse(record.scheduledAt), timeZone);
      return { ...form, date: target.date, time: target.time };
    }
    case "every":
      return { ...form, intervalMinutes: Math.max(1, Math.round(record.everySeconds / 60)) };
    case "daily":
      return { ...form, time: record.time.slice(0, 5) };
    case "weekly":
      return { ...form, time: record.time.slice(0, 5), weekdays: [...record.weekdays] };
    case "cron": {
      const hourly = HOURLY_CRON.exec(record.expression);
      return hourly ? { ...form, minute: Number(hourly[1]) } : { ...form, cron: record.expression };
    }
  }
}

/** 按日期的规则用的时区；间隔与仅一次的任务没有（仅一次只存 UTC 时刻）。 */
export function scheduleTimeZoneOf(record: ScheduleRecord): string | undefined {
  return record.kind === "daily" || record.kind === "weekly" || record.kind === "cron" ? record.timeZone : undefined;
}

/** 表单换成宿主的规则；时区是任务的时区。 */
export function scheduleTiming(form: ScheduleForm, timeZone: string): ScheduleTimingChange {
  const clock = `${form.time}:00`;
  switch (form.repeat) {
    case "interval":
      return { kind: "every", every_seconds: form.intervalMinutes * 60 };
    case "hourly":
      return { kind: "cron", cron: { expression: `${String(form.minute)} * * * *`, time_zone: timeZone } };
    case "daily":
      return { kind: "daily", daily: { time: clock, time_zone: timeZone } };
    case "weekdays":
      return { kind: "weekly", weekly: { time: clock, time_zone: timeZone, weekdays: [...WORKDAYS] } };
    case "weekly":
      return { kind: "weekly", weekly: { time: clock, time_zone: timeZone, weekdays: [...form.weekdays].sort((a, b) => a - b) } };
    case "once":
      return { kind: "at", at: { date: form.date, time: clock, time_zone: timeZone } };
    case "cron":
      return { kind: "cron", cron: { expression: form.cron.trim(), time_zone: timeZone } };
  }
}

type ScheduleSelector = ScheduleTimingChange extends infer T ? (T extends { kind: string } ? Omit<T, "kind"> : never) : never;

/** 新建任务时规则的写法：与修改时的 `change` 是同一份内容，只是不带 `kind`。 */
export function scheduleCreateSelector(timing: ScheduleTimingChange): ScheduleSelector {
  const { kind, ...selector } = timing;
  return selector;
}

/** 表单里不合法、不用问宿主就知道的地方；返回文案键，没有问题时为 null。 */
export function scheduleFormProblem(form: ScheduleForm): string | null {
  if (form.repeat === "interval"
    && (!Number.isSafeInteger(form.intervalMinutes) || form.intervalMinutes < 1 || form.intervalMinutes > MAX_INTERVAL_MINUTES)) {
    return "automations.validation.interval";
  }
  if (form.repeat === "hourly" && (!Number.isInteger(form.minute) || form.minute < 0 || form.minute > 59)) {
    return "automations.errors.invalidSchedule";
  }
  if (CLOCK_REPEATS.includes(form.repeat) && !CLOCK_TIME.test(form.time)) return "automations.errors.invalidSchedule";
  if (form.repeat === "weekly" && form.weekdays.length === 0) return "automations.validation.weekday";
  if (form.repeat === "once" && !/^\d{4}-\d{2}-\d{2}$/.test(form.date)) return "automations.validation.date";
  if (form.repeat === "cron" && form.cron.trim().split(/\s+/).length !== 5) return "automations.validation.cron";
  return null;
}

/** 当前重复方式用到的字段，其余字段不影响规则。 */
function ruleFields(form: ScheduleForm): string {
  switch (form.repeat) {
    case "interval": return String(form.intervalMinutes);
    case "hourly": return String(form.minute);
    case "daily":
    case "weekdays": return form.time;
    case "weekly": return `${form.time} ${[...form.weekdays].sort((a, b) => a - b).join(",")}`;
    case "once": return `${form.date} ${form.time}`;
    case "cron": return form.cron.trim();
  }
}

/** 两份表单是否表示同一个规则：只比较当前重复方式用到的字段。 */
export function sameSchedule(left: ScheduleForm, right: ScheduleForm): boolean {
  return left.repeat === right.repeat && ruleFields(left) === ruleFields(right);
}

type Translate = (key: string, named?: Record<string, unknown>) => string;

/** HH:mm 按语言的写法（如「上午9:00」「9:00 AM」）。 */
function clockLabel(time: string, locale: string): string {
  const [hour, minute] = time.split(":").map(Number);
  return new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" })
    .format(new Date(2000, 0, 1, hour ?? 0, minute ?? 0));
}

/** 每天、工作日与每周的频率文案；推荐也用它。 */
export function clockFrequencyLabel(schedule: { repeat: "daily" | "weekdays" | "weekly"; time: string; weekdays?: readonly number[] }, locale: string, t: Translate): string {
  const time = clockLabel(schedule.time, locale);
  if (schedule.repeat !== "weekly") return t(`automations.frequency.${schedule.repeat}`, { time });
  const weekdays = (schedule.weekdays ?? []).map((day) => t(`automations.weekdays.${SCHEDULE_WEEKDAY_KEYS[day - 1]}`));
  return t("automations.frequency.weekly", { weekdays: weekdays.join(t("automations.frequency.weekdaySeparator")), time });
}

/**
 * 列表与卡片上的频率，如「每天 上午9:00」「每 30 分钟」。按日期的规则所在时区与系统时区不同时注明时区。
 * @param timeZone - 系统当前的时区。
 */
export function scheduleFrequencyLabel(record: ScheduleRecord, locale: string, t: Translate, timeZone: string): string {
  const form = scheduleFormFromRecord(record, Date.now(), scheduleTimeZoneOf(record) ?? timeZone);
  let label: string;
  switch (form.repeat) {
    case "interval":
      label = record.kind === "every" && record.everySeconds % 60 !== 0
        ? t("automations.frequency.intervalSeconds", { count: record.everySeconds })
        : t("automations.frequency.interval", { count: form.intervalMinutes });
      break;
    case "hourly":
      label = t("automations.frequency.hourly", { minute: String(form.minute).padStart(2, "0") });
      break;
    case "daily":
    case "weekdays":
    case "weekly":
      label = clockFrequencyLabel({ ...form, repeat: form.repeat }, locale, t);
      break;
    case "once":
      label = t("automations.frequency.once", {
        time: formatShortDateTime(Date.parse(record.scheduledAt), locale),
      });
      break;
    case "cron":
      label = t("automations.frequency.cron");
      break;
  }
  const zone = scheduleTimeZoneOf(record);
  return zone !== undefined && zone !== timeZone ? t("automations.frequency.withTimeZone", { schedule: label, timeZone: zone }) : label;
}
