import type { ChatBlock, Message } from '@/types'
import { presentMessagesByBackendTurn, canCollapseStreamingTrajectory, type PresentedChatMessage } from '@/lib/chat-turn-presentation'
import { isSendFileItem } from '@/lib/send-file-display'
import { markdownPlainText } from '@/lib/markdown-plain-text'
import { ensureInlineSkillGestures } from '@/lib/skill-gestures'

/** 展示投影也保持引用，B 的 delta 不能让 A 的 Markdown 重新解析。 */
export function presentMessages(messages: readonly Message[], previous: readonly PresentedChatMessage[] = []) {
  const cache = new Map(previous.map(entry => [entry.message.id, entry]))
  return presentMessagesByBackendTurn(messages).map(entry => {
    const old = cache.get(entry.message.id)
    return old && old.message === entry.message && old.turnContinues === entry.turnContinues && old.turnProgressAnchor === entry.turnProgressAnchor
      && old.turnStartedAt === entry.turnStartedAt && old.turnHistory.length === entry.turnHistory.length && old.turnHistory.every((message, index) => message === entry.turnHistory[index]) ? old : entry
  })
}
type TextBlock = Extract<ChatBlock, { type: 'text' }>
/** 展示给用户的 MCP App（含内置可视化）；失败条目（如流式中止）退回过程轨迹，不单独铺在正文前。 */
const isMcpAppBlock = (block: ChatBlock) => block.type === 'tool' && block.item.type === 'mcpToolCall' && block.item.status !== 'failed'
/** 交付文件的工具：send_file 的卡片铺在正文前，present 的文件画在整轮末尾的产出里，都不在折叠的过程里看。 */
const isDeliveryBlock = (block: ChatBlock) => block.type === 'tool' && (isSendFileItem(block.item) || block.item.type === 'toolCall' && block.item.tool === 'present')
/**
 * 最终回答：消息末尾连续的正文。模型常在写完回答的同一步交付文件，拿到工具结果后再补一句收尾，
 * 所以交付工具与思考不打断回答；遇到其他工具或错误为止，之前的都算过程。
 * MCP App（含内置可视化）之后已有正文时，App 前的过渡文字留在折叠过程（展开时仍位于 App 上方，不致错位排到 App 下方）；
 * 仅当 App 后没有任何正文时，才跨过 App 保留其紧邻的非过程正文。
 * 后端标明为过程说明（commentary）的正文不并进它后面的回答。
 */
function finalAnswer(blocks: readonly ChatBlock[]): TextBlock[] {
  const answer: TextBlock[] = []
  let skippedMcpApp = false
  for (let index = blocks.length - 1; index >= 0; index--) {
    const block = blocks[index]!
    if (block.type === 'text') {
      if (block.phase === 'commentary' && (answer.length > 0 || skippedMcpApp)) break
      answer.unshift(block)
    } else if (isMcpAppBlock(block)) {
      if (answer.length > 0) break
      skippedMcpApp = true
    } else if (block.type !== 'reasoning' && !isDeliveryBlock(block)) break
  }
  return answer
}
/** 最终回答的原文，复制与导航预览共用。 */
export const answerText = (answer: readonly TextBlock[]) => answer.map(block => block.text).join('\n\n')
export function messageLayout(message: Message, reasoning: boolean) {
  // 子 agent 记录（subagent 块）只供摘要卡片与回报、结束的步骤取名，委派本身由轨迹里的委派调用表示
  const blocks = (message.blocks ?? []).filter(block => block.type !== 'subagent')
  const visible = blocks.filter(block => block.type !== 'reasoning' || reasoning)
  const answer = finalAnswer(blocks)
  // 显式交付给用户的文件（send_file）、MCP App（含内置可视化）与上下文压缩不随执行轨迹折叠；
  // Orchestrator 的交接是过程，随轨迹折叠；浏览器截图属过程观察，留在轨迹里。
  const special = (block: ChatBlock) => isMcpAppBlock(block) || block.type === 'tool' && (isSendFileItem(block.item) || block.item.type === 'contextCompaction')
  const intermediate = visible.filter(block => !(block.type === 'text' && answer.includes(block)) && !special(block))
  const finalIndex = visible.findIndex(block => block.type === 'text' && block.phase === 'final_answer')
  return { blocks, visible, answer, intermediate, specials: blocks.filter(special),
    collapsed: message.status !== 'streaming' || canCollapseStreamingTrajectory(message),
    startedWork: (finalIndex < 0 ? visible.length : finalIndex) > 0,
  }
}
/** 画成右侧用户气泡的消息：用户输入与 Goal prompt。消息导航条按它分轮。 */
export function isPromptMessage(message: Message) {
  return message.role === 'user' || message.systemNote?.kind === 'goalPrompt'
}

