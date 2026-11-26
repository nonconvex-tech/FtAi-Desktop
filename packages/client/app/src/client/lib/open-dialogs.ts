/**
 * 当前开着的模态对话框个数。公共 DialogContent 打开时登记、关上时注销（插件的对话框经 SDK 用的是同一个组件），
 * 不嗅探 DOM；新功能引导等不该压在对话框上的浮层据此让位。
 */
let count = 0
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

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
  subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
}
