import { createStore } from 'zustand/vanilla'
import type { CapabilityLocation } from './capabilities'

/** 主列停在的位置：哪一页，以及那一页里面的位置。 */
export type PageLocation =
  // mode 是停在这一页时的顶层模式，在「工作」模式里不记；主页面（chat、mode）自己就说明了模式。
  | { kind: 'automations'; mode?: string }
  | { kind: 'capability'; location: CapabilityLocation; mode?: string }
  | { kind: 'chat'; sessionId: string; readOnlyArchived?: boolean }
  // state 是声明了 view.history 的视图报的内部位置；没有时与未声明的同一个键。
  | { kind: 'feature'; id: string; state?: string; mode?: string }
  | { kind: 'mode'; id: string; state?: string }
/** 盖在主列上的设置。底下是哪一页不另记：它就是这组设置前面那一条。 */
export type SettingsLocation = { kind: 'settings'; id: string; detail?: string }
export type ShellLocation = PageLocation | SettingsLocation

type Entries = readonly ShellLocation[]
export const sameLocation = (a: ShellLocation | null | undefined, b: ShellLocation | null | undefined) => JSON.stringify(a) === JSON.stringify(b)
const LIMIT = 100

/**
 * 单一窗口内的导航历史。由 navigation 在每次跳转结束、或页面里面的位置变了时调用 `record`，当场记下。
 * 恢复是同步定位，历史消息的读取继续由聊天实例负责，迟到的读取不能重新导航。
 */
export function createNavigationHistory(host: {
  /** 主列停在的位置，不管设置盖没盖住它；会话目录还没到时为 null。 */
  page(): PageLocation | null
  settings(): SettingsLocation | null
  valid(location: ShellLocation): boolean
  /** 回到这一页；`settings` 是盖在它上面的设置，没有时为 null。 */
  apply(page: PageLocation | null, settings: SettingsLocation | null): void
}) {
  const store = createStore(() => ({
    entries: [] as Entries,
    index: -1,
    canGoBack: false,
    canGoForward: false
  }))
  let disposed = false,
    applying = false,
    replacing = false
  const current = () => host.settings() ?? host.page()
  /** 第 `index` 条停在哪一页：往前越过盖在上面的这一组设置；没有时为 -1。 */
  function pageIndex(entries: Entries, index: number) {
    while (entries[index]?.kind === 'settings') index--
    return index
  }
  function target(direction: -1 | 1) {
    const { entries, index } = store.getState(), here = current()
    for (let i = index + direction; i >= 0 && i < entries.length; i += direction)
      if (host.valid(entries[i]!) && !sameLocation(entries[i], here)) return i
    return -1
  }
  /** 重算能不能前进、后退：位置没变，会话归档、功能撤掉也会让历史里的位置失效或恢复。 */
  function refresh() {
    const canGoBack = target(-1) >= 0, canGoForward = target(1) >= 0, state = store.getState()
    if (state.canGoBack !== canGoBack || state.canGoForward !== canGoForward) store.setState({ canGoBack, canGoForward })
  }
  /**
   * 第 `at` 条之后接上 `location`，返回到它为止的各条。第 `at` 条已经失效（插件撤销、会话归档导致的自动回退），
   * 或正在 replace() 时，替换它而不是压入；前一条正是这里时并成一条。设置只替换设置：它底下那一页一定留在它前面。
   */
  function put(entries: Entries, at: number, location: ShellLocation): Entries {
    const entry = entries[at], covers = location.kind === 'settings' && entry?.kind !== 'settings'
    if (entry && !covers && (replacing || !host.valid(entry))) at--
    if (sameLocation(entries[at], location)) at--
    return [...entries.slice(0, at + 1), location]
  }
  function record() {
    if (disposed || applying) return
    const state = store.getState(), page = host.page(), settings = host.settings()
    const base = pageIndex(state.entries, state.index)
    let { entries, index } = state
    if (settings) {
      // 盖着时底下自己换了页（会话归档、功能撤掉）：改这组设置前面那一条，设置原样接在后面。
      if (page && !sameLocation(entries[base], page)) {
        const before = put(entries, base, page)
        entries = [...before, ...entries.slice(base + 1)]
        index += before.length - (base + 1)
      }
      if (!sameLocation(entries[index], settings)) { entries = put(entries, index, settings); index = entries.length - 1 }
    } else if (page) {
      // 露出来的就是设置底下那一页，是关掉了设置：回到那一条，设置留在“前进”里。
      // 落在别的页是跳走了，照常压入；从设置里跳走的，后退先回到设置。
      if (sameLocation(entries[base], page)) index = base
      else { entries = put(entries, index, page); index = entries.length - 1 }
    }
    const extra = Math.max(0, entries.length - LIMIT)
    if (entries !== state.entries || index !== state.index) store.setState({ entries: extra ? entries.slice(extra) : entries, index: index - extra })
    refresh()
  }
  function go(direction: -1 | 1) {
    const index = disposed ? -1 : target(direction)
    if (index < 0) return
    const { entries } = store.getState(), entry = entries[index]!
    applying = true
    try {
      store.setState({ index })
      if (entry.kind === 'settings') host.apply((entries[pageIndex(entries, index)] ?? null) as PageLocation | null, entry)
      else host.apply(entry, null)
    } finally {
      applying = false
      // 设置底下那一页可能已经回不去（会话归档、功能撤掉），按实际停在的页改过来。
      if (host.settings()) record()
      else refresh()
    }
  }
  record()
  return {
    store,
    record,
    back: () => go(-1),
    forward: () => go(1),
    /** 后退会去的位置（跳过失效项），没有时为 null。页面的返回要判断「从哪来」时读它，不按当前界面状态猜。 */
    previous(): ShellLocation | null {
      const index = disposed ? -1 : target(-1)
      return index < 0 ? null : store.getState().entries[index]!
    },
    /**
     * 执行一次导航，让它替换当前这一条而不是压入新的一条。页内「返回上一级」用：离开的页不留在后退路径上，
     * 否则在上一级点后退又回到这一页，页内返回与窗口栏的后退交替点会来回跳。
     */
    replace(navigate: () => void) {
      if (disposed) return
      replacing = true
      try {
        navigate()
      } finally {
        replacing = false
      }
    },
    dispose() {
      disposed = true
    }
  }
}
