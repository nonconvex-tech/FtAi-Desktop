import { useEffect } from "react"

/*
 * 当前开着的模态对话框个数。DialogContent 打开时登记、关闭动画结束卸载时注销，不嗅探 DOM。
 * 这里只计数与订阅；谁据此让位（如应用的新功能引导不压在对话框上）由使用方自己判断。
 */
let count = 0
const listeners = new Set<() => void>()
const notify = () => {
  for (const listener of listeners) listener()
}

export const openDialogs = {
  /** 返回注销函数；重复调用注销函数只减一次。 */
  register() {
    count += 1
    notify()
    let registered = true
    return () => {
      if (!registered) return
      registered = false
      count -= 1
      notify()
    }
  },
  count: () => count,
  subscribe(listener: () => void) {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },
}

/**
 * 挂在对话框内容里，只在内容真正挂载期间登记。DialogContent 已自带；
 * 直接用 Radix 的 Content 自拼外壳的对话框要自己放一个，否则使用方统计不到它。
 */
export function DialogOpenMark() {
  useEffect(() => openDialogs.register(), [])
  return null
}
