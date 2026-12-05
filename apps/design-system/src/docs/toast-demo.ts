import { useCallback, useState } from "react"
import type { ToastItem } from "@ftai/design-system"

/** 演示里发一条提示：文字加可选的类型、操作、时长 */
export type ShowToast = (message: ToastItem["message"], options?: Omit<ToastItem, "id" | "message">) => void

let nextId = 0

/**
 * 演示用的提示列表，由使用它的组件自己持有。和应用里的提示控制器同一套约定：最新在前，最多 3 条，
 * 第 4 条进来时挤掉最旧的；Toaster 到点或用户关闭时回调 dismiss，把那一条移出列表。
 */
export function useToastDemo() {
  const [toasts, setToasts] = useState<ToastItem[]>([])
  const show = useCallback<ShowToast>((message, options) => {
    setToasts((list) => [{ ...options, id: ++nextId, message }, ...list].slice(0, 3))
  }, [])
  const dismiss = useCallback((id: ToastItem["id"]) => {
    setToasts((list) => list.filter((item) => item.id !== id))
  }, [])
  const clear = useCallback(() => setToasts([]), [])
  return { toasts, show, dismiss, clear }
}
