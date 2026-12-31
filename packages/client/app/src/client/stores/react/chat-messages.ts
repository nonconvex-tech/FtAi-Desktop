import type { ChatStreamEvent } from '@/services/chat.service'
import type { ChatUserInput, Message } from '@/types'
import { genId, nowMs } from '@/lib/utils'
import { markMessageInterrupted } from '@/lib/chat-interruption'
import {
  appendHandback, appendReasoning, appendSubAgent, appendSubAgentNote, appendTerminalError, appendText, applyToolLifecycle,
  clearRetryStateOnRecovery, finalizeAssistantMessage, setReasoning, setTextPhase, setTextSeq, updateRetryState,
} from '@/lib/chat-stream-blocks'
import { mergeRestoredHistory } from '../session-history'

export interface RunCursor {
  initialUserMessageId?: string
  initialUserObserved?: boolean
  streamingMessageId?: string
  activeTurnId?: string
  operation: 'turn' | 'compaction'
  replayUsed?: Set<string>
}

/** 历史可能先于流里的用户确认返回：用稳定 id 为本机气泡和占位补轮次，保留附件原路径。 */
export function mergeHistory(history: Message[], current: readonly Message[]): Message[] {
  const byClient = new Map<string, Message>(), byItem = new Map<string, Message>()
  for (const message of history) if (message.role === 'user') {
    if (message.clientUserMessageId) byClient.set(message.clientUserMessageId, message)
    byItem.set(message.id, message)
    if (message.backendItemId) byItem.set(message.backendItemId, message)
  }
  const turns = new Map<string, string>()
  const aligned = current.map(message => {
    if (message.role !== 'user') return message
    const host = (message.clientUserMessageId ? byClient.get(message.clientUserMessageId) : undefined)
      ?? byItem.get(message.backendItemId ?? message.id)
    if (!host?.turnId) return message
    turns.set(message.clientUserMessageId ?? message.id, host.turnId)
    return message.turnId ? message : { ...message, turnId: host.turnId, backendItemId: host.backendItemId ?? host.id }
  }).map(message => {
    const turnId = message.responseToClientUserMessageId ? turns.get(message.responseToClientUserMessageId) : undefined
    return message.role === 'assistant' && !message.turnId && turnId ? { ...message, turnId } : message
  })
  return mergeRestoredHistory(history, aligned)
}

/**
 * 写时复制地改一条消息：只有目标消息本身和它的 blocks、steps、items 数组是新的，数组元素与旧快照共享。
 * edit 可以改消息的顶层字段，对这三个数组增删或按下标替换元素，但不得原地修改已有元素或其他嵌套对象。
 * 流式时每个增量都走这里：没改动的 block 与工具条目保持引用，渲染才能跳过它们，大输出和截图也不会被逐次深拷贝。
 */
export function editMessage(messages: readonly Message[], id: string, edit: (message: Message) => void): Message[] {
  return messages.map(message => {
    if (message.id !== id) return message
    const next: Message = { ...message }
    if (message.blocks) next.blocks = [...message.blocks]
    if (message.steps) next.steps = [...message.steps]
    if (message.items) next.items = [...message.items]
    edit(next)
    return next
  })
}

function hasOutput(message: Message) {
  return !!(message.content || message.reasoning || message.blocks?.length || message.steps?.length || message.items?.length || message.turnChanges || message.presentedFiles)
}

/**
 * 发送、跟随和压缩只在取得流的方式上不同，事件全部从这里归并。
 * cursor 属于一次运行；消息属于会话，单轮 done 不表示整段迭代器结束。
 */
