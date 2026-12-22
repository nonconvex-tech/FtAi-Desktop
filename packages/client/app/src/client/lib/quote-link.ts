/**
 * 模型回复里指回某条引用的链接：`[引用 1](ftai-quote:<引用 id>)`。
 *
 * 链接随引用一起发给模型，由它原样写进回复，所以用模型最熟悉的 Markdown 链接写法；
 * 界面把它画成可点的标记，不认识这个前缀的地方也只是显示成普通链接。
 */
const SCHEME = "ftai-quote:"
const LINK_SOURCE = String.raw`\[((?:\\.|[^\\\]\n])+)\]\(${SCHEME}([A-Za-z0-9-]+)\)`
const LINK_AT_START = new RegExp(`^${LINK_SOURCE}`)
const LINKS = new RegExp(LINK_SOURCE, "g")

export interface QuoteLink {
  /** 链接的原文长度。 */
  length: number
  label: string
  referenceId: string
}

export function quoteLink(label: string, referenceId: string): string {
  return `[${label}](${SCHEME}${referenceId})`
}

/** 解析开头的引用链接；不是时返回 null。 */
export function parseQuoteLink(text: string): QuoteLink | null {
  const match = LINK_AT_START.exec(text)
  return match && { length: match[0].length, label: match[1]!.replace(/\\(.)/g, "$1"), referenceId: match[2]! }
}

/** 离开对话后链接点不了，复制时只留文字。 */
export function quoteLinksAsText(source: string): string {
  return source.replace(LINKS, "$1")
}

/** 流式输出时去掉末尾还没写完的引用链接，免得 id 先以原文闪一下。 */
export function withoutPartialQuoteLink(source: string): string {
  const match = /\[[^[\]\n]*\]\(([A-Za-z0-9:-]*)$/.exec(source)
  return match && (match[1]!.startsWith(SCHEME) || SCHEME.startsWith(match[1]!)) ? source.slice(0, match.index) : source
}
