import type { AgentViewSource } from '@/lib/agent-view/agent-view-source'
import type { ReactAgentView } from './agent-view'
import type { FeatureRegistration, FeatureRegistry } from './features'

/**
 * 画中画：把功能注册表里插件给的画面源（`FeatureDefinition.viewSource`）登记进画中画核心。
 *
 * - 功能注册时登记，功能撤销（停用、卸载、热替换）时随之撤销，它的卡片立刻消失并停止取流；同一份注册只登记一次；
 * - 无人值守的轮次不弹画中画（判据同电脑操控插件）：插件给的卡片不带轮次，`unattended(sessionId)` 为真时
 *   这个会话从插件来的卡片一律当作空数组交给核心（在卡片推来的那一刻判）；
 * - 返回停止同步的函数：撤销全部已登记的画面源，不再跟随注册表。
 *
 * 由 `FeatureHost.start` 接线（与发送门禁、会话驱动同处），`unattended` 取 `latestTurnScheduled(会话的消息)`。
 */
export function connectFeatureViewSources(
  registry: FeatureRegistry,
  agentView: Pick<ReactAgentView, 'addSource'>,
  unattended: (sessionId: string) => boolean,
): () => void {
  // 每份注册（不是每个功能 id）登记一次：热替换是撤销旧注册、登记新注册，核心里始终只有一份。
  const registered = new Map<FeatureRegistration, () => void>()
  let stopped = false
  // 包一层：无人值守的会话从插件来的卡片一律当空数组交给核心（插件照常推，真实屏幕上的光标不受影响）。
  const attended = (source: AgentViewSource): AgentViewSource => ({
    watch: (sessionId, listener) => source.watch(sessionId, cards => listener(unattended(sessionId) ? [] : cards)),
  })
  function sync() {
    if (stopped) return
    const registrations = registry.store.getState().registrations
    const current = new Set(registrations)
    for (const [registration, remove] of registered) {
      if (current.has(registration)) continue
      registered.delete(registration)
      remove()
    }
    for (const registration of registrations) {
      const source = registration.feature.viewSource
      if (!source || registered.has(registration)) continue
      registered.set(registration, agentView.addSource(attended(source)))
    }
  }
  const unsubscribe = registry.store.subscribe(sync)
  sync()
  return () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    for (const remove of registered.values()) remove()
    registered.clear()
  }
}
