import { draftWithoutSlashToken, hostCommandAllowed, hostCommandName } from '@/lib/slash-command'
import { createSendGate } from './send-gate'
import { createStore } from 'zustand/vanilla'
import type { ChatService, ChatMessageRequest, ChatStreamEvent } from '@/services/chat.service'
import type { GoalService } from '@/services/goal.service'
import type { ComposerSnapshot } from './composer'
import { modelsOn, sessionSelectionOf, type ReactWorkspace } from './workspace'
import { editMessage } from './chat-messages'
import type { createComposer } from './composer'
import type { createChat } from './chat'
import { createSendWorktree, type SendWorktreeService } from './send-worktree'
import { createSubmitStatus, type AvailabilityHost } from './submit-status'
import { modelPermission, NO_MODEL, resolveModelSelection, supportedEffort } from '@/lib/model-selection'
import { knownError, chatErrorOf, isDeviceNotConnected, isMessageBlocked, type ChatErrorInfo } from '@/lib/chat-error'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { getInitProjectPrompt } from '@/prompts/init-project'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import type { AppLocale } from '@/i18n/locale'
import type { ChatGoal, Message, WorktreeCreationRequest } from '@/types'
import type { ComposerSendRequest } from '@ftai/plugin-sdk/features'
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
interface SendingState { goalAction?: GoalAction; preparing: boolean; restoring: boolean; restorePrompted: boolean; restoreStatus: RestoreStatus; error: ChatErrorInfo | null }
const empty = (): SendingState => ({ preparing: false, restoring: false, restorePrompted: false, restoreStatus: 'checking', error: null })
/** 一次占用。`giveBack` 把拿走的内容放回输入框，内容交到宿主手里之后就没有了。 */
interface Hold { cancelled: boolean; giveBack?: () => void }

/**
 * 所有写入入口共享会话门禁、同步占用和同一条发送流程；运行仍交给 chat，队列仍由宿主拥有。
 * 按下发送的那一刻内容就离开输入框，之后写的都是下一条；交到宿主手里之前停止、被取消或出错，再放回去。
 */
