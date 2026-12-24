import { draftWithoutSlashToken, hostCommandAllowed, hostCommandName } from '@/lib/slash-command'
import { createSendGate } from './send-gate'
import { createStore } from 'zustand/vanilla'
import type { ChatService, ChatMessageRequest, ChatStreamEvent } from '@/services/chat.service'
import type { GoalService } from '@/services/goal.service'
import type { ComposerSnapshot } from './composer'
import { modelsOn, type ReactWorkspace } from './workspace'
import { editMessage } from './chat-messages'
import type { createComposer } from './composer'
import type { createChat } from './chat'
import { createSendWorktree, type SendWorktreeService } from './send-worktree'
import { modelPermission, resolveModelSelection, supportedEffort } from '@/lib/model-selection'
import { knownError, chatErrorOf, isDeviceNotConnected, isMessageBlocked, type ChatErrorInfo } from '@/lib/chat-error'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { getInitProjectPrompt } from '@/prompts/init-project'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import type { AppLocale } from '@/i18n/locale'
import type { ChatGoal, Message, WorktreeCreationRequest } from '@/types'
import type { NoticeOptions } from '@/types/notice'
import type { ReactHostCommands } from './host-commands'

export interface SendingServices {
  chat: Pick<ChatService, 'streamMessage' | 'streamCompact' | 'submitFollowUp' | 'updateQueuedPrompt'>
  goal: GoalService
  worktree: SendWorktreeService
}
export type GoalAction = 'edit' | 'pause' | 'resume' | 'clear'
/** 还原卡的检查结果：检查中、可还原、无法检查或不可还原。 */
export type RestoreStatus = 'checking' | 'restorable' | 'unavailable'
interface SendingState { goalAction?: GoalAction; preparing: boolean; transferring: boolean; restoring: boolean; restorePrompted: boolean; restoreStatus: RestoreStatus; error: ChatErrorInfo | null }
const empty = (): SendingState => ({ preparing: false, transferring: false, restoring: false, restorePrompted: false, restoreStatus: 'checking', error: null })

