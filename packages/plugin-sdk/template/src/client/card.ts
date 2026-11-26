/** 卡片代码块的内容：后端工具生成的 JSON。 */
export interface GreetingCardData {
  name: string
}

/**
 * 解析代码块内容；不是预期的形状时返回 null，应用按普通代码块显示原文。
 * @param content - 代码块正文。
 * @returns 卡片数据，或 null。
 */
export function parseGreetingCard(content: string): GreetingCardData | null {
  try {
    const value: unknown = JSON.parse(content)
    if (typeof value !== 'object' || value === null) return null
    const name = (value as { name?: unknown }).name
    return typeof name === 'string' ? { name } : null
  } catch {
    return null
  }
}
