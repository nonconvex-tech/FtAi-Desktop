import type { ChatBlock, Message } from '@/types'
import type { SessionSearchHit } from '@/types/host/session-search'

/** 片段在一行里显示：第一个关键词之前最多留这么多个字符，保证它不被截到行外。 */
const SNIPPET_LEAD = 16

/** 查询按空白拆成的关键词（小写、去重），要全部命中。 */
export function searchTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))]
}

/** 文字里有全部关键词。 */
export function hasEveryTerm(text: string, terms: readonly string[]): boolean {
  const lower = text.toLowerCase()
  return terms.every(term => lower.includes(term))
}

/** 关键词在文字里的各个位置 `[起, 止)`，按先后排好，重叠与相接的并成一段。 */
export function termRanges(text: string, terms: readonly string[]): [number, number][] {
  const lower = text.toLowerCase()
  // 极少数字符转小写后长度会变，位置对不上，这时不标
  if (lower.length !== text.length) return []
  const found: [number, number][] = []
  for (const term of terms) {
    if (!term) continue
    for (let at = lower.indexOf(term); at >= 0; at = lower.indexOf(term, at + term.length)) found.push([at, at + term.length])
  }
  found.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged: [number, number][] = []
  for (const [start, end] of found) {
    const last = merged[merged.length - 1]
    if (last && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

/** 去掉片段开头过长的上文，让第一个关键词落在行内。 */
export function focusSnippet(snippet: string, terms: readonly string[]): string {
  const first = termRanges(snippet, terms)[0]?.[0] ?? 0
  if (first <= SNIPPET_LEAD) return snippet
  // 按码点取，不切开代理对
  return `…${[...snippet.slice(0, first)].slice(-SNIPPET_LEAD).join('').trimStart()}${snippet.slice(first)}`
}

/** 一条搜索结果；正文没有命中时没有 `content`。 */
export interface SessionSearchRow {
  id: string
  content?: SessionSearchContent
}
export interface SessionSearchContent {
  snippet: string
  role: 'user' | 'assistant'
  messageSeq: number
}

function contentOf(hit: SessionSearchHit | undefined): SessionSearchContent | undefined {
  if (hit?.snippet === undefined || hit.role === undefined || hit.messageSeq === undefined) return undefined
  return { snippet: hit.snippet, role: hit.role, messageSeq: hit.messageSeq }
}

/**
 * 标题命中与正文命中合成一份结果，每个会话一条。标题命中由界面按内存里的标题现算，输入时不必等宿主，保持 `visible` 的顺序排在
 * 前面；其后是正文命中：同一条消息有全部关键词的在前，分散的在后，同一档按更新时间从新到旧（几台设备的结果混在一起，不能照
 * 各自的顺序）。`visible` 之外的会话（侧聊、刚归档的）不出现。
 *
 * `outdated` 表示 `hits` 还是上一个词的：只留片段里已经有当前全部关键词的，继续输入时列表不闪，换了词按回车也不会打开旧词的会话。
 */
export function mergeSearchRows(
  visible: readonly string[],
  session: (id: string) => { title: string; updatedAt: number } | undefined,
  terms: readonly string[],
  hits: readonly SessionSearchHit[],
  outdated = false,
): SessionSearchRow[] {
  if (!terms.length) return visible.map(id => ({ id }))
  const usable = outdated ? hits.filter(hit => hasEveryTerm(hit.snippet ?? '', terms)) : hits
  const byId = new Map(usable.map(hit => [hit.sessionId, hit]))
  const titled: SessionSearchRow[] = []
  const quoted: { row: SessionSearchRow; scattered: boolean; updatedAt: number }[] = []
  for (const id of visible) {
    const item = session(id)
    if (!item) continue
    const hit = byId.get(id), content = contentOf(hit)
    if (hasEveryTerm(item.title, terms)) titled.push({ id, ...(content ? { content } : {}) })
    else if (hit && content) quoted.push({ row: { id, content }, scattered: hit.scattered, updatedAt: item.updatedAt })
  }
  quoted.sort((a, b) => Number(a.scattered) - Number(b.scattered) || b.updatedAt - a.updatedAt)
  return [...titled, ...quoted.map(item => item.row)]
}

/** 会话里的一条消息：搜索命中的按日志序号，定时任务的提醒按投递 id。 */
type MessageRef = { messageSeq: number; role: 'user' | 'assistant' } | { deliveryId: string }

/** 打开会话后要滚到的消息。 */
export type MessageTarget = MessageRef & {
  /** 到了之后标出的关键词；没有时整条消息闪一下。 */
  terms: readonly string[]
}

function isSettledText(block: ChatBlock, seq: number): boolean {
  return block.type === 'text' && (block.itemId === `text:${seq}` || block.seq === seq)
}

/**
 * 命中的消息在界面上是哪一条，以及助手消息里的第几段正文。会话日志里一条助手回复是一次模型调用，界面上一轮的多次调用合成
 * 一条消息，id 取自第一个事件（可能是工具调用），所以按正文块找；刚发送的用户消息用界面自己的 id，日志里的记在 `backendItemId`。
 */
export function findMessageTarget(messages: readonly Message[], target: MessageRef): { messageId: string; textIndex?: number } | undefined {
  if ('deliveryId' in target) {
    const note = messages.find(item => item.systemNote?.kind === 'schedule' && item.systemNote.deliveryId === target.deliveryId)
    return note && { messageId: note.id }
  }
  const { messageSeq, role } = target
  if (role === 'user') {
    const id = `user:${messageSeq}`
    const message = messages.find(item => item.id === id || item.backendItemId === id)
    return message && { messageId: message.id }
  }
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const textIndex = message.blocks?.filter(block => block.type === 'text').findIndex(block => isSettledText(block, messageSeq)) ?? -1
    if (textIndex >= 0) return { messageId: message.id, textIndex }
  }
  const message = messages.find(item => item.id === `assistant:${messageSeq}`)
  return message && { messageId: message.id }
}
