import { createStore } from 'zustand/vanilla'
import type { BackgroundState, SubAgentResumeOutcome, SubAgentService, SubAgentStatus } from '@/services/sub-agent.service'
import type { Message } from '@/types'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { ReactWorkspace } from './workspace'

interface Target { parentId: string; sessionId: string; cwd: string; label: string }
interface Panel extends Target { messages: Message[]; loading: boolean; loaded: boolean; failed: boolean }

export const EMPTY_BACKGROUND: BackgroundState = { autoWakePaused: null, runningJobs: [] }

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

function withBusyKey(set: ReadonlySet<string>, key: string, active: boolean): ReadonlySet<string> {
  if (set.has(key) === active) return set
  const next = new Set(set)
  if (active) next.add(key)
  else next.delete(key)
  return next
}

/**
 * 胶囊共享状态订阅；内容仅在当前面板可见时按步骤读取，绝不接入主会话目录。
 * `mainSessionId` 是主列正在显示的会话：首页即当前会话，已安排页是右栏的会话。子 agent 面板只属于它，
 * 不能按首页的 `currentSessionId` 判断，否则已安排页里打不开、或一有会话更新就被关掉。
 */
export function createSubAgents(workspace: ReactWorkspace, service: SubAgentService, mainSessionId: () => string | null = () => workspace.store.getState().currentSessionId) {
  const lifetime = createLifetime(error => logger.warn('[react:sub-agents] cleanup failed', error))
  const store = createStore<{
    statuses: ReadonlyMap<string, SubAgentStatus>
    backgrounds: ReadonlyMap<string, BackgroundState>
    busyKeys: ReadonlySet<string>
    panel: Panel | null
    panels: ReadonlyMap<string, Panel>
  }>(() => ({ statuses: new Map(), backgrounds: new Map(), busyKeys: new Set(), panel: null, panels: new Map() }))
  const statuses = new Map<string, { count: number; owner: ReturnType<typeof createLifetime> }>()
  const backgrounds = new Map<string, { count: number; owner: ReturnType<typeof createLifetime> }>()
  let content: ReturnType<typeof createLifetime> | undefined

  /** `parentId` 是胶囊所在的父会话：子会话跟着它所在的设备。 */
  function retain(id: string, parentId?: string) {
    if (lifetime.disposed) return () => {}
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

  /** 按会话引用计数订阅轻量后台状态（自动唤醒暂停态 + 运行中后台命令）；无人订阅时自动断开。 */
  function retainBackground(sessionId: string) {
    if (lifetime.disposed || !service.watchBackground) return () => {}
    let entry = backgrounds.get(sessionId)
    if (!entry) {
      const owner = createLifetime(error => logger.warn('[react:sub-agents] background cleanup failed', error))
      entry = { count: 0, owner }; backgrounds.set(sessionId, entry)
      try {
        owner.add(service.watchBackground(sessionId, next => {
          if (!lifetime.disposed && !owner.disposed) {
            store.setState(state => ({ backgrounds: new Map(state.backgrounds).set(sessionId, next) }))
          }
        }))
      } catch (error) {
        backgrounds.delete(sessionId); owner.dispose(); throw error
      }
    }
    entry.count++
    let released = false
    return () => {
      if (released) return
      released = true
      if (lifetime.disposed || backgrounds.get(sessionId) !== entry) return
      if (--entry!.count === 0) {
        entry!.owner.dispose(); backgrounds.delete(sessionId)
        store.setState(state => { const next = new Map(state.backgrounds); next.delete(sessionId); return { backgrounds: next } })
      }
    }
  }

  async function runBusy<T>(key: string, task: () => Promise<T>): Promise<T | undefined> {
    if (lifetime.disposed || store.getState().busyKeys.has(key)) return undefined
    store.setState(state => ({ busyKeys: withBusyKey(state.busyKeys, key, true) }))
    try {
      return await task()
    } finally {
      if (!lifetime.disposed) store.setState(state => ({ busyKeys: withBusyKey(state.busyKeys, key, false) }))
    }
  }

  function close() { content?.dispose(); content = undefined; if (store.getState().panel) store.setState({ panel: null }) }
  function open(target: Target) {
    if (lifetime.disposed || mainSessionId() !== target.parentId) return false
    const previous = store.getState().panels.get(target.sessionId)
    const retained = previous?.parentId === target.parentId && previous.cwd === target.cwd ? previous : null
    if (store.getState().panel?.sessionId === target.sessionId && content && !content.disposed && retained) return true
    close()
    const owner = createLifetime(error => logger.warn('[react:sub-agents] content cleanup failed', error)); content = owner
    const initial: Panel = { ...target, messages: retained?.messages ?? [], loading: true, loaded: retained?.loaded ?? false, failed: false }
    store.setState(state => ({ panel: initial, panels: new Map(state.panels).set(target.sessionId, initial) }))
    const patch = (update: Partial<Panel>) => { if (!lifetime.disposed && !owner.disposed) store.setState(state => { const panel = { ...state.panels.get(target.sessionId)!, ...update }; return { panel, panels: new Map(state.panels).set(target.sessionId, panel) } }) }
    try {
      owner.add(retain(target.sessionId, target.parentId))
      owner.add(service.watchSession(target.sessionId, target.cwd, {
        messages: messages => patch({ messages: reuseUnchanged(store.getState().panels.get(target.sessionId)?.messages ?? [], messages), loading: false, loaded: true, failed: false }),
        failed: () => patch({ loading: false, failed: true }),
      }, target.parentId))
    } catch (error) { patch({ loading: false, failed: true }); logger.warn('[react:sub-agents] open failed', { sessionId: target.sessionId, error }) }
    return true
  }
  /** 主列换了会话时收起属于旧会话的面板。 */
  function followMain() { const panel = store.getState().panel; if (panel && panel.parentId !== mainSessionId()) close() }
  lifetime.add(workspace.store.subscribe(followMain))
  return {
    store,
    retain,
    retainBackground,
    open,
    close,
    followMain,
    async stop(parentId: string, childId: string): Promise<boolean> {
      if (!service.stop) return false
      return (await runBusy(`agent:${childId}`, () => service.stop!(parentId, childId))) ?? false
    },
    async stopAll(parentId: string): Promise<string[]> {
      if (!service.stopAll) return []
      return (await runBusy(`stopAll:${parentId}`, () => service.stopAll!(parentId))) ?? []
    },
    async resume(parentId: string, childIds: readonly string[], prompt?: string): Promise<SubAgentResumeOutcome[]> {
      if (!service.resume || !childIds.length) return []
      const key = childIds.length === 1 ? `agent:${childIds[0]}` : `resumeAll:${parentId}`
      return (await runBusy(key, async () => {
        // 子 Agent 恢复时跟随主对话记着的模型，它失效时先换成输入框显示的那个；换不了（如要用户重选）由宿主按原样报告
        await workspace.commitModel(parentId)
        return service.resume!(parentId, childIds, prompt)
      })) ?? []
    },
    async killJob(sessionId: string, jobId: string): Promise<void> {
      if (!service.killJob) return
      await runBusy(`job:${jobId}`, () => service.killJob!(sessionId, jobId))
    },
    async killAllJobs(sessionId: string): Promise<number> {
      if (!service.killAllJobs) return 0
      return (await runBusy(`killAllJobs:${sessionId}`, () => service.killAllJobs!(sessionId))) ?? 0
    },
    forget(id: string) { if (store.getState().panel?.sessionId === id) close(); store.setState(state => { const panels = new Map(state.panels); panels.delete(id); return { panels } }) },
    moveParent(oldId: string, newId: string, messages: readonly Message[]) {
      if (lifetime.disposed) return
      const keep = new Set<string>()
      for (const message of messages) {
        for (const block of message.blocks ?? []) {
          if (block.type === 'subagent') keep.add(block.sessionId)
        }
      }
      store.setState(state => {
        let changed = false
        const panels = new Map(state.panels)
        for (const [id, entry] of panels) {
          if (entry.parentId === oldId && keep.has(id)) {
            panels.set(id, { ...entry, parentId: newId })
            changed = true
          }
        }
        const panel = state.panel && state.panel.parentId === oldId && keep.has(state.panel.sessionId)
          ? { ...state.panel, parentId: newId }
          : state.panel
        if (!changed && panel === state.panel) return state
        return { panel, panels }
      })
    },
    retry() { const panel = store.getState().panel; close(); return panel ? open(panel) : false },
    dispose() {
      if (lifetime.disposed) return
      lifetime.dispose(); close()
      for (const entry of statuses.values()) entry.owner.dispose()
      statuses.clear()
      for (const entry of backgrounds.values()) entry.owner.dispose()
      backgrounds.clear()
      store.setState({ statuses: new Map(), backgrounds: new Map(), busyKeys: new Set(), panel: null, panels: new Map() })
    },
  }
}
