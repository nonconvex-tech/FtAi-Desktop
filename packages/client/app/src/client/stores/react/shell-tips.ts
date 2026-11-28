import { createStore } from 'zustand/vanilla'

/**
 * 一条蓝卡提示（新功能引导、不推荐模型提示等），画在带 `data-feature-tip="<anchor>"` 的元素旁边（components/react/feature-tips）。
 * 文案都是核心文案键，由界面翻译。`key` 在所有来源里唯一：它依赖的上下文（如会话与模型）变了就换一个 key，算另一条。
 */
export interface ShellTip {
  key: string
  anchor: string
  /** 卡片在锚点的哪一侧，缺省右侧。 */
  side?: 'top' | 'right' | 'bottom' | 'left'
  /** 标题；没有标题的卡片只有正文，用 `label` 作卡片的无障碍名称。 */
  title?: string
  label?: string
  description: string
  /** 正文的插值参数，已是要显示的文字。 */
  params?: Readonly<Record<string, string>>
  dismissLabel: string
  actionLabel: string
}

/** 来源此刻想出的那条，连同用户关掉它时来源要做的事；三种关法都由调度统一计入间隔。 */
export interface ShellTipCandidate {
  tip: ShellTip
  /** 次按钮（知道了、不再提示）。 */
  dismiss(): void
  /** 主按钮（去看看、立即切换）。 */
  act(): void
  /** 按 Esc。 */
  escape(): void
}

/** 一类提示：只管此刻该不该出、出哪条，以及用户关掉之后怎么办；什么时候出、和别的提示怎么让，归调度。 */
export interface ShellTipSource {
  /** 此刻想出的那条，没有时为 null。只读，不改来源的状态。 */
  peek(): ShellTipCandidate | null
  /** peek 的结果可能变了时通知。 */
  subscribe(listener: () => void): () => void
  /** 换成另一条（key 变了）时先等这么久再出，免得快速连切时卡片一闪而过；缺省 0。 */
  settleDelay?: number
}

export interface ShellTipsPort {
  /** 此刻能不能出提示：已进入主界面、窗口在前台、没有开着的对话框。 */
  idle(): boolean
  /** 上面任一条件变化时通知。 */
  subscribeIdle(listener: () => void): () => void
}

/** 产品约束：第一次进入主界面后等 3 秒才出第一条；用户关掉一条之后隔 5 秒才出下一条。 */
export const SHELL_TIP_TIMING = { startDelay: 3_000, gap: 5_000 }

const sameTip = (a: ShellTip | null, b: ShellTip | null) => a === b || (!!a && !!b && JSON.stringify(a) === JSON.stringify(b))

/**
 * 蓝卡提示的调度：全应用一个槽位，同一时刻最多出一条（`current`），取排在前面的来源里第一条想出的，所以同时有时前面的优先。
 * - 只在空闲时出；不空闲了先收起，不算关掉，再空闲时原样出。
 * - 第一次空闲后等 `startDelay` 才出第一条；用户关掉一条（任一按钮或 Esc）之后隔 `gap` 才出下一条。
 * - 来源不想出了或换了一条（如用户自己换了模型、切走了对话），立即收起，不算关掉、不进间隔；换上的那条先等来源的 `settleDelay`。
 */
export function createShellTips(sources: readonly ShellTipSource[], port: ShellTipsPort, timing = SHELL_TIP_TIMING) {
  const store = createStore(() => ({ current: null as ShellTip | null }))
  let shown: ShellTipCandidate | null = null
  let disposed = false, readyAt = 0, notBefore = 0
  // 正在入场的那条与它最早能出的时刻：同一条再评估时不重新等，换了一条才重新等。
  let entering: string | null = null, settledAt = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const unsubscribes = [port.subscribeIdle(evaluate), ...sources.map(source => source.subscribe(evaluate))]

  function show(candidate: ShellTipCandidate | null) {
    shown = candidate
    const tip = candidate?.tip ?? null
    if (!sameTip(tip, store.getState().current)) store.setState({ current: tip })
  }
  function evaluate() {
    clearTimeout(timer); timer = undefined
    if (disposed) return
    if (!port.idle()) return show(null)
    const now = Date.now()
    // 启动延时从第一次进入空闲算起：登录、导入等停在别的页面上的时间不算，进主界面后先让用户看清界面。
    if (!readyAt) { readyAt = now; notBefore = Math.max(notBefore, readyAt + timing.startDelay) }
    let candidate: ShellTipCandidate | null = null, settleDelay = 0
    for (const source of sources) {
      candidate = source.peek()
      if (candidate) { settleDelay = source.settleDelay ?? 0; break }
    }
    if (!candidate) { entering = null; return show(null) }
    if (candidate.tip.key !== entering) { entering = candidate.tip.key; settledAt = now + settleDelay }
    const wait = Math.max(notBefore, settledAt) - now
    if (wait > 0) { show(null); timer = setTimeout(evaluate, wait); return }
    show(candidate)
  }
  /** 用户关掉当前这条：只认当前这条，迟到的重复调用不影响下一条。先记下间隔再交给来源，来源同步通知时已在间隔里。 */
  function close(key: string, how: 'dismiss' | 'act' | 'escape') {
    const candidate = shown
    if (disposed || candidate?.tip.key !== key) return
    notBefore = Date.now() + timing.gap
    candidate[how]()
    evaluate()
  }
  evaluate()

  return {
    store,
    dismiss: (key: string) => close(key, 'dismiss'),
    act: (key: string) => close(key, 'act'),
    escape: (key: string) => close(key, 'escape'),
    dispose() {
      if (disposed) return
      disposed = true
      clearTimeout(timer)
      for (const unsubscribe of unsubscribes) unsubscribe()
      show(null)
    },
  }
}
export type ShellTips = ReturnType<typeof createShellTips>
