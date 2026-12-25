import {
  memo, useCallback, useEffect, useLayoutEffect, useRef, useState,
  type CSSProperties, type DragEvent, type KeyboardEvent, type RefObject
} from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import type { FeatureIcon } from '@ftai/plugin-sdk/features'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useShell } from '@/composables/react/useShell'
import { cn } from '@/lib/utils'
import { currentTabs, panelView, type PanelTab } from '@/stores/react/panel-state'
import type { ReactPanels } from '@/stores/react/panels'
import type { WorkspaceView } from '../layout/workspace-view'
import { AddTab } from './AddTab'
import { KindTab } from './KindTabs'
import { TAB_TITLE_CLASS } from './TabFrame'

/** 拖着标签悬停多久激活所指标签（与 VS Code 的 DRAG_OVER_OPEN_TAB_THRESHOLD 同值）。 */
const DRAG_OVER_ACTIVATE_MS = 1500
type Track = RefObject<HTMLDivElement | null>
const tabNodes = (root: HTMLElement | null) => [...(root?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])]

/** 标签栏只管标签的排列、滚动、拖放与关闭动画；每个标签的名称、图标与菜单由它自己订阅。 */
export const TabsBar = memo(function TabsBar({ mainTab }: { mainTab?: WorkspaceView['sidePanel'] }) {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    { side: tabs, ...view } = useStore(
      panels.store,
      useShallow((s) => ({ ...panelView(s), side: currentTabs(s) }))
    ),
    bar = useRef<HTMLDivElement>(null),
    track = useRef<HTMLDivElement>(null),
    typing = useRef<HTMLElement | null>(null)
  const showMain = !!mainTab && view.full,
    shown = showMain && !view.tabs ? null : view.active
  const scroll = useTabScroll(bar, track, shown, tabs.length),
    closing = useCloseMotion(track, tabs),
    drop = useTabDrop(panels, tabs)
  const close = useCallback(
    (id: string) => {
      closing.begin(id)
      panels.close([id])
    },
    [panels, closing.begin]
  )
  // 点、拖标签时浏览器会把焦点给标签：正在主列里输入的先还回去，要拿焦点的内容（终端等）显示时再自己拿
  function returnFocus() {
    typing.current?.focus({ preventScroll: true })
    typing.current = null
  }
  /** 方向键在标签间移动并打开它，主标签排在最前。菜单也在这棵 React 树里，它的按键不归这里管。 */
  function navigate(event: KeyboardEvent) {
    const nodes = tabNodes(bar.current),
      at = event.target instanceof Element ? nodes.indexOf(event.target.closest<HTMLElement>('[role="tab"]')!) : -1,
      to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: -1 }[event.key]
    if (at < 0 || to === undefined || event.nativeEvent.isComposing) return
    event.preventDefault()
    const node = nodes[(to + nodes.length) % nodes.length]!,
      id = node.dataset.sidePanelTabId
    if (id) panels.activate(id)
    else panels.showMainView()
    node.focus({ preventScroll: true })
  }
  return (
    <div
      ref={bar}
      className="flex min-w-0 flex-1 items-center gap-(--tab-strip-gap)"
      onMouseLeave={closing.release}
      onMouseDownCapture={(e) => {
        const focused = document.activeElement
        typing.current = e.button === 0 && focused instanceof HTMLElement && focused.closest('#panel-main-view') ? focused : null
      }}
      onClickCapture={returnFocus}
      onDragEnd={returnFocus}
      onKeyDown={navigate}
      {...drop.handlers}
    >
      {showMain && <MainTab {...mainTab.mainTab} selected={!shown} />}
      {/* 轨道按标签数收缩最大宽度，「＋」独立占位紧跟在后，不覆盖标签。 */}
      <div
        ref={track}
        className={cn('tab-strip-track window-no-drag-clip scrollbar-none', scroll.faded && 'is-right-faded')}
        style={{
          ...closing.lock,
          maxWidth: `calc(${tabs.length} * var(--tab-strip-max-width) + ${Math.max(0, tabs.length - 1)} * var(--tab-strip-gap))`
        }}
        role="tablist"
        aria-label={t('sidePanel.tabs.label')}
        onScroll={scroll.measure}
      >
        {tabs.map((tab) => (
          <KindTab
            key={tab.id}
            tab={tab}
            active={shown === tab.id}
            drop={drop.at?.id === tab.id ? drop.at.side : undefined}
            onClose={close}
          />
        ))}
      </div>
      {tabs.length > 0 && <AddTab />}
    </div>
  )
})

