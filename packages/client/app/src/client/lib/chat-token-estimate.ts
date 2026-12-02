import type { ChatBlock, ChatItem, Message } from "@/types"

const MAX_CONVERSATION_ESTIMATE_CHARS = 250_000
const MAX_MESSAGE_ESTIMATE_CHARS = 64_000
const MAX_FIELD_ESTIMATE_CHARS = 16_000

function bounded(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : value.slice(0, maxChars)
}

function valueToText(value: unknown, maxChars: number): string {
  if (typeof value === "string") return bounded(value, maxChars)
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value)
  }
  if (value == null) return ""
  try {
    return bounded(JSON.stringify(value), maxChars)
  } catch {
    return ""
  }
}

function toolItemToText(item: ChatItem, maxChars: number): string {
  const record = item as Record<string, unknown>
  const keys = [
    "type",
    "title",
    "name",
    "command",
    "arguments",
    "input",
    "output",
    "result",
    "aggregatedOutput",
    "error",
  ]
  const pieces: string[] = []
  let remaining = maxChars
  for (const key of keys) {
    if (remaining <= 0) break
    const separatorLength = pieces.length ? 1 : 0
    if (remaining <= separatorLength) break
    const text = valueToText(
      record[key],
      Math.min(remaining - separatorLength, MAX_FIELD_ESTIMATE_CHARS),
    )
    if (!text) continue
    pieces.push(text)
    remaining -= text.length + separatorLength
  }
  return pieces.join("\n")
}

function blockToText(block: ChatBlock, maxChars: number): string {
  switch (block.type) {
    case "text":
    case "reasoning":
      return bounded(block.text, maxChars)
    case "error":
      return block.error.type === "known" ? "" : bounded(block.error.message, maxChars)
    case "tool":
      return toolItemToText(block.item, maxChars)
    case "userInput":
      return bounded(
        [
          ...block.questions.map((question) => `${question.header}\n${question.question}`),
          valueToText(block.answers, MAX_FIELD_ESTIMATE_CHARS),
        ].join("\n"),
        maxChars,
      )
    case "subagent":
      // 子 agent 的记录只供界面取名，不进模型上下文
      return ""
    case "handback":
      // 执行模型的报告随交回消息交给规划模型
      return bounded(block.text, maxChars)
    case "subagentNote":
      // 回报以插话交给模型，结束通知是宿主写的说明（界面不显示原文，按回报正文估）
      return bounded(block.text, maxChars)
  }
}

function messageToText(message: Message, maxChars: number): string {
  const pieces: string[] = []
  let remaining = Math.min(maxChars, MAX_MESSAGE_ESTIMATE_CHARS)
  const append = (value: string) => {
    if (!value || remaining <= 0) return
    const separatorLength = pieces.length ? 1 : 0
    if (remaining <= separatorLength) return
    const text = bounded(value, remaining - separatorLength)
    pieces.push(text)
    remaining -= text.length + separatorLength
  }

  append(message.role)
  if (message.blocks?.length) {
    for (const block of message.blocks) {
      if (remaining <= 0) break
      append(blockToText(block, remaining))
    }
  } else {
    append(message.content)
    append(message.reasoning ?? "")
    for (const step of message.steps ?? []) {
      if (remaining <= 0) break
      append([
        step.toolName,
        step.toolLabel ?? "",
        valueToText(step.args, MAX_FIELD_ESTIMATE_CHARS),
        bounded(step.result ?? "", MAX_FIELD_ESTIMATE_CHARS),
        step.error ?? "",
      ].join("\n"))
    }
  }
  append(message.report?.markdown ?? "")
  return pieces.join("\n")
}

const messageTokenCache = new WeakMap<Message, number>()
const messageCharLengthCache = new WeakMap<Message, number>()

function isWhitespaceCode(code: number): boolean {
  if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) return true
  if (code < 0x80) return false
  return (
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  )
}

export interface TokenEstimateCounter {
  cjk: number
  other: number
  whitespace: number
}

export function createTokenEstimateCounter(): TokenEstimateCounter {
  return { cjk: 0, other: 0, whitespace: 0 }
}

/** 增量统计一段文本的字符构成，供流式工具参数在 O(delta) 内累计估算 token 数。 */
export function addTextToTokenCounter(counter: TokenEstimateCounter, text: string): void {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff && index + 1 < text.length) {
      const low = text.charCodeAt(index + 1)
      if (low >= 0xdc00 && low <= 0xdfff) {
        const codePoint = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000
        index += 1
        if (isCjkCodePoint(codePoint)) counter.cjk += 1
        else counter.other += 1
        continue
      }
    }
    if (code <= 0x20) {
      if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) counter.whitespace += 1
      else counter.other += 1
    } else if (code < 0x80) {
      counter.other += 1
    } else if (isWhitespaceCode(code)) {
      counter.whitespace += 1
    } else if (isCjkCodePoint(code)) {
      counter.cjk += 1
    } else {
      counter.other += 1
    }
  }
}

/** 根据累计字符构成换算估算 token 数（与 estimateTextTokens 同口径）。 */
export function tokenCounterEstimate(counter: TokenEstimateCounter): number {
  if (counter.cjk === 0 && counter.other === 0 && counter.whitespace === 0) return 0
  return Math.max(1, Math.ceil(counter.cjk * 1.1 + counter.other / 4 + counter.whitespace / 8))
}

export function estimateTextTokens(value: string): number {
  const text = value.trim()
  if (!text) return 0
  const counter = createTokenEstimateCounter()
  addTextToTokenCounter(counter, text)
  return tokenCounterEstimate(counter)
}

export function estimateChatMessagesTokens(messages: readonly Message[]): number {
  let total = 0
  let remaining = MAX_CONVERSATION_ESTIMATE_CHARS
  // 超长会话只估算最近内容；compact 后的后端精确 usage 到达时会替换这个兜底值。
  // 不可变历史消息按对象引用做 WeakMap 缓存，避免流式帧或打字重绘重复扫描历史文本。
  for (let index = messages.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const message = messages[index]
    const cachedTokens = messageTokenCache.get(message)
    const cachedChars = messageCharLengthCache.get(message)
    if (cachedTokens !== undefined && cachedChars !== undefined && cachedChars <= remaining) {
      total += cachedTokens
      remaining -= cachedChars
      continue
    }
    if (remaining >= MAX_MESSAGE_ESTIMATE_CHARS) {
      const text = messageToText(message, MAX_MESSAGE_ESTIMATE_CHARS)
      const tokens = estimateTextTokens(text)
      messageTokenCache.set(message, tokens)
      messageCharLengthCache.set(message, text.length)
      total += tokens
      remaining -= text.length
    } else {
      const text = messageToText(message, remaining)
      total += estimateTextTokens(text)
      remaining -= text.length
    }
  }
  return total
}

function isCjkCodePoint(codePoint: number): boolean {
  return (
    (codePoint >= 0x3400 && codePoint <= 0x9fff) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0x20000 && codePoint <= 0x2ebef)
  )
}
