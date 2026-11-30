import assert from "node:assert/strict";
import { test } from "vitest";
import enUS from "@/i18n/messages/en-US.ts";
import zhCN from "@/i18n/messages/zh-CN.ts";
import {
  automationSuggestions,
  unscheduledAutomationSuggestions,
  type AutomationSuggestionId,
} from "@/prompts/automation-suggestions.ts";
import type { ScheduleRecord } from "@/types/host/schedule";
import { automationSetupPrompt } from "@/prompts/automation-setup.ts";
import { automationCreateMessage } from "@/prompts/automation-create.ts";

test("使用 FtAi 设置填入用户口吻的双语引导提示词", () => {
  assert.equal(
    automationSetupPrompt("zh-CN"),
    "帮我设置一个已安排任务。先用一两句话告诉我已安排任务是怎么运行的，再问我要安排什么、什么时候运行。全程用日常说法，不要讲代码或技术细节。",
  );
  assert.equal(
    automationSetupPrompt("en-US"),
    "Help me set up an automation. First tell me in one or two sentences how automations run, then ask me what to schedule and when it should run. Use everyday language throughout and skip code or technical details.",
  );
});

test("已安排创建入口的中英文资源保持一致", () => {
  assert.equal(zhCN.automations.actions.createWithFtAi, "使用 FtAi 设置");
  assert.equal(zhCN.automations.actions.manualSetup, "手动设置");
  assert.equal(enUS.automations.actions.createWithFtAi, "Set up with FtAi");
  assert.equal(enUS.automations.actions.manualSetup, "Set up manually");
});

test("手动创建的确认消息用日常说法写出时间、开关与原样的说明，不带工具名或参数", () => {
  const prompt = "Check @A | then {B}\n\\quoted";
  for (const locale of ["zh-CN", "en-US"] as const) {
    const plain = automationCreateMessage(locale, { prompt, frequency: "Cron: 0 9 * * 1-5", newChatPerRun: false, archiveSuccessfulRuns: false });
    const archived = automationCreateMessage(locale, { prompt, frequency: "Cron: 0 9 * * 1-5", newChatPerRun: true, archiveSuccessfulRuns: true });
    for (const text of [plain, archived]) {
      assert.ok(text.includes(prompt));
      assert.ok(text.includes("0 9 * * 1-5"));
      assert.doesNotMatch(text, /schedule_create|new_chat_per_run|archive_successful_runs|JSON/);
    }
    assert.ok(archived.length > plain.length);
  }
});

function suggestionNames(id: AutomationSuggestionId): string[] {
  return [
    zhCN.automations.suggestions[id].name,
    enUS.automations.suggestions[id].name,
  ];
}

type Suggestion = ReturnType<typeof automationSuggestions>[number];

const NOW = Date.parse("2026-10-16T00:00:00Z");
const ZONE = "Asia/Shanghai";

/** 宿主上一个按周的任务（建议项都是工作日或每周的固定时间）。 */
function weeklyTask(title: string, weekdays: number[], time: string): ScheduleRecord {
  return {
    id: `schedule-${title}-${time}`, kind: "weekly", title, prompt: "x", time: `${time}:00.000`,
    timeZone: ZONE, weekdays, scheduledAt: "2026-10-19T00:00:00.000Z",
  } as unknown as ScheduleRecord;
}

function taskFor(suggestion: Suggestion, title: string, time = suggestion.schedule.time): ScheduleRecord {
  const weekdays = suggestion.schedule.repeat === "weekdays" ? [1, 2, 3, 4, 5] : [...(suggestion.schedule.weekdays ?? [])];
  return weeklyTask(title, weekdays, time);
}

function visible(suggestions: Suggestion[], tasks: ScheduleRecord[]): Suggestion[] {
  return unscheduledAutomationSuggestions(suggestions, tasks, suggestionNames, NOW, ZONE);
}

test("中英文标题与频率都一致时隐藏工作建议", () => {
  const [dailyBrief] = automationSuggestions("zh-CN");
  for (const name of suggestionNames(dailyBrief.id)) {
    assert.deepEqual(visible([dailyBrief], [taskFor(dailyBrief, name)]), []);
  }
});

test("仅标题或仅频率一致时保留工作建议", () => {
  const [dailyBrief] = automationSuggestions("zh-CN");
  assert.deepEqual(
    visible([dailyBrief], [
      taskFor(dailyBrief, suggestionNames(dailyBrief.id)[0]!, "08:15"),
      taskFor(dailyBrief, `${suggestionNames(dailyBrief.id)[1]!}!`),
    ]),
    [dailyBrief],
  );
});

test("匹配的任务（含暂停的）还在时持续隐藏，删除最后一项后恢复", () => {
  const [dailyBrief] = automationSuggestions("zh-CN");
  const tasks = suggestionNames(dailyBrief.id).map((name) => taskFor(dailyBrief, name));
  assert.deepEqual(visible([dailyBrief], tasks), []);
  tasks.pop();
  assert.deepEqual(visible([dailyBrief], tasks), []);
  tasks.pop();
  assert.deepEqual(visible([dailyBrief], tasks), [dailyBrief]);
});

test("全部建议已有匹配任务时没有可见工作建议", () => {
  const suggestions = automationSuggestions("zh-CN");
  assert.deepEqual(
    visible(suggestions, suggestions.map((suggestion) => taskFor(suggestion, suggestionNames(suggestion.id)[0]!))),
    [],
  );
});

test("任务列表快捷入口的中英文文案保持一致", () => {
  assert.deepEqual(
    Object.keys(zhCN.automations.actions),
    Object.keys(enUS.automations.actions),
  );
  assert.equal(zhCN.automations.actions.pause, "暂停");
  assert.equal(zhCN.automations.actions.continue, "继续");
  assert.equal(zhCN.automations.actions.resume, "启用");
  assert.equal(enUS.automations.actions.pause, "Pause");
  assert.equal(enUS.automations.actions.continue, "Resume");
  assert.equal(enUS.automations.actions.resume, "Enable");
});
