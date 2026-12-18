import { createStore } from 'zustand/vanilla'
import { validWorkCommand } from '@/lib/session-work'
import type { SubAgentService } from '@/services/sub-agent.service'
import type { WorkCommand, WorkResult, WorkSnapshot } from '@/types/session-work'

export interface WorkState {
  connection: 'loading' | 'live' | 'offline' | 'readonly'
  snapshot?: WorkSnapshot
  busy?: WorkCommand['action']
  feedback?: 'unknown' | 'changed' | (WorkResult & { label?: string })[]
}

/** 状态卡、摘要和工作区共用一个父会话订阅。切换后旧连接和旧命令回执都不能改写新订阅。 */
export function createSessionWork(service: Pick<SubAgentService, 'watchWork' | 'manageWork'>) {
  const store = createStore<ReadonlyMap<string, WorkState>>(() => new Map())
  const subscriptions = new Map<string, { readers: number; stop: () => void }>()
  let disposed = false
  function patch(id: string, change: Partial<WorkState>) {
    store.setState(previous => new Map(previous).set(id, { connection: 'loading', ...previous.get(id), ...change }), true)
  }
  function retain(id: string) {
    if (disposed) return () => {}
    let entry = subscriptions.get(id)
    if (!entry) {
      entry = { readers: 0, stop: () => {} }
      subscriptions.set(id, entry)
      patch(id, { connection: 'loading' })
      entry.stop = service.watchWork(id, update => {
        if (subscriptions.get(id) !== entry) return
        if (update === 'readonly') patch(id, { connection: 'readonly', snapshot: undefined })
        else if (update === 'offline') patch(id, { connection: 'offline' })
        else patch(id, { connection: 'live', snapshot: update })
      })
    }
    entry.readers++
    let released = false
    return () => {
      if (released || subscriptions.get(id) !== entry) return
      released = true
      if (--entry.readers) return
      subscriptions.delete(id)
      entry.stop()
      const next = new Map(store.getState())
      next.delete(id)
      store.setState(next, true)
    }
  }
  async function manage(id: string, command: WorkCommand) {
    const entry = subscriptions.get(id), state = store.getState().get(id)
    if (!entry || state?.connection !== 'live' || !state.snapshot || state.busy) return
    if (!validWorkCommand(state.snapshot, command)) { patch(id, { feedback: 'changed' }); return }
    patch(id, { busy: command.action, feedback: undefined })
    try {
      const results = await service.manageWork(id, command)
      // 命令编号在宿主重启后可能复用，回执始终显示提交时用户核对过的标题。
      const snapshot = state.snapshot
      const feedback = results.map(result => {
        const label = snapshot.tasks.find(task => task.id === result.id)?.label || snapshot.jobs.find(job => job.id === result.id)?.label
        return label ? { ...result, label } : result
      })
      if (subscriptions.get(id) === entry) patch(id, { busy: undefined, feedback })
    } catch {
      // 断线无法判定命令是否已经生效，不重发，也不把受理当作完成，等下一份真实状态。
      if (subscriptions.get(id) === entry) patch(id, { busy: undefined, feedback: 'unknown' })
    }
  }
  return { store, retain, manage,
    dismiss(id: string) { if (subscriptions.has(id)) patch(id, { feedback: undefined }) },
    dispose() {
      disposed = true
      const entries = [...subscriptions.values()]
      subscriptions.clear()
      for (const entry of entries) entry.stop()
      store.setState(new Map(), true)
    },
  }
}