export function createSending(workspace: ReactWorkspace, chat: ReturnType<typeof createChat>, composer: ReturnType<typeof createComposer>, services: SendingServices,
  host: AvailabilityHost & { clearCancelled(id: string): void; locale(): AppLocale; t(key: string, params?: Record<string, unknown>): string; notice?(type: 'success' | 'error', message: string, options?: NoticeOptions): void; visible?(id: string): boolean; hostCommands?: ReactHostCommands; onWorktreeCreated?(): void; beginUserTurn?(): (() => void) | undefined }) {
  const store = createStore<{ sessions: ReadonlyMap<string, SendingState> }>(() => ({ sessions: new Map() }))
  const gate = createSendGate(workspace)
  const locks = new Map<string, Hold>(), queueUpdates = new Set<string>()
  // 每个会话最近一次还原检查的代际：重新检查、再次弹出还原卡或还原失败后，旧检查迟到的结果不再写回。
  const inspections = new Map<string, number>()
  const worktree = createSendWorktree(workspace, services.worktree, host.t, host.onWorktreeCreated)
  let disposed = false
  const availability = createSubmitStatus(workspace, chat, composer, gate, store, { ...host, ready: () => !disposed && host.ready(), locked: id => locks.has(id) })
  const { status, blocker, canStart, mode, reachable, hasSelectedModel, isOccupied } = availability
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
  /** 占住会话做一件事，同一会话同时只有一件。没做成就把拿走的内容放回输入框，错误显示在输入框上方。 */
  async function occupy(id: string, phase: Pick<Partial<SendingState>, 'preparing' | 'restoring' | 'goalAction'>, work: (hold: Hold) => Promise<boolean>) {
    const hold: Hold = { cancelled: false }
    locks.set(id, hold)
    patch(id, { ...phase, error: null })
    try { return await work(hold) }
    catch (error) {
      patch(id, { error: chatErrorOf(error) })
      logger.warn('[react:send] failed', { sessionId: id, ...phase, error })
      return false
    } finally { giveBack(hold); release(id, hold) }
  }
  function release(id: string, hold: Hold) {
    if (locks.get(id) !== hold) return
    locks.delete(id)
    patch(id, { preparing: false, restoring: false, goalAction: undefined })
  }
  function giveBack(hold: Hold) {
    const put = hold.giveBack
    hold.giveBack = undefined
    put?.()
  }
  /** 要退出应用了：还在等准备的都不发了，内容放回草稿，随最后一次落盘保存。 */
  function recallPending() {
    for (const hold of locks.values()) if (hold.giveBack) { hold.cancelled = true; giveBack(hold) }
  }
  function take(snapshot: ComposerSnapshot, hold: Hold, goal = false) {
    const id = snapshot.sessionId
    composer.take(snapshot)
    if (goal) composer.setGoal(id, false)
    hold.giveBack = () => { composer.putBack(id, snapshot.payload); if (goal) composer.setGoal(id, true) }
  }
  /** 正在交给宿主：这期间停止不放回，免得同一份既发了出去又留在框里；宿主明确没收下才放回。 */
  async function handOver<T>(hold: Hold, send: () => Promise<T>) {
    const put = hold.giveBack
    hold.giveBack = undefined
    try { return await send() } catch (error) { put?.(); throw error }
  }
  /** 占用期间会话仍可继续：没被停止，会话还在、没归档、没在交接工作树。 */
  function stillActive(id: string, hold: Hold) {
    const session = workspace.getSession(id)
    return !disposed && !hold.cancelled && host.ready() && !!session && !session.archived && !session.worktree?.handoff
  }
  function model(snapshot: ComposerSnapshot, explicit = true) {
    const { providers } = modelsOn(workspace.store.getState(), workspace.getSession(snapshot.sessionId)?.device, snapshot.sessionId).models
    const provider = providers.find(item => item.name === snapshot.config.providerName)
    // 插件、自动化、MCP App 的代发和自动续轮不能借用用户在当前会话选择的订阅。
    if ((!explicit || snapshot.config.delegated) && provider?.subscription) return undefined
    return provider?.models.find(item => item.id === snapshot.config.model)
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
  /** 工作树目录还在才能继续；已被自动清理时弹出还原卡。 */
  async function worktreeReady(id: string) {
    let ready = false
    try { ready = await worktree.ready(id) } catch (error) { promptRestore(id); throw error }
    if (ready) patch(id, { restorePrompted: false })
    else promptRestore(id)
    return ready
  }
  /** 发送前的等待：工作树要在，插件要放行。等完会话可能已经变了，再核对一次。 */
  async function cleared(id: string, hold: Hold, kind: ComposerSendRequest['kind']) {
    if (!await worktreeReady(id) || !stillActive(id, hold)) return false
    const decision = await gate.pass(id, kind)
    if (decision === 'failed') patch(id, { error: knownError('chat.composer.beforeSendFailed') })
    return decision === 'proceed' && stillActive(id, hold)
  }
  async function run(snapshot: ComposerSnapshot, hold: Hold, { prepared, onSuccess, onAttempt }: { prepared?: string; onSuccess?: () => void; onAttempt?: () => void }) {
    const id = snapshot.sessionId, active = () => stillActive(id, hold)
    if (!await workspace.promote(id) || !active()) return false
    await workspace.hostWritesSettled(id)
    if (!active()) return false
    // 配置等待之前已冻结选择；等待期间若模型目录推送撤下了该模型则拒绝，不能静默换模型发送。
    const selectedModel = model(snapshot)
    if (!selectedModel || chat.store.getState().sessions.get(id)?.running) return false
    const session = workspace.getSession(id)!
    const clientUserMessageId = appendUser(snapshot, prepared), assistantId = genId('m-')
    // 内容已经在对话里，之后的失败也显示在那里
    hold.giveBack = undefined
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
        // 接受后即可继续排队，不等这一轮跑完
        release(id, hold)
      } }
    onAttempt?.()
    /**
     * 宿主没收下的消息。设备没连上、被插件拦下的，撤下本机的气泡与助手占位，内容放回输入框，错误显示在输入框上方（设备连上后
     * 不再显示，见 SendControls），由用户决定何时再发。别的失败气泡留在对话里，但评论没有别处可找，单独放回。
     * 代发的内容不进输入框：被拦下时留着气泡、错误显示在对话里，不能让内容消失。
     */
    async function* putBackWhenUnsent(stream: AsyncGenerator<ChatStreamEvent, void, void>) {
      const { payload, config: { delegated } } = snapshot
      for await (const event of stream) {
        if (event.type === 'error' && !accepted) {
          const offline = isDeviceNotConnected(event.error)
          if (offline || (isMessageBlocked(event.error) && !delegated)) {
            if (!delegated) composer.putBack(id, payload)
            workspace.updateMessages(id, messages => messages.filter(message => message.id !== assistantId && !(message.role === 'user' && message.clientUserMessageId === clientUserMessageId)))
            chat.forgetPayload(id, clientUserMessageId)
            patch(id, { error: event.error })
            return
          }
          if (!delegated && payload.reviewComments.length) composer.putBack(id, { ...payload, editorContent: '', content: '', attachments: [], references: [], skills: [] })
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
    if (!session || session.archived || !host.ready() || commandsRunning.has(id) || isOccupied(id)) return false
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
    if (!canStart(id) || commandsRunning.has(id)) return false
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
    if (!message && workspace.drafts.get(id).draftGoal) return startGoal(id)
    const snapshot = composer.capture(id, message), session = workspace.getSession(id)
    if (!snapshot || !session || blocker(id) || !model(snapshot)) return false
    return occupy(id, { preparing: true }, async hold => {
      if (!message) take(snapshot, hold)
      const next = () => mode(id) === 'send' ? 'send' : 'followUp'
      let kind: 'send' | 'followUp'
      // 等插件放行期间这一轮可能刚好跑完，或又开始了一轮：换了去向就按新的再问一次插件，不把已经按下发送的内容晾着
      do {
        kind = next()
        if (!await cleared(id, hold, kind)) return false
      } while (next() !== kind)
      if (!message) host.clearCancelled(id)
      if (kind === 'followUp') return followUp(snapshot, hold, onSuccess)
      let prepared: string | undefined
      if (session.worktreePlan && !session.worktree) {
        prepared = appendUser(snapshot)
        // 建工作树期间内容已经在用户气泡里，失败时随待重试的请求保存
        hold.giveBack = undefined
        if (!await worktree.create(id, { ...session.worktreePlan }, { ...request(snapshot), userMessageId: prepared }, undefined, () => stillActive(id, hold))) return false
      }
      return run(snapshot, hold, { prepared, onSuccess })
    })
  }
  /** 运行中追加一条，按「跟进行为」排队或插话。 */
  async function followUp(snapshot: ComposerSnapshot, hold: Hold, onSuccess?: () => void) {
    const { sessionId: id, payload, config: { delegated, providerName, model: modelId } } = snapshot, clientUserMessageId = genId('m-')
    await workspace.hostWritesSettled(id)
    // 追加请求不带模型，宿主沿用会话记着的。等待写入期间改选模型、切换组织或撤销订阅，不能按新通道消耗旧请求。
    const current = sessionSelectionOf(workspace.store.getState(), id)
    if (!stillActive(id, hold) || !model(snapshot) || current.providerName !== providerName || current.model !== modelId) return false
    // 运行中切换了组织：会话记着的托管模型已失效，先换成输入框显示的这个，这一轮的下一次请求和排队的都用它
    if (!await workspace.commitModel(id) || !stillActive(id, hold)) return false
    // 队列推送可能早于回包，先留下这份输入
    chat.rememberPayload(id, clientUserMessageId, payload, onSuccess, delegated ? undefined : () => composer.putBack(id, payload))
    const { editorContent: _, ...input } = structuredClone(payload)
    try {
      await handOver(hold, () => services.chat.submitFollowUp({ sessionId: id, clientUserMessageId, ...input, content: expand(payload.content.trim()),
        ...(delegated ? { delegated } : {}) }, workspace.store.getState().queueModeEnabled ? 'queue' : 'steer'))
    } catch (error) { chat.forgetPayload(id, clientUserMessageId); throw error }
    return !disposed
  }
  async function startGoal(id: string) {
    const captured = composer.capture(id), session = workspace.getSession(id)
    if (!captured || !session || status(id) !== 'goal') return false
    // Goal 只要正文，附件与引用留在输入框里
    const snapshot: ComposerSnapshot = { ...captured, payload: { ...captured.payload, attachments: [], references: [], reviewComments: [] } }
    const objective = snapshot.payload.content.trim(), promptId = genId('m-')
    return occupy(id, { preparing: true }, async hold => {
      const active = () => stillActive(id, hold) && mode(id) === 'send'
      take(snapshot, hold, true)
      if (!await cleared(id, hold, 'goal') || !active()) return false
      host.clearCancelled(id)
      if (session.worktreePlan && !session.worktree && !await worktree.create(id, { ...session.worktreePlan }, undefined, undefined, () => stillActive(id, hold))) return false
      if (!await workspace.promote(id) || !active()) return false
      await workspace.hostWritesSettled(id)
      if (!active() || !model(snapshot, false)) return false
      const target = workspace.getSession(id)!, cwd = resolveSessionWorkspace(target, [...workspace.store.getState().projects])
      // 宿主可在 create 回包前开始运行，先放目标记录，随后所有轮次仍只由 chat 跟随。
      workspace.updateMessages(id, messages => [...messages, { id: promptId, sessionId: id, role: 'system', content: objective,
        systemNote: { kind: 'goalPrompt' }, createdAt: Date.now(), status: 'done' }])
      try {
        const goal = await handOver(hold, () => services.goal.create({ sessionId: id, projectId: target.projectId, objective,
          providerName: snapshot.config.providerName, model: snapshot.config.model,
          effort: supportedEffort(model(snapshot), snapshot.config.reasoningEffort === 'default' ? undefined : snapshot.config.reasoningEffort),
          permissionMode: target.permissionMode ?? 'autoReview', cwd: cwd.isProjectWorkspace ? cwd.cwd : undefined }))
        // 记下宿主的 Goal id，之后重读历史认得出是同一条；创建期间历史可能已经读到它，这时留历史里的那条。
        if (!disposed) workspace.updateMessages(id, messages => messages.some(message => message.backendItemId === goal.id)
          ? messages.filter(message => message.id !== promptId)
          : editMessage(messages, promptId, message => { message.backendItemId = goal.id }))
      } catch (error) {
        if (!disposed) workspace.updateMessages(id, messages => messages.filter(message => message.id !== promptId))
        throw error
      } finally { if (!disposed) chat.followUnseen(id) }
      return !disposed
    })
  }
  function canCompact(id: string) {
    return canStart(id) && !workspace.getSession(id)?.pending && hasSelectedModel(id)
  }
  async function compact(id: string, instructions?: string) {
    if (!canCompact(id)) return false
    const focus = instructions?.trim() || undefined
    return occupy(id, { preparing: true }, async hold => {
      if (!await worktreeReady(id)) return false
      await workspace.hostWritesSettled(id)
      if (!stillActive(id, hold) || mode(id) !== 'send' || !hasSelectedModel(id)) return false
      if (!await workspace.commitModel(id) || !stillActive(id, hold) || mode(id) !== 'send') return false
      // 流开始后释放准备占用，让压缩期间的输入直接进入宿主队列，不另排前端任务。
      release(id, hold)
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
    })
  }
  async function changeGoal(id: string, goal: ChatGoal, action: GoalAction, objective?: string) {
    const projectId = workspace.getSession(id)?.projectId
    if (!reachable(id) || (projectId && workspace.store.getState().blockedProjects.has(projectId)) || locks.has(id) || (action === 'edit' && !objective?.trim())) return false
    if (action === 'resume' && !hasSelectedModel(id, false)) {
      patch(id, { error: knownError(hasSelectedModel(id) ? 'chat.composer.subscriptionGoalUnsupported' : 'chat.errors.modelUnavailable') })
      return false
    }
    return occupy(id, { goalAction: action }, async () => {
      // 恢复会让宿主接着跑，用的是会话记着的模型，换不过去就不恢复。编辑进行中的目标也会接着跑，但编辑本身不依赖模型，换不过去照样保存
      if (action === 'edit') await workspace.commitModel(id)
      if (action === 'resume') {
        if (!await workspace.commitModel(id)) return false
        host.clearCancelled(id)
      }
      // 原样交出界面捕获的 id/revision；过期由宿主拒绝，绝不读新版本后悄悄重试。
      if (action === 'edit') await services.goal.edit(id, structuredClone(goal), objective!.trim())
      else await services.goal[action](id, structuredClone(goal))
      return !disposed
    })
  }
  return {
    ...availability,
    store, gate, executeCommand, executeHostCommand, submit, canCompact, compact, changeGoal, inspectRestore,
    releaseSession(id: string) {
      gate.cancel(id)
      const hold = locks.get(id)
      if (hold) { hold.cancelled = true; hold.giveBack = undefined }
      locks.delete(id); inspections.delete(id)
      if (!disposed && store.getState().sessions.has(id)) store.setState(state => { const sessions = new Map(state.sessions); sessions.delete(id); return { sessions } })
    },
    /** 编辑重发：内容来自编辑卡，插件在分叉之前已经放行过。 */
    async submitEdited(snapshot: ComposerSnapshot, onAttempt: () => void, onSuccess?: () => void) {
      const id = snapshot.sessionId
      if (!canStart(id) || !model(snapshot)) return false
      return occupy(id, { preparing: true }, async hold => {
        if (!await worktreeReady(id) || !stillActive(id, hold)) return false
        host.clearCancelled(id)
        return run(structuredClone(snapshot), hold, { onSuccess, onAttempt() { composer.remember(snapshot); onAttempt() } })
      })
    },
    stop(id: string) {
      if (gate.cancel(id)) return true
      const hold = locks.get(id)
      if (hold) { hold.cancelled = true; giveBack(hold) }
      return chat.stop(id) || !!hold
    },
    /** 撤下宿主队列里的一条，或把排队的一条改成插话（空闲时宿主直接把它作为新的一轮发出）。 */
    async updateQueue(id: string, itemId: string, action: 'remove' | 'steer') {
      const state = chat.store.getState().sessions.get(id)
      if (!reachable(id) || (action === 'steer' && state?.stopping)) return false
      const item = state?.queue.items.find(item => item.id === itemId)
      // 转插话的队列推送可能早于操作回包。新气泡已可撤回，不应被排队行的旧操作挡住。
      const key = JSON.stringify([id, itemId, item?.steering])
      if (queueUpdates.has(key)) return false
      queueUpdates.add(key)
      try {
        // 空闲时改成插话会直接开始新的一轮，用的是会话记着的模型
        if (action === 'steer') await workspace.commitModel(id)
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
      if (blocker(id, 'worktreeRestore') || chat.store.getState().sessions.get(id)?.running) return false
      return occupy(id, { restoring: true }, async hold => {
        try {
          const ok = await worktree.restore(id, () => stillActive(id, hold))
          if (ok) { patch(id, { restorePrompted: false }); host.notice?.('success', host.t('worktree.restoredNotice'), { page: true }) }
          return ok
        } catch (error) {
          // 后端保留快照 ref；还原失败回到无法检查的卡片，由用户重试验证，不另弹错误卡。
          nextInspection(id); patch(id, { restoreStatus: 'unavailable' }); logger.warn('[react:send] worktree restore failed', { sessionId: id, error })
          return false
        }
      })
    },
    async retryWorktree(id: string) {
      const onSuccess = host.beginUserTurn?.(), failure = workspace.getSession(id)?.worktreeCreationFailure
      if (!failure || blocker(id, 'worktreeFailed') || chat.store.getState().sessions.get(id)?.running) return false
      return occupy(id, { preparing: true }, async hold => {
        worktree.restoreMessages(id)
        const original = workspace.getSession(id)!.worktreeCreationFailure!.request
        if (!await worktree.create(id, failure.plan, original, failure, () => stillActive(id, hold))) return false
        if (!original) return true
        const session = workspace.getSession(id)
        // 失败到重试之间可能切换过组织：留着的选择按同一规则重新算
        const { models } = modelsOn(workspace.store.getState(), session?.device, id), choice = resolveModelSelection(models, original, NO_MODEL)
        const provider = models.providers.find(item => item.name === choice.providerName)
        const snapshot: ComposerSnapshot = { sessionId: id, payload: { content: original.content, editorContent: original.content,
          attachments: original.attachments ?? [], references: original.references ?? [], reviewComments: original.reviewComments ?? [], skills: original.skills ?? [] },
          config: { ...choice, permissionMode: modelPermission(provider, session?.permissionMode),
            ...(original.delegated ? { delegated: true } : {}), reasoningEffort: original.reasoningEffort } }
        return run(snapshot, hold, { prepared: original.userMessageId, onSuccess })
      })
    },
    errorInfo(id: string): ChatErrorInfo | null { const runError = chat.store.getState().sessions.get(id)?.runError; return store.getState().sessions.get(id)?.error ?? (runError ? chatErrorOf(runError) : null) },
    recallPending,
    dispose() {
      recallPending()
      gate.dispose(); disposed = true; locks.clear(); queueUpdates.clear(); inspections.clear(); store.setState({ sessions: new Map() }) },
  }
}