/** 完整视图的主标签固定在滚动轨道之前，参与键盘导航，不可关闭或拖动。 */
function MainTab({ title, icon: Icon, selected }: { title: string; icon: FeatureIcon; selected: boolean }) {
  const { panels } = useShell()
  return (
    <div
      data-main-tab
      id="workspace-main-tab"
      aria-controls="panel-main-view"
      role="tab"
      aria-selected={selected}
      tabIndex={selected ? 0 : -1}
      className="tab-strip-tab window-no-drag focus-ring flex-[0_1_var(--tab-strip-max-width)]"
      onClick={panels.showMainView}
      onKeyDown={(e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return
        e.preventDefault()
        panels.showMainView()
      }}
    >
      <Icon className="size-4 shrink-0" />
      <span className={TAB_TITLE_CLASS}>{title}</span>
    </div>
  )
}

/**
 * 正显示的标签滚进视野，右边还有没露出的标签时渐隐。
 * 测量都放在 ResizeObserver 回调里：它在布局之后来，不在提交时强制整页重排；开始观察时必来一次。
 */
function useTabScroll(bar: Track, track: Track, shown: string | null, count: number) {
  const [faded, setFaded] = useState(false)
  const measure = useCallback(() => {
    const node = track.current
    if (node) setFaded(node.scrollWidth - node.clientWidth - node.scrollLeft > 1)
  }, [track])
  // 换了标签，或轨道变宽变窄（拖分隔条、缩放窗口）：保证它看得见。只滚轨道自己，scrollIntoView 会连带滚动整个窗口
  useLayoutEffect(() => {
    const node = track.current
    if (!node) return
    const observer = new ResizeObserver(() => {
      const tab = node.querySelector('[aria-selected="true"]')?.getBoundingClientRect()
      if (tab) {
        const { left, right } = node.getBoundingClientRect()
        node.scrollLeft += Math.min(0, tab.left - left) || Math.max(0, tab.right - right)
      }
      measure()
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [track, shown, measure])
  // 只是多了少了标签：不动用户滚到的位置
  useLayoutEffect(() => {
    const node = track.current
    if (!node) return
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [track, count, measure])
  useEffect(() => {
    const node = bar.current
    if (!node) return
    // 竖向滚轮转横向（VS Code 同款）：标签条只有横向可滚，普通鼠标滚轮才够得着。
    // React 的 onWheel 是被动监听，阻止默认滚动只能挂原生监听。
    const wheel = (event: WheelEvent) => {
      const n = track.current
      if (!n || n.scrollWidth <= n.clientWidth || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return
      event.preventDefault()
      n.scrollLeft += event.deltaY
    }
    node.addEventListener('wheel', wheel, { passive: false })
    return () => node.removeEventListener('wheel', wheel)
  }, [bar, track])
  return { faded, measure }
}

/**
 * 点叉关闭：锁住标签宽度，下一个关闭按钮正好落在鼠标下面，鼠标离开标签栏才放开；其余标签从原位滑过去。
 * 只有点叉关掉的才这样，换会话、新开标签等直接到位。
 */
function useCloseMotion(track: Track, tabs: readonly PanelTab[]) {
  const [width, setWidth] = useState<number | null>(null),
    closing = useRef<{ id: string; lefts: Map<string, number> } | null>(null),
    animations = useRef(new Set<Animation>())
  useLayoutEffect(() => {
    const from = closing.current
    closing.current = null
    // 点了叉又取消时，之后的变化与那次点击无关
    if (!from || tabs.some((tab) => tab.id === from.id)) {
      setWidth(null)
      return
    }
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    for (const node of tabNodes(track.current)) {
      const offset = (from.lefts.get(node.id) ?? Number.NaN) - node.getBoundingClientRect().left
      if (!(Math.abs(offset) >= 1) || !node.animate) continue
      const animation = node.animate(
        [{ transform: `translateX(${offset}px)` }, { transform: 'translateX(0)' }],
        { duration: 150, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      animations.current.add(animation)
      void animation.finished.catch(() => {}).finally(() => animations.current.delete(animation))
    }
  }, [track, tabs])
  useLayoutEffect(
    () => () => {
      for (const animation of animations.current) animation.cancel()
      animations.current.clear()
    },
    []
  )
  const begin = useCallback(
    (id: string) => {
      const nodes = tabNodes(track.current)
      closing.current = { id, lefts: new Map(nodes.map((node) => [node.id, node.getBoundingClientRect().left])) }
      setWidth(nodes.find((node) => node.dataset.sidePanelTabId === id)?.getBoundingClientRect().width ?? null)
    },
    [track]
  )
  const release = useCallback(() => setWidth(null), []),
    lock = width === null ? undefined : ({ '--tab-strip-min-width': `${width}px`, '--tab-strip-max-width': `${width}px` } as CSSProperties)
  return { begin, release, lock }
}

/** 拖标签排序：标出插入位置，松手后移过去；悬停久了打开所指的标签，拖拽中也能翻看别的内容。 */
function useTabDrop(panels: ReactPanels, tabs: readonly PanelTab[]) {
  const [at, setAt] = useState<{ id: string; side: 'left' | 'right' } | null>(null),
    hover = useRef<{ id: string; since: number } | null>(null),
    dragging = useStore(panels.store, (s) => !!s.dragging)
  const clear = () => {
    setAt(null)
    hover.current = null
  }
  // 在标签条外松开或切换会话也要清掉插入线与悬停计时。
  useEffect(() => {
    if (!dragging) clear()
  }, [dragging])
  /** 切换作用域后不能把原会话的标签拖进当前标签条。 */
  function dragged() {
    const { dragging, scopeKey } = panels.store.getState()
    return dragging?.scopeKey === scopeKey ? dragging : null
  }
  const pointed = (event: DragEvent) =>
    event.target instanceof Element ? event.target.closest<HTMLElement>('[role="tab"]') : null
  /** 命中标签按中线分左右；主标签固定在最前，落到它上面归为首个标签左缘；空白区和「＋」归为末尾标签右缘。 */
  function position(event: DragEvent): typeof at {
    const node = pointed(event),
      id = node?.dataset.sidePanelTabId
    if (id) {
      const rect = node.getBoundingClientRect()
      return { id, side: event.clientX < rect.left + rect.width / 2 ? 'left' : 'right' }
    }
    const edge = tabs[node ? 0 : tabs.length - 1]
    return edge ? { id: edge.id, side: node ? 'left' : 'right' } : null
  }
  function hoverActivate(id: string | undefined) {
    if (!id) hover.current = null
    else if (hover.current?.id !== id) hover.current = { id, since: Date.now() }
    else if (Date.now() - hover.current.since >= DRAG_OVER_ACTIVATE_MS) {
      const { active, tabs } = panels.view()
      if (active !== id || !tabs) panels.activate(id)
    }
  }
  return {
    at,
    handlers: {
      onDragOver(event: DragEvent) {
        if (!dragged()) return
        // preventDefault 即声明本处可放下；不声明则浏览器显示禁止光标
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        const next = position(event)
        setAt((now) => (now?.id === next?.id && now?.side === next?.side ? now : next))
        hoverActivate(pointed(event)?.dataset.sidePanelTabId)
      },
      onDragLeave(event: DragEvent) {
        // 标签和「＋」属于同一落点区域，移到「＋」上时不清掉末尾插入线。
        if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) clear()
      },
      onDrop(event: DragEvent) {
        const drag = dragged()
        clear()
        if (!drag) return
        event.preventDefault()
        event.stopPropagation()
        // 插入线换算成「插到哪个标签之前」：左缘就是该标签，右缘是它的下一个，末尾不传。
        const index = at ? tabs.findIndex((tab) => tab.id === at.id) : -1
        panels.move(drag.id, index < 0 ? undefined : tabs[at!.side === 'left' ? index : index + 1]?.id)
        panels.endDrag()
      }
    }
  }
}
