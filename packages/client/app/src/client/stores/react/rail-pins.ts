import { createStore } from 'zustand/vanilla'
import { logger } from '@/lib/logger'
import type { LayoutPreferencesService } from '@/services/layout-preferences.service'

/**
 * 用户把「更多」里的功能页固定到图标栏的顺序。
 *
 * 只存功能 id（不带 `feature:` 前缀），按固定先后排列。注册表里此刻没有的 id 也保留：
 * 插件可能稍后才激活，或暂时停用后又被开启，那时入口应当回到原来的位置。所以只在渲染时
 * 过滤，不在这里清理存储。
 */
export function createRailPins(preferences?: LayoutPreferencesService) {
  let initial: readonly string[] = []
  try { initial = preferences?.readPinnedRail?.() ?? [] }
  catch (error) { logger.warn('[react:rail-pins] preferences unavailable', error) }
  const store = createStore(() => ({ pinned: initial }))

  function commit(pinned: readonly string[]) {
    store.setState({ pinned })
    try { preferences?.writePinnedRail?.(pinned) }
    catch (error) { logger.warn('[react:rail-pins] saving preference failed', error) }
  }

  return {
    store,
    /** 追加到末尾；已经固定过的不重复添加，也不改变它原来的位置。 */
    pin(id: string) {
      const { pinned } = store.getState()
      if (pinned.includes(id)) return
      commit([...pinned, id])
    },
    unpin(id: string) {
      const { pinned } = store.getState()
      if (!pinned.includes(id)) return
      commit(pinned.filter(item => item !== id))
    },
    /** 没有要释放的订阅或计时器；不清空状态，退出时不必把偏好写成空。 */
    dispose() {},
  }
}
export type RailPins = ReturnType<typeof createRailPins>
