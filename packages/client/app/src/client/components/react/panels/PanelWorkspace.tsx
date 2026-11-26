import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent,
  type DragEvent
} from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { useShell } from '@/composables/react/useShell'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import {
  resolveWorkspaceColumnLayout,
  resolveChangePanelAutoCollapse,
  requiredWorkspaceWidth,
  windowWidthForChangePanel
} from '@/lib/app-layout'
import {
  clampDockHeight,
  resolveDockHeightBounds,
  resolveDockHeightForKey
} from '@/lib/bottom-dock-height'
import type { TabSurface } from '@ftai/plugin-sdk/features'
import type { PanelScopeState } from '@/stores/react/panels'
import type { ReactWorkbench } from '@/stores/react/workbench'
import { matchTabShortcutEvent } from '@shared/tab-shortcuts'
import { isMac } from '@/lib/platform-info'
import type { WorkspaceView } from '../layout/workspace-view'
import { TabContent } from './TabContent'
import { TabsBar, TAB_DRAG_TYPE } from './TabsBar'
import { PanelControls } from './PanelControls'
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

export function panelColumns(shell: ReturnType<typeof useShell>) {
  const s = shell.panels.store.getState(),
    scope = shell.panels.current(),
    tab = scope.side.find((t) => t.id === scope.sideActive)
  const min =
    tab && 'registration' in tab ? tab.registration.feature.sidePanelTab?.minWidth : undefined
  return resolveWorkspaceColumnLayout(s.width, s.available && scope.open, s.ratio, s.fullView, min)
}
/** 顶栏与内容消费同一列宽。macOS 左边导航的占位只从最左列扣除。 */
export const SplitToolbar = memo(function SplitToolbar({ view, children }: { view: WorkspaceView; children: ReactNode }) {
  const shell = useShell(),
    // 右栏关闭时不消费 width/ratio，避免左栏动画期的 panels.setSize 触发顶栏重渲染。
    state = useStore(
      shell.panels.store,
      useShallow((s) => {
        const scope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        const open = s.available && (scope?.open ?? false)
        const activeTab = open ? scope?.side.find((t) => t.id === scope.sideActive) : undefined
        const minWidth =
          activeTab && 'registration' in activeTab
            ? activeTab.registration.feature.sidePanelTab?.minWidth
            : undefined
        return {
          scopeKey: s.scopeKey,
          open,
          fullView: open && s.fullView,
          contentSide: s.contentSide,
          width: open ? s.width : 0,
          ratio: open ? s.ratio : 0,
          minWidth
        }
      })
    ),
    columns = resolveWorkspaceColumnLayout(state.width, state.open, state.ratio, state.fullView, state.minWidth),
    grid = useRef<HTMLDivElement>(null),
    last = useRef<{ scopeKey: string | null; open: boolean; full: boolean; left: boolean; panel: number } | null>(null),
    motion = useRef<Animation | null>(null)
  const open = state.open,
    full = state.fullView,
    left = open && !full && state.contentSide === 'left',
    // 顶栏左侧整条交给功能的页签条（如自选）时，主顶栏按页签条排版
    toolbarTabs = !!view.toolbar && 'tabs' in view.toolbar
  // 右栏开合时两份顶栏的分界随下方分栏一起伸缩。
  // 只在同一作用域内开关时播；跨一级视图/跨会话切换（scopeKey 变化）直接到位，不叠加列宽动画。
  useLayoutEffect(() => {
    const before = last.current,
      el = grid.current
    last.current = { scopeKey: state.scopeKey, open, full, left, panel: columns.changePanelWidth }
    if (!before || !el) return
    if (before.scopeKey !== state.scopeKey) {
      motion.current?.cancel()
      motion.current = null
      return
    }
    if (before.open === open || before.full || full || (!open && before.left)) return
    const timing = panelMotion()
    if (!timing) return
    const total = el.getBoundingClientRect().width,
      frames = open
        ? [left ? `0px ${total}px` : `${total}px 0px`, getComputedStyle(el).gridTemplateColumns]
        : [`${Math.max(0, total - before.panel)}px ${before.panel}px`, `${total}px 0px`]
    motion.current?.cancel()
    motion.current = el.animate(
      frames.map((gridTemplateColumns) => ({ gridTemplateColumns })),
      timing.side
    )
  }, [state.scopeKey, open, full, left, columns.changePanelWidth])
  useLayoutEffect(() => () => motion.current?.cancel(), [])
  const style = {
    '--react-header-panel-width': `${columns.changePanelWidth}px`,
    '--react-header-main-width': `${columns.chatWidth}px`,
    '--react-header-inset': isMac
      ? 'max(0px, calc(var(--app-shell-window-navigation-end) - var(--app-shell-rail-width) - var(--app-shell-context-width)))'
      : '0px'
  } as CSSProperties
  // macOS 顶栏在横向窗口栏中伸展；其他平台位于纵向主列，不能分走正文高度。
  return (
    <div
      ref={grid}
      className={`react-panel-header-grid min-w-0 ${isMac ? 'flex-1' : 'shrink-0'}`}
      data-layout={full ? 'full' : left ? 'left' : 'right'}
      data-panel-open={open}
      style={style}
    >
      {/* 两份顶栏的分界线画在靠右那份的左缘：标签窗格在左侧分屏时归主顶栏，其余情况归标签顶栏。
          macOS 主顶栏有标题时另画标题前的分割线。 */}
      <div
        className="react-panel-main-toolbar page-toolbar overflow-hidden"
        data-size={isMac ? 'window' : 'page'}
        data-tabs={toolbarTabs}
        data-divided={(isMac && !!view.toolbar) || left}
        {...(full ? { hidden: true, inert: '' } : {})}
      >
        <div className="page-toolbar-content">{children}</div>
        {!full && (!open || left) && (
          <div className="page-toolbar-actions window-no-drag">
            <PanelControls />
          </div>
        )}
      </div>
      {open && (
        <div
          className="react-panel-tabs-toolbar page-toolbar"
          data-size={isMac ? 'window' : 'page'}
          data-tabs
          data-divided={!full && !left}
        >
          <div className="page-toolbar-content">
            <TabsBar surface="side" mainTab={view.sidePanel} />
          </div>
          {(full || !left) && (
            <div className="page-toolbar-actions window-no-drag">
              <PanelControls />
            </div>
          )}
        </div>
      )}
    </div>
  )
})
// 布局静态 token（dock 高度上下限、工具栏高）按名称缓存，避免每次 render 调多次 getComputedStyle。
const cssTokenCache = new Map<string, number>()
function css(name: string, fallback: number) {
  const cached = cssTokenCache.get(name)
  if (cached !== undefined) return cached
  const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim()
  const n = parseFloat(raw)
  if (raw && Number.isFinite(n)) {
    cssTokenCache.set(name, n)
    return n
  }
  return fallback
}

