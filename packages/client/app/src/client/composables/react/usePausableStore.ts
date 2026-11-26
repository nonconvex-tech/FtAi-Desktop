import { useCallback, useRef, useSyncExternalStore } from 'react'
import type { StoreApi } from 'zustand/vanilla'

/**
 * 订阅 store 的一个切片；`paused` 时停止跟随：store 再变也不重渲染，返回暂停那一刻的值，恢复时取最新值。
 * 给隐藏但保活的视图用：content-visibility:hidden 只省掉排版与绘制，React 渲染与派生计算照样会跑。
 * selector 要返回引用稳定的值（同 zustand 的 useStore）。
 */
export function usePausableStore<S, T>(store: StoreApi<S>, selector: (state: S) => T, paused: boolean): T {
  const held = useRef<{ value: T } | null>(null)
  const subscribe = useCallback((listener: () => void) => paused ? () => {} : store.subscribe(listener), [store, paused])
  const value = useSyncExternalStore(subscribe, () => paused && held.current ? held.current.value : selector(store.getState()))
  held.current = { value }
  return value
}
