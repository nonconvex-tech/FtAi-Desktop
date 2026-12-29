import type { AppLocale } from "@/i18n";

const AUTOMATION_SETUP_PROMPTS: Record<AppLocale, string> = {
  "zh-CN": "帮我设置一个定时任务。先用一两句话告诉我定时任务是怎么运行的，再问我要安排什么、什么时候运行。全程用日常说法，不要讲代码或技术细节。",
  "en-US": "Help me set up a scheduled task. First tell me in one or two sentences how scheduled tasks run, then ask me what to schedule and when it should run. Use everyday language throughout and skip code or technical details.",
};

export function automationSetupPrompt(locale: AppLocale): string {
  return AUTOMATION_SETUP_PROMPTS[locale];
}
