import { createContext, useReducer, type ReactNode } from 'react'

export const EscapeLayerRefresh = createContext<(() => void) | null>(null)

/**
 * Tooltip 撤下后，Radix 的下层 Content 要再渲染一次才重新接管 Esc。
 * 用本地 Context 通知最近的内容层，不调用库的私有层栈/事件，也不重挂 DOM 或改焦点。
 * 此 Context 层放在 Portal 外：Portal 的直接子级要能接收 Slot 的 DOM ref。
 */
export function EscapeLayer({ children }: { children: (revision: number) => ReactNode }) {
  const [revision, refresh] = useReducer(value => value + 1, 0)
  return <EscapeLayerRefresh.Provider value={refresh}>{children(revision)}</EscapeLayerRefresh.Provider>
}
