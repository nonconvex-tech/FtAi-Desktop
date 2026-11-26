import MarkdownIt from 'markdown-it'
import markdownItCjkFriendly from 'markdown-it-cjk-friendly'

// 与正文渲染同样放宽 CJK 标点的强调判定，否则中文里的 `**加粗。**` 会把星号留在摘录里。
const parser = new MarkdownIt({ html: false, linkify: false }).use(markdownItCjkFriendly)

/**
 * Markdown 的单行纯文本摘录，给悬停预览这类只放几行字的地方用。
 * 只取行内正文、行内代码与图片的替代文字；代码块整段跳过，预览里放代码没有辨识度。空白压成一个空格，超出上限截断加省略号。
 */
export function markdownPlainText(source: string, maxChars: number): string {
  const parts: string[] = []
  for (const token of parser.parse(source, {})) {
    if (token.type !== 'inline') continue
    for (const child of token.children ?? []) {
      if (child.type === 'text' || child.type === 'code_inline' || child.type === 'image') parts.push(child.content)
      else if (child.type === 'softbreak' || child.type === 'hardbreak') parts.push(' ')
    }
    parts.push(' ')
  }
  const text = parts.join('').replace(/\s+/g, ' ').trim()
  return text.length > maxChars ? `${text.slice(0, maxChars)}…` : text
}