/**
 * 右栏与底部面板开合过渡的时长与曲线，取样式表的 --sidebar-layout-motion-* 与 --bottom-dock-motion-*。
 * 减少动态效果时不播；没有 Web Animations 的环境（如测试）同样直接到位。
 */
function panelMotion() {
  if (
    typeof document.body.animate !== 'function' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
    return null
  const style = getComputedStyle(document.documentElement),
    duration = (name: string) => {
      // 构建会把样式表里的 240ms 压成 .24s，按单位换算成毫秒；当成毫秒直接用时动画只有 0.24ms，看起来没有过渡。
      const value = style.getPropertyValue(name).trim(),
        n = parseFloat(value)
      if (!Number.isFinite(n)) return 240
      return value.endsWith('ms') ? n : value.endsWith('s') ? n * 1000 : n
    },
    easing = (name: string) =>
      style.getPropertyValue(name).trim() || 'cubic-bezier(0.22, 1, 0.36, 1)'
  return {
    side: {
      duration: duration('--sidebar-layout-motion-duration'),
      easing: easing('--sidebar-layout-motion-ease')
    },
    // 右栏淡入淡出（160ms）比位移短。
    fade: { duration: 160, easing: 'ease' },
    dock: {
      duration: duration('--bottom-dock-motion-duration'),
      easing: easing('--bottom-dock-motion-ease')
    }
  }
}
/** 工作区内一块绝对定位区域的几何（相对工作区根节点，px）。 */
interface PanelBox {
  left: number
  width: number
  bottom: number
}
interface PanelLayout {
  key: string | null
  hidden: boolean
  open: boolean
  full: boolean
  left: boolean
  bottom: boolean
  width: number
  dockHeight: number
  main: PanelBox
  side: PanelBox
  sideId?: string
  bottomId?: string
}
/** 收起动画中仍保持显示的那块内容：过渡结束才隐藏，期间网页照常跟着它定位。 */
interface PanelLeaving {
  side?: { key: string | null; id?: string; from: PanelBox; to: PanelBox; edge: 'left' | 'right'; shift: number }
  bottom?: { key: string | null; id?: string; dockHeight: number }
}
const px = (n: number) => `${n}px`
const boxFrame = (box: PanelBox) => ({ left: px(box.left), width: px(box.width) })
/** 标签窗格收起后贴在所在一侧的零宽位置，开合动画从这里伸缩。 */
const collapsedSide = (layout: PanelLayout, bottom = layout.side.bottom): PanelBox =>
  layout.left ? { left: 0, width: 0, bottom } : { left: layout.width, width: 0, bottom }

/**
 * 右栏与底部面板的开合过渡。
 *
 * 只在开合那一刻播：右栏在非完整视图里开合、底部面板开合；工作区随设置覆盖层整体显隐时不播。
 * 留在场上的主列直接从旧几何插值到新几何；进场内容从贴边零宽伸开并淡入、横移 16px；
 * 退场内容先保持显示（不加 hidden/inert，网页照常跟着定位），插值到收起位置后才隐藏。
 * 纯位移不触发 ResizeObserver，开合时让浏览器运行时在过渡时长内逐帧同步 webview。
 * 快速连续开合时上一轮直接到位，再从这一轮开合前的几何出发，不做半途反转。
 */
function usePanelMotion(
  root: { current: HTMLDivElement | null },
  main: { current: HTMLDivElement | null },
  now: PanelLayout,
  follow: (ms: number) => void
) {
  const last = useRef<PanelLayout | null>(null),
    running = useRef(new Set<Animation>()),
    [leaving, setLeaving] = useState<PanelLeaving>({})
  const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector) ?? null
  const body = (surface: TabSurface, id?: string) =>
    id ? find(`[data-panel-surface="${surface}"][data-panel-tab-id="${CSS.escape(id)}"]`) : null
  const play = (el: HTMLElement | null, frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    if (!el) return
    const animation = el.animate(frames, timing)
    running.current.add(animation)
    void animation.finished.catch(() => {}).finally(() => running.current.delete(animation))
  }
  useLayoutEffect(() => {
    const before = last.current
    last.current = now
    if (!before || before.hidden !== now.hidden) return
    if (before.key !== now.key) {
      // 跨一级视图或跨会话切换作用域时直接切换，不播右栏/底栏宽度挤压动画，避免文件等重内容逐帧重排。
      for (const animation of running.current) animation.cancel()
      running.current.clear()
      setLeaving((previous) => (previous.side || previous.bottom ? {} : previous))
      return
    }
    const side = before.open !== now.open && !before.full && !now.full,
      dock = !now.hidden && before.bottom !== now.bottom
    if (!side && !dock) return
    const timing = panelMotion()
    if (!timing) return
    for (const animation of running.current) animation.cancel()
    running.current.clear()
    const next: PanelLeaving = {},
      sideTarget = find('.react-panel-side-target'),
      sideBody = body('side', now.sideId)
    if (side) {
      // 关闭态主列始终占满工作区 100%；从关闭打开时用此刻真实工作区宽作起点，避免关闭期间改过左栏宽导致起点过时。
      const beforeMain = before.open ? before.main : { ...before.main, left: 0, width: now.width }
      play(main.current, [boxFrame(beforeMain), boxFrame(now.main)], timing.side)
      if (now.open) {
        const from = collapsedSide(now),
          shift = now.left ? -16 : 16
        for (const el of [sideTarget, sideBody]) {
          play(
            el,
            [
              { ...boxFrame(from), transform: `translateX(${shift}px)` },
              { ...boxFrame(now.side), transform: 'none' }
            ],
            timing.side
          )
          play(el, [{ opacity: 0 }, { opacity: 1 }], timing.fade)
        }
      } else
        next.side = {
          key: before.key,
          id: before.sideId,
          from: before.side,
          to: collapsedSide(before, now.side.bottom),
          edge: before.left ? 'right' : 'left',
          shift: before.left ? -16 : 16
        }
    }
    if (dock) {
      // 主列与右栏的底部避让和 dock 同一时长、曲线。
      for (const el of [main.current, sideTarget, sideBody])
        play(el, [{ bottom: px(before.main.bottom) }, { bottom: px(now.main.bottom) }], timing.dock)
      if (now.bottom)
        for (const el of [find('section.bottom-dock'), body('bottom', now.bottomId)]) {
          play(el, [{ transform: `translateY(${now.dockHeight}px)` }, { transform: 'none' }], timing.dock)
          play(el, [{ opacity: 0 }, { opacity: 1 }], { duration: timing.dock.duration, easing: 'ease' })
        }
      else next.bottom = { key: before.key, id: before.bottomId, dockHeight: before.dockHeight }
    }
    setLeaving((previous) => (previous.side || previous.bottom || next.side || next.bottom ? next : previous))
    follow(Math.max(timing.side.duration, timing.dock.duration) + 50)
  })
  // 退场内容在这一轮提交后才重新显示，插值从开合前的几何走到收起位置；保持终态到隐藏为止，避免结束那一帧弹回原位。
  useLayoutEffect(() => {
    const { side, bottom } = leaving,
      timing = (side || bottom) && panelMotion()
    if (!side && !bottom) return
    if (!timing) {
      setLeaving({})
      return
    }
    const animations: Animation[] = []
    const leave = (el: HTMLElement | null, frames: Keyframe[], options: KeyframeAnimationOptions) => {
      if (!el) return
      const animation = el.animate(frames, { ...options, fill: 'forwards' })
      animations.push(animation)
      return animation
    }
    const settle = (animation: Animation | undefined, clear: (value: PanelLeaving) => PanelLeaving) => {
      if (!animation) setLeaving(clear)
      else void animation.finished.then(() => setLeaving(clear), () => {})
    }
    if (side) {
      let geometry: Animation | undefined
      for (const el of [find('.react-panel-side-target'), body('side', side.id)]) {
        geometry =
          leave(
            el,
            [
              { ...boxFrame(side.from), transform: 'none' },
              { ...boxFrame(side.to), transform: `translateX(${side.shift}px)` }
            ],
            timing.side
          ) ?? geometry
        leave(el, [{ opacity: 1 }, { opacity: 0 }], timing.fade)
      }
      settle(geometry, (value) => (value.side === side ? { ...value, side: undefined } : value))
    }
    if (bottom) {
      let slide: Animation | undefined
      for (const el of [find('section.bottom-dock'), body('bottom', bottom.id)]) {
        slide =
          leave(el, [{ transform: 'none' }, { transform: `translateY(${bottom.dockHeight}px)` }], timing.dock) ??
          slide
        leave(el, [{ opacity: 1 }, { opacity: 0 }], { duration: timing.dock.duration, easing: 'ease' })
      }
      settle(slide, (value) => (value.bottom === bottom ? { ...value, bottom: undefined } : value))
    }
    // 下一次提交时退场内容已隐藏或卸下，再撤掉保持终态的动画。
    return () => {
      for (const animation of animations) animation.cancel()
    }
  }, [leaving])
  useLayoutEffect(
    () => () => {
      for (const animation of running.current) animation.cancel()
      running.current.clear()
    },
    []
  )
  return leaving
}

