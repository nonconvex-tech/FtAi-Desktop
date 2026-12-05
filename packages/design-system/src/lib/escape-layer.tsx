import { createContext, useReducer, type ReactNode } from "react"

/** Tooltip 撤下后通知最近的内容层重新渲染一次，见 EscapeLayer。 */
export const EscapeLayerRefresh = createContext<(() => void) | null>(null)

/** 内容层要挂在 Radix Content 上的属性：开着的层由 `data-state="open"` 标出，外部据此判断 Esc 有没有被弹层占用。 */
export interface EscapeLayerAttributes {
  "data-escape-layer": ""
  "data-escape-revision": number
}

/** 当前有没有开着的弹层（对话框、菜单、弹出层等）。退场动画期间不算，退场中的层不再接 Esc。 */
export const OPEN_ESCAPE_LAYER_SELECTOR = '[data-escape-layer][data-state="open"]'

/**
 * Esc 交还：Radix 的 Tooltip 会在 document 捕获阶段吞掉 Esc，Tooltip 撤下后，下层 Content 要再渲染一次才重新接管 Esc。
 * 用本地 Context 通知最近的内容层，不调用库的私有层栈或事件，也不重挂 DOM、不动焦点。
 * Provider 放在 Portal 外：Portal 的直接子级要能接收 Slot 的 DOM ref。
 * 设计系统的弹层都已自带；直接用 Radix 原语自拼的弹层（全屏搜索、灯箱）把 children 收到的属性挂到自己的 Content 上。
 */
export function EscapeLayer({ children }: { children: (layer: EscapeLayerAttributes) => ReactNode }) {
  const [revision, refresh] = useReducer((value: number) => value + 1, 0)
  return (
    <EscapeLayerRefresh.Provider value={refresh}>
      {children({ "data-escape-layer": "", "data-escape-revision": revision })}
    </EscapeLayerRefresh.Provider>
  )
}
