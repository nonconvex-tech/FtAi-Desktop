import { createStore } from 'zustand/vanilla'
import type { ChatService, SessionService } from '@/services'
import type { ChatReference } from '@/types'
import type { QueuedMessagePayload } from '@/lib/message-queue'
import { cloneChatReferences } from '@/lib/chat-reference'
import { resolveSideChatTargetId } from '../side-chat-routing'
import { createLifetime } from '@/lib/lifetime'
import { genId } from '@/lib/utils'
import { logger } from '@/lib/logger'
import { appOnly } from '@/lib/session-app'
import { modelsOn, type ReactWorkspace } from './workspace'
import type { ComposerSnapshot } from './composer'
import type { NoticeController } from './notices'

export interface SideChatTab { id: string; kind: 'sideChat'; sourceId: string; sessionId?: string; status: 'creating' | 'ready' | 'error'; error?: unknown }
interface Scope { activeId: string | null; lastVisibleId: string | null; open: boolean; resourceId: string | null }
type Initial = { kind: 'references'; references: ChatReference[] } | { kind: 'queue'; sessionId: string; itemId: string; payload: QueuedMessagePayload }

/** 标签及创建任务归应用实例；隐藏只卸载视图，关闭才撤销消费并在宿主归档。 */
export function createSideChats(workspace: ReactWorkspace, services: {
  chat: Pick<ChatService, 'forkSideChat'>; session: Pick<SessionService, 'archive'>
}, notices: NoticeController, host: {
  ready(): boolean; history(id: string): Promise<boolean>; release(id: string): void; reveal(sourceId: string): void
  submit(snapshot: ComposerSnapshot, onAttempt: () => void, onAccepted: () => void): Promise<boolean>
  queueStillPresent(sourceId: string, itemId: string): boolean
  removeQueue(sourceId: string, itemId: string): Promise<boolean>
  t(key: string, params?: Record<string, unknown>): string
}) {
  const lifetime = createLifetime(error => logger.warn('[react:side-chats] cleanup failed', error))
  const store = createStore<{ tabs: ReadonlyMap<string, SideChatTab>; scopes: ReadonlyMap<string, Scope>; cleanupErrors: ReadonlyMap<string, unknown>; queueTransfers: ReadonlySet<string>; acceptedQueues: ReadonlySet<string>; closePrompt: string | null }>(() => ({ tabs: new Map(), scopes: new Map(), cleanupErrors: new Map(), queueTransfers: new Set(), acceptedQueues: new Set(), closePrompt: null }))
  const owners = new Map<string, ReturnType<typeof createLifetime>>(), initial = new Map<string, Initial[]>(), archives = new Map<string, Promise<boolean>>()
  const leases = new Map<string, Set<() => void>>()
  const queueLeases = new Map<string, () => void>()
  function queueFlag(key: string, name: 'queueTransfers' | 'acceptedQueues', add: boolean) {
    if (!lifetime.disposed) store.setState(state => { const values = new Set(state[name]); if (add) values.add(key); else values.delete(key); return { [name]: values } })
  }
  const empty = (): Scope => ({ activeId: null, lastVisibleId: null, open: false, resourceId: null })
  const live = (tabId: string, owner: ReturnType<typeof createLifetime>) => !lifetime.disposed && !owner.disposed && owners.get(tabId) === owner && store.getState().tabs.has(tabId)
  const tabsFor = (sourceId: string | null) => [...store.getState().tabs.values()].filter(tab => tab.sourceId === sourceId)
  const owns = (sessionId: string) => [...store.getState().tabs.values()].some(tab => tab.sessionId === sessionId)
  function patch(id: string, changes: Partial<SideChatTab>) {
    const tab = store.getState().tabs.get(id)
    if (!lifetime.disposed && tab) store.setState(state => ({ tabs: new Map(state.tabs).set(id, { ...tab, ...changes }) }))
  }
  function scope(sourceId: string, changes: Partial<Scope>) { if (!lifetime.disposed) store.setState(state => ({ scopes: new Map(state.scopes).set(sourceId, { ...(state.scopes.get(sourceId) ?? empty()), ...changes }) })) }
  function selected(sourceId: string | null) { const id = sourceId ? store.getState().scopes.get(sourceId)?.activeId : null; return id ? store.getState().tabs.get(id) : undefined }
  function visibleSession(sourceId: string | null) { return sourceId && store.getState().scopes.get(sourceId)?.open ? selected(sourceId)?.sessionId ?? null : null }
  function show(tabId: string) {
    const tab = store.getState().tabs.get(tabId)
    if (lifetime.disposed || !tab) return
    host.reveal(tab.sourceId); scope(tab.sourceId, { activeId: tabId, lastVisibleId: tabId, open: true, resourceId: null })
    if (tab.sessionId) workspace.markRead(tab.sessionId)
  }
  function reportCleanup(id: string, error: unknown, notify: boolean) {
    logger.warn('[react:side-chats] archive failed', { sessionId: id, error })
    if (lifetime.disposed) return
    store.setState(state => ({ cleanupErrors: new Map(state.cleanupErrors).set(id, error) }))
    if (notify) notices.showNotice('error', host.t('sidePanel.sideChat.cleanupFailed'), { actions: [{ get label() { return host.t('common.retry') }, onClick: () => { void release(id) } }] })
  }
  function release(id: string, notify = true): Promise<boolean> {
    const session = workspace.getSession(id)
    if (session && session.ephemeralKind !== 'sideChat') {
      logger.warn('[react:side-chats] refused to archive a non-side session', { sessionId: id })
      return Promise.resolve(false)
    }
    const pending = archives.get(id)
    if (pending) return pending
    workspace.releaseSideChat(id); host.release(id)
    const operation = Promise.resolve().then(() => services.session.archive(id)).then(() => {
      if (!lifetime.disposed) store.setState(state => { const cleanupErrors = new Map(state.cleanupErrors); cleanupErrors.delete(id); return { cleanupErrors } })
      return true
    }).catch(error => { reportCleanup(id, error, notify); return false }).finally(() => { if (archives.get(id) === operation) archives.delete(id) })
    archives.set(id, operation)
    return operation
  }
  /** 只撤销前端等待。已发出的分叉/模型请求仍由迟到处理与宿主归档收口。 */
  function wait<T>(pending: Promise<T>, owner: ReturnType<typeof createLifetime>): Promise<T | undefined> {
    return new Promise((resolve, reject) => {
      const cancel = () => { owner.signal.removeEventListener('abort', cancel); resolve(undefined) }
      owner.signal.addEventListener('abort', cancel, { once: true })
      pending.then(value => { owner.signal.removeEventListener('abort', cancel); resolve(value) }, error => { owner.signal.removeEventListener('abort', cancel); reject(error) })
      if (owner.disposed) cancel()
    })
  }
  function parentAvailable(id: string) { const session = workspace.getSession(id); return !lifetime.disposed && host.ready() && !!session && !session.pending && !session.archived && !appOnly(session) && !session.ephemeralKind }
  // 队列消息移到侧聊失败的提示用 page 模式。
  async function removeSourceQueue(id: string, itemId: string) {
    if (!await host.removeQueue(id, itemId)) notices.showNotice('error', host.t('chat.composer.queue.sideChatTransferFailed'), { page: true, actions: [{ get label() { return host.t('common.retry') }, onClick: () => { void removeSourceQueue(id, itemId) } }] })
  }
  async function deliver(tabId: string, owner: ReturnType<typeof createLifetime>, content: Initial): Promise<boolean> {
    const tab = store.getState().tabs.get(tabId), session = workspace.getSession(tab?.sessionId)
    if (!tab || !session || !live(tabId, owner)) return false
    if (content.kind === 'references') return workspace.updateLocal(session.id, { draftReferences: [...(workspace.drafts.get(session.id).draftReferences ?? []), ...cloneChatReferences(content.references)] })
    const key = JSON.stringify([content.sessionId, content.itemId])
    // 另一个标签已接下同一消息时，旧的创建重试只能补删来源，不能再投递一次。
    if (store.getState().acceptedQueues.has(key)) { await removeSourceQueue(content.sessionId, content.itemId); return true }
    // 仅转移仍停放在来源的队列，期间占用来源发送门禁；不争抢正在执行的队列。
    if (!host.queueStillPresent(content.sessionId, content.itemId)) return false
    const reserved = queueLeases.get(key)
    const lease = reserved && workspace.ownsOperation(content.sessionId, reserved) ? reserved : workspace.acquireOperation(content.sessionId)
    if (!lease) return false
    let held = leases.get(tabId); if (!held) leases.set(tabId, held = new Set()); held.add(lease)
    let attempted = false, accepted = false, acknowledge!: (value: boolean) => void
    try {
      const receipt = new Promise<boolean>(resolve => { acknowledge = resolve })
      const state = workspace.store.getState(), { selection } = modelsOn(state, session.device)
      const snapshot: ComposerSnapshot = { sessionId: session.id, payload: structuredClone(content.payload), config: {
        providerName: session.selectedProviderName ?? selection.providerName, model: session.selectedModel ?? selection.model,
        reasoningEffort: session.reasoningEffort ?? state.defaultEffort, permissionMode: session.permissionMode ?? 'autoReview',
      } }
      void host.submit(snapshot, () => { attempted = true }, () => { accepted = true; queueFlag(JSON.stringify([content.sessionId, content.itemId]), 'acceptedQueues', true); acknowledge(true) }).then(() => acknowledge(false), () => acknowledge(false))
      if (!await wait(receipt, owner) || !live(tabId, owner)) return false
      await removeSourceQueue(content.sessionId, content.itemId)
      return true
    } finally {
      lease(); held.delete(lease); if (!held.size) leases.delete(tabId)
      // 已发出的输入不在“重试创建”里重放；未确认时来源队列仍保留，侧聊保留其失败气泡。
      if (attempted && !accepted) { const values = initial.get(tabId); if (values?.[0] === content) values.shift() }
    }
  }
  async function drain(tabId: string, owner: ReturnType<typeof createLifetime>) {
    const pending = initial.get(tabId)
    while (pending?.length && live(tabId, owner)) {
      const content = pending[0]!
      if (!await deliver(tabId, owner, content)) { if (live(tabId, owner)) notices.showNotice('error', host.t('chat.composer.queue.sideChatTransferFailed'), { page: true }); return false }
      if (pending[0] === content) pending.shift()
    }
    if (!pending?.length) initial.delete(tabId)
    return true
  }
  async function start(tabId: string) {
    const tab = store.getState().tabs.get(tabId)
    if (!tab || !parentAvailable(tab.sourceId)) return false
    owners.get(tabId)?.dispose()
    const owner = createLifetime(error => logger.warn('[react:side-chats] fork cleanup failed', error)); owners.set(tabId, owner)
    patch(tabId, { status: 'creating', error: undefined })
    try {
      let id = tab.sessionId
      if (!id) {
        const fork = services.chat.forkSideChat(tab.sourceId)
        // 关闭/卸载后才返回的宿主侧聊没有使用者，必须归档，不能重新挂回标签。
        void fork.then(lateId => { if (!live(tabId, owner)) void release(lateId, false) }).catch(() => {})
        id = await wait(fork, owner)
        if (!id || !live(tabId, owner)) return false
        patch(tabId, { sessionId: id })
      }
      if (!await workspace.waitForSession(id, owner.signal)) throw new Error(host.t('sidePanel.sideChat.sourceUnavailable'))
      if (!live(tabId, owner)) return false
      if (workspace.getSession(id)?.ephemeralKind !== 'sideChat') throw new Error(host.t('sidePanel.sideChat.sourceUnavailable'))
      if (!await wait(host.history(id), owner)) { if (live(tabId, owner)) throw new Error(host.t('chatContent.historyFailed')); return false }
      if (!live(tabId, owner)) return false
      patch(tabId, { status: 'ready' })
      return await drain(tabId, owner)
    } catch (error) {
      if (live(tabId, owner)) { patch(tabId, { status: 'error', error }); logger.warn('[react:side-chats] creation failed', { tabId, sourceId: tab.sourceId, error }) }
      return false
    }
  }
  async function open(sourceId: string, content?: Initial) {
    if (!parentAvailable(sourceId)) return false
    const id = genId('side-chat:')
    store.setState(state => ({ tabs: new Map(state.tabs).set(id, { id, sourceId, kind: 'sideChat', status: 'creating' }) }))
    if (content) initial.set(id, [structuredClone(content)])
    show(id)
    return start(id)
  }
  function addReferences(sourceId: string, references: ChatReference[]) {
    if (!parentAvailable(sourceId)) return Promise.resolve(false)
    const current = store.getState().scopes.get(sourceId) ?? empty(), tabs = tabsFor(sourceId)
    const id = resolveSideChatTargetId({ tabs, activeTabId: current.activeId, lastVisibleTabId: current.lastVisibleId, panelOpen: current.open })
    if (!id) return open(sourceId, { kind: 'references', references })
    const tab = store.getState().tabs.get(id)!, content: Initial = { kind: 'references', references: cloneChatReferences(references) }
    show(id)
    if (tab.status === 'ready' && owners.get(id)) return deliver(id, owners.get(id)!, content)
    initial.set(id, [...(initial.get(id) ?? []), content])
    return tab.status === 'error' ? start(id) : Promise.resolve(true)
  }
  return {
    store, open, addReferences, owns, selected, visibleSession, tabsFor, show, parentAvailable,
    requestClose(id: string | null) { if (!lifetime.disposed && (id === null || store.getState().tabs.has(id))) store.setState({ closePrompt: id }) },
    markRead(sourceId: string) { for (const tab of tabsFor(sourceId)) if (tab.sessionId) workspace.markRead(tab.sessionId) },
    hide(sourceId: string) { const current = store.getState().scopes.get(sourceId); if (current?.open) scope(sourceId, { open: false }) },
    resourceSession(sourceId: string | null) { return sourceId ? store.getState().scopes.get(sourceId)?.resourceId ?? null : null },
    activateResource(sourceId: string, sessionId: string) { scope(sourceId, { open: false, resourceId: sessionId }) },
    sourceOf(id: string) { return [...store.getState().tabs.values()].find(tab => tab.sessionId === id)?.sourceId ?? null },
    canMoveSession(oldId: string, newId: string) { return ![...store.getState().tabs.values()].some(tab => tab.sessionId === newId && tab.sessionId !== oldId) },
    moveSession(oldId: string, newId: string) {
      if (lifetime.disposed) return
      const state = store.getState(), tabs = new Map(state.tabs), scopes = new Map(state.scopes)
      for (const tab of tabs.values()) if (tab.sourceId === oldId || tab.sessionId === oldId) tabs.set(tab.id, { ...tab, ...(tab.sourceId === oldId ? { sourceId: newId } : {}), ...(tab.sessionId === oldId ? { sessionId: newId } : {}) })
      if (scopes.has(oldId)) { scopes.set(newId, scopes.get(oldId)!); scopes.delete(oldId) }
      for (const [id, value] of scopes) if (value.resourceId === oldId) scopes.set(id, { ...value, resourceId: newId })
      store.setState({ tabs, scopes })
    },
    retry(tabId: string) { const tab = store.getState().tabs.get(tabId); if (!tab || tab.status !== 'error') return Promise.resolve(false); return start(tabId) },
    async transferQueue(sourceId: string, itemId: string, payload: QueuedMessagePayload) {
      const key = JSON.stringify([sourceId, itemId])
      if (!host.queueStillPresent(sourceId, itemId) || store.getState().queueTransfers.has(key) || store.getState().acceptedQueues.has(key)) return false
      const lease = workspace.acquireOperation(sourceId)
      if (!lease) return false
      queueLeases.set(key, lease)
      queueFlag(key, 'queueTransfers', true)
      try { return await open(sourceId, { kind: 'queue', sessionId: sourceId, itemId, payload }) }
      finally { lease(); queueLeases.delete(key); queueFlag(key, 'queueTransfers', false) }
    },
    canTransferQueue(sourceId: string, itemId: string) { const key = JSON.stringify([sourceId, itemId]); return host.queueStillPresent(sourceId, itemId) && !workspace.store.getState().operatingSessionIds.has(sourceId) && !store.getState().queueTransfers.has(key) && !store.getState().acceptedQueues.has(key) },
    close(tabId: string) {
      const tab = store.getState().tabs.get(tabId)
      if (!tab || lifetime.disposed) return Promise.resolve(false)
      owners.get(tabId)?.dispose(); owners.delete(tabId); initial.delete(tabId)
      for (const release of leases.get(tabId) ?? []) release(); leases.delete(tabId)
      store.setState(state => { const tabs = new Map(state.tabs); tabs.delete(tabId); return { tabs, closePrompt: state.closePrompt === tabId ? null : state.closePrompt } })
      const current = store.getState().scopes.get(tab.sourceId), remaining = tabsFor(tab.sourceId), next = remaining[remaining.length - 1]?.id ?? null
      if (current?.activeId === tabId) scope(tab.sourceId, { activeId: next, lastVisibleId: next, open: !!next && current.open, resourceId: current.resourceId === tab.sessionId ? null : current.resourceId })
      else if (current?.resourceId === tab.sessionId) scope(tab.sourceId, { resourceId: null })
      return tab.sessionId ? release(tab.sessionId) : Promise.resolve(true)
    },
    /** 来源主会话被永久删除时直接撤掉其侧聊标签与本地态（宿主已级联永久删除，不再多发 archive 请求）。 */
    dropSource(sourceId: string) {
      if (lifetime.disposed) return
      const doomed = tabsFor(sourceId)
      if (!doomed.length && !store.getState().scopes.has(sourceId)) return
      const tabIds = new Set(doomed.map(tab => tab.id))
      for (const tab of doomed) {
        owners.get(tab.id)?.dispose(); owners.delete(tab.id); initial.delete(tab.id)
        for (const releaseLease of leases.get(tab.id) ?? []) releaseLease(); leases.delete(tab.id)
      }
      store.setState(state => {
        const tabs = new Map(state.tabs), scopes = new Map(state.scopes)
        for (const tabId of tabIds) tabs.delete(tabId)
        scopes.delete(sourceId)
        return { tabs, scopes, closePrompt: state.closePrompt && tabIds.has(state.closePrompt) ? null : state.closePrompt }
      })
      for (const tab of doomed) {
        if (!tab.sessionId) continue
        workspace.releaseSideChat(tab.sessionId)
        host.release(tab.sessionId)
      }
    },
    discard: release,
    async cleanupOrphans(ids: readonly string[]) { for (const id of ids) if (!lifetime.disposed && !owns(id)) await release(id, false) },
    dispose() {
      if (lifetime.disposed) return
      lifetime.dispose(); for (const owner of owners.values()) owner.dispose(); owners.clear()
      for (const held of leases.values()) for (const release of held) release(); leases.clear(); initial.clear()
      for (const release of queueLeases.values()) release(); queueLeases.clear()
      store.setState({ tabs: new Map(), scopes: new Map(), cleanupErrors: new Map(), queueTransfers: new Set(), acceptedQueues: new Set(), closePrompt: null })
    },
  }
}
export type ReactSideChats = ReturnType<typeof createSideChats>