/** 消息导航条的一轮：以一条用户气泡开头，回复是到下一条用户气泡之前的最后一条助手消息。 */
export interface ConversationTurn { id: string; prompt: Message; reply?: Message }

/** 按展示投影分轮（同轮折叠掉的中途输入不单算一轮）。输入与回复都没变的轮沿用旧对象，流式增量只换正在进行的那一轮。 */
export function conversationTurns(entries: readonly PresentedChatMessage[], previous: readonly ConversationTurn[] = []): ConversationTurn[] {
  const turns: { prompt: Message; reply?: Message }[] = []
  for (const { message } of entries) {
    if (isPromptMessage(message)) turns.push({ prompt: message })
    else if (message.role === 'assistant' && turns.length > 0) turns[turns.length - 1]!.reply = message
  }
  const cache = new Map(previous.map(turn => [turn.id, turn]))
  return turns.map(({ prompt, reply }) => {
    const old = cache.get(prompt.id)
    return old && old.prompt === prompt && old.reply === reply ? old : { id: prompt.id, prompt, reply }
  })
}

/** 预览卡片的摘录上限。只为不把整篇长文塞进 DOM，比卡片能显示的一行、三行都长，不影响看到的内容。 */
const PROMPT_PREVIEW_CHARS = 200, REPLY_PREVIEW_CHARS = 400

/** 预览卡片的两段文字：输入有摘要时取摘要（同气泡收起时显示的内容）；回复只取最终回答的正文，出错或还没有正文时为空。 */
export function turnPreview(turn: ConversationTurn) {
  const { prompt, reply } = turn
  const answer = reply && reply.status !== 'error' ? reply.blocks?.length ? answerText(messageLayout(reply, false).answer) : reply.content : ''
  return {
    prompt: markdownPlainText(prompt.promptDigest?.summary ?? ensureInlineSkillGestures(prompt.content, prompt.skills), PROMPT_PREVIEW_CHARS),
    reply: markdownPlainText(answer, REPLY_PREVIEW_CHARS),
  }
}

/** 时长展示门槛：思考、工具、生成中提示都满 15 秒才挂出数字，短步骤不打扰。 */
export const DURATION_VISIBLE_MS = 15_000
export function formatDuration(ms: number, locale: string) {
  const total = Math.floor(Math.max(0, ms) / 1000), h = Math.floor(total / 3600), m = Math.floor(total % 3600 / 60), s = total % 60
  return [[h, 'hour'], [m, 'minute'], [s, 'second']].flatMap(([value, unit], index) => Number(value) > 0 || (index === 2 && total === 0)
    ? [new Intl.NumberFormat(locale, { style: 'unit', unit: String(unit), unitDisplay: 'narrow' }).format(Number(value))] : []).join(' ')
}

/** 复制与自定义围栏展示同口径；未闭合、解析失败或没有 plainText 时保留原文。 */
export function markdownAsText(source: string, blocks: ReadonlyMap<string, { parse(content: string): unknown; plainText?(data: unknown): string }>): string {
  const lines = source.split('\n'), result: string[] = []
  for (let index = 0; index < lines.length; index++) {
    const open = lines[index].match(/^(`{3,})\s*(\S+)\s*$/), block = open ? blocks.get(open[2]) : undefined
    if (!open || !block?.plainText) { result.push(lines[index]); continue }
    let end = index + 1
    while (end < lines.length && !new RegExp('^`{'+open[1].length+',}\\s*$').test(lines[end])) end++
    if (end >= lines.length) { result.push(...lines.slice(index)); break }
    try {
      const data = block.parse(lines.slice(index+1, end).join('\n'))
      result.push(data === null ? lines.slice(index, end+1).join('\n') : block.plainText(data))
    } catch { result.push(...lines.slice(index, end+1)) }
    index = end
  }
  return result.join('\n')
}
