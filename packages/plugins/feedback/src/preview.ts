/**
 * 会话预览：把要随反馈发送的会话日志（宿主导出的 v4 规范 JSONL，与提交读的是同一份）整理成可读的条目。
 * 只取用户与 FtAi 的消息、附加给模型的上下文和工具调用；系统提示词、工具说明、推理过程与模型设置不列出，
 * 由界面一句话说明它们同样会发送。会话格式已冻结（crates/session），这里只认几类事件里的几个字段，
 * 认不出的行与事件跳过：预览宁可少列，不因一行坏数据整个打不开。
 */

import type { FeedbackPreviewItem, FeedbackSessionPreview } from './types.ts'

/** 预览里每条消息、每段上下文的正文至多这么多字符。 */
export const PREVIEW_TEXT_MAX = 4000
/** 预览里工具调用的参数与结果各至多这么多字符。 */
export const PREVIEW_TOOL_TEXT_MAX = 1000

type Json = Record<string, unknown>

function object(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Json : undefined
}

function blocks(content: unknown): Json[] {
  return Array.isArray(content) ? content.flatMap((block): Json[] => { const value = object(block); return value === undefined ? [] : [value] }) : []
}

/** 内容块里的正文（`text` 块依次相接）；推理、图片与工具调用块不算。 */
function textOf(content: unknown): string {
  return blocks(content).map((block) => block['type'] === 'text' && typeof block['text'] === 'string' ? block['text'] : '').join('')
}

/** 截到 `max` 个 UTF-16 单元；不把代理对切成两半。 */
function clip(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false }
  const end = /[\uD800-\uDBFF]/.test(text.charAt(max - 1)) ? max - 1 : max
  return { text: text.slice(0, end), truncated: true }
}

export function sessionPreview(log: string): FeedbackSessionPreview {
  let title: string | null = null
  const items: FeedbackPreviewItem[] = []
  // 工具调用先记下（tool/call），结果到了（tool/result）再按调用 id 补上
  const calls = new Map<string, { item: Extract<FeedbackPreviewItem, { kind: 'tool' }>; inputTruncated: boolean }>()
  for (const line of log.split('\n')) {
    if (line.trim() === '') continue
    let event: Json | undefined
    try {
      event = object(JSON.parse(line))
    } catch {
      continue
    }
    const data = object(event?.['data'])
    if (data === undefined) continue
    switch (event?.['type']) {
      case 'session/title':
        if (typeof data['title'] === 'string' && data['title'].trim() !== '') title = data['title']
        break
      case 'user/message': {
        const text = clip(textOf(data['content']), PREVIEW_TEXT_MAX)
        // 只有用户亲自发出的算「你的消息」；宿主注入给模型的（运行环境、Skill、提醒等）归为附加的上下文
        if (object(data['source'])?.['kind'] === 'user') {
          const images = blocks(data['content']).filter((block) => block['type'] === 'image').length
          items.push({ kind: 'user', ...text, images })
        } else if (text.text !== '') {
          items.push({ kind: 'context', ...text })
        }
        break
      }
      case 'assistant/message': {
        const text = clip(textOf(object(data['message'])?.['content']), PREVIEW_TEXT_MAX)
        if (text.text !== '') items.push({ kind: 'assistant', ...text })
        break
      }
      case 'tool/call': {
        if (typeof data['callId'] !== 'string') break
        const input = clip(typeof data['arguments'] === 'string' ? data['arguments'] : '', PREVIEW_TOOL_TEXT_MAX)
        const item = { kind: 'tool' as const, name: typeof data['name'] === 'string' ? data['name'] : '', input: input.text, output: '', truncated: input.truncated }
        calls.set(data['callId'], { item, inputTruncated: input.truncated })
        items.push(item)
        break
      }
      case 'tool/result': {
        // 替换（对象形式）只裁剪模型上下文，不是新的执行结果；普通结果带的是 'append'
        if (object(event?.['surfaceOp']) !== undefined) break
        const message = object(data['message'])
        const callId = message?.['toolCallId']
        const call = typeof callId === 'string' ? calls.get(callId) : undefined
        if (call === undefined) break
        const output = clip(textOf(message?.['content']), PREVIEW_TOOL_TEXT_MAX)
        call.item.output = output.text
        call.item.truncated = call.inputTruncated || output.truncated
        break
      }
    }
  }
  return { title, bytes: Buffer.byteLength(log, 'utf8'), items }
}