/** 跨会话后台纯静态面板作用域的 LRU 保活上限：防止切换数十个会话后后台 Fiber 与 DOM 无限累积。 */
const BACKGROUND_STATIC_SCOPE_LRU_LIMIT = 4

/** 含活跃浏览器、终端/插件功能标签、侧聊、MCP App 或未提交审阅编辑态的作用域始终保活，不参与静态 LRU 淘汰。 */
function isPinnedPanelScope(scope: PanelScopeState, workbench: ReactWorkbench | undefined): boolean {
  for (const surface of ['side', 'bottom'] as const) {
    for (const tab of scope[surface]) {
      if (
        tab.kind === 'browser' ||
        tab.kind === 'sideChat' ||
        tab.kind === 'mcpApp' ||
        'registration' in tab
      ) {
        return true
      }
      if ((tab.kind === 'review' || tab.kind === 'file') && workbench?.hasReviewEditing(tab.ownerId)) {
        return true
      }
    }
  }
  return false
}

/** 所有标签内容同处这棵常驻子树；展示位置改变不会重置插件组件或 DOM 内状态。 */
export function PanelWorkspace({
  hidden,
  children
}: {
  view: WorkspaceView
  hidden: boolean
  children: ReactNode
}) {
  const shell = useShell(),
    app = useApplication(),
    { panels } = shell,
    { t } = useCoreMessages(),
    state = useStore(
      panels.store,
      useShallow((s) => {
        const currentScope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        const sideOpen = s.available && (currentScope?.open ?? false)
        const dockOpen =
          s.available &&
          s.bottomAvailable &&
          (currentScope?.bottomOpen ?? false) &&
          (currentScope?.bottom.length ?? 0) > 0
        return {
          scopes: s.scopes,
          scopeKey: s.scopeKey,
          available: s.available,
          bottomAvailable: s.bottomAvailable,
          fullView: s.fullView,
          mainViewActive: s.mainViewActive,
          contentSide: s.contentSide,
          ratio: sideOpen ? s.ratio : 0,
          dockHeight: dockOpen ? s.dockHeight : 0,
          // 右栏和底栏都关闭且不处于自动收起等待恢复态时，不订阅 width/height，
          // 避免左栏 240ms 动画期高频 panels.setSize 引发 PanelWorkspace 无效重渲染。
          width: sideOpen || s.autoCollapsed ? s.width : 0,
          height: dockOpen ? s.height : 0,
          autoCollapsed: s.autoCollapsed,
          dragging: s.dragging,
          dropSurface: s.dropSurface,
          closePrompt: s.closePrompt
        }
      })
    ),
    scope = panels.current(),
    root = useRef<HTMLDivElement>(null),
    main = useRef<HTMLDivElement>(null),
    lastRootWidth = useRef(0),
    recentScopes = useRef<string[]>([]),
    [skip, setSkip] = useState(false)
  const columns = panelColumns(shell),
    open = state.available && scope.open,
    full = open && state.fullView,
    left = open && !full && state.contentSide === 'left',
    bottom = state.available && state.bottomAvailable && scope.bottomOpen && !!scope.bottom.length,
    liveWidth = state.width || panels.store.getState().width,
    liveHeight = state.height || panels.store.getState().height
  // 完整视图里显示标签内容时主列只设 visibility，
  // 保留原宽度排版与滚动位置，切回时不重排；设置打开时整个工作区已由 AppShell 移出可视区。
  const mainCovered = full && !state.mainViewActive,
    contentVisible = !hidden && open && !(full && state.mainViewActive)
  const bounds = resolveDockHeightBounds({
    workspaceHeight: Math.max(0, liveHeight),
    configuredMin: css('--bottom-dock-min-height', 120),
    chatMin: css('--bottom-dock-chat-min-height', 240),
    maxRatio: css('--bottom-dock-max-ratio', 0.6)
  })
  const dockHeight = clampDockHeight(state.dockHeight || panels.store.getState().dockHeight, bounds),
    height = bottom ? dockHeight : 0
  const leaving = usePanelMotion(
    root,
    main,
    {
      key: state.scopeKey,
      hidden,
      open,
      full,
      left,
      bottom,
      width: liveWidth,
      dockHeight,
      main: { left: left ? columns.changePanelWidth : 0, width: full ? liveWidth : columns.chatWidth || liveWidth, bottom: height },
      side: { left: left || full ? 0 : columns.chatWidth, width: columns.changePanelWidth, bottom: height },
      sideId: scope.sideActive ?? undefined,
      bottomId: scope.bottomActive ?? undefined
    },
    app.browserRuntime.followLayout
  )
  useLayoutEffect(() => {
    app.browserRuntime.manageLayout(true)
    const n = root.current
    if (!n) return
    const measure = () => {
      const r = n.getBoundingClientRect()
      // 设置覆盖层会让整个工作区 display:none；零尺寸不是窗口收窄，不能污染最后的有效几何。
      if (r.width <= 0 || r.height <= 0) return
      panels.setSize(
        Math.max(0, Math.floor(r.width)),
        Math.max(0, Math.floor(r.height)),
        r.left,
        r.top
      )
      app.browserRuntime.syncGeometry()
    }
    const observer = new ResizeObserver(measure)
    observer.observe(n)
    measure()
    return () => {
      observer.disconnect()
      app.browserRuntime.manageLayout(false)
    }
  }, [app, panels])
  useLayoutEffect(() => {
    app.browserRuntime.syncGeometry()
  }, [
    app,
    state.scopes,
    state.scopeKey,
    state.contentSide,
    full,
    state.mainViewActive,
    hidden,
    height,
    state.width,
    state.height,
    leaving
  ])
  useEffect(() => {
    document.body.classList.toggle('panel-tab-dragging', !!state.dragging)
    app.browserRuntime.blockInteraction(!!state.dragging)
    return () => {
      document.body.classList.remove('panel-tab-dragging')
      app.browserRuntime.blockInteraction(false)
    }
  }, [app, state.dragging])
  useEffect(() => {
    const end = () => {
      if (panels.store.getState().dragging) panels.endDrag()
    }
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => {
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
    }
  }, [panels])
  useEffect(() => {
    const width = window.innerWidth,
      shrinking = lastRootWidth.current > 0 && width < lastRootWidth.current
    lastRootWidth.current = width
    if (!state.available || full) return
    const next = resolveChangePanelAutoCollapse(
      state.width,
      requiredWorkspaceWidth(true),
      { open: scope.open, autoCollapsed: state.autoCollapsed },
      shell.layout.store.getState().autoCollapsed,
      shrinking
    )
    panels.setAutoCollapsed(next.open, next.autoCollapsed)
  }, [state.width, state.available, full, scope.open, state.autoCollapsed, shell, panels])
  useEffect(() => {
    if (!open || full) return
    const width = root.current?.getBoundingClientRect().width ?? 0
    if (width <= 0) return
    void shell.windowChrome.ensureWidth(
      windowWidthForChangePanel(requiredWorkspaceWidth(true), window.innerWidth - width)
    )
  }, [open, full, state.scopeKey])
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        hidden ||
        !panels.store.getState().available ||
        document.querySelector('[role="dialog"][data-state="open"]')
      )
        return
      const shortcut = matchTabShortcutEvent(event, isMac)
      if (!shortcut || (shortcut === 'new-tab' && panels.browserOnly())) return
      event.preventDefault()
      const s = panels.store.getState(),
        p = panels.current(),
        surface = s.focusedSurface === 'bottom' && p.bottomOpen ? 'bottom' : 'side',
        id = p[(surface + 'Active') as 'sideActive' | 'bottomActive']
      if (shortcut === 'new-tab') panels.openBrowser(surface, id ?? undefined)
      else if (shortcut === 'reopen-closed-tab') panels.reopen()
      else if (shortcut === 'close-other-tabs') {
        if (!(surface === 'side' && s.fullView && s.mainViewActive))
          panels.close(p[surface].filter((t) => t.id !== id).map((t) => t.id))
      } else panels.adjacent(shortcut === 'previous-tab' ? -1 : 1, surface)
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [panels, hidden])
  // 内容区只接另一个面板拖来的标签（追加到末尾）；同面板排序由标签条的插入线负责。
  // 回调按 panels 实例稳定，避免 PanelWorkspace 尺寸变化时打破常驻 PanelBody 的 memo。
  const focusSurface = useCallback((surface: TabSurface) => {
    panels.focusSurface(surface)
  }, [panels])
  const drop = useCallback((event: DragEvent, surface: TabSurface) => {
    const s = panels.store.getState(), drag = s.dragging
    if (!drag || drag.scopeKey !== s.scopeKey || drag.surface === surface || !panels.canMove(drag.id, surface)) return
    event.preventDefault()
    event.stopPropagation()
    panels.move(drag.id, surface)
    panels.endDrag()
  }, [panels])
  const over = useCallback((event: DragEvent, surface: TabSurface) => {
    const drag = panels.store.getState().dragging
    if (
      event.dataTransfer.types.includes(TAB_DRAG_TYPE) &&
      drag &&
      drag.surface !== surface &&
      panels.canMove(drag.id, surface)
    ) {
      event.preventDefault()
      panels.dropTarget(surface)
    }
  }, [panels])
  const clearDropTarget = useCallback(() => panels.dropTarget(null), [panels])
  const focus = (target: EventTarget) => {
    const id = (target as HTMLElement).closest?.<HTMLElement>('[data-chat-session]')?.dataset
      .chatSession
    if (id) app.chatNavigation.focus(id)
  }
  // 维护跨会话访问顺序（幂等更新，兼容 StrictMode）：始终保留当前作用域、退场动画作用域与含活跃终端/浏览器/审阅编辑态的作用域，
  // 其余非当前纯静态面板作用域最多保活最近访问的 4 个，超限时卸载后台 DOM 与 Fiber。
  const orderedRecent = recentScopes.current.filter((key) => state.scopes.has(key))
  if (state.scopeKey && state.scopes.has(state.scopeKey)) {
    const existingIndex = orderedRecent.indexOf(state.scopeKey)
    if (existingIndex >= 0) orderedRecent.splice(existingIndex, 1)
    orderedRecent.unshift(state.scopeKey)
  }
  recentScopes.current = orderedRecent
  const mountedScopeKeys = new Set<string>()
  if (state.scopeKey && state.scopes.has(state.scopeKey)) mountedScopeKeys.add(state.scopeKey)
  if (leaving.side?.key && state.scopes.has(leaving.side.key)) mountedScopeKeys.add(leaving.side.key)
  if (leaving.bottom?.key && state.scopes.has(leaving.bottom.key)) mountedScopeKeys.add(leaving.bottom.key)
  for (const [key, p] of state.scopes) {
    if (isPinnedPanelScope(p, app.workbench)) mountedScopeKeys.add(key)
  }
  let staticKept = 0
  for (const key of orderedRecent) {
    if (mountedScopeKeys.has(key)) continue
    if (staticKept >= BACKGROUND_STATIC_SCOPE_LRU_LIMIT) break
    mountedScopeKeys.add(key)
    staticKept += 1
  }
  if (staticKept < BACKGROUND_STATIC_SCOPE_LRU_LIMIT) {
    const allKeys = [...state.scopes.keys()]
    for (let index = allKeys.length - 1; index >= 0 && staticKept < BACKGROUND_STATIC_SCOPE_LRU_LIMIT; index -= 1) {
      const key = allKeys[index]!
      if (mountedScopeKeys.has(key)) continue
      mountedScopeKeys.add(key)
      staticKept += 1
    }
  }
  // 不在工作区根节点写入动态 CSS 自定义属性：变更继承型变量会触发整棵工作区子树
  // （含上万个代码高亮与消息节点）的样式重算；dock 高度直接挂在 section.bottom-dock 自身。
  return (
    <div
      ref={root}
      className="react-panel-workspace relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-layout={full ? 'full' : left ? 'left' : 'right'}
      onFocusCapture={(e) => focus(e.target)}
      onPointerDownCapture={(e) => focus(e.target)}
    >
      <div
        ref={main}
        id="panel-main-view"
        role={full ? 'tabpanel' : undefined}
        aria-labelledby={full ? 'workspace-main-tab' : undefined}
        className={'react-panel-main flex min-h-0 min-w-0 flex-col overflow-hidden' + (mainCovered ? ' invisible' : '')}
        style={{
          position: 'absolute',
          top: 0,
          bottom: height,
          left: left ? columns.changePanelWidth : 0,
          width: !open || full ? '100%' : columns.chatWidth || '100%'
        }}
        {...(mainCovered ? { inert: '' } : {})}
      >
        {children}
      </div>
      {(contentVisible || leaving.side) && (
        <div
          className="react-panel-side-target absolute inset-y-0"
          data-divided={!full}
          data-divider-edge={leaving.side && !contentVisible ? leaving.side.edge : left ? 'right' : 'left'}
          style={
            leaving.side && !contentVisible
              ? { left: leaving.side.to.left, width: leaving.side.to.width, bottom: leaving.side.to.bottom }
              : {
                  left: left || full ? 0 : columns.chatWidth,
                  width: columns.changePanelWidth,
                  bottom: height
                }
          }
          onDragOver={(e) => over(e, 'side')}
          onDragLeave={clearDropTarget}
          onDrop={(e) => drop(e, 'side')}
        />
      )}
      {(bottom || leaving.bottom) && (
        <section
          className="bottom-dock"
          style={{ '--bottom-dock-current-height': `${dockHeight}px` } as CSSProperties}
          aria-label={t('bottomDock.label')}
          onPointerDown={() => focusSurface('bottom')}
          {...(!bottom ? { inert: '', 'aria-hidden': true } : {})}
        >
          {bottom && <ResizeHandle bottom />}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="page-toolbar shrink-0" data-size="panel" data-tabs>
              <div className="page-toolbar-content">
                <TabsBar surface="bottom" />
              </div>
              <div className="page-toolbar-actions">
                <PanelControls bottom />
              </div>
            </div>
            <div
              className="min-h-0 flex-1"
              onDragOver={(e) => over(e, 'bottom')}
              onDragLeave={clearDropTarget}
              onDrop={(e) => drop(e, 'bottom')}
            />
          </div>
        </section>
      )}
      {/* 每个实例在这一个列表内移动几何；切会话、侧/底部移动均不换 React 的父节点。
          PanelBody 与 TabContent 双层 memo：隐藏标签复用常量空样式，外壳改宽时跳过所有隐藏及内容重渲染。 */}
      {[...state.scopes].flatMap(([key, p]) =>
        !mountedScopeKeys.has(key)
          ? []
          : (['side', 'bottom'] as const).flatMap((surface) =>
          p[surface].map((tab) => {
            const visible =
              key === state.scopeKey &&
              !hidden &&
              (surface === 'side'
                ? contentVisible && p.sideActive === tab.id
                : bottom && p.bottomActive === tab.id)
            // 收起过渡中的那块内容保持显示但不再可见可用：不交互、对辅助技术隐藏，网页仍按它的实时几何定位。
            const away = surface === 'side' ? leaving.side : leaving.bottom,
              exiting = !visible && !!away && away.key === key && away.id === tab.id
            const active = visible || exiting
            const position: CSSProperties = !active
              ? HIDDEN_BODY_STYLE
              : surface === 'bottom'
                ? {
                    left: 0,
                    right: 0,
                    top:
                      liveHeight -
                      (exiting ? leaving.bottom!.dockHeight : dockHeight) +
                      css('--page-toolbar-panel-height', 40),
                    bottom: 0
                  }
                : exiting
                  ? { ...leaving.side!.to, top: 0 }
                  : {
                      left: left || full ? 0 : columns.chatWidth,
                      top: 0,
                      width: columns.changePanelWidth,
                      bottom: height
                    }
            return (
              <PanelBody
                key={('registration' in tab ? tab.registration.serial + ':' : '') + tab.id}
                tab={tab}
                surface={surface}
                visible={visible}
                exiting={exiting}
                position={position}
                onFocusSurface={focusSurface}
                onDragOver={over}
                onDragLeave={clearDropTarget}
                onDrop={drop}
              />
            )
          })
        )
      )}
      {/* 窄窗口把最小宽度压到与最大宽度相同时不能拖，不渲染把手。 */}
      {contentVisible && !full && columns.changePanelMaxWidth > columns.changePanelMinWidth && (
        <ResizeHandle edge={left ? 'right' : 'left'} />
      )}
      {/* 跨面板落点（VS Code DropOverlay 的简化版）：只盖另一个可见面板标签条以下的内容区；
          画在常驻层与 webview 之上，拖到网页上方也能命中。 */}
      {state.dragging && (
        <>
          {(['side', 'bottom'] as const)
            .filter(
              (surface) =>
                !!state.dragging &&
                state.dragging.surface !== surface &&
                panels.canMove(state.dragging.id, surface) &&
                (surface === 'side' ? contentVisible : bottom)
            )
            .map((surface) => (
              <div
                key={surface}
                className="react-panel-drop-target absolute"
                data-highlighted={state.dropSurface === surface}
                style={
                  surface === 'bottom'
                    ? {
                        left: 0,
                        right: 0,
                        bottom: 0,
                        height: Math.max(0, dockHeight - css('--page-toolbar-panel-height', 40))
                      }
                    : {
                        top: 0,
                        bottom: height,
                        left: left || full ? 0 : columns.chatWidth,
                        width: columns.changePanelWidth
                      }
                }
                onDragOver={(e) => over(e, surface)}
                onDragLeave={() => panels.dropTarget(null)}
                onDrop={(e) => drop(e, surface)}
              />
            ))}
        </>
      )}
      <Dialog
        open={state.closePrompt.length > 0}
        onOpenChange={(open) => {
          if (!open) {
            panels.cancelClose()
            setSkip(false)
          }
        }}
      >
        <DialogContent>
          <DialogTitle>{t('sidePanel.sideChat.closeTitle')}</DialogTitle>
          <DialogDescription>{t('sidePanel.sideChat.closeDescription')}</DialogDescription>
          <label className="flex items-center gap-2 text-xs">
            <input type="checkbox" checked={skip} onChange={(e) => setSkip(e.target.checked)} />
            {t('sidePanel.sideChat.skipCloseConfirmation')}
          </label>
          <DialogFooter>
            <Button variant="outline" onClick={() => panels.cancelClose()}>
              {t('common.cancel')}
            </Button>
            <Button
              variant="destructive"
              onClick={() => {
                panels.confirmClose(skip)
                setSkip(false)
              }}
            >
              {t('sidePanel.sideChat.closeConfirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

/** 隐藏标签复用的空样式常量，避免外壳宽度变化时反复改写隐藏节点的 inline style。 */
const HIDDEN_BODY_STYLE: CSSProperties = {}

const PanelBody = memo(function PanelBody({
  tab,
  surface,
  visible,
  exiting,
  position,
  onFocusSurface,
  onDragOver,
  onDragLeave,
  onDrop
}: {
  tab: import('@/stores/react/panels').PanelTab
  surface: TabSurface
  visible: boolean
  exiting: boolean
  position: CSSProperties
  onFocusSurface: (surface: TabSurface) => void
  onDragOver: (event: DragEvent, surface: TabSurface) => void
  onDragLeave: () => void
  onDrop: (event: DragEvent, surface: TabSurface) => void
}) {
  return (
    <div
      id={'panel-body-' + tab.id}
      role="tabpanel"
      aria-labelledby={'panel-tab-' + tab.id}
      data-panel-surface={surface}
      data-panel-tab-id={tab.id}
      // 标签窗格的内容继承 text-sm；底部面板不设字号。
      className={
        'react-panel-body absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-background' +
        (surface === 'side' ? ' text-sm' : '') +
        (exiting ? ' pointer-events-none' : '')
      }
      style={position}
      {...(exiting ? { 'aria-hidden': true } : !visible ? { hidden: true, inert: '', 'aria-hidden': true } : {})}
      onPointerDown={() => onFocusSurface(surface)}
      onFocusCapture={() => onFocusSurface(surface)}
      onDragOver={(e) => onDragOver(e, surface)}
      onDragLeave={onDragLeave}
      onDrop={(e) => onDrop(e, surface)}
    >
      <TabContent tab={tab} visible={visible} />
    </div>
  )
})

/**
 * 右栏列宽与底部面板高度的拖拽把手，挂到 body 以压在常驻内容层与 webview 之上。
 * 侧栏把手只给热区与渐变高亮，静态分界线由内容层绘制，
 * 不接收键盘焦点；底部把手可聚焦并用方向键调高。
 */
const ResizeHandle = memo(function ResizeHandle({
  bottom = false,
  edge = 'left'
}: {
  bottom?: boolean
  edge?: 'left' | 'right'
}) {
  const shell = useShell(),
    { panels } = shell,
    { t } = useCoreMessages(),
    state = useStore(
      panels.store,
      useShallow((s) => {
        const currentScope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        const activeTab = currentScope?.side.find((tab) => tab.id === currentScope.sideActive)
        return {
          width: s.width,
          height: s.height,
          left: s.left,
          top: s.top,
          ratio: s.ratio,
          dockHeight: s.dockHeight,
          available: s.available,
          fullView: s.fullView,
          open: currentScope?.open ?? false,
          bottomOpen: currentScope?.bottomOpen ?? false,
          minWidth:
            activeTab && 'registration' in activeTab
              ? activeTab.registration.feature.sidePanelTab?.minWidth
              : undefined
        }
      })
    ),
    columns = resolveWorkspaceColumnLayout(
      state.width,
      state.available && state.open,
      state.ratio,
      state.fullView,
      state.minWidth
    ),
    drag = useRef<{ id: number; start: number; size: number; ratio: number } | null>(null),
    [dragging, setDragging] = useState(false)
  const bounds = resolveDockHeightBounds({
    workspaceHeight: state.height,
    configuredMin: css('--bottom-dock-min-height', 120),
    chatMin: css('--bottom-dock-chat-min-height', 240),
    maxRatio: css('--bottom-dock-max-ratio', 0.6)
  })
  const value = bottom ? clampDockHeight(state.dockHeight, bounds) : columns.changePanelWidth,
    min = bottom ? bounds.min : columns.changePanelMinWidth,
    max = bottom ? bounds.max : columns.changePanelMaxWidth,
    // 拖动期间整页保持拖拽光标、禁选并关掉过渡，指针离开热区也不跳变（样式表里的全局规则）。
    resizingClass = bottom ? 'bottom-dock-resizing' : 'change-sidebar-resizing'
  const finish = () => {
    if (!drag.current) return
    drag.current = null
    setDragging(false)
    document.body.classList.remove(resizingClass)
    appBlock(false)
    if (!bottom) panels.setRatio(panels.store.getState().ratio)
  }
  const app = useApplication(),
    appBlock = (blocked: boolean) => app.browserRuntime.blockInteraction(blocked)
  useEffect(
    () => () => {
      drag.current = null
      document.body.classList.remove(resizingClass)
      app.browserRuntime.blockInteraction(false)
    },
    [app, resizingClass]
  )
  const set = (n: number) => {
    if (bottom) panels.setDockHeight(clampDockHeight(n, bounds))
    else if (state.width > 0) panels.setRatio(Math.min(max, Math.max(min, n)) / state.width, false)
  }
  const move = (e: PointerEvent) => {
    if (drag.current?.id !== e.pointerId) return
    const d = drag.current
    set(
      d.size +
        (bottom
          ? d.start - e.clientY
          : edge === 'right'
            ? e.clientX - d.start
            : d.start - e.clientX)
    )
  }
  const pointer = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0 || max <= min) return
      e.preventDefault()
      drag.current = {
        id: e.pointerId,
        start: bottom ? e.clientY : e.clientX,
        size: value,
        ratio: state.ratio
      }
      e.currentTarget.setPointerCapture?.(e.pointerId)
      setDragging(true)
      document.body.classList.add(resizingClass)
      appBlock(true)
    },
    onPointerMove: move,
    onPointerUp: (e: PointerEvent<HTMLDivElement>) => {
      if (drag.current?.id === e.pointerId) {
        finish()
        if (e.currentTarget.hasPointerCapture?.(e.pointerId))
          e.currentTarget.releasePointerCapture(e.pointerId)
      }
    },
    onPointerCancel: finish,
    onLostPointerCapture: finish
  }
  const label = t(bottom ? 'bottomDock.resize' : 'changes.panel.resize'),
    dockTop = state.top + state.height - value
  const handle = bottom ? (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label={label}
      aria-valuemin={Math.round(min)}
      aria-valuemax={Math.round(max)}
      aria-valuenow={Math.round(value)}
      tabIndex={0}
      className="bottom-dock-resize-handle soft-ring focus-visible:soft-ring-active"
      data-dragging={dragging}
      style={{
        position: 'fixed',
        left: state.left,
        // 跨骑 dock 顶边：相对 dock 内边距盒上移半个把手高，高亮线落在顶部分割线上。
        top: `calc(${dockTop}px + var(--page-toolbar-divider-width) - var(--bottom-dock-resize-handle-size) / 2)`,
        width: state.width,
        zIndex: 45
      }}
      {...pointer}
      onKeyDown={(e) => {
        const n = resolveDockHeightForKey(e.key, value, css('--bottom-dock-keyboard-step', 16), bounds)
        if (n === undefined) return
        e.preventDefault()
        set(n)
      }}
    >
      <div aria-hidden className="bottom-dock-resize-accent" />
    </div>
  ) : (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      data-variant="workspace"
      data-dragging={dragging}
      className={
        'react-panel-resize-handle change-sidebar-resize-handle group absolute inset-y-0 z-30 flex w-2 touch-none cursor-col-resize items-center ' +
        (edge === 'right' ? 'justify-end' : 'justify-start')
      }
      style={{
        position: 'fixed',
        left:
          state.left + (edge === 'right' ? columns.changePanelWidth - 8 : columns.chatWidth),
        top: state.top,
        height: state.height - (panels.current().bottomOpen ? state.dockHeight : 0),
        bottom: 'auto',
        zIndex: 45
      }}
      {...pointer}
    >
      {/* 高亮线贴在分界线所在的那条边（标签窗格在左侧分屏时是它的右缘）。 */}
      <div
        aria-hidden
        className={
          'col-resize-accent pointer-events-none absolute inset-y-0 w-px ' +
          (edge === 'right' ? 'right-0' : 'left-0')
        }
      />
    </div>
  )
  return createPortal(
    <Tooltip>
      <TooltipTrigger asChild>{handle}</TooltipTrigger>
      <TooltipContent side={bottom ? 'top' : edge}>{label}</TooltipContent>
    </Tooltip>,
    document.body
  )
})
