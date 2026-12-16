import { createStore } from 'zustand/vanilla'
import type { GoalService } from '@/services/goal.service'
import type { ChatGoal } from '@/types'
import { createLifetime } from '@/lib/lifetime'
import { logger } from '@/lib/logger'
import type { ReactWorkspace } from './workspace'

const initialState = () => ({ goals: new Map<string, ChatGoal | null>() })

/**
 * 当前会话常驻订阅，读过的后台会话只在宿主通知变化时刷新；不在前端安排 Goal 轮次。
 * @param mainSessionId 是主列正在显示的会话（已安排页里是右栏的会话），常驻订阅跟着它，不只跟首页当前会话。
 */
export function createGoals(workspace: ReactWorkspace, service: Pick<GoalService, 'get' | 'watch' | 'onChanged'>, mainSessionId: () => string | null = () => workspace.store.getState().currentSessionId) {
  const lifetime = createLifetime(error => logger.warn('[react:goals] cleanup failed', error))
  const store = createStore<{ goals: ReadonlyMap<string, ChatGoal | null> }>(initialState)
  const versions = new Map<string, number>(), loads = new Map<string, object>()
  let current: string | null = null, owner: ReturnType<typeof createLifetime> | undefined
  function remember(id: string, goal: ChatGoal | null) {
    if (lifetime.disposed || !workspace.getSession(id)) return
    versions.set(id, (versions.get(id) ?? 0) + 1)
    store.setState(state => ({ goals: new Map(state.goals).set(id, structuredClone(goal)) }))
  }
  async function refresh(id: string) {
    if (lifetime.disposed || !workspace.getSession(id)) return
    const token = {}, version = versions.get(id)
    loads.set(id, token)
    try {
      const goal = await service.get(id)
      // 慢读取不能覆盖期间已收到的 watch 投影，也不能在切走/销毁后复活旧订阅。
      if (loads.get(id) === token && versions.get(id) === version) remember(id, goal)
    } catch (error) { if (!lifetime.disposed) logger.warn('[react:goals] read failed', { sessionId: id, error }) }
    finally { if (loads.get(id) === token) loads.delete(id) }
  }
  function sync() {
    const id = workspace.store.getState().ready ? mainSessionId() : null
    if (current === id) return
    owner?.dispose(); current = id
    if (!id) return
    owner = createLifetime(error => logger.warn('[react:goals] watch failed', error))
    const active = owner
    active.add(service.watch(id, goal => { if (!active.disposed) remember(id, goal) }))
  }
  lifetime.add(() => owner?.dispose())
  lifetime.add(workspace.store.subscribe(sync))
  lifetime.add(service.onChanged(id => { if (store.getState().goals.has(id)) void refresh(id) }))
  sync()
  return { store, refresh, sync,
    dispose() { if (lifetime.disposed) return; lifetime.dispose(); loads.clear(); versions.clear(); store.setState(initialState()) },
  }
}
