import type { AppLocale } from "@/i18n";

const AUTOMATION_SETUP_PROMPTS: Record<AppLocale, string> = {
  "zh-CN": "帮我设置一个定时任务",
  "en-US": "Help me set up a scheduled task",
};

export function automationSetupPrompt(locale: AppLocale): string {
  return AUTOMATION_SETUP_PROMPTS[locale];
}
