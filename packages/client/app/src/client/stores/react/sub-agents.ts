import { createStore } from 'zustand/vanilla'
import type { SubAgentService, SubAgentStatus } from '@/services/sub-agent.service'
import type { Message } from '@/types'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { ReactWorkspace } from './workspace'
import { createSessionWork } from './session-work'

interface Target { parentId: string; sideChatId?: string; sessionId: string; cwd: string; label: string }
interface Panel extends Target { messages: Message[]; loading: boolean; loaded: boolean; failed: boolean; historical?: boolean }

/** 序列化结果按消息对象缓存：上一份消息在下一次刷新时还要比较。 */
const serialized = new WeakMap<Message, string>()
const json = (message: Message) => { let value = serialized.get(message); if (value === undefined) serialized.set(message, value = JSON.stringify(message)); return value }
/**
 * 子 agent 的会话每次刷新都从全部事件重建出一份新消息；内容没变的消息沿用上一份的对象，
 * 面板里没变的消息（memo 的 Message）就不必重渲染。按 id 对应、按序列化内容比较。
 */
function reuseUnchanged(previous: readonly Message[], next: readonly Message[]): Message[] {
  const byId = new Map(previous.map(message => [message.id, message]))
  return next.map(message => { const old = byId.get(message.id); return old && json(old) === json(message) ? old : message })
}

/**
 * 胶囊共享状态订阅；内容仅在当前面板可见时按步骤读取，绝不接入主会话目录。
 * `mainSessionId` 是主列正在显示的会话：首页即当前会话，已安排页是右栏的会话。子 agent 面板只属于它，
 * 不能按首页的 `currentSessionId` 判断，否则已安排页里打不开、或一有会话更新就被关掉。
 */
