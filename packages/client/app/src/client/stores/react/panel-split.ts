import { createStore, type StoreApi } from 'zustand/vanilla'
import { panelView, panelWidth, type PanelLayoutState } from './panel-state'

/** 主列与右栏的分界线。顶栏、主列、右栏内容和拖动把手都按它摆，不各自换算。 */
export interface PanelSplit {
  /** 离工作区左缘多远。 */
  at: number
  /** 右栏的宽度。开合时不变：内容按展开后的宽度排好版整块滑动，不逐帧重排（左栏也是这样）。 */
  width: number
  /** 右栏露出多少：0 收在右缘，1 展开到位；淡入淡出也按它。 */
  shown: number
}

/**
 * 分界线的位置，以及右栏开合时的滑动。开合只有 `shown` 一个数在动，每一帧通知一次，各处在同一帧里到位；
 * 中途反向时从当前位置接着走。`follow` 在每一帧摆好之后调用，内置浏览器的网页靠它跟上。
 */
export function createPanelSplit<S extends PanelLayoutState>(panels: StoreApi<S>, follow: () => void) {
  /** 正在收起的作用域与标签：收完之前内容还留着。 */
  const store = createStore(() => ({ leaving: null as { key: string; id: string | null } | null }))
  const listeners = new Set<() => void>()
  let shown = 0,
    clock: Animation | undefined,
    frame = 0
  const notify = () => { for (const listener of listeners) listener() }
  function stop() {
    cancelAnimationFrame(frame)
    clock?.cancel()
    clock = undefined
  }
  /** 直接到位。 */
  function settle() {
    stop()
    shown = panelView(panels.getState()).open ? 1 : 0
    if (store.getState().leaving) store.setState({ leaving: null })
  }
  function slide(to: 0 | 1) {
    stop()
    clock = motionClock()
    if (!clock) return settle()
    const { scopeKey, scopes } = panels.getState(),
      from = shown,
      running = clock
    store.setState({ leaving: to ? null : { key: scopeKey!, id: scopes.get(scopeKey!)?.sideActive ?? null } })
    const step = () => {
      if (running.playState === 'finished') settle()
      else {
        shown = from + (to - from) * (running.effect!.getComputedTiming().progress ?? 0)
        frame = requestAnimationFrame(step)
      }
      notify()
      follow()
    }
    frame = requestAnimationFrame(step)
  }
  const unsubscribe = panels.subscribe((state, before) => {
    const { open } = panelView(state),
      // 换会话、进出完整视图、开关设置时直接到位，不让重内容逐帧重排
      steady =
        state.scopeKey === before.scopeKey && state.available && before.available && !state.fullView && !before.fullView
    if (!steady) settle()
    else if (open !== panelView(before).open) slide(open ? 1 : 0)
    notify()
  })
  settle()
  return {
    store,
    /** 右栏收着时没有分界线，为 null；完整视图里它在最左边。 */
    get(): PanelSplit | null {
      const state = panels.getState(),
        { open, full } = panelView(state)
      if (full) return { at: 0, width: state.width, shown: 1 }
      if (!open && !store.getState().leaving) return null
      const width = panelWidth(state)
      return { at: state.width - shown * width, width, shown }
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    dispose() {
      unsubscribe()
      settle()
      listeners.clear()
    }
  }
}

/**
 * 只用来报进度的动画，时长与缓动取侧栏的过渡参数，缓动曲线由浏览器算。
 * 减少动态效果或没有 Web Animations 时没有它，直接到位。
 */
function motionClock() {
  if (typeof KeyframeEffect === 'undefined' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return undefined
  const style = getComputedStyle(document.documentElement),
    duration = style.getPropertyValue('--sidebar-layout-motion-duration').trim(),
    // 构建会把 240ms 压成 .24s，Web Animations 要求毫秒
    clock = new Animation(new KeyframeEffect(null, null, {
      duration: parseFloat(duration) * (duration.endsWith('ms') ? 1 : 1000),
      easing: style.getPropertyValue('--sidebar-layout-motion-ease').trim()
    }))
  clock.play()
  return clock
}
