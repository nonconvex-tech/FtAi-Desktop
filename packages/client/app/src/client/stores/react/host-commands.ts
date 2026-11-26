import { createStore } from 'zustand/vanilla'
import type { CommandService } from '@/services/command.service'
import type { CommandDescriptor } from '@/types/host/commands'
import { logger } from '@/lib/logger'

/**
 * 宿主命令表在界面的投影：每个打开过输入框的会话一份。命令可以按 agent 注册，所以按会话读；还没发第一条消息的新会话宿主不认识，
 * 读到的是全局命令。读失败时留着上一份：菜单少更新一次，不把命令都弄没。
 */
export function createHostCommands(service?: CommandService) {
  const store = createStore<{ sessions: ReadonlyMap<string, readonly CommandDescriptor[]> }>(() => ({ sessions: new Map() }))
  const loading = new Map<string, object>()
  let stop: (() => void) | undefined
  let disposed = false
  async function load(id: string) {
    if (!service || disposed) return
    const token = {}
    loading.set(id, token)
    try {
      const commands = await service.list(id)
      // 只认这个会话最新的一次读取：晚到的旧结果不盖新的
      if (!disposed && loading.get(id) === token) store.setState(state => ({ sessions: new Map(state.sessions).set(id, commands) }))
    } catch (error) { logger.warn('[react:commands] list failed', { sessionId: id, error }) }
  }
  return {
    store,
    load,
    execute(id: string, line: string) {
      if (!service) return Promise.resolve(null)
      return service.execute(id, line)
    },
    releaseSession(id: string) {
      loading.delete(id)
      if (store.getState().sessions.has(id)) store.setState(state => { const sessions = new Map(state.sessions); sessions.delete(id); return { sessions } })
    },
    connect() {
      if (!service || stop || disposed) return
      stop = service.onChanged(() => { for (const id of store.getState().sessions.keys()) void load(id) })
    },
    dispose() {
      disposed = true
      stop?.()
      stop = undefined
      loading.clear()
    },
  }
}

export type ReactHostCommands = ReturnType<typeof createHostCommands>