export function applyRunEvent(
  sessionId: string, current: readonly Message[], cursor: RunCursor, event: ChatStreamEvent,
  takeInput: (id: string | undefined) => ChatUserInput | undefined, stopped: boolean,
): Message[] {
  let messages = current as Message[]
  const edit = (id: string, update: (message: Message) => void) => { messages = editMessage(messages, id, update) }
  const placeholder = () => cursor.initialUserMessageId === undefined ? undefined : messages.find(message =>
    message.role === 'assistant' && message.responseToClientUserMessageId === cursor.initialUserMessageId)

  function settlePrevious(done: boolean) {
    const previous = messages.find(message => message.id === cursor.streamingMessageId)
    if (!previous || (!cursor.initialUserObserved && previous === placeholder())) return
    if (hasOutput(previous)) edit(previous.id, message => finalizeAssistantMessage(message, done, stopped))
    else messages = messages.filter(message => message !== previous)
    cursor.streamingMessageId = undefined
  }
  function resetAssistant(id: string) {
    edit(id, item => Object.assign(item, { content: '', reasoning: '', steps: [], items: [], blocks: [], status: 'streaming',
      hiddenReasoningStartedAt: undefined, endedAt: undefined, interruption: undefined, retryState: undefined, error: undefined, completedGoalRounds: undefined, turnUsage: undefined }))
    cursor.replayUsed?.add(id)
  }
  function appendAssistant(): string {
    // detach 接手会从轮首重放；自主轮次没有 user-message，也必须复用该轮未消费过的原气泡。
    const existing = cursor.activeTurnId ? messages.find(message => message.role === 'assistant' && message.turnId === cursor.activeTurnId && !cursor.replayUsed?.has(message.id)) : undefined
    if (existing) { resetAssistant(existing.id); cursor.streamingMessageId = existing.id; return existing.id }
    const time = nowMs(), message: Message = {
      id: genId('m-'), sessionId, role: 'assistant', content: '', reasoning: '', steps: [], items: [], blocks: [],
      createdAt: time, lastActivityAt: time, status: 'streaming', operation: cursor.operation, stockCardSnapshotVersion: 1,
      ...(cursor.activeTurnId ? { turnId: cursor.activeTurnId } : {}),
    }
    messages = [...messages, message]
    cursor.streamingMessageId = message.id
    cursor.replayUsed?.add(message.id)
    return message.id
  }
  function target(): string {
    return cursor.streamingMessageId && messages.some(message => message.id === cursor.streamingMessageId)
      ? cursor.streamingMessageId : appendAssistant()
  }
  function placeBreak(message: Message | undefined, create: () => Message, turnId: string, initial: boolean) {
    settlePrevious(true)
    if (!message) {
      message = create()
      const index = !cursor.initialUserObserved && cursor.initialUserMessageId !== undefined
        ? messages.findIndex(item => item.role === 'user' && item.clientUserMessageId === cursor.initialUserMessageId) : -1
      messages = [...messages]
      messages.splice(index < 0 ? messages.length : index, 0, message)
    }
    edit(message.id, item => { item.turnId = turnId })
    let assistant = initial ? placeholder() : undefined
    if (!assistant) {
      const index = messages.findIndex(item => item.id === message!.id), next = messages[index + 1]
      // 历史已显示过这一段时，跟随重放从段首重建，避免把完整文本再追加一次。
      if (next?.role === 'assistant' && next.turnId === turnId) {
        assistant = next
        resetAssistant(next.id)
      } else {
        const id = appendAssistant(), inserted = messages.find(item => item.id === id)!
        messages = messages.filter(item => item.id !== id)
        messages = [...messages.slice(0, index + 1), inserted, ...messages.slice(index + 1)]
        assistant = inserted
      }
    }
    edit(assistant.id, item => {
      item.turnId = turnId; item.operation = cursor.operation
      item.responseToClientUserMessageId = message!.role === 'user' ? message!.clientUserMessageId ?? message!.id : undefined
    })
    if (initial) cursor.initialUserObserved = true
    cursor.replayUsed?.add(assistant.id)
    cursor.streamingMessageId = assistant.id
    cursor.activeTurnId = turnId
    return message.id
  }

  if (event.type === 'turn-output') return messages
  if (event.type === 'turn-started') {
    if (cursor.activeTurnId !== event.turnId) { settlePrevious(false); cursor.replayUsed = new Set() }
    cursor.activeTurnId = event.turnId; cursor.operation = event.operation
    return messages
  }
  if (event.type === 'user-message') {
    const existing = messages.find(message => message.role === 'user' && (
      (event.clientUserMessageId !== undefined && message.clientUserMessageId === event.clientUserMessageId)
      || message.backendItemId === event.itemId || message.id === event.itemId))
    const input = takeInput(event.clientUserMessageId) ?? event.input
    const initial = cursor.initialUserMessageId !== undefined && event.clientUserMessageId === cursor.initialUserMessageId
    const id = placeBreak(existing, () => ({
      ...structuredClone(input), id: event.clientUserMessageId ?? event.itemId, clientUserMessageId: event.clientUserMessageId,
      sessionId, role: 'user', createdAt: nowMs(), status: 'done',
    }), event.turnId, initial)
    edit(id, message => { message.backendItemId = event.itemId })
    return messages
  }
  if (event.type === 'schedule-note') {
    placeBreak(messages.find(message => message.id === event.itemId), () => ({
      id: event.itemId, sessionId, role: 'system', createdAt: nowMs(), status: 'done',
      content: event.reminders.map(reminder => reminder.prompt).join('\n\n'),
      systemNote: { kind: 'schedule', scheduleIds: event.reminders.map(reminder => reminder.scheduleId), deliveryId: event.deliveryId },
    }), event.turnId, false)
    return messages
  }

  const id = target()
  edit(id, message => {
    if (event.type !== 'retrying' && event.type !== 'error' && event.type !== 'interrupted') clearRetryStateOnRecovery(message)
    message.lastActivityAt = nowMs()
    switch (event.type) {
      case 'step-start': (message.steps ??= []).push(structuredClone(event.step)); break
      case 'step-end': {
        const steps = message.steps ?? [], index = steps.findIndex(step => step.id === event.stepId)
        if (index >= 0) steps[index] = { ...steps[index]!, status: event.status, result: event.result, error: event.error, endedAt: nowMs() }
        break
      }
      case 'text-delta': message.hiddenReasoningStartedAt = undefined; message.content += event.delta; appendText(message.blocks ??= [], event.delta, event.itemId, event.phase); break
      case 'text-phase': setTextPhase(message.blocks ?? [], event.itemId, event.phase); break
      case 'text-settled': setTextSeq(message.blocks ?? [], event.itemId, event.seq); break
      case 'reasoning-delta': message.hiddenReasoningStartedAt = undefined; message.reasoning = (message.reasoning ?? '') + event.delta; appendReasoning(message.blocks ??= [], event.itemId, event.delta, event.startedAt); break
      case 'reasoning-full': message.hiddenReasoningStartedAt = undefined; if (event.text && !message.reasoning) message.reasoning = event.text; setReasoning(message.blocks ??= [], event.itemId, event.text, event.startedAt, event.endedAt); break
      case 'stream-activity':
        if (event.kind === 'reasoning') message.hiddenReasoningStartedAt ??= event.startedAt ?? nowMs()
        break
      case 'tool-lifecycle':
        if (event.event.stage !== 'discarded') message.hiddenReasoningStartedAt = undefined
        applyToolLifecycle(message.blocks ??= [], structuredClone(event.event))
        break
      case 'retrying': updateRetryState(message, event); break
      case 'interrupted': markMessageInterrupted(message, event.cause ?? (stopped ? 'user' : 'backend'), event.endedAt); break
      case 'error': appendTerminalError(message, structuredClone(event.error)); break
      case 'goal-completed': message.completedGoalRounds = event.rounds; break
      case 'subagent-started': appendSubAgent(message.blocks ??= [], event.sessionId, event.label); break
      // 子 agent 的回报与结束是这一轮轨迹里的一步，记进当前的助手消息，不切段（与历史还原一致）
      case 'subagent-note': appendSubAgentNote(message.blocks ??= [], { itemId: event.itemId, subAgentSessionId: event.subAgentSessionId, event: event.event, text: event.text }); break
      // Orchestrator 的交回同样是轨迹里的一步；交出由 exit_plan_mode 那一行表示，这里不记
      case 'orchestrator-note': if (event.form === 'handback') appendHandback(message.blocks ??= [], { itemId: event.itemId, text: event.text, ...(event.requested ? { requested: true } : {}) }); break
      case 'done':
        // 手动压缩没有工具生命周期事件时仍保留完成标记；自动压缩使用宿主给的原条目。
        if (cursor.operation === 'compaction' && !message.blocks?.length) message.blocks = [{ type: 'tool', item: { type: 'contextCompaction', id: genId('compact-'), status: 'completed' } }]
        finalizeAssistantMessage(message, true, false); break
    }
    if (event.type === 'interrupted' || event.type === 'error') finalizeAssistantMessage(message, false, stopped)
    if ((event.type === 'done' || event.type === 'interrupted' || event.type === 'error') && event.turnUsage) message.turnUsage = structuredClone(event.turnUsage)
  })
  if (event.type === 'done' || event.type === 'interrupted' || event.type === 'error') {
    cursor.streamingMessageId = undefined
    cursor.activeTurnId = undefined
  }
  return messages
}
