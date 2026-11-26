import type { AppLocale } from '@/i18n'

export function automationCreatePrompt(locale: AppLocale, parameters: object): string {
  const json = JSON.stringify(parameters, null, 2)
  return locale === 'zh-CN'
    ? `请用 schedule_create 创建任务。拟一个简短的 title，其余参数严格按以下 JSON 原样传入，不要改写 prompt、时间或开关。成功后用一两句话确认。\n\n${json}`
    : `Create a task with schedule_create. Choose a short title and pass all other parameters exactly as shown in the JSON below. Do not rewrite the prompt, timing, or switches. After success, confirm in one or two sentences.\n\n${json}`
}
