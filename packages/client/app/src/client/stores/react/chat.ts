import { createStore } from 'zustand/vanilla'
import type { ChatService, ChatStreamEvent, ChatStreamOptions, SessionQueue } from '@/services/chat.service'
import type { Message, TurnOutput, ChatTodo } from '@/types'
import { ChatError, isMessageBlocked } from '@/lib/chat-error'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { reconcileStaleMessages } from '@/lib/chat-interruption'
import { finalizeAssistantMessage } from '@/lib/chat-stream-blocks'
import { applyTurnOutput, assistantForTurn } from '@/lib/turn-outputs'
import { cloneQueuedMessagePayload, type QueuedMessage, type QueuedMessagePayload } from '@/lib/message-queue'
import type { ReactWorkspace } from './workspace'
import { applyRunEvent, editMessage, mergeHistory, type RunCursor } from './chat-messages'
import type { ChatQuestionRequest } from '@/services/chat.service'
import type { QuestionResolution } from './question-form'
import { genId } from '@/lib/utils'
import { restoreWorktreeFailureMessages } from '@/lib/worktree-failure'

export type ChatReadService = Pick<ChatService, 'loadHistory' | 'followSession' | 'onSessionRunning' | 'hasUnseenRun' | 'watchQueue' | 'watchTurnOutputs' | 'watchTodos'>
interface ChatSessionState {
  history: 'idle' | 'loading' | 'loaded' | 'error'
  todos: readonly ChatTodo[]
  historyError: unknown
  running: boolean
  stopping: boolean
  operation?: 'turn' | 'compaction'
  /** Orchestrator 会话这一轮的阶段：每一轮从规划开始，交给执行模型之后是执行，交回之后又是规划。只在运行中有意义。 */
  orchestratorPhase?: 'planning' | 'executing'
  streamingMessageId?: string
  runError: unknown
  queue: { running: boolean; items: readonly QueuedMessage[] }
  /** 仍在宿主队列里的插话，显示「未读」并允许撤回。 */
  unread: readonly QueuedMessage[]
  /** 宿主已取走、正式消息还没显示的本机插话，只保留气泡。 */
  claimed: readonly QueuedMessage[]
}
interface Run {
  controller: AbortController
  detachController: AbortController
  cursor: RunCursor
  source: 'local' | 'follow'
  resumeFollowing?: boolean
  detached: Promise<void>
  detach(): void
  cancelled: boolean
  iterator?: AsyncGenerator<ChatStreamEvent, void, void>
}
const emptyState = (): ChatSessionState => ({ history: 'idle', todos: [], historyError: null, running: false, stopping: false, runError: null, queue: { running: false, items: [] }, unread: [], claimed: [] })
/** 除当前会话与运行中/活跃侧聊会话外，最多保留的冷会话 watch 数量（按最近访问 LRU 淘汰）。 */
const MAX_COLD_WATCHED = 3

/** 一轮对话完成的终态事件。 */
export type ChatTurnDone = Extract<ChatStreamEvent, { type: 'done' }>

/**
 * 按需拥有会话历史、队列/产出订阅与运行记录，不在组件或当前页面上持有流。
 * 后台跟随由真实执行器放行；发送编排也复用 consume，不另开一套消息归并。
 * `onTurnDone` 在流里的一轮对话完成时调用（埋点用），手动压缩不算。
 */
