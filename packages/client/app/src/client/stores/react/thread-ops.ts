import { createStore } from 'zustand/vanilla'
import type { ChatService, AttachmentService } from '@/services'
import type { ChatReference, Message, Skill } from '@/types'
import { createMessageEditDraft, cloneRetainedEditAttachments, getForkableAssistantMessageIds, isLastUserMessage, showsMessageEdit, canReferenceMessageBeforeEdit, nextForkSessionTitle } from '@/lib/chat-message-edit'
import { toPayload, type InputDraft } from '@/lib/input-draft'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import { appOnly } from '@/lib/session-app'
import { modelPermission, resolveModelSelection } from '@/lib/model-selection'
import { modelsOn, type ReactWorkspace } from './workspace'
import type { ComposerSnapshot } from './composer'
import { createInputActions } from './input-actions'
import type { NoticeController } from './notices'

export interface ThreadServices {
  chat: Pick<ChatService, 'forkSession' | 'fileAttachmentPath'>
  attachments: Pick<AttachmentService, 'inspectPaths'>
}
export interface EditState { sourceId: string; message: Message; draft: InputDraft; targetId?: string; busy: boolean; error: unknown }
interface ForkState { messageId: string; targetId?: string; busy: boolean; complete?: boolean }
export function createThreadOps(workspace: ReactWorkspace, services: ThreadServices, notices: NoticeController, host: {
  ready(): boolean; busy(id: string): boolean; canStart(id: string): boolean
  beforeSend?(id: string): Promise<'proceed' | 'cancel' | 'failed'>
  history(id: string): Promise<boolean>
  replace(oldId: string, newId: string, lease: () => void): Promise<boolean>
  send(snapshot: ComposerSnapshot, onAttempt: () => void): Promise<boolean>
  begin(): void
  /** `ready`、`busy`、`canStart` 的结果可能变了。 */
  onAvailabilityChange?(listener: () => void): () => void
  discardSide?(id: string): void
  skills?(id: string): readonly Skill[]
  t(key: string, params?: Record<string, unknown>): string
}) {
  const lifetime = createLifetime(error => logger.warn('[react:threads] cleanup failed', error))
  const store = createStore<{
    edits: ReadonlyMap<string, EditState>; forks: ReadonlyMap<string, ForkState>
    focusRequest: { sessionId: string; token: number } | null
  }>(() => ({ edits: new Map(), forks: new Map(), focusRequest: null }))
  const targets = new Map<string, { messageId: string; targetId: string }>(), leases = new Set<() => void>()
  let token = 0
  const active = () => !lifetime.disposed && host.ready()
  const editFor = (id: string | null) => id ? store.getState().edits.get(id) ?? [...store.getState().edits.values()].find(edit => edit.targetId === id) : undefined
  function patch(sourceId: string, update: Partial<EditState>) {
    const edit = store.getState().edits.get(sourceId)
    if (!lifetime.disposed && edit) store.setState(state => ({ edits: new Map(state.edits).set(sourceId, { ...edit, ...update }) }))
  }
  const input = createInputActions({
    read: id => editFor(id)?.draft ?? null,
    write(id, change) {
      const edit = editFor(id)
      if (!edit || edit.busy || lifetime.disposed) return false
      patch(edit.sourceId, { draft: { ...edit.draft, ...structuredClone(change) } })
      return true
    },
    subscribe: store.subscribe,
    skills: id => host.skills?.(editFor(id)?.sourceId ?? id) ?? [],
  }, host.t)
  function available(id: string) {
    const session = workspace.getSession(id)
    return active() && !!session && !session.pending && !session.archived && !appOnly(session) && !session.worktree?.handoff && !host.busy(id) && !workspace.store.getState().operatingSessionIds.has(id)
      && !store.getState().edits.get(id)?.busy && !store.getState().forks.get(id)?.busy
  }
  function canEdit(id: string, messageId: string) {
    const session = workspace.getSession(id), pending = targets.get(id)
    const messages = workspace.messages.get(id)
    return available(id) && !!session && (!pending || pending.messageId === messageId) && messages.some(m => m.id === messageId && m.role === 'user' && !!m.turnId) && isLastUserMessage(messages, messageId)
  }
  /** 显示编辑按钮：最后一条用户消息，且宿主已经把它记进一轮。编辑要从那一轮之前分叉，没有轮次的消息（宿主还没确认、发送失败）编辑不了。 */
  function showsEdit(id: string, messageId: string) {
    return showsMessageEdit(workspace.messages.get(id), messageId)
  }
  function canFork(id: string, messageId: string) {
    const session = workspace.getSession(id)
    const messages = workspace.messages.get(id)
    return available(id) && !!session && !session.ephemeralKind && messages.some(m => m.id === messageId && !!m.turnId) && getForkableAssistantMessageIds(messages).has(messageId)
  }
  function end(sourceId: string) {
    const edit = store.getState().edits.get(sourceId), annotating = input.annotation.getState().request?.sessionId
    if (lifetime.disposed || !edit) return
    if (annotating === sourceId || annotating === edit.targetId) input.closeAnnotation()
    store.setState(state => { const edits = new Map(state.edits); edits.delete(sourceId); return { edits } })
  }
  lifetime.add(workspace.messages.store.subscribe(state => {
    for (const edit of store.getState().edits.values()) {
      if (!edit.busy && !edit.targetId && !isLastUserMessage(state.messages.get(edit.sourceId) ?? [], edit.message.id)) end(edit.sourceId)
    }
  }))
  function failure(sourceId: string, error: unknown) {
    if (lifetime.disposed) return
    patch(sourceId, { error })
    logger.warn('[react:threads] operation failed', { sessionId: sourceId, error })
    notices.showNotice('error', error instanceof Error ? error.message : String(error))
  }
  function modelConfig(id: string): ComposerSnapshot['config'] {
    const session = workspace.getSession(id)!, state = workspace.store.getState(), { models, selection } = modelsOn(state, session.device, id)
    // 显式选择已失效时不回退；等待之前冻结，等待期间若模型目录变更只验证这同一份选择。
    const choice = resolveModelSelection(models.providers, { providerName: session.selectedProviderName, model: session.selectedModel }, selection)
    return { ...choice, reasoningEffort: session.reasoningEffort ?? state.defaultEffort,
      permissionMode: modelPermission(models.providers.find(item => item.name === choice.providerName), session.permissionMode) }
  }
  /** 这份选择在会话所在设备的模型目录里还有没有。 */
  const validModel = (id: string, config: ComposerSnapshot['config']) => modelsOn(workspace.store.getState(), workspace.getSession(id)?.device, id).models.providers.some(p => p.name === config.providerName && p.models.some(m => m.id === config.model))
  /**
   * 提交前要核对的会话。接替完成前这次编辑还归旧会话：目标可能没进目录、没读历史，这些由接替自己等、自己读并核对，
   * 先查目标会让接替半途失败后的再次提交永远发不出去。接替完成后旧会话已归档，只剩目标能发送。
   */
  const submitOwner = ({ sourceId, targetId }: EditState) => targetId && workspace.getSession(sourceId)?.archived ? targetId : sourceId
  async function submitEditing(id: string): Promise<boolean> {
    const edit = editFor(id)
    if (!edit || edit.busy || !active() || !workspace.getSession(id)) return false
    const { sourceId } = edit, target = targets.get(sourceId)
    const side = workspace.getSession(sourceId)?.ephemeralKind === 'sideChat'
    const submitId = submitOwner(edit)
    if (!host.canStart(submitId) || (!target && !canEdit(sourceId, edit.message.id))) return false
    const release = workspace.acquireOperation(sourceId)
    if (!release) return false
    leases.add(release); patch(sourceId, { busy: true, error: null }); input.closeAnnotation()
    // 模型取卡片所在的会话：用户看到并选的是它，接替半途失败后卡片可能已经跟着选择到了目标上。
    const draft = structuredClone(edit.draft), config = modelConfig(id)
    let attempted = false
    try {
      // 先按原语义同步锁定会话并冻结模型，再等待插件；取消时原编辑器和源会话均保持。
      const gate = host.beforeSend?.(submitId)
      const decision = gate ? await gate : 'proceed'
      if (decision === 'failed') throw new Error(host.t('chat.composer.beforeSendFailed'))
      if (decision === 'cancel' || !active() || host.busy(submitId) || workspace.getSession(submitId)?.archived) return false
      const original = workspace.messages.get(sourceId).find(m => m.id === edit.message.id) ?? edit.message
      const attachments = cloneRetainedEditAttachments(original), payload = toPayload({ ...draft, draftAttachments: attachments })
      if (!payload) return false
      if (attachments.some(file => file.kind === 'image' && !file.path && file.hostAttachment)) throw new Error(host.t('chat.errors.editImageNotRetained'))
      const retained = await Promise.all(attachments.map(async file => {
        if (file.path || !file.hostAttachment) return file
        const { hostAttachment, ...local } = file
        return { ...local, path: await services.chat.fileAttachmentPath(hostAttachment.attachmentId, file.name) }
      }))
      const images = retained.filter(file => file.kind === 'image')
      if (images.length && (await services.attachments.inspectPaths(images.map(file => file.path))).attachments.filter(file => file.kind === 'image').length !== images.length) throw new Error(host.t('chat.errors.missingImageAttachment'))
      if (!active()) return false
      if (!validModel(sourceId, config)) throw new Error(host.t('chat.errors.modelUnavailable'))
      if (!target) {
        const source = workspace.getSession(sourceId)
        if (!source || source.archived || host.busy(sourceId) || !isLastUserMessage(workspace.messages.get(sourceId), edit.message.id)) return false
        await workspace.hostWritesSettled(sourceId)
        if (!active() || host.busy(sourceId)) return false
        const targetId = await services.chat.forkSession({ sessionId: sourceId, turnId: original.turnId!, at: 'before' })
        if (!active() || !workspace.getSession(sourceId)) { if (side) host.discardSide?.(targetId); return false }
        targets.set(sourceId, { messageId: edit.message.id, targetId }); patch(sourceId, { targetId })
      }
      const newId = targets.get(sourceId)!.targetId
      if (!await host.replace(sourceId, newId, release) || !active()) return false
      const snapshot: ComposerSnapshot = { sessionId: newId, config, payload: { ...payload, attachments: retained } }
      const sent = await host.send(snapshot, () => {
        // 本次输入已落为新气泡；后续失败由运行事件呈现，不在原编辑器重试已发出的输入。
        attempted = true; targets.delete(sourceId); end(sourceId)
        if (workspace.store.getState().currentSessionId === newId) store.setState({ focusRequest: { sessionId: newId, token: ++token } })
      })
      if (!sent && !attempted && active()) throw new Error(host.t(validModel(sourceId, config) ? 'chat.message.editUnavailable' : 'chat.errors.modelUnavailable'))
      return sent || attempted
    } catch (error) { failure(sourceId, error); return false }
    finally {
      release(); leases.delete(release); patch(sourceId, { busy: false })
      if (!targets.has(sourceId) && !isLastUserMessage(workspace.messages.get(sourceId), edit.message.id)) end(sourceId)
    }
  }
  return {
    ...input,
    store, available, canEdit, showsEdit, canFork, editFor, submitEditing,
    /** 能不能编辑、分叉、提交编辑变了。 */
    onAvailabilityChange(listener: () => void) {
      const stops = [store.subscribe(listener), host.onAvailabilityChange?.(listener)]
      return () => stops.forEach(stop => stop?.())
    },
    canSubmit(id: string) { const edit = editFor(id); return !!edit && host.canStart(submitOwner(edit)) },
    releaseSession(id: string) { const edit = editFor(id); if (edit) { targets.delete(edit.sourceId); end(edit.sourceId) } },
    beginEdit(id: string, messageId: string) {
      if (!canEdit(id, messageId)) return false
      const message = workspace.messages.get(id).find(m => m.id === messageId)!
      host.begin(); input.closeAnnotation()
      store.setState(state => ({ edits: new Map(state.edits).set(id, { sourceId: id, message: structuredClone(message), draft: createMessageEditDraft(message, host.skills?.(id) ?? [], host.t), targetId: targets.get(id)?.targetId, busy: false, error: null }) }))
      return true
    },
    cancel(id: string) { const edit = editFor(id); if (edit && !edit.busy) end(edit.sourceId) },
    editAnnotation(id: string, referenceId: string, quick = false) { if (!editFor(id)?.busy) input.editAnnotation(id, referenceId, quick) },
    /** 把引用加进正在编辑的草稿；没在编辑时为 null，编辑的那条之后的内容不能引用。 */
    quoteReference(id: string, reference: ChatReference): boolean | null {
      const edit = editFor(id)
      if (!edit) return null
      if (edit.busy || reference.origin.type !== 'message') return false
      const sourceMessageId = reference.origin.messageId
      const allowed = edit.targetId === id
        ? workspace.messages.get(id).some(message => message.id === sourceMessageId)
        : canReferenceMessageBeforeEdit(workspace.messages.get(edit.sourceId), edit.message.id, sourceMessageId)
      return allowed && input.addReference(id, reference)
    },
    requestSubmit: submitEditing,
    requestFocus(sessionId: string) { if (!lifetime.disposed) store.setState({ focusRequest: { sessionId, token: ++token } }) },
    consumeFocus(value: number) { if (lifetime.disposed || store.getState().focusRequest?.token !== value) return false; store.setState({ focusRequest: null }); return true },
    async forkFromMessage(id: string, messageId: string) {
      if (!canFork(id, messageId)) return false
      const release = workspace.acquireOperation(id)
      if (!release) return false
      leases.add(release)
      const source = workspace.getSession(id)!, message = workspace.messages.get(id).find(m => m.id === messageId)!
      let fork = store.getState().forks.get(id)
      if (fork?.messageId !== messageId || fork.complete) fork = { messageId, busy: false }
      const current = { ...fork, busy: true }; store.setState(state => ({ forks: new Map(state.forks).set(id, { ...current }) }))
      try {
        await workspace.hostWritesSettled(id)
        if (!active() || host.busy(id)) return false
        if (!current.targetId) current.targetId = await services.chat.forkSession({ sessionId: id, turnId: message.turnId!, at: 'after', title: nextForkSessionTitle(source.title, [...workspace.store.getState().sessions.values()].map(s => s.title)) })
        if (!lifetime.disposed) store.setState(state => ({ forks: new Map(state.forks).set(id, { ...current }) }))
        if (!active()) return false
        if (!await workspace.waitForSession(current.targetId, lifetime.signal) || !await host.history(current.targetId)) {
          if (active()) throw new Error(host.t('chat.message.forkUnavailable'))
          return false
        }
        if (!active()) return false
        const targetId = current.targetId
        const switched = workspace.store.getState().currentSessionId === id
        if (switched) { workspace.selectSession(targetId); store.setState({ focusRequest: { sessionId: targetId, token: ++token } }) }
        current.complete = true
        // 明确告知用户已创建分支对话，避免误触分叉按钮或在等待期间切走会话后不知副本来源。
        const targetTitle = workspace.getSession(targetId)?.title?.trim()
        const noticeMessage = targetTitle
          ? host.t('chat.message.forkCreatedWithTitle', { title: targetTitle })
          : host.t('chat.message.forkCreated')
        notices.showNotice('success', noticeMessage, switched ? {} : {
          actions: [{
            get label() { return host.t('chat.message.forkOpen') },
            onClick: () => {
              if (!active() || !workspace.getSession(targetId)) return
              workspace.selectSession(targetId)
              store.setState({ focusRequest: { sessionId: targetId, token: ++token } })
            },
          }],
        })
        return true
      } catch (error) { failure(id, error); return false }
      finally { release(); leases.delete(release); if (!lifetime.disposed) store.setState(state => ({ forks: new Map(state.forks).set(id, { ...current, busy: false }) })) }
    },
    dispose() { if (lifetime.disposed) return; lifetime.dispose(); for (const release of leases) release(); leases.clear(); targets.clear(); input.closeAnnotation(); store.setState({ edits: new Map(), forks: new Map(), focusRequest: null }) },
  }
}
export type ReactThreadOps = ReturnType<typeof createThreadOps>
