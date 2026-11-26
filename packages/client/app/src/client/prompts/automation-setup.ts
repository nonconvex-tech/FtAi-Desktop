import type { AppLocale } from "@/i18n";

const AUTOMATION_SETUP_PROMPTS: Record<AppLocale, string> = {
  "zh-CN": "帮我设置一个已安排任务。先用一两句话告诉我已安排任务是怎么运行的，再问我要安排什么、什么时候运行。",
  "en-US": "Help me set up an automation. First tell me in one or two sentences how automations run, then ask me what to schedule and when it should run.",
};

export function automationSetupPrompt(locale: AppLocale): string {
  return AUTOMATION_SETUP_PROMPTS[locale];
}