export function createSubAgents(workspace: ReactWorkspace, service: SubAgentService, mainSessionId: () => string | null = () => workspace.store.getState().currentSessionId) {
  const lifetime = createLifetime(error => logger.warn('[react:sub-agents] cleanup failed', error))
  const store = createStore<{ statuses: ReadonlyMap<string, SubAgentStatus>; panel: Panel | null; panels: ReadonlyMap<string, Panel> }>(() => ({ statuses: new Map(), panel: null, panels: new Map() }))
  const statuses = new Map<string, { count: number; owner: ReturnType<typeof createLifetime> }>()
  const work = createSessionWork(service)
  lifetime.add(work.dispose)
  let content: ReturnType<typeof createLifetime> | undefined
  /** `parentId` 是胶囊所在的父会话：子会话跟着它所在的设备。 */
  function retain(id: string, parentId?: string) {
    if (lifetime.disposed) return () => {}
    // 旧版状态由 session.follow 读取完整记录。未核实本机宿主能力前也不能仅凭历史里的子会话 ID 订阅。
    if (parentId && !workspace.getSession(parentId)?.device && work.store.getState().get(parentId)?.connection !== 'readonly') return () => {}
    let entry = statuses.get(id)
    if (!entry) {
      const owner = createLifetime(error => logger.warn('[react:sub-agents] status cleanup failed', error))
      entry = { count: 0, owner }; statuses.set(id, entry)
      try { owner.add(service.watchStatus(id, status => { if (!lifetime.disposed && !owner.disposed) store.setState(state => ({ statuses: new Map(state.statuses).set(id, status) })) }, parentId)) }
      catch (error) { statuses.delete(id); owner.dispose(); throw error }
    }
    entry.count++
    let released = false
    return () => {
      if (released) return
      released = true
      if (lifetime.disposed || statuses.get(id) !== entry) return
      if (--entry!.count === 0) { entry!.owner.dispose(); statuses.delete(id); store.setState(state => { const next = new Map(state.statuses); next.delete(id); return { statuses: next } }) }
    }
  }
  let handoff: { oldId: string; target: Target } | undefined
  function close() {
    handoff = undefined
    content?.dispose(); content = undefined
    if (store.getState().panel) store.setState({ panel: null })
  }
  function open(target: Target) {
    if (lifetime.disposed || mainSessionId() !== target.parentId) return false
    // 侧聊的子任务归侧聊所有，标签仍归主列。只允许从已登记的临时侧聊核对归属。
    if (target.sideChatId && workspace.getSession(target.sideChatId)?.ephemeralKind !== 'sideChat') return false
    const source = target.sideChatId ?? target.parentId
    const previous = store.getState().panels.get(target.sessionId)
    const retained = previous?.parentId === target.parentId && previous.sideChatId === target.sideChatId && previous.cwd === target.cwd ? previous : null
    if (store.getState().panel?.sessionId === target.sessionId && content && !content.disposed && retained) return true
    close()
    const owner = createLifetime(error => logger.warn('[react:sub-agents] content cleanup failed', error)); content = owner
    const initial: Panel = { ...target, messages: retained?.messages ?? [], loading: true, loaded: retained?.loaded ?? false, failed: false }
    store.setState(state => ({ panel: initial, panels: new Map(state.panels).set(target.sessionId, initial) }))
    const patch = (update: Partial<Panel>) => { if (!lifetime.disposed && !owner.disposed) store.setState(state => { const panel = { ...state.panels.get(target.sessionId)!, ...update }; return { panel, panels: new Map(state.panels).set(target.sessionId, panel) } }) }
    // 独立分叉和被接替的旧会话可能仍有相同的历史 ID。先等归属快照，再跟随子会话；失联或转交后立即停止跟随。
    let reading: ReturnType<typeof createLifetime> | undefined
    const sync = () => {
      if (owner.disposed) return
      const state = work.store.getState().get(source)
      const legacy = state?.connection === 'readonly'
      const owned = state?.connection === 'live' && state.snapshot?.tasks.some(task => task.id === target.sessionId)
      if (!owned && !legacy) {
        reading?.dispose(); reading = undefined
        if (state?.connection === 'live' && !store.getState().panel?.historical) {
          patch({ historical: true, loading: false, loaded: false, messages: [] })
        }
        return
      }
      if (reading) return
      const reader = createLifetime(error => logger.warn('[react:sub-agents] read cleanup failed', error))
      reading = reader
      patch({ historical: false, loading: true, failed: false })
      try {
        if (legacy) reader.add(retain(target.sessionId, source))
        reader.add(service.watchSession(target.sessionId, target.cwd, {
          messages: messages => {
            if (!reader.disposed) patch({ messages: reuseUnchanged(store.getState().panels.get(target.sessionId)?.messages ?? [], messages), loading: false, loaded: true, failed: false })
          },
          failed: () => { if (!reader.disposed) patch({ loading: false, failed: true }) },
        }, source))
      } catch (error) { patch({ loading: false, failed: true }); logger.warn('[react:sub-agents] open failed', { sessionId: target.sessionId, error }) }
    }
    owner.add(work.retain(source))
    owner.add(work.store.subscribe(sync))
    owner.add(() => reading?.dispose())
    sync()
    return true
  }
  /** 主列换了会话时收起属于旧会话的面板。 */
  function followMain() {
    const main = mainSessionId(), panel = store.getState().panel
    if (panel && (panel.parentId !== main || (panel.sideChatId && !workspace.getSession(panel.sideChatId)))) close()
    if (!handoff || main === handoff.oldId) return
    const { target } = handoff
    handoff = undefined
    if (main === target.parentId) open(target)
  }
  lifetime.add(workspace.store.subscribe(followMain))
  return { store, work, retain, open, close, followMain,
    forget(id: string) { if (store.getState().panel?.sessionId === id) close(); store.setState(state => { const panels = new Map(state.panels); panels.delete(id); return { panels } }) },
    moveParent(oldId: string, newId: string, messages: readonly Message[]) {
      const panel = store.getState().panel
      if (lifetime.disposed || panel?.parentId !== oldId) return
      // 结束原父会话的读取；新标签将按新归属重新订阅，不能把旧面板缓存直接挂在新会话下。
      close()
      if (messages.some(message => message.blocks?.some(block => block.type === 'subagent' && block.sessionId === panel.sessionId))) {
        // movePanels 先于 selectSession；等主列真正指向接替方再开，若用户切到第三个会话则放弃。
        handoff = { oldId, target: { parentId: newId, sideChatId: panel.sideChatId, sessionId: panel.sessionId, label: panel.label, cwd: panel.cwd } }
        followMain()
      }
    },
    retry() { const panel = store.getState().panel; close(); return panel ? open(panel) : false },
    dispose() { if (lifetime.disposed) return; lifetime.dispose(); close(); for (const entry of statuses.values()) entry.owner.dispose(); statuses.clear(); store.setState({ statuses: new Map(), panel: null, panels: new Map() }) },
  }
}
