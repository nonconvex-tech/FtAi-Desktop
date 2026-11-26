import { describe, expect, it } from "vitest";
import { createMessages } from "@/i18n/core";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";
import {
  defaultScheduleForm,
  sameSchedule,
  scheduleCreateSelector,
  scheduleFormFromRecord,
  scheduleFormProblem,
  scheduleFrequencyLabel,
  scheduleRepeatOf,
  scheduleTiming,
  type ScheduleForm,
} from "@/lib/schedule-timing";
import { ScheduleFailure, scheduleErrorKey } from "@/lib/schedule-errors";
import { chatCreateSessionIds, scheduleToolTaskIds } from "@/lib/answer-cards";
import type { Message } from "@/types";
import type { ScheduleRecord, ScheduleTimingChange } from "@/types/host/schedule";
// 宿主的规则由 Rust 宿主的 schedule 插件解析：它按同一组规则建出的记录录在 ui-cases.json（见那边的 tests/ui_cases.rs），
// 表单给出的规则先与录下时的核对，再从录下的记录还原表单，两头对得上才算一致
import uiCases from "../apps/rust-host/plugins/schedule/tests/fixtures/ui-cases.json";

const NOW = Date.parse("2026-10-16T02:00:00Z"); // 上海 10:00，周五
const ZONE = "Asia/Shanghai";

/** 宿主按规则建出的记录：取录下的那一份，规则须与录下时相同（宿主建记录的时刻是 `uiCases.now`）。 */
function hostRecord(name: keyof typeof uiCases.records, timing: ScheduleTimingChange): ScheduleRecord {
  const recorded = uiCases.records[name];
  expect(timing).toEqual(recorded.timing);
  return recorded.record as ScheduleRecord;
}

function form(changes: Partial<ScheduleForm>): ScheduleForm {
  return { ...defaultScheduleForm(NOW, ZONE), ...changes };
}

describe("编辑器表单与宿主规则互转", () => {
  it.each([
    ["interval", form({ repeat: "interval", intervalMinutes: 45 })],
    ["hourly", form({ repeat: "hourly", minute: 5 })],
    ["daily", form({ repeat: "daily", time: "08:30" })],
    ["weekdays", form({ repeat: "weekdays", time: "09:00" })],
    ["weekly", form({ repeat: "weekly", time: "16:00", weekdays: [1, 5] })],
    ["once", form({ repeat: "once", date: "2026-10-20", time: "07:15" })],
    ["cron", form({ repeat: "cron", cron: "*/15 9-17 * * 1-5" })],
  ] as const)("%s：建出的记录还原回同样的表单", (repeat, value) => {
    const record = hostRecord(repeat, scheduleTiming(value, ZONE));
    expect(scheduleRepeatOf(record)).toBe(repeat);
    expect(sameSchedule(scheduleFormFromRecord(record, NOW, ZONE), value)).toBe(true);
  });

  it("新建的默认值：每天 09:00，仅一次默认明天，每周默认今天", () => {
    expect(defaultScheduleForm(NOW, ZONE)).toMatchObject({ repeat: "daily", time: "09:00", date: "2026-10-17", weekdays: [5] });
  });

  it("每小时按分钟写成 cron，带任务时区（半点时区的整点不同）", () => {
    expect(scheduleTiming(form({ repeat: "hourly", minute: 0 }), "Asia/Kolkata"))
      .toEqual({ kind: "cron", cron: { expression: "0 * * * *", time_zone: "Asia/Kolkata" } });
  });

  it("新建时规则换成创建参数的写法", () => {
    expect(scheduleCreateSelector({ kind: "every", every_seconds: 600 })).toEqual({ every_seconds: 600 });
    expect(scheduleCreateSelector({ kind: "daily", daily: { time: "09:00:00", time_zone: ZONE } }))
      .toEqual({ daily: { time: "09:00:00", time_zone: ZONE } });
  });

  it("模型建的任务用表单没有的写法时按最接近的显示", () => {
    const seconds = hostRecord("every-90s", { kind: "every", every_seconds: 90 });
    expect(scheduleFormFromRecord(seconds, NOW, ZONE)).toMatchObject({ repeat: "interval", intervalMinutes: 2 });
    const after = { ...hostRecord("at-instant", { kind: "at", at: "2026-10-16T03:30:00Z" }), kind: "after", afterSeconds: 5400 } as ScheduleRecord;
    expect(scheduleFormFromRecord(after, NOW, ZONE)).toMatchObject({ repeat: "once", date: "2026-10-16", time: "11:30" });
  });

  it("不用问宿主就能发现的问题", () => {
    expect(scheduleFormProblem(form({ repeat: "interval", intervalMinutes: 0 }))).toBe("automations.validation.interval");
    expect(scheduleFormProblem(form({ repeat: "interval", intervalMinutes: 1.5 }))).toBe("automations.validation.interval");
    expect(scheduleFormProblem(form({ repeat: "weekly", weekdays: [] }))).toBe("automations.validation.weekday");
    expect(scheduleFormProblem(form({ repeat: "once", date: "" }))).toBe("automations.validation.date");
    expect(scheduleFormProblem(form({ repeat: "cron", cron: "0 9 * *" }))).toBe("automations.validation.cron");
    // 只看当前重复方式用到的字段
    expect(scheduleFormProblem(form({ repeat: "daily", weekdays: [], cron: "" }))).toBeNull();
  });
});

