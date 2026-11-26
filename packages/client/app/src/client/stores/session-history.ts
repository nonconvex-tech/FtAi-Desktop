import type { Message } from '@/types'

/** 历史补在前面；本次运行已有的整轮及本机提示保留，不能用旧读取替换流式输出目标。 */
export function mergeRestoredHistory(history: Message[], current: readonly Message[]): Message[] {
  if (current.length === 0) return history
  const liveTurns = new Set(current.flatMap(message => message.turnId ? [message.turnId] : []))
  return [...history.filter(message => !message.turnId || !liveTurns.has(message.turnId)), ...current]
}
