import { createStore } from 'zustand/vanilla'
import type { CapabilityLocation } from './capabilities'

export type ShellLocation =
  | { kind: 'automations' }
  | { kind: 'capability'; location: CapabilityLocation }
  | { kind: 'chat'; sessionId: string; readOnlyArchived?: boolean }
  // state 是声明了 view.history 的功能报的视图内部位置；没有时与未声明的功能同一个键。
  | { kind: 'feature'; id: string; state?: string }
  | { kind: 'settings'; id: string; detail?: string }
const key = (location: ShellLocation) => JSON.stringify(location)
export const sameLocation = (a: ShellLocation, b: ShellLocation) => key(a) === key(b)

/** 单一窗口内的导航历史。恢复同步定位，历史 IO 继续由聊天实例负责，迟到历史不能重新导航。 */
export function createNavigationHistory(host: {
  current(): ShellLocation | null
  valid(location: ShellLocation): boolean
  apply(location: ShellLocation): void
}) {
  const store = createStore(() => ({
    entries: [] as readonly ShellLocation[],
    index: -1,
    canGoBack: false,
    canGoForward: false
  }))
  let disposed = false,
    applying = false,
    queued = false,
    replacing = false
  function target(direction: -1 | 1) {
    const state = store.getState(),
      current = host.current()
    for (let i = state.index + direction; i >= 0 && i < state.entries.length; i += direction) {
      const candidate = state.entries[i]!
      if (host.valid(candidate) && (!current || key(candidate) !== key(current))) return i
    }
    return -1
  }
  function refresh() {
    const canGoBack = target(-1) >= 0,
      canGoForward = target(1) >= 0,
      state = store.getState()
    if (state.canGoBack !== canGoBack || state.canGoForward !== canGoForward)
      store.setState({ canGoBack, canGoForward })
  }
  function record() {
    if (disposed || applying) return
    queued = false
    const location = host.current(),
      state = store.getState(),
      previous = state.entries[state.index]
    if (!location) {
      refresh()
      return
    }
    if (previous && key(previous) === key(location)) {
      refresh()
      return
    }
    // 设置里的返回退出整组页面；沿用底层目标的位置，让“前进”仍能回到设置。
    if (previous?.kind === 'settings' && location.kind !== 'settings') {
      for (let i = state.index - 1; i >= 0; i--)
        if (host.valid(state.entries[i]!) && key(state.entries[i]!) === key(location)) {
          store.setState({ index: i })
          refresh()
          return
        }
    }
    // 插件撤销、会话归档导致的自动回退替换失效项，不把它再次压入返回路径；replace() 里的导航同样替换当前这一条。
    const prefix =
      replacing || (previous && !host.valid(previous))
        ? state.entries.slice(0, state.index)
        : state.entries.slice(0, state.index + 1)
    const entries = (
      prefix.length && key(prefix[prefix.length - 1]!) === key(location)
        ? prefix
        : [...prefix, location]
    ).slice(-100)
    store.setState({ entries, index: entries.length - 1 })
    refresh()
  }
  function changed() {
    if (disposed || applying) return
    // 一次显式导航可能同时改会话、功能和设置。合并同一调用栈的中间态，按钮同步废弃旧前进分支。
    const current = host.current(),
      state = store.getState(),
      entry = state.entries[state.index]
    if (current && entry && key(current) !== key(entry)) store.setState({ canGoForward: false })
    if (!queued) {
      queued = true
      queueMicrotask(() => {
        if (queued) record()
      })
    }
  }
  function go(direction: -1 | 1) {
    if (disposed) return
    if (queued) record()
    const index = target(direction)
    if (index < 0) return
    applying = true
    try {
      store.setState({ index })
      host.apply(store.getState().entries[index]!)
    } finally {
      applying = false
      refresh()
    }
  }
  record()
  return {
    store,
    changed,
    flush: record,
    back: () => go(-1),
    forward: () => go(1),
    /** 后退会去的位置（跳过失效项），没有时为 null。页面的返回要判断「从哪来」时读它，不按当前界面状态猜。 */
    previous(): ShellLocation | null {
      if (disposed) return null
      if (queued) record()
      const index = target(-1)
      return index < 0 ? null : store.getState().entries[index]!
    },
    /**
     * 执行一次导航，让它替换当前这一条而不是压入新的一条。页内「返回上一级」用：离开的页不留在后退路径上，
     * 否则在上一级点后退又回到这一页，页内返回与窗口栏的后退交替点会来回跳。当场记下，不等微任务，标记不外泄到别的导航。
     */
    replace(navigate: () => void) {
      if (disposed) return
      if (queued) record()
      replacing = true
      try {
        navigate()
        record()
      } finally {
        replacing = false
      }
    },
    dispose() {
      disposed = true
      queued = false
    }
  }
}