export function createChat(workspace: ReactWorkspace, service: ChatReadService, onInterrupted: (id: string) => void = () => {}, allowSide: (id: string) => boolean = () => true, onTurnDone: (id: string, done: ChatTurnDone) => void = () => {}) {
  const lifetime = createLifetime(error => logger.error('[react:chat] cleanup failed', error))
  const store = createStore<{ sessions: ReadonlyMap<string, ChatSessionState>; followingEnabled: boolean }>(() => ({ sessions: new Map(), followingEnabled: false }))
  const histories = new Map<string, Promise<boolean>>()
  const watched = new Map<string, ReturnType<typeof createLifetime>>()
  const outputs = new Map<string, Map<string, { turnId: string; output: TurnOutput }>>()
  const payloads = new Map<string, Map<string, { input: QueuedMessagePayload; onSuccess?: () => void; putBack?: () => boolean }>>()
  const runs = new Map<string, Run>()
  const pendingRuns = new Set<string>()
  let connected = false

  function patch(id: string, update: Partial<ChatSessionState>) {
    if (lifetime.disposed) return
    store.setState(state => {
      const before = state.sessions.get(id)
      // 正文增量不改变运行元数据；保留快照，避免每个 token 再唤醒运行控件及其 effects。
      if (before && (Object.keys(update) as (keyof ChatSessionState)[]).every(key => Object.is(before[key], update[key]))) return state
      return { sessions: new Map(state.sessions).set(id, { ...(before ?? emptyState()), ...update }) }
    })
  }
  function available(id: string) { const session = workspace.getSession(id); return !lifetime.disposed && !!session && !session.pending && (session.ephemeralKind !== 'sideChat' || allowSide(id)) }
  function takeInput(id: string, messageId: string | undefined) {
    if (messageId === undefined) return undefined
    const input = payloads.get(id)?.get(messageId)?.input
    payloads.get(id)?.delete(messageId)
    // 正式消息和撤回确认都可能先于队列推送到达，按同一个输入 id 清理临时气泡。
    const state = store.getState().sessions.get(id)
    if (state) {
      const matches = (item: QueuedMessage) => item.clientUserMessageId === messageId
      if (state.unread.some(matches)) patch(id, { unread: state.unread.filter(item => !matches(item)) })
      else if (state.claimed.some(matches)) patch(id, { claimed: state.claimed.filter(item => !matches(item)) })
    }
    return input
  }
  /**
   * 安置一轮丢掉的用户消息，不能让用户写的内容消失：排队与插话被插件拦下时放回输入框；放不回的、别的窗口发的和因失败丢掉的
   * 补成对话里的气泡。首发的气泡本来就在对话里。返回这次错误是否显示在对话里：内容都放回了输入框、这一轮又没有输出时，
   * 对话里没有可以挂错误的地方，改为显示在输入框上方。
   */
  function settleDropped(id: string, run: Run, event: Extract<ChatStreamEvent, { type: 'error' }>) {
    let inChat = run.cursor.streamingMessageId !== undefined
    for (const { clientUserMessageId, input } of event.dropped ?? []) {
      if (clientUserMessageId === run.cursor.initialUserMessageId) { inChat = true; continue }
      if (isMessageBlocked(event.error) && payloads.get(id)?.get(clientUserMessageId)?.putBack?.()) { takeInput(id, clientUserMessageId); continue }
      inChat = true
      workspace.updateMessages(id, messages => applyRunEvent(id, messages, run.cursor, { type: 'user-message', itemId: clientUserMessageId, clientUserMessageId,
        turnId: run.cursor.activeTurnId ?? '', input }, messageId => takeInput(id, messageId), false))
    }
    if (inChat) return true
    run.cursor.activeTurnId = undefined
    patch(id, { runError: new ChatError(event.error) })
    return false
  }
  /**
   * 只有还在队列里的插话能撤回。出队到正式气泡出现之间可能还在等插件或流式事件，保留本机输入，
   * 但不能继续标未读。若宿主将它放回队列，重新以队列为准。空闲首发已有气泡，不再重复显示。
   */
  function steeringView(id: string, view: ChatSessionState['queue']) {
    const shown = new Set(workspace.messages.get(id).flatMap(message => message.role === 'user' && message.clientUserMessageId !== undefined ? [message.clientUserMessageId] : []))
    const unread = view.items.filter(item => item.steering && (item.clientUserMessageId === undefined || !shown.has(item.clientUserMessageId)))
    const previous = store.getState().sessions.get(id)
    const present = new Set(view.items.map(item => item.id))
    const claimed = view.running && previous ? [...previous.claimed, ...previous.unread].filter(item => !present.has(item.id)
      && item.clientUserMessageId !== undefined && !shown.has(item.clientUserMessageId) && payloads.get(id)?.has(item.clientUserMessageId)) : []
    return { unread, claimed }
  }
  function hasPendingSteers(id: string) {
    const state = store.getState().sessions.get(id)
    return !!(state?.unread.length || state?.claimed.length)
  }
  function queueView(id: string, queue: SessionQueue): ChatSessionState['queue'] {
    return { running: queue.running, items: queue.items.map(prompt => ({
      id: prompt.id, clientUserMessageId: prompt.clientUserMessageId, steering: prompt.steering,
      payload: cloneQueuedMessagePayload((prompt.clientUserMessageId === undefined ? undefined : payloads.get(id)?.get(prompt.clientUserMessageId)?.input)
        ?? { ...prompt.input, editorContent: prompt.input.content }),
    })) }
  }
  /**
   * 发送后马上停止：宿主没把输入写进对话，它还在宿主的队列里。本机气泡与助手占位撤下，由队列卡片显示和处理（payload 留着）。
   * 只在宿主与本机都不在运行时才算停着；运行中气泡本来就先于宿主的记录显示。
   */
  function settleParked(id: string) {
    const queue = store.getState().sessions.get(id)?.queue, messages = workspace.messages.get(id)
    if (lifetime.disposed || runs.has(id) || !queue || queue.running || !workspace.getSession(id)) return
    const queued = new Set(queue.items.map(item => item.clientUserMessageId))
    const parked = new Set(messages.filter(message => message.role === 'user' && !message.turnId && !!message.clientUserMessageId && queued.has(message.clientUserMessageId)).map(message => message.clientUserMessageId))
    if (parked.size) workspace.updateMessages(id, current => current.filter(message => message.turnId || !parked.has(message.role === 'user' ? message.clientUserMessageId : message.responseToClientUserMessageId)))
  }
  function replayOutputs(id: string) {
    const cached = outputs.get(id)
    if (!cached?.size) return
    workspace.updateMessages(id, messages => {
      let next = messages as Message[]
      for (const { turnId, output } of cached.values()) {
        const message = assistantForTurn(next, turnId)
        if (!message) continue
        // 插话/提示把同轮切成新段后，已到达的轮次产出也移到最后一段，不能出现两份卡片。
        // 仅在实际清理旧段产出时才复制数组，避免无变化时破坏引用稳定并触发多余的同步渲染。
        let stripped: Message[] | undefined
        for (let index = 0; index < next.length; index += 1) {
          const previous = next[index]!
          if (previous === message || previous.role !== 'assistant' || previous.turnId !== turnId) continue
          let replacement: Message | undefined
          if (output.kind === 'changes' && previous.turnChanges && previous.turnChanges.seq <= output.changes.seq) {
            replacement = { ...previous, turnChanges: undefined }
          } else if (output.kind === 'presented' && previous.presentedFiles?.some(file => file.seq === output.seq)) {
            replacement = { ...previous, presentedFiles: previous.presentedFiles.filter(file => file.seq !== output.seq) }
          } else if (output.kind === 'stockCard' && previous.stockCardSnapshots?.some(card => card.cardId === output.snapshot.cardId)) {
            replacement = { ...previous, stockCardSnapshots: previous.stockCardSnapshots.filter(card => card.cardId !== output.snapshot.cardId) }
          }
          if (replacement) {
            stripped ??= [...next]
            stripped[index] = replacement
          }
        }
        if (stripped) next = stripped
        const updated = structuredClone(message)
        applyTurnOutput(updated, output)
        if (JSON.stringify(updated) !== JSON.stringify(message)) next = next.map(item => item === message ? updated : item)
      }
      return next
    })
  }
  function receiveOutput(id: string, turnId: string, output: TurnOutput) {
    let cache = outputs.get(id)
    if (!cache) outputs.set(id, cache = new Map())
    const key = JSON.stringify([turnId, output.kind, output.kind === 'stockCard' ? output.snapshot.cardId : output.kind === 'presented' ? output.seq : 'changes'])
    const previous = cache.get(key)?.output
    if (previous?.kind === 'stockCard' || (previous?.kind === 'changes' && output.kind === 'changes' && previous.changes.seq > output.changes.seq)
      || JSON.stringify(previous) === JSON.stringify(output)) return
    cache.set(key, { turnId, output: structuredClone(output) })
    // 产出可能先于历史/助手消息到达，保留到目标出现；轮末以后仍由会话所有者接收。
    replayOutputs(id)
  }
  function touchWatched(id: string) {
    const owner = watched.get(id)
    if (!owner) return
    watched.delete(id)
    watched.set(id, owner)
  }
  function isProtectedWatch(id: string, keep?: string) {
    if (id === keep || id === workspace.store.getState().currentSessionId) return true
    if (runs.has(id) || pendingRuns.has(id) || histories.has(id)) return true
    const session = workspace.getSession(id)
    if (session?.ephemeralKind === 'sideChat' && allowSide(id)) return true
    const state = store.getState().sessions.get(id)
    if (state?.running || state?.queue.running) return true
    if (!session?.archived && (state?.queue.items.length ?? 0) > 0) return true
    return false
  }
  function evictCold(id: string) {
    watched.get(id)?.dispose()
    watched.delete(id)
    histories.delete(id)
    outputs.delete(id)
    payloads.delete(id)
  }
  function pruneWatched(keep?: string) {
    if (lifetime.disposed || watched.size === 0) return
    const cold: string[] = []
    for (const id of watched.keys()) {
      if (isProtectedWatch(id, keep)) continue
      if (workspace.getSession(id)?.archived) {
        evictCold(id)
        continue
      }
      cold.push(id)
    }
    const excess = cold.length - MAX_COLD_WATCHED
    for (let index = 0; index < excess; index += 1) evictCold(cold[index]!)
  }
  function watch(id: string) {
    if (!available(id)) return
    if (watched.has(id)) { touchWatched(id); return }
    const owner = createLifetime(error => logger.error('[react:chat] session cleanup failed', { sessionId: id, error }))
    watched.set(id, owner)
    try {
      owner.add(service.watchQueue(id, queue => {
        if (lifetime.disposed || owner.disposed) return
        const view = queueView(id, queue)
        patch(id, { queue: view, ...steeringView(id, view) })
        settleParked(id)
      }))
      owner.add(service.watchTodos(id, todos => {
        if (lifetime.disposed || owner.disposed) return
        // 侧聊带着分叉那一刻主对话的待办，宿主到它自己的第一轮开始才清空；还没有自己的消息时收到的都不是它的
        const inherited = workspace.getSession(id)?.ephemeralKind === 'sideChat' && !workspace.messages.get(id).length
        patch(id, { todos: inherited ? [] : structuredClone(todos) })
      }))
      owner.add(service.watchTurnOutputs(id, (turnId, output) => { if (!lifetime.disposed && !owner.disposed) receiveOutput(id, turnId, output) }))
    } catch (error) {
      watched.delete(id); owner.dispose()
      throw error
    }
    pruneWatched(id)
  }
  function ensureHistory(id: string): Promise<boolean> {
    if (lifetime.disposed || !workspace.getSession(id)) return Promise.resolve(false)
    if (workspace.getSession(id)?.ephemeralKind === 'sideChat' && !allowSide(id)) return Promise.resolve(false)
    const session = workspace.getSession(id)!
    const alreadyLoaded = store.getState().sessions.get(id)?.history === 'loaded'
    if (alreadyLoaded && (session.pending || watched.has(id))) {
      if (watched.has(id)) touchWatched(id)
      return Promise.resolve(true)
    }
    const pending = histories.get(id)
    if (pending) return pending
    if (session.pending) { patch(id, { history: 'loaded' }); return Promise.resolve(true) }
    // 先占位再调用服务：同一会话只允许一个不可取消的历史读取，切会话不能覆盖它的目标。
    // 若此前已被 LRU 退订，切回时透明重连 watch 并刷新历史，不把已加载状态闪回 loading。
    const request = Promise.resolve().then(async () => {
      if (!available(id)) return false
      try {
        watch(id)
        const history = structuredClone(await service.loadHistory(session))
        if (!available(id) || histories.get(id) !== request) return false
        reconcileStaleMessages(history)
        workspace.updateMessages(id, current => mergeHistory(history, current))
        // 未提交到宿主的 worktree 首轮请求只能从本机失败记录补回，不能重启后只剩阻塞而没有气泡。
        const restored = structuredClone(workspace.getSession(id)!), messages = [...workspace.messages.get(id)]
        if (restoreWorktreeFailureMessages(restored, messages)) {
          workspace.updateLocal(id, { worktreeCreationFailure: restored.worktreeCreationFailure })
          workspace.updateMessages(id, () => messages)
        }
        replayOutputs(id)
        patch(id, { history: 'loaded', historyError: null })
        return true
      } catch (error) {
        if (available(id) && histories.get(id) === request) {
          if (!alreadyLoaded) patch(id, { history: 'error', historyError: error })
          logger.warn('[react:chat] history failed', { sessionId: id, error })
        }
        return false
      } finally {
        if (histories.get(id) === request) histories.delete(id)
        pruneWatched(id)
      }
    })
    histories.set(id, request)
    if (!alreadyLoaded) patch(id, { history: 'loading', historyError: null })
    return request
  }
  function detach(id: string) {
    const run = runs.get(id)
    if (!run) return
    run.cancelled = true
    run.detachController.abort()
    run.detach()
    // 独立 detach 立即唤醒服务层 pending next 并退订；return 只负责正常关闭迭代器，不触发 stop。
    void run.iterator?.return().catch(error => { if (!lifetime.disposed) logger.warn('[react:chat] closing iterator failed', { sessionId: id, error }) })
  }
  function follow(id: string): Promise<boolean> {
    if (!store.getState().followingEnabled || !available(id) || runs.has(id)) return Promise.resolve(false)
    pendingRuns.delete(id)
    return consume(id, options => service.followSession(id, options), { source: 'follow' })
  }
  function followUnseen(id: string) {
    if (!store.getState().followingEnabled || !available(id) || runs.has(id)) return
    if (service.hasUnseenRun(id)) void follow(id)
    else pendingRuns.delete(id)
  }
  function consume(
    id: string, open: (options: ChatStreamOptions) => AsyncGenerator<ChatStreamEvent, void, void>,
    options: { initialUserMessageId?: string; operation?: 'turn' | 'compaction'; source?: 'local' | 'follow' } = {},
  ): Promise<boolean> {
    if (!available(id) || runs.has(id)) return Promise.resolve(false)
    let release!: () => void
    const run: Run = { controller: new AbortController(), detachController: new AbortController(), source: options.source ?? 'local', cancelled: false,
      cursor: { operation: options.operation ?? 'turn', initialUserMessageId: options.initialUserMessageId,
        streamingMessageId: options.initialUserMessageId === undefined ? undefined : workspace.messages.get(id).find(message =>
          message.role === 'assistant' && message.responseToClientUserMessageId === options.initialUserMessageId)?.id },
      detached: new Promise(resolve => { release = resolve }), detach: () => release(),
    }
    // 必须在首次 await 前占用，连续通知和发送/压缩不能为同一会话打开第二段流。
    runs.set(id, run)
    patch(id, { running: true, stopping: false, runError: null, operation: run.cursor.operation })
    return (async () => {
      let progressed = false, failed = false, completed = false, lastDone = false, lastError = false
      let userTurn: { turnId: string; success?: () => void } | undefined
      try {
        watch(id)
        // 跟随先等宿主历史读完：历史读完才记下交付位置，跟随只从还没结束的那一轮补放。先开流会从会话开头重放，
        // 已结束的轮次被重建一遍，时长按重放时刻收口、已答完的提问卡丢失（启动或重载时本机快照先于历史显示）。
        // 运行已在上面同步占住，等待期间的停止照常生效（流打开时宿主收到停止）；历史读失败也照常跟随。
        if (run.source === 'follow' && store.getState().sessions.get(id)?.history !== 'loaded') await ensureHistory(id)
        if (run.cancelled || lifetime.disposed || runs.get(id) !== run) return false
        run.iterator = open({ stop: run.controller.signal, detach: run.detachController.signal })
        while (!run.cancelled && !lifetime.disposed) {
          const result = await Promise.race([run.iterator.next(), run.detached.then(() => null)])
          if (run.cancelled || lifetime.disposed || runs.get(id) !== run || !workspace.getSession(id)) break
          if (result === null || result.done) { completed = true; break }
          const event = result.value
          if (event.type !== 'error') progressed = true
          if (event.type === 'turn-started' || event.type === 'interrupted') { lastDone = false; lastError = false }
          if (event.type === 'error') { lastDone = false; lastError = true }
          if (event.type === 'done') { lastDone = true; lastError = false }
          // 一条流能跨多轮。仅认本窗口主动提交、宿主确认的本轮首条输入；跟随补放、自动任务及中途插话均不能冒充手动发起。
          if (event.type === 'turn-started') {
            userTurn = run.source === 'local' && event.operation === 'turn' ? { turnId: event.turnId } : undefined
          } else if (event.type === 'user-message' && userTurn && !userTurn.success) {
            const success = event.clientUserMessageId && payloads.get(id)?.get(event.clientUserMessageId)?.onSuccess
            if (success && userTurn.turnId === event.turnId) userTurn.success = success
            else userTurn = undefined
          } else if (event.type === 'schedule-note' || event.type === 'interrupted' || event.type === 'error' || event.type === 'done') {
            if (event.type === 'done' && userTurn?.turnId === event.messageId && !run.controller.signal.aborted) userTurn.success?.()
            userTurn = undefined
          }
          // 跟随只补放还没结束的那一轮，这里的完成都是刚发生的，不会把历史轮次再报一遍
          if (event.type === 'done' && run.cursor.operation === 'turn') onTurnDone(id, event)
          if (event.type === 'turn-started') patch(id, { orchestratorPhase: 'planning' })
          if (event.type === 'orchestrator-note') patch(id, { orchestratorPhase: event.form === 'handoff' ? 'executing' : 'planning' })
          if (event.type === 'error' && event.dropped && !settleDropped(id, run, event)) continue
          if (event.type === 'turn-output') receiveOutput(id, event.turnId, event.output)
          else {
            const beforeTarget = run.cursor.streamingMessageId
            // 正文、思考、活性心跳与运行中工具的增量按帧合并发布（写入立即生效）；其余事件立即发布，并带上之前积压的增量。
            const delta = event.type === 'text-delta' || event.type === 'reasoning-delta' || event.type === 'stream-activity' || (event.type === 'tool-lifecycle' && event.event.stage === 'updated')
            workspace.updateMessages(id, messages => applyRunEvent(id, messages, run.cursor, event, messageId => takeInput(id, messageId), run.controller.signal.aborted), delta)
            if (!beforeTarget || event.type === 'user-message' || event.type === 'schedule-note') replayOutputs(id)
            patch(id, { operation: run.cursor.operation, streamingMessageId: run.cursor.streamingMessageId })
          }
        }
      } catch (error) {
        failed = true; lastDone = false
        if (!lifetime.disposed && !run.cancelled && !run.controller.signal.aborted) {
          patch(id, { runError: error })
          logger.warn('[react:chat] run failed', { sessionId: id, source: run.source, error })
        }
      } finally {
        if (!completed && !run.cancelled) void run.iterator?.return().catch(error => {
          if (!lifetime.disposed) logger.warn('[react:chat] iterator cleanup failed', { sessionId: id, error })
        })
        if (runs.get(id) === run) {
          // 失败/显式停止才取消该会话的交互；仅退出本地跟随或卸载不能替用户答复。
          if (!lifetime.disposed && !run.cancelled && !lastDone) onInterrupted(id)
          runs.delete(id)
          if (!lifetime.disposed && workspace.getSession(id)) {
            // 输入尚未被宿主确认就停止/失败时，最初的助手占位也必须收口，不能留下永久 loading。
            const placeholder = run.cursor.initialUserMessageId !== undefined && !run.cursor.initialUserObserved
              ? workspace.messages.get(id).find(message => message.role === 'assistant' && message.responseToClientUserMessageId === run.cursor.initialUserMessageId)?.id : undefined
            for (const target of run.cancelled ? [] : new Set([run.cursor.streamingMessageId, placeholder])) if (target) workspace.updateMessages(id, messages =>
              editMessage(messages, target, message => finalizeAssistantMessage(message, false, run.controller.signal.aborted)))
            patch(id, { running: false, stopping: false, streamingMessageId: undefined, operation: undefined })
            settleParked(id)
          }
        }
      }
      // done 只结束一轮；迭代器结束以后再补跟紧接着开始的运行。失败（含流内以 error 事件收尾）或无进展不自旋重试：
      // 远端设备断线时 followRun 会把 disconnected 转为 error 事件正常结束，此时宿主目录仍可能残留 running=true，
      // 立即补跟会在断线态同步微任务 reject 形成永不退出微任务队列的死循环。
      // 失败后宿主会接着发没读到的插话。新一轮可能已经取走输入，正式消息还没到，也要补跟。
      if (!failed && (!lastError || hasPendingSteers(id)) && !run.cancelled && !run.controller.signal.aborted && progressed) followUnseen(id)
      // 同栈关闭再启用时，sync 仍会看到旧流占用；等它退出后补接，普通 cancelLocal 不自行恢复。
      if (run.resumeFollowing) followUnseen(id)
      pruneWatched()
      return !failed && !run.cancelled && !lifetime.disposed
    })()
  }
  function sync(scanAll = true) {
    if (lifetime.disposed || !workspace.store.getState().ready) return
    const current = workspace.store.getState().currentSessionId
    if (current) {
      touchWatched(current)
      void ensureHistory(current)
    }
    for (const id of pendingRuns) {
      if (workspace.getSession(id)?.ephemeralKind === 'sideChat' && !allowSide(id)) pendingRuns.delete(id)
      else void follow(id)
    }
    // 只在目录/就绪变化时检查全目录；普通切会话仅检查目标会话，避免每次点击全量扫描。
    if (scanAll) {
      for (const id of [...workspace.store.getState().sessionIds, ...workspace.store.getState().sideChatIds]) followUnseen(id)
    } else if (current) {
      followUnseen(current)
    }
    for (const id of store.getState().sessions.keys()) if (!workspace.getSession(id) || (workspace.getSession(id)?.ephemeralKind === 'sideChat' && !allowSide(id))) {
      detach(id); runs.delete(id); watched.get(id)?.dispose(); watched.delete(id); histories.delete(id); outputs.delete(id); payloads.delete(id); pendingRuns.delete(id)
      store.setState(state => { const sessions = new Map(state.sessions); sessions.delete(id); return { sessions } })
    }
    pruneWatched()
  }

  return {
    store, ensureHistory, consume, followUnseen,
    releaseSession(id: string) {
      detach(id); runs.delete(id); watched.get(id)?.dispose(); watched.delete(id); histories.delete(id); outputs.delete(id); payloads.delete(id); pendingRuns.delete(id)
      store.setState(state => { const sessions = new Map(state.sessions); sessions.delete(id); return { sessions } })
    },
    attachQuestion(request: ChatQuestionRequest): boolean {
      const id = runs.get(request.sessionId)?.cursor.streamingMessageId
      if (!id || lifetime.disposed || !workspace.messages.get(request.sessionId).some(message => message.id === id)) return false
      workspace.updateMessages(request.sessionId, messages => editMessage(messages, id, message => {
        const blocks = message.blocks ??= []
        if (!blocks.some(block => block.type === 'userInput' && block.requestId === request.id && !block.decided))
          blocks.push({ type: 'userInput', blockId: genId('ui-'), requestId: request.id, questions: structuredClone(request.questions) })
      }))
      return true
    },
    /** 答复没送到（远程设备断开）：提问回到待答，去掉 {@link resolveQuestion} 记下的结果，用户可以再答。 */
    reopenQuestion(request: ChatQuestionRequest) {
      if (lifetime.disposed) return
      const answered = (block: NonNullable<Message['blocks']>[number]) => block.type === 'userInput' && block.requestId === request.id && !!block.decided
      workspace.updateMessages(request.sessionId, messages => {
        if (!messages.some(message => message.blocks?.some(answered))) return messages as Message[]
        return messages.map(message => {
          if (!message.blocks?.some(answered)) return message
          return { ...message, blocks: message.blocks.map(block => {
            if (!answered(block) || block.type !== 'userInput') return block
            const { decided: _decided, answers: _answers, continued: _continued, interrupted: _interrupted, ...pending } = block
            return pending
          }) }
        })
      })
    },
    /** 宿主报了运行但本地跟随还没开始，或已开始但还没收到流式消息；提问要等它接上才能挂到消息上。 */
    awaitsRun(id: string): boolean {
      if (lifetime.disposed) return false
      const run = runs.get(id)
      return run ? !run.cursor.streamingMessageId : pendingRuns.has(id)
    },
    resolveQuestion(request: ChatQuestionRequest, resolution: QuestionResolution) {
      if (lifetime.disposed) return
      workspace.updateMessages(request.sessionId, messages => {
        if (!messages.some(message => message.blocks?.some(block => block.type === 'userInput' && block.requestId === request.id && !block.decided))) return messages as Message[]
        return messages.map(message => {
          if (!message.blocks?.some(block => block.type === 'userInput' && block.requestId === request.id && !block.decided)) return message
          return { ...message, blocks: message.blocks.map(block => block.type === 'userInput' && block.requestId === request.id && !block.decided
            ? { ...block, ...structuredClone(resolution) } : block) }
        })
      })
    },
    connect() {
      if (connected || lifetime.disposed) return
      connected = true
      try {
        lifetime.add(service.onSessionRunning(id => {
          if (lifetime.disposed || workspace.isReleasedSideChat(id) || (workspace.getSession(id)?.ephemeralKind === 'sideChat' && !allowSide(id))) return
          // 在跟的流本身就接着这段运行，不记待补：停止后没有 followUnseen 清它，下一次目录变化会白起一段跟随，
          // 把宿主已空闲的会话短暂标成运行中，正好让编辑重发的接替判成占用。已解绑的旧流不再交付，仍要记。
          const run = runs.get(id)
          if (run && !run.cancelled) return
          pendingRuns.add(id); void follow(id)
        }))
        lifetime.add(workspace.store.subscribe((next, before) => {
          // 草稿以同一 id 转正时列表 id 不变，早到的宿主运行通知仍须补接；普通消息更新不扫全目录。
          const becameAvailable = next.sessions !== before.sessions && pendingRuns.size > 0 && [...pendingRuns].some(id =>
            next.sessions.has(id) && !next.sessions.get(id)!.pending && (!before.sessions.has(id) || before.sessions.get(id)!.pending))
          const archivedWatched = next.sessions !== before.sessions && watched.size > 0 && [...watched.keys()].some(id =>
            next.sessions.get(id)?.archived && !before.sessions.get(id)?.archived)
          const catalogChanged = becameAvailable || next.ready !== before.ready || next.sessionIds !== before.sessionIds || next.sideChatIds !== before.sideChatIds
          if (catalogChanged) sync(true)
          else if (next.currentSessionId !== before.currentSessionId) sync(false)
          else if (archivedWatched) pruneWatched()
        }))
        sync()
      } catch (error) { lifetime.dispose(); throw error }
    },
    /** F2.5 在执行依赖到齐后启用；关闭只退出本地 follow，不取消宿主。 */
    setFollowingEnabled(enabled: boolean) {
      if (lifetime.disposed || store.getState().followingEnabled === enabled) return
      store.setState({ followingEnabled: enabled })
      if (!enabled) for (const [id, run] of runs) { if (run.source === 'follow') detach(id) }
      else {
        for (const run of runs.values()) if (run.source === 'follow' && run.cancelled) run.resumeFollowing = true
        sync()
      }
    },
    /** 显式停止才触发 stop，队列留在宿主；不把取消本地跟随当成停止。 */
    stop(id: string) {
      // 队列投影可能先于 running 通知到达；先接手流再发 stop，不能让此时的停止按钮空转。
      if (!runs.has(id) && store.getState().sessions.get(id)?.queue.running) void follow(id)
      const run = runs.get(id)
      if (lifetime.disposed || !run || run.cancelled || run.controller.signal.aborted) return false
      // 有没读到的插话时，宿主停下这一轮后随即把它们作为新一轮发出：本地这条流收尾后接着跟上
      if (hasPendingSteers(id)) run.resumeFollowing = true
      patch(id, { stopping: true }); onInterrupted(id); run.controller.abort(); return true
    },
    cancelLocal(id: string) { detach(id) },
    /** 留一份交给宿主的输入。`putBack` 在这条排队或插话被插件拦下时把它放回输入框，返回有没有放回去；代发的不给。 */
    rememberPayload(id: string, clientUserMessageId: string, input: QueuedMessagePayload, onSuccess?: () => void, putBack?: () => boolean) {
      if (!available(id)) return
      let entries = payloads.get(id)
      if (!entries) payloads.set(id, entries = new Map())
      entries.set(clientUserMessageId, { input: cloneQueuedMessagePayload(input), onSuccess, putBack })
    },
    forgetPayload(id: string, clientUserMessageId: string) { takeInput(id, clientUserMessageId) },
    dispose() {
      if (lifetime.disposed) return
      lifetime.dispose()
      for (const id of runs.keys()) detach(id)
      runs.clear()
      for (const owner of watched.values()) owner.dispose()
      watched.clear(); histories.clear(); outputs.clear(); payloads.clear(); pendingRuns.clear()
      store.setState({ sessions: new Map(), followingEnabled: false })
    },
  }
}