describe("频率文案", () => {
  const i18n = createMessages("zh-CN");
  const t = (locale: "zh-CN" | "en-US") => (key: string, named?: Record<string, unknown>) => {
    i18n.apply(locale);
    return i18n.t(key, named ?? {});
  };

  it("按重复方式与语言显示", () => {
    const weekly = hostRecord("weekly", scheduleTiming(form({ repeat: "weekly", time: "16:00", weekdays: [1, 5] }), ZONE));
    expect(scheduleFrequencyLabel(weekly, "zh-CN", t("zh-CN"), ZONE)).toBe("每周周一、周五 16:00");
    expect(scheduleFrequencyLabel(weekly, "en-US", t("en-US"), ZONE)).toBe("Weekly on Monday, Friday at 4:00 PM");
    const every = hostRecord("every-30m", { kind: "every", every_seconds: 1800 });
    expect(scheduleFrequencyLabel(every, "en-US", t("en-US"), ZONE)).toBe("Every 30 minutes");
    const hourly = hostRecord("hourly", scheduleTiming(form({ repeat: "hourly", minute: 5 }), ZONE));
    expect(scheduleFrequencyLabel(hourly, "zh-CN", t("zh-CN"), ZONE)).toBe("每小时第 05 分");
  });

  it("任务时区与系统时区不同时注明时区", () => {
    const daily = hostRecord("daily-london", scheduleTiming(form({ repeat: "daily", time: "09:00" }), "Europe/London"));
    expect(scheduleFrequencyLabel(daily, "zh-CN", t("zh-CN"), ZONE)).toBe("每天 9:00（Europe/London）");
    expect(scheduleFrequencyLabel(daily, "zh-CN", t("zh-CN"), "Europe/London")).toBe("每天 9:00");
  });
});

describe("宿主拒绝时的文案", () => {
  it("按错误码选文案，不认识的是操作失败", () => {
    expect(scheduleErrorKey({ code: "not_future" })).toBe("automations.errors.notFuture");
    expect(scheduleErrorKey({ code: "schedule_conflict" })).toBe("automations.errors.conflict");
    expect(scheduleErrorKey(new Error("boom"))).toBe("automations.errors.actionFailed");
    expect(scheduleErrorKey(new ScheduleFailure("schedule_not_found"))).toBe("automations.errors.notFound");
    expect(scheduleErrorKey(new ScheduleFailure("setup_message_not_sent"))).toBe("automations.errors.actionFailed");
  });
});

describe("回答下方的任务卡片", () => {
  const toolBlock = (tool: string, output: string | null, status = "completed") => ({
    type: "tool" as const,
    item: { type: "toolCall", id: `call-${tool}`, tool, arguments: {}, status, output, error: null, durationMs: null },
  });

  it("只取建任务与改任务成功的结果，按出现顺序去重", () => {
    const messages = [
      { blocks: [toolBlock("schedule_create", JSON.stringify({ id: "a", kind: "every" }))] },
      { blocks: [
        toolBlock("schedule_update", JSON.stringify({ id: "b" })),
        toolBlock("schedule_update", JSON.stringify({ id: "a" })),
        toolBlock("schedule_update", JSON.stringify({ id: "c", updated: false, code: "schedule_ended" })),
        toolBlock("schedule_create", JSON.stringify({ code: "not_future", message: "x" })),
        toolBlock("schedule_create", JSON.stringify({ id: "d" }), "inProgress"),
        toolBlock("schedule_list", JSON.stringify([{ id: "e" }])),
        toolBlock("schedule_create", "not json"),
      ] },
    ] as unknown as Pick<Message, "blocks">[];
    expect(scheduleToolTaskIds(messages)).toEqual(["a", "b"]);
  });

  it("新建对话的卡片取工具条目上建出的对话，按出现顺序去重", () => {
    const created = (id: string) => ({ type: "tool" as const, item: { ...toolBlock("chat_create", "{}").item, createdSessionId: id } });
    const messages = [
      { blocks: [created("s1"), toolBlock("chat_create", "prompt is required", "failed")] },
      { blocks: [created("s2"), created("s1")] },
    ] as unknown as Pick<Message, "blocks">[];
    expect(chatCreateSessionIds(messages)).toEqual(["s1", "s2"]);
  });
});