/** 所有写入入口共享会话门禁和同步占用；运行仍交给 chat，队列仍由宿主拥有。 */
export function createSending(workspace: ReactWorkspace, chat: ReturnType<typeof createChat>, composer: ReturnType<typeof createComposer>, services: SendingServices,
  host: { ready(): boolean; clearCancelled(id: string): void; locale(): AppLocale; t(key: string, params?: Record<string, unknown>): string; notice?(type: 'success' | 'error', message: string, options?: NoticeOptions): void; visible?(id: string): boolean; hostCommands?: ReactHostCommands; onWorktreeCreated?(): void; beginUserTurn?(): (() => void) | undefined; deviceReady?(id: string): boolean }) {
  const store = createStore<{ sessions: ReadonlyMap<string, SendingState> }>(() => ({ sessions: new Map() }))
  const gate = createSendGate(workspace)
  const locks = new Map<string, { cancelled: boolean }>(), queueUpdates = new Set<string>()
  // 每个会话最近一次还原检查的代际：重新检查、再次弹出还原卡或还原失败后，旧检查迟到的结果不再写回。
  const inspections = new Map<string, number>()
  const worktree = createSendWorktree(workspace, services.worktree, host.t, host.onWorktreeCreated)
  let disposed = false
  function patch(id: string, value: Partial<SendingState>) {
    if (!disposed && workspace.getSession(id)) store.setState(state => ({ sessions: new Map(state.sessions).set(id, { ...(state.sessions.get(id) ?? empty()), ...value }) }))
  }
  function nextInspection(id: string) {
    const generation = (inspections.get(id) ?? 0) + 1
    inspections.set(id, generation)
    return generation
  }
  /** 发送发现工作树已被清理：弹出还原卡并立即检查能否还原。 */
  function promptRestore(id: string) {
    patch(id, { restorePrompted: true, restoreStatus: 'checking' })
    void inspectRestore(id)
  }
  /** 还原卡的检查与「重试」入口：cwd 已在就收起还原卡放行；其余按结果切到可还原或无法检查。 */
  async function inspectRestore(id: string) {
    if (!store.getState().sessions.get(id)?.restorePrompted || !workspace.getSession(id)?.worktree?.cleanupSnapshot) return
    const generation = nextInspection(id)
    patch(id, { restoreStatus: 'checking' })
    try {
      const status = await worktree.inspect(id)
      if (inspections.get(id) !== generation) return
      patch(id, status === 'available' ? { restorePrompted: false } : { restoreStatus: status })
    } catch (error) {
      if (inspections.get(id) !== generation) return
      patch(id, { restoreStatus: 'unavailable' })
      logger.warn('[react:send] worktree restore inspection failed', { sessionId: id, error })
    }
  }
  /** 这次异步操作持有的会话仍可继续：未销毁、未取消、宿主就绪，且会话还在、未归档、未在交接工作树。 */
  function stillActive(id: string, token: { cancelled: boolean }) {
    const session = workspace.getSession(id)
    return !disposed && !token.cancelled && host.ready() && !!session && !session.archived && !session.worktree?.handoff
  }
  function allowed(id: string, retry = false) {
    const session = workspace.getSession(id), state = chat.store.getState().sessions.get(id)
    return !disposed && host.ready() && workspace.store.getState().ready && !!session && !session.archived
      && (!session.projectId || !workspace.store.getState().blockedProjects.has(session.projectId))
      && state?.history === 'loaded' && !state.stopping && !session.worktree?.handoff
      && (retry || !session.worktreeCreationFailure) && !locks.has(id) && !gate.store.getState().sessions.has(id) && !workspace.store.getState().operatingSessionIds.has(id)
      && host.deviceReady?.(id) !== false
  }
  function mode(id: string) {
    const state = chat.store.getState().sessions.get(id)
    return state?.running || state?.queue.running ? workspace.store.getState().queueModeEnabled ? 'queue' : 'steer' : 'send'
  }
  function model(snapshot: ComposerSnapshot, explicit = true) {
    const { providers } = modelsOn(workspace.store.getState(), workspace.getSession(snapshot.sessionId)?.device, snapshot.sessionId).models
    const provider = providers.find(item => item.name === snapshot.config.providerName)
    // 插件、自动化、MCP App 的代发和自动续轮不能借用用户在当前会话选择的订阅。
    if ((!explicit || snapshot.config.delegated) && provider?.subscription) return undefined
    return provider?.models.find(item => item.id === snapshot.config.model)
  }
  function hasSelectedModel(id: string, explicit = true) {
    const state = workspace.store.getState(), session = workspace.getSession(id)
    if (!session) return false
    const scope = modelsOn(state, session.device, id)
    const selection = resolveModelSelection(
      scope.models.providers,
      { providerName: session.selectedProviderName, model: session.selectedModel },
      scope.selection,
    )
    return !!selection.model && (explicit || !scope.models.providers.find(provider => provider.name === selection.providerName)?.subscription)
  }
  /** 还原卡已揭示：还原或检查到目录已在之前不再发送（按钮与回车一致）。 */
  function restoreBlocked(id: string) { return !!store.getState().sessions.get(id)?.restorePrompted }
  function canSubmit(id: string) {
    const goal = workspace.drafts.get(id).draftGoal
    if (!allowed(id) || restoreBlocked(id) || !composer.hasPayload(id) || !hasSelectedModel(id, !goal)) return false
    return !goal || (mode(id) === 'send' && composer.hasTextContent(id) && !workspace.getSession(id)?.ephemeralKind)
  }
  function request(snapshot: ComposerSnapshot): WorktreeCreationRequest {
    const { editorContent: _, ...input } = structuredClone(snapshot.payload)
    return { ...input, ...snapshot.config }
  }
  function appendUser(snapshot: ComposerSnapshot, prepared?: string) {
    const id = snapshot.sessionId, existing = prepared && workspace.messages.get(id).find(message => message.id === prepared && message.role === 'user')
    if (existing) return existing.clientUserMessageId ?? existing.id
    const messageId = genId('m-')
    const { editorContent: _, ...input } = structuredClone(snapshot.payload)
    workspace.updateMessages(id, messages => [...messages, { ...input, id: messageId, clientUserMessageId: messageId,
      sessionId: id, role: 'user', content: snapshot.payload.content.trim(), createdAt: Date.now(), status: 'done' }])
    return messageId
  }
  async function run(snapshot: ComposerSnapshot, preserveDraft: boolean, active: () => boolean, prepared?: string, onSuccess?: () => void, onAttempt?: () => void, onAccepted?: () => void) {
    const id = snapshot.sessionId
    if (!await workspace.promote(id) || !active()) return false
    await workspace.hostWritesSettled(id)
    if (!active()) return false
    // 配置等待之前已冻结选择；等待期间若模型目录推送撤下了该模型则拒绝，不能静默换模型发送。
    const selectedModel = model(snapshot)
    if (!active() || !selectedModel || chat.store.getState().sessions.get(id)?.running) return false
    const session = workspace.getSession(id)!
    const clientUserMessageId = appendUser(snapshot, prepared), assistantId = genId('m-')
    const assistant: Message = { id: assistantId, sessionId: id, role: 'assistant', content: '', reasoning: '', steps: [], items: [], blocks: [],
      createdAt: Date.now(), status: 'streaming', operation: 'turn', responseToClientUserMessageId: clientUserMessageId, stockCardSnapshotVersion: 1 }
    workspace.updateMessages(id, messages => [...messages, assistant])
    chat.rememberPayload(id, clientUserMessageId, snapshot.payload, onSuccess)
    const cwd = resolveSessionWorkspace(session, [...workspace.store.getState().projects])
    const { editorContent: _, ...payload } = structuredClone(snapshot.payload)
    let accepted = false
    const input: ChatMessageRequest = { sessionId: id, clientUserMessageId,
      ...payload, content: payload.skills.length ? snapshot.payload.content.trim() : expand(snapshot.payload.content.trim()),
      ...snapshot.config, effort: supportedEffort(selectedModel, snapshot.config.reasoningEffort === 'default' ? undefined : snapshot.config.reasoningEffort), projectId: session.projectId,
      cwd: cwd.isProjectWorkspace ? cwd.cwd : undefined,
      onAccepted: () => {
        accepted = true
        if (!active()) return
        if (!preserveDraft) {
          const ids = new Set(snapshot.payload.reviewComments.map(comment => comment.id))
          workspace.updateLocal(id, { draftReviewComments: workspace.drafts.get(id).draftReviewComments?.filter(comment => !ids.has(comment.id)) })
        }
        // 接受后即可继续排队；先释放同步占用再广播状态，避免订阅者重算门禁时仍看到旧锁。
        locks.delete(id)
        patch(id, { preparing: false })
        onAccepted?.()
      } }
    if (!preserveDraft) composer.clearTransferred(snapshot, false)
    onAttempt?.()
    /**
     * 消息没有写进宿主的对话：远程会话的设备在收下之前没连上，或被插件拦下。撤下本机的气泡与助手占位，内容放回输入框，
     * 错误显示在输入框上方（设备连上后不再显示，见 SendControls），由用户决定何时再发。写进对话之后的失败照常显示在对话里。
     * 被拦下的放不回去时（代发的，或输入框里又写了别的）留着气泡、错误显示在对话里，不能让内容消失。
     */
    async function* putBackWhenUnsent(stream: AsyncGenerator<ChatStreamEvent, void, void>) {
      for await (const event of stream) {
        if (event.type === 'error' && !accepted && (isDeviceNotConnected(event.error) || isMessageBlocked(event.error))) {
          const returned = !preserveDraft && active() && composer.returnTransferred(snapshot)
          if (returned || isDeviceNotConnected(event.error)) {
            workspace.updateMessages(id, messages => messages.filter(message => message.id !== assistantId && !(message.role === 'user' && message.clientUserMessageId === clientUserMessageId)))
            chat.forgetPayload(id, clientUserMessageId)
            patch(id, { error: event.error })
            return
          }
        }
        yield event
      }
    }
    return chat.consume(id, options => putBackWhenUnsent(services.chat.streamMessage(input, options)), { initialUserMessageId: clientUserMessageId })
  }
  function expand(content: string) { return content === '/init' ? getInitProjectPrompt(host.locale()) : content }
  const commandsRunning = new Set<string>()
  async function executeCommand(id: string, name: string, token?: { start: number; end: number; text: string }) {
    const source = gate.registry(), registration = source?.store.getState().registrations.find(({ feature }) => feature.slashCommands?.some(command => command.name.toLowerCase() === name.toLowerCase()))
    const command = registration?.feature.slashCommands?.find(command => command.name.toLowerCase() === name.toLowerCase()), session = workspace.getSession(id)
    if (!command || !registration || !source) return null
    if (!session || session.archived || !host.ready() || commandsRunning.has(id) || locks.has(id) || gate.store.getState().sessions.has(id)) return false
    const target = { sessionId: id, isNew: !!session.pending, isSideChat: session.ephemeralKind === 'sideChat' }, draft = workspace.drafts.get(id).draft ?? ''
    try { if ((!command.whileBusy && mode(id) !== 'send') || !command.available(target)) return false }
    catch (error) { logger.warn('[react:features] slash command availability failed', { id, name, error }); return false }
    commandsRunning.add(id)
    const own = token ?? { start: draft.indexOf(name), end: draft.indexOf(name) + name.length, text: name }
        try {
      // 斜杠命令与工作树恢复的提示用 page 模式。
      const clear = await command.run(target, { showNotice(type, message) { if (!disposed && source.store.getState().registrations.includes(registration)) host.notice?.(type, message, { page: true }) } })
      // 只清本次原 token；会话切走、内容改变或旧插件撤销时保留用户新草稿。
      if (clear && !disposed && source.store.getState().registrations.includes(registration) && !!workspace.getSession(id) && workspace.drafts.get(id).draft === draft && host.visible?.(id) !== false) {
        const next = draftWithoutSlashToken(draft, id, { ...own, sessionId: id })
        if (next !== null) composer.setText(id, next)
      }
      return clear
    } catch (error) { logger.warn('[react:features] slash command failed', { id, name, error }); return false }
    finally { commandsRunning.delete(id) }
  }
  /**
   * 执行宿主命令表里的命令（TS 插件注册的）：一行斜杠命令交给宿主，不交给模型。核心命令与界面插件的斜杠命令优先，表里没有这条命令时返回 null，
   * 由调用方当作普通消息。同界面插件的命令不占发送锁：处理函数不设超时，卡住时不能把输入框也卡住。
   * @param draft - 执行前的草稿；执行成功且草稿没变时清掉它，失败时留着让用户改了再试。
   */
  async function executeHostCommand(id: string, line: string, draft = workspace.drafts.get(id).draft ?? '') {
    const commands = host.hostCommands, name = hostCommandName(line)
    if (!commands || name === null) return null
    const featureNames = gate.registry()?.store.getState().registrations.flatMap(({ feature }) => feature.slashCommands?.map(command => command.name) ?? []) ?? []
    if (!hostCommandAllowed(name, featureNames) || !commands.store.getState().sessions.get(id)?.some(command => command.name === name)) return null
    if (!allowed(id) || restoreBlocked(id) || commandsRunning.has(id) || mode(id) !== 'send') return false
    commandsRunning.add(id)
    try {
      if (!await workspace.promote(id)) return false
      await workspace.hostWritesSettled(id)
      if (disposed) return false
      const execution = await commands.execute(id, line)
      if (execution === null) return null
      const { result } = execution
      if (disposed) return result.kind === 'success'
      if (result.kind === 'error') { host.notice?.('error', result.text, { page: true }); return false }
      if (result.text) host.notice?.('success', result.text, { page: true })
      if (workspace.drafts.get(id).draft === draft && host.visible?.(id) !== false) composer.setText(id, '')
      return true
    } catch (error) {
      logger.warn('[react:send] host command failed', { sessionId: id, name, error })
      if (!disposed) host.notice?.('error', host.t('chat.composer.hostCommandFailed', { name }), { page: true })
      return false
    } finally { commandsRunning.delete(id) }
  }
  async function submit(id: string, message?: { content: string }): Promise<boolean> {
    // 插件、自动化、MCP App 代发均自带正文；仅在用户从输入框提交时捕获当前选择，不能等异步门禁完成后再判断。
    const onSuccess = !message && host.visible?.(id) !== false ? host.beginUserTurn?.() : undefined
    if (!message) {
      const text = workspace.drafts.get(id).draft?.trim() ?? ''
      if (text.startsWith('/')) {
        // 支持直接回车提交 `/compact` 或 `/compact <自定义重点>`，不可压缩时不泄露给模型。
        const compactMatch = /^\/compact(?:\s+([\s\S]*))?$/i.exec(text)
        if (compactMatch) {
          if (!canCompact(id)) return false
          const focus = compactMatch[1]?.trim() || undefined
          composer.setText(id, '')
          return await compact(id, focus)
        }
        const handled = await executeCommand(id, text)
        if (handled !== null) return handled
        const hosted = await executeHostCommand(id, text)
        if (hosted !== null) return hosted
      }
    }
    const snapshot = composer.capture(id, message), session = workspace.getSession(id)
    if (!message && session && workspace.drafts.get(id).draftGoal) return startGoal(id)
    if (!snapshot || !allowed(id) || restoreBlocked(id) || !model(snapshot)) return false
    const token = { cancelled: false }, submitMode = mode(id), followUp = submitMode !== 'send'
    locks.set(id, token)
    patch(id, { preparing: !followUp, transferring: followUp, error: null })
    const active = () => stillActive(id, token)
    try {
      try {
        if (!await worktree.ready(id)) { promptRestore(id); return false }
      } catch (error) { if (session?.worktree?.cleanupSnapshot) promptRestore(id); else patch(id, { restorePrompted: false }); throw error }
      if (!active()) return false
      patch(id, { restorePrompted: false })
      const decision = await gate.pass(id, followUp ? 'followUp' : 'send')
      if (decision !== 'proceed' || !active() || (mode(id) !== submitMode)) {
        if (decision === 'failed') patch(id, { error: knownError('chat.composer.beforeSendFailed') })
        return false
      }
      if (!message) host.clearCancelled(id)
      if (followUp) {
        const clientUserMessageId = genId('m-')
        chat.rememberPayload(id, clientUserMessageId, snapshot.payload, onSuccess, message ? undefined : () => !disposed && composer.returnTransferred(snapshot))
        try {
          await workspace.hostWritesSettled(id)
          // 追加请求不带模型，宿主沿用当前轮。等待写入期间改选模型或撤销订阅，不能按新通道消耗旧请求。
          const current = workspace.getSession(id)
          if (!active() || !model(snapshot) || current?.selectedProviderName !== session?.selectedProviderName || current?.selectedModel !== session?.selectedModel) {
            chat.forgetPayload(id, clientUserMessageId)
            return false
          }
          const { editorContent: _, ...payload } = structuredClone(snapshot.payload)
          await services.chat.submitFollowUp({ sessionId: id, clientUserMessageId, ...payload, content: expand(snapshot.payload.content.trim()),
            ...(snapshot.config.delegated ? { delegated: true } : {}) }, submitMode === 'steer' ? 'steer' : 'queue')
          if (!disposed && !message) composer.clearTransferred(snapshot, true)
          return !disposed
        } catch (error) { chat.forgetPayload(id, clientUserMessageId); throw error }
      }
      let prepared: string | undefined
      if (session?.worktreePlan && !session.worktree) {
        prepared = appendUser(snapshot)
        // 正文已进用户气泡、失败时也随待重试的请求保存，设置工作树期间不再留在输入框里。
        if (!message) composer.clearTransferred(snapshot, false)
        const original = { ...request(snapshot), userMessageId: prepared }
        if (!await worktree.create(id, { ...session.worktreePlan }, original, undefined, active)) return false
      }
      return await run(snapshot, !!message, active, prepared, onSuccess)
    } catch (error) {
      patch(id, { error: chatErrorOf(error) }); logger.warn('[react:send] submission failed', { sessionId: id, error }); return false
    } finally {
      if (locks.get(id) === token) { locks.delete(id); patch(id, { preparing: false, transferring: false }) }
    }
  }
  async function startGoal(id: string) {
    const snapshot = composer.capture(id), session = workspace.getSession(id)
    if (!snapshot || !snapshot.payload.content.trim() || !session || !workspace.drafts.get(id).draftGoal || session.ephemeralKind || !allowed(id) || restoreBlocked(id) || !model(snapshot, false) || mode(id) !== 'send') return false
    const token = { cancelled: false }, promptId = genId('m-')
    locks.set(id, token); patch(id, { preparing: true, error: null })
    const active = () => stillActive(id, token)
    let accepted = false
    try {
      if (!await worktree.ready(id)) { promptRestore(id); return false }
      if (!active()) return false
      patch(id, { restorePrompted: false })
      const decision = await gate.pass(id, 'goal')
      if (decision !== 'proceed' || !active() || mode(id) !== 'send') {
        if (decision === 'failed') patch(id, { error: knownError('chat.composer.beforeSendFailed') })
        return false
      }
      host.clearCancelled(id)
      if (session.worktreePlan && !session.worktree && !await worktree.create(id, { ...session.worktreePlan }, undefined, undefined, active)) return false
      if (!await workspace.promote(id) || !active()) return false
      await workspace.hostWritesSettled(id)
      if (!active() || !model(snapshot, false) || mode(id) !== 'send') return false
      const target = workspace.getSession(id)!, cwd = resolveSessionWorkspace(target, [...workspace.store.getState().projects])
      // 宿主可在 create 回包前开始运行，先放目标记录，随后所有轮次仍只由 chat 跟随。
      workspace.updateMessages(id, messages => [...messages, { id: promptId, sessionId: id, role: 'system', content: snapshot.payload.content.trim(),
        systemNote: { kind: 'goalPrompt' }, createdAt: Date.now(), status: 'done' }])
      const goal = await services.goal.create({ sessionId: id, projectId: target.projectId, objective: snapshot.payload.content.trim(),
        providerName: snapshot.config.providerName, model: snapshot.config.model,
        effort: supportedEffort(model(snapshot), snapshot.config.reasoningEffort === 'default' ? undefined : snapshot.config.reasoningEffort),
        permissionMode: target.permissionMode ?? 'autoReview', cwd: cwd.isProjectWorkspace ? cwd.cwd : undefined })
      accepted = true
      // 记下宿主的 Goal id，之后重读历史认得出是同一条；创建期间历史可能已经读到它，这时留历史里的那条。
      if (!disposed) {
        workspace.updateMessages(id, messages => messages.some(message => message.backendItemId === goal.id)
          ? messages.filter(message => message.id !== promptId)
          : editMessage(messages, promptId, message => { message.backendItemId = goal.id }))
        composer.acceptGoal(snapshot)
      }
      return !disposed
    } catch (error) { patch(id, { error: chatErrorOf(error) }); logger.warn('[react:send] goal creation failed', { sessionId: id, error }); return false }
    finally {
      if (!accepted && !disposed) workspace.updateMessages(id, messages => messages.filter(message => message.id !== promptId))
      if (locks.get(id) === token) { locks.delete(id); patch(id, { preparing: false }) }
      if (!disposed) chat.followUnseen(id)
    }
  }
  function canCompact(id: string) {
    const session = workspace.getSession(id)
    return allowed(id) && !!session && !session.pending && mode(id) === 'send' && hasSelectedModel(id)
  }
  async function compact(id: string, instructions?: string) {
    if (!canCompact(id)) return false
    const focus = instructions?.trim() || undefined
    const token = { cancelled: false }; locks.set(id, token); patch(id, { preparing: true, error: null })
    try {
      if (!await worktree.ready(id)) { promptRestore(id); return false }
      await workspace.hostWritesSettled(id)
      if (!stillActive(id, token) || mode(id) !== 'send' || !hasSelectedModel(id)) return false
      // 流开始后释放准备占用，让压缩期间的输入直接进入宿主队列，不另排前端任务。
      locks.delete(id); patch(id, { preparing: false })
      let done = false
      const session = structuredClone(workspace.getSession(id)!)
      const consumed = await chat.consume(id, async function* (options) {
        for await (const event of services.chat.streamCompact(session, focus ? { ...options, instructions: focus } : options)) {
          if (event.type === 'done') done = true
          if (event.type === 'error' || event.type === 'interrupted') done = false
          yield event
        }
      }, { operation: 'compaction' })
      return consumed && done
    } catch (error) { patch(id, { error: chatErrorOf(error) }); return false }
    finally { if (locks.get(id) === token) { locks.delete(id); patch(id, { preparing: false }) } }
  }
  async function changeGoal(id: string, goal: ChatGoal, action: GoalAction, objective?: string) {
    const session = workspace.getSession(id)
    if (disposed || !host.ready() || !session || session.archived || (session.projectId && workspace.store.getState().blockedProjects.has(session.projectId)) || session.worktree?.handoff || locks.has(id) || workspace.store.getState().operatingSessionIds.has(id) || (action === 'edit' && !objective?.trim())) return false
    if (action === 'resume' && !hasSelectedModel(id, false)) {
      patch(id, { error: knownError(hasSelectedModel(id) ? 'chat.composer.subscriptionGoalUnsupported' : 'chat.errors.modelUnavailable') })
      return false
    }
    const token = { cancelled: false }; locks.set(id, token); patch(id, { goalAction: action, error: null })
    try {
      if (action === 'resume') host.clearCancelled(id)
      // 原样交出界面捕获的 id/revision；过期由宿主拒绝，绝不读新版本后悄悄重试。
      if (action === 'edit') await services.goal.edit(id, structuredClone(goal), objective!.trim())
      else await services.goal[action](id, structuredClone(goal))
      return !disposed
    } catch (error) { patch(id, { error: chatErrorOf(error) }); logger.warn('[react:send] goal action failed', { sessionId: id, action, error }); return false }
    finally { if (locks.get(id) === token) { locks.delete(id); patch(id, { goalAction: undefined }) } }
  }
  return {
    store, gate, executeCommand, executeHostCommand, submit, canSubmit, mode, startGoal, canCompact, compact, changeGoal, inspectRestore,
    isOccupied(id: string) { return locks.has(id) || gate.store.getState().sessions.has(id) },
    releaseSession(id: string) {
      gate.cancel(id)
      const token = locks.get(id); if (token) token.cancelled = true; locks.delete(id); inspections.delete(id)
      if (!disposed && store.getState().sessions.has(id)) store.setState(state => { const sessions = new Map(state.sessions); sessions.delete(id); return { sessions } })
    },
    canStart(id: string) { return allowed(id) && mode(id) === 'send' },
    async submitEdited(snapshot: ComposerSnapshot, onAttempt: () => void, onAccepted?: () => void, beforeSendPassed = false, onSuccess?: () => void) {
      const id = snapshot.sessionId
      // 历史消息编辑是独立输入，不读取/清理主草稿，也不将 Goal 草稿当成本次目标。
      if (!allowed(id) || mode(id) !== 'send' || !model(snapshot)) return false
      const token = { cancelled: false }; locks.set(id, token); patch(id, { preparing: true, error: null })
      const active = () => stillActive(id, token)
      try {
        if (!await worktree.ready(id)) { promptRestore(id); return false }
        if (!active()) return false
        if (!beforeSendPassed) {
          const decision = await gate.pass(id, 'send')
          if (decision !== 'proceed' || !active() || mode(id) !== 'send') {
            if (decision === 'failed') patch(id, { error: knownError('chat.composer.beforeSendFailed') })
            return false
          }
        }
        host.clearCancelled(id)
        return await run(structuredClone(snapshot), true, active, undefined, onSuccess, () => {
          const session = workspace.getSession(id)
          if (session && snapshot.payload.editorContent.trim()) workspace.updateLocal(id, { promptHistory: [snapshot.payload.editorContent.trim(), ...(workspace.drafts.get(id).promptHistory ?? [])].slice(0, 50) })
          onAttempt()
        }, onAccepted)
      } catch (error) { patch(id, { error: chatErrorOf(error) }); return false }
      finally { if (locks.get(id) === token) { locks.delete(id); patch(id, { preparing: false }) } }
    },
    stop(id: string) { if (gate.cancel(id)) return true; const token = locks.get(id); if (token) token.cancelled = true; return chat.stop(id) || !!token },
    /** 撤下宿主队列里的一条，或把排队的一条改成插话（空闲时宿主直接把它作为新的一轮发出）。 */
    async updateQueue(id: string, itemId: string, action: 'remove' | 'steer') {
      const state = chat.store.getState().sessions.get(id), session = workspace.getSession(id)
      if (disposed || !host.ready() || !session || session.archived || session.worktree?.handoff || workspace.store.getState().operatingSessionIds.has(id) || (action === 'steer' && state?.stopping)) return false
      const item = state?.queue.items.find(item => item.id === itemId)
      // 转插话的队列推送可能早于操作回包。新气泡已可撤回，不应被排队行的旧操作挡住。
      const key = JSON.stringify([id, itemId, item?.steering])
      if (queueUpdates.has(key)) return false
      queueUpdates.add(key)
      try {
        // 点击前后都可能出队。只有宿主确认撤回成功，才能清掉原输入并让界面回填草稿。
        if (!item || !await services.chat.updateQueuedPrompt(id, itemId, action)) {
          if (!disposed && host.visible?.(id) !== false) host.notice?.('error', host.t('chat.composer.queue.noLongerQueued'), { page: true })
          return false
        }
        if (action === 'remove' && item.clientUserMessageId !== undefined) chat.forgetPayload(id, item.clientUserMessageId)
        return !disposed
      }
      catch (error) { patch(id, { error: chatErrorOf(error) }); return false }
      finally { queueUpdates.delete(key) }
    },
    async restore(id: string) {
      if (!allowed(id) || chat.store.getState().sessions.get(id)?.running) return false
      const token = { cancelled: false }; locks.set(id, token); patch(id, { restoring: true, error: null })
      try { const ok = await worktree.restore(id, () => stillActive(id, token)); if (ok) { patch(id, { restorePrompted: false }); host.notice?.('success', host.t('worktree.restoredNotice'), { page: true }) } return ok }
      // 后端保留快照 ref；还原失败回到无法检查的卡片，由用户重试验证，不另弹错误卡。
      catch (error) { nextInspection(id); patch(id, { restoreStatus: 'unavailable' }); logger.warn('[react:send] worktree restore failed', { sessionId: id, error }); return false }
      finally { if (locks.get(id) === token) { locks.delete(id); patch(id, { restoring: false }) } }
    },
    async retryWorktree(id: string) {
      const onSuccess = host.beginUserTurn?.()
      const failure = workspace.getSession(id)?.worktreeCreationFailure
      if (!failure || !allowed(id, true) || chat.store.getState().sessions.get(id)?.running) return false
      const token = { cancelled: false }; locks.set(id, token); patch(id, { preparing: true, error: null })
      const active = () => stillActive(id, token)
      try {
        worktree.restoreMessages(id)
        const original = workspace.getSession(id)!.worktreeCreationFailure!.request
        if (!await worktree.create(id, failure.plan, original, failure, active)) return false
        if (!original) return true
        const session = workspace.getSession(id)
        const provider = modelsOn(workspace.store.getState(), session?.device, id).models.providers.find(item => item.name === original.providerName)
        const snapshot: ComposerSnapshot = { sessionId: id, payload: { content: original.content, editorContent: original.content,
          attachments: original.attachments ?? [], references: original.references ?? [], reviewComments: original.reviewComments ?? [], skills: original.skills ?? [] },
          config: { providerName: original.providerName, model: original.model, permissionMode: modelPermission(provider, session?.permissionMode),
            ...(original.delegated ? { delegated: true } : {}), reasoningEffort: original.reasoningEffort } }
        return await run(snapshot, false, active, original.userMessageId, onSuccess)
      } catch (error) { patch(id, { error: chatErrorOf(error) }); return false }
      finally { if (locks.get(id) === token) { locks.delete(id); patch(id, { preparing: false }) } }
    },
    errorInfo(id: string): ChatErrorInfo | null { const runError = chat.store.getState().sessions.get(id)?.runError; return store.getState().sessions.get(id)?.error ?? (runError ? chatErrorOf(runError) : null) },
    dispose() { gate.dispose(); disposed = true; for (const token of locks.values()) token.cancelled = true; locks.clear(); queueUpdates.clear(); inspections.clear(); store.setState({ sessions: new Map() }) },
  }
}
