/**
 * 随正文一起发送的补充文本：引用（lib/chat-reference.ts）与行评论（lib/review-comment.ts）各自序列化成
 * 独立的文本块，形如 `{"type":"<类型>",…}`，数据与指令分开（被引内容、源码快照是数据，用户评论是指令）。
 * 历史里还原用户气泡时据类型把它们从正文里分出来。
 */

export const REFERENCE_TEXT_TYPE = "user_quoted_references"
export const REFERENCE_COMMENT_TEXT_TYPE = "user_reference_comments"
export const REVIEW_COMMENT_TEXT_TYPE = "user_review_comments"
export const REVIEW_SNAPSHOT_TEXT_TYPE = "user_review_comment_context"

const SUPPLEMENTAL_TEXT_TYPES: ReadonlySet<string> = new Set([
  REFERENCE_TEXT_TYPE,
  REFERENCE_COMMENT_TEXT_TYPE,
  REVIEW_COMMENT_TEXT_TYPE,
  REVIEW_SNAPSHOT_TEXT_TYPE,
])

/** 序列化补充文本：type 固定写在首位，与下面按前缀识别的解析配对，生成方必须经此函数。 */
export function stringifyTurnText(type: string, body: Record<string, unknown>): string {
  return JSON.stringify({ type, ...body })
}

/** type 总在首位：先做前缀判断，避免对每段正文都尝试解析。 */
function parseTurnText(text: string): Record<string, unknown> | null {
  if (!text.startsWith('{"type":"')) return null
  try {
    const parsed: unknown = JSON.parse(text)
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

/** 解析指定类型的补充文本；不是这个类型时返回 null。 */
export function parseTypedTurnText(text: string, type: string): Record<string, unknown> | null {
  const parsed = parseTurnText(text)
  return parsed?.type === type ? parsed : null
}

/** 补充文本的类型；用户正文返回 undefined。 */
export function supplementalTurnTextType(text: string): string | undefined {
  const type = parseTurnText(text)?.type
  return typeof type === "string" && SUPPLEMENTAL_TEXT_TYPES.has(type) ? type : undefined
}

/** 判断一段文本是补充文本而非用户正文。 */
export function isSupplementalTurnText(text: string): boolean {
  return supplementalTurnTextType(text) !== undefined
}
