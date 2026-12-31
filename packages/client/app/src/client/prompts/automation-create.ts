import type { AppLocale } from '@/i18n'

export interface AutomationCreateMessage {
  prompt: string
  /** 列表上的频率说法（`scheduleFrequencyLabel`），自定义频率时是 Cron 表达式。 */
  frequency: string
  newChatPerRun: boolean
  archiveSuccessfulRuns: boolean
}

/**
 * 手动创建的确认消息：任务已由界面建好，这条以用户口吻告诉模型安排了什么，只请它简短确认、这次不执行。
 * 会话、编辑里看到的都是这段话，所以不出现工具名、参数或 JSON。
 */
export function automationCreateMessage(locale: AppLocale, message: AutomationCreateMessage): string {
  const { prompt, frequency, newChatPerRun, archiveSuccessfulRuns } = message
  if (locale === 'zh-CN') {
    const runs = !newChatPerRun ? '' : archiveSuccessfulRuns ? '每次运行另开一个聊天，成功的运行自动归档。' : '每次运行另开一个聊天。'
    return `我安排了一个任务，运行时间：${frequency}。${runs}\n\n任务内容：\n${prompt}\n\n这次先不用执行，用一两句话确认就好。`
  }
  const runs = !newChatPerRun ? '' : archiveSuccessfulRuns ? ' Each run opens a new chat, and successful runs are archived.' : ' Each run opens a new chat.'
  return `I've scheduled a task. When it runs: ${frequency}.${runs}\n\nTask:\n${prompt}\n\nNo need to run it now; just confirm in a sentence or two.`
}
