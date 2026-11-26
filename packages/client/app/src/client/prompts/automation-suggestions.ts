import type { AppLocale } from "@/i18n";
import type { ScheduleRecord } from "@/types/host/schedule";
import { sameSchedule, scheduleFormFromRecord, type ScheduleForm } from "@/lib/schedule-timing";

/** 建议项的频率：只给出与默认表单不同的字段。 */
type SuggestionSchedule = Pick<ScheduleForm, "repeat" | "time"> & Partial<Pick<ScheduleForm, "weekdays">>;

const DEFINITIONS = [
  {
    id: "dailyBrief",
    schedule: { repeat: "weekdays", time: "08:00" },
    prompts: {
      "zh-CN": "结合本聊天的上下文和你能访问的项目文件，汇总最新进展、尚未完成的事项和今天最重要的优先级。内容保持简洁，并明确列出需要我处理的下一步。",
      "en-US": "Using this chat's context and the project files you can access, summarize the latest progress, unfinished work, and today's most important priorities. Keep it concise and clearly list the next actions that need my attention.",
    },
  },
  {
    id: "weeklyReview",
    schedule: { repeat: "weekly", time: "16:00", weekdays: [5] },
    prompts: {
      "zh-CN": "回顾本周在本聊天和可访问项目中的工作，生成一份简短周报，分别列出已完成事项、当前阻塞和下周计划。不要重复无变化的信息。",
      "en-US": "Review this week's work in this chat and the accessible project, then write a short weekly report with completed work, current blockers, and next week's plan. Do not repeat information that has not changed.",
    },
  },
  {
    id: "blockerCheck",
    schedule: { repeat: "weekdays", time: "09:00" },
    prompts: {
      "zh-CN": "检查本聊天和可访问项目的最新状态，找出错误、风险、阻塞项和仍需跟进的事项，并为每一项给出建议动作。没有发现时请明确说明。",
      "en-US": "Check the latest state of this chat and the accessible project for errors, risks, blockers, and follow-ups. Recommend an action for each item, and explicitly say when none are found.",
    },
  },
] as const satisfies readonly { id: string; schedule: SuggestionSchedule; prompts: Record<AppLocale, string> }[];

export type AutomationSuggestionId = (typeof DEFINITIONS)[number]["id"];

export function automationSuggestions(locale: AppLocale) {
  return DEFINITIONS.map(({ prompts, schedule, ...suggestion }) => ({
    ...suggestion,
    schedule: schedule as SuggestionSchedule,
    prompt: prompts[locale],
  }));
}

type AutomationSuggestion = ReturnType<typeof automationSuggestions>[number];

/** 建议项套到表单上：没给出的字段沿用表单原值。 */
export function applySuggestionSchedule(form: ScheduleForm, suggestion: Pick<AutomationSuggestion, "schedule">): ScheduleForm {
  return { ...form, ...suggestion.schedule, weekdays: [...(suggestion.schedule.weekdays ?? form.weekdays)] };
}

/** 标题候选与频率都相同时才算已经建过，避免把同名或同频率的其他任务误判为建议任务。 */
export function unscheduledAutomationSuggestions(
  suggestions: readonly AutomationSuggestion[],
  tasks: readonly ScheduleRecord[],
  namesForSuggestion: (id: AutomationSuggestionId) => readonly string[],
  now: number,
  timeZone: string,
): AutomationSuggestion[] {
  return suggestions.filter((suggestion) => {
    const names = namesForSuggestion(suggestion.id);
    return !tasks.some((task) => {
      if (!names.includes(task.title)) return false;
      const form = scheduleFormFromRecord(task, now, timeZone);
      return sameSchedule(form, applySuggestionSchedule(form, suggestion));
    });
  });
}
