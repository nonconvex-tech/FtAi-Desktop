import {
  memo,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type PointerEvent
} from 'react'
import { createPortal } from 'react-dom'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { useShell } from '@/composables/react/useShell'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import {
  CHANGE_PANEL_SNAP_WIDTH,
  resolveChangePanelDrag,
  resolveWorkspaceColumnLayout
} from '@/lib/app-layout'
import type { PanelScopeState, PanelTab } from '@/stores/react/panels'
import type { ReactWorkbench } from '@/stores/react/workbench'
import { matchTabShortcutEvent } from '@shared/tab-shortcuts'
import { isMac } from '@/lib/platform-info'
import type { WorkspaceView } from '../layout/workspace-view'
import { FileCloseDialog } from './FileCloseDialog'
import { TabContent } from './TabContent'
import { TabsBar } from './TabsBar'
import { Toolbar, ToolbarActions, ToolbarContent } from '../ui/Toolbar'
import { PanelControls } from './PanelControls'
import { Dialog, DialogContent, DialogTitle, DialogDescription, DialogFooter } from '../ui/Dialog'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

function activeMinWidth(scope: PanelScopeState | undefined) {
  const tab = scope?.side.find((t) => t.id === scope.sideActive)
  return tab && 'registration' in tab ? tab.registration.feature.sidePanelTab?.minWidth : undefined
}

export function panelColumns(shell: ReturnType<typeof useShell>) {
  const s = shell.panels.store.getState(),
    scope = shell.panels.current()
  return resolveWorkspaceColumnLayout(s.width, s.available && scope.open, s.ratio, s.fullView, activeMinWidth(scope))
}
/** 顶栏与内容消费同一列宽。macOS 左边导航的占位只从主列扣除。 */
export const SplitToolbar = memo(function SplitToolbar({ view, children }: { view: WorkspaceView; children: ReactNode }) {
  const shell = useShell(),
    // 右栏关闭时不消费 width/ratio，避免左栏动画期的 panels.setSize 触发顶栏重渲染。
    state = useStore(
      shell.panels.store,
      useShallow((s) => {
        const scope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        const open = s.available && (scope?.open ?? false)
        return {
          scopeKey: s.scopeKey,
          open,
          fullView: open && s.fullView,
          width: open ? s.width : 0,
          ratio: open ? s.ratio : 0,
          minWidth: open ? activeMinWidth(scope) : undefined
        }
      })
    ),
    columns = resolveWorkspaceColumnLayout(state.width, state.open, state.ratio, state.fullView, state.minWidth),
    grid = useRef<HTMLDivElement>(null),
    last = useRef<{ scopeKey: string | null; open: boolean; full: boolean; panel: number } | null>(null),
    motion = useRef<Animation | null>(null)
  const open = state.open,
    full = state.fullView,
    // 顶栏左侧整条交给功能的页签条（如自选）时，主顶栏按页签条排版
    toolbarTabs = !!view.toolbar && 'tabs' in view.toolbar
  // 右栏开合时两份顶栏的分界随下方分栏一起伸缩；切换作用域或进出完整视图时直接到位。
  useLayoutEffect(() => {
    const before = last.current,
      el = grid.current
    last.current = { scopeKey: state.scopeKey, open, full, panel: columns.changePanelWidth }
    if (!before || !el) return
    if (before.scopeKey !== state.scopeKey || before.full !== full) {
      motion.current?.cancel()
      motion.current = null
      return
    }
    if (before.open === open || full) return
    motion.current?.cancel()
    const timing = panelMotion()
    if (!timing) return
    const total = el.getBoundingClientRect().width,
      frames = open
        ? [`${total}px 0px`, getComputedStyle(el).gridTemplateColumns]
        : [`${Math.max(0, total - before.panel)}px ${before.panel}px`, `${total}px 0px`]
    motion.current = el.animate(
      frames.map((gridTemplateColumns) => ({ gridTemplateColumns })),
      timing.side
    )
  }, [state.scopeKey, open, full, columns.changePanelWidth])
  useLayoutEffect(() => () => motion.current?.cancel(), [])
  const style = {
    '--react-header-main-width': `${columns.chatWidth}px`,
    '--react-header-inset': isMac
      ? 'max(0px, calc(var(--app-shell-window-navigation-end) - var(--app-shell-context-width)))'
      : '0px'
  } as CSSProperties
  // macOS 顶栏在横向窗口栏中伸展；其他平台位于纵向主列，不能分走正文高度。
  return (
    <div
      ref={grid}
      className={`react-panel-header-grid min-w-0 ${isMac ? 'flex-1' : 'shrink-0'}`}
      data-layout={full ? 'full' : 'right'}
      data-panel-open={open}
      style={style}
    >
      <Toolbar
        className="overflow-x-clip"
        size={isMac ? 'window' : 'page'}
        tabs={toolbarTabs}
        divided={isMac && !!view.toolbar}
        {...(full ? { hidden: true, inert: '' } : {})}
      >
        <ToolbarContent>{children}</ToolbarContent>
        {!open && (
          <ToolbarActions>
            <PanelControls />
          </ToolbarActions>
        )}
      </Toolbar>
      {open && (
        <Toolbar
          className="react-panel-tabs-toolbar"
          size={isMac ? 'window' : 'page'}
          tabs
          divided={!full}
        >
          <ToolbarContent>
            <TabsBar mainTab={view.sidePanel} />
          </ToolbarContent>
          <ToolbarActions>
            <PanelControls />
          </ToolbarActions>
        </Toolbar>
      )}
    </div>
  )
})

/** 右栏开合使用侧栏的过渡参数。减少动态效果或没有 Web Animations 时直接到位。 */
function panelMotion() {
  if (
    typeof document.body.animate !== 'function' ||
    window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  )
    return null
  // 构建会把 240ms 压成 .24s，Web Animations 要求毫秒。
  const style = getComputedStyle(document.documentElement),
    value = style.getPropertyValue('--sidebar-layout-motion-duration').trim(),
    n = parseFloat(value),
    duration = Number.isFinite(n) ? (value.endsWith('s') && !value.endsWith('ms') ? n * 1000 : n) : 240,
    easing = style.getPropertyValue('--sidebar-layout-motion-ease').trim() || 'cubic-bezier(0.22, 1, 0.36, 1)'
  return {
    side: { duration, easing },
    // 右栏淡入淡出（160ms）比位移短。
    fade: { duration: 160, easing: 'ease' }
  }
}
/** 右栏与主列占满工作区高度，只需记录横向几何（相对工作区根节点，px）。 */
interface PanelBox {
  left: number
  width: number
}
interface PanelLayout {
  key: string | null
  hidden: boolean
  open: boolean
  full: boolean
  width: number
  side: PanelBox
  sideId?: string
}
const px = (n: number) => `${n}px`
const boxFrame = (box: PanelBox) => ({ left: px(box.left), width: px(box.width) })
const collapsedSide = (layout: PanelLayout): PanelBox => ({ left: layout.width, width: 0 })

/**
 * 非完整视图下右栏开合：主列插值到新宽度，右栏从右缘零宽伸开并淡入、横移 16px。
 * 退场期间保留上一帧布局，不加 hidden/inert，让网页继续按实时几何定位；结束后再隐藏。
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
    [leaving, setLeaving] = useState<PanelLayout | null>(null)
  const find = (selector: string) => root.current?.querySelector<HTMLElement>(selector) ?? null
  const sideNodes = (id?: string) => [
    find('.react-panel-side-target'),
    id ? find(`[data-panel-surface="side"][data-panel-tab-id="${CSS.escape(id)}"]`) : null
  ]
  const play = (el: HTMLElement | null, frames: Keyframe[], timing: KeyframeAnimationOptions) => {
    if (!el) return
    const animation = el.animate(frames, timing)
    running.current.add(animation)
    void animation.finished.catch(() => {}).finally(() => running.current.delete(animation))
  }
  useLayoutEffect(() => {
    const before = last.current
    last.current = now
    if (!before) return
    // 跨作用域、设置覆盖层显隐或进出完整视图时立即到位，避免重内容逐帧重排或被上一次动画遮住。
    const reset = before.key !== now.key || before.hidden !== now.hidden || before.full !== now.full
    if (!reset && before.open === now.open) return
    for (const animation of running.current) animation.cancel()
    running.current.clear()
    const timing = !reset && !now.hidden && !now.full && panelMotion()
    if (!timing) {
      setLeaving(null)
      return
    }
    // 右栏收起期间不订阅尺寸；再次打开用此刻工作区全宽作起点，避免沿用左栏调整前的旧宽度。
    const fromWidth = before.open ? before.side.left || before.width : now.width
    play(main.current, [{ width: px(fromWidth) }, { width: px(now.side.left || now.width) }], timing.side)
    if (now.open) {
      for (const el of sideNodes(now.sideId)) {
        play(
          el,
          [
            { ...boxFrame(collapsedSide(now)), transform: 'translateX(16px)' },
            { ...boxFrame(now.side), transform: 'none' }
          ],
          timing.side
        )
        play(el, [{ opacity: 0 }, { opacity: 1 }], timing.fade)
      }
    }
    setLeaving(now.open ? null : before)
    follow(timing.side.duration + 50)
  })
  // 退场内容在这一轮提交后才重新显示；保持终态到隐藏为止，避免结束那一帧弹回原位。
  useLayoutEffect(() => {
    if (!leaving) return
    const timing = panelMotion()
    if (!timing) {
      setLeaving(null)
      return
    }
    const animations: Animation[] = []
    let geometry: Animation | undefined
    for (const el of sideNodes(leaving.sideId)) {
      if (!el) continue
      geometry = el.animate(
        [
          { ...boxFrame(leaving.side), transform: 'none' },
          { ...boxFrame(collapsedSide(leaving)), transform: 'translateX(16px)' }
        ],
        { ...timing.side, fill: 'forwards' }
      )
      animations.push(geometry, el.animate([{ opacity: 1 }, { opacity: 0 }], { ...timing.fade, fill: 'forwards' }))
    }
    const clear = () => setLeaving((value) => (value === leaving ? null : value))
    if (!geometry) clear()
    else void geometry.finished.then(clear, () => {})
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

/** 含活跃浏览器、终端/插件功能标签、侧聊、MCP App、正在写的行内评论或进行中审阅操作的作用域始终保活，不参与静态 LRU 淘汰。 */
function isPinnedPanelScope(scope: PanelScopeState, workbench: ReactWorkbench | undefined): boolean {
  for (const tab of scope.side) {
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
        return {
          scopes: s.scopes,
          scopeKey: s.scopeKey,
          available: s.available,
          fullView: s.fullView,
          mainViewActive: s.mainViewActive,
          // 右栏关闭时不订阅宽度，避免左栏动画期高频 panels.setSize 引发无效重渲染。
          ratio: sideOpen ? s.ratio : 0,
          width: sideOpen ? s.width : 0,
          resizing: s.resizing,
          dragging: !!s.dragging,
          closePrompt: s.closePrompt
        }
      })
    ),
    scope = panels.current(),
    root = useRef<HTMLDivElement>(null),
    main = useRef<HTMLDivElement>(null),
    recentScopes = useRef<string[]>([]),
    [skip, setSkip] = useState(false)
  const columns = panelColumns(shell),
    open = state.available && scope.open,
    full = open && state.fullView,
    side = { left: columns.chatWidth, width: columns.changePanelWidth }
  // 完整视图里显示标签内容时主列只设 visibility，
  // 保留原宽度排版与滚动位置，切回时不重排；设置打开时整个工作区已由 AppShell 移出可视区。
  const mainCovered = full && !state.mainViewActive,
    contentVisible = !hidden && open && !(full && state.mainViewActive)
  const leaving = usePanelMotion(
    root,
    main,
    {
      key: state.scopeKey,
      hidden,
      open,
      full,
      width: columns.workspaceWidth,
      side,
      sideId: scope.sideActive ?? undefined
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
  // 把手拖宽时的标签尺寸变化交给 BrowserContent 的 ResizeObserver 合帧，不按指针事件强制同步布局。
  useLayoutEffect(() => {
    app.browserRuntime.syncGeometry()
  }, [app, state.scopes, state.scopeKey, contentVisible, full, hidden, state.width, leaving])
  useEffect(() => {
    document.body.classList.toggle('panel-tab-dragging', state.dragging)
    app.browserRuntime.blockInteraction(state.dragging)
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
        p = panels.current()
      if (shortcut === 'new-tab') panels.openBrowser(p.sideActive ?? undefined)
      else if (shortcut === 'reopen-closed-tab') panels.reopen()
      else if (shortcut === 'close-other-tabs') {
        if (!(s.fullView && s.mainViewActive))
          panels.close(p.side.filter((t) => t.id !== p.sideActive).map((t) => t.id))
      } else panels.adjacent(shortcut === 'previous-tab' ? -1 : 1)
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [panels, hidden])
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
  if (leaving?.key && state.scopes.has(leaving.key)) mountedScopeKeys.add(leaving.key)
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
  // 几何只写在对应节点上，不在根节点上变更继承型 CSS 变量，避免整棵工作区子树重算样式。
  const position = { ...(leaving && !contentVisible ? collapsedSide(leaving) : side), top: 0, bottom: 0 }
  return (
    <div
      ref={root}
      className="react-panel-workspace relative flex min-h-0 min-w-0 flex-1 overflow-hidden"
      data-layout={full ? 'full' : 'right'}
      onFocusCapture={(e) => focus(e.target)}
      onPointerDownCapture={(e) => focus(e.target)}
    >
      <div
        ref={main}
        id="panel-main-view"
        role={full ? 'tabpanel' : undefined}
        aria-labelledby={full ? 'workspace-main-tab' : undefined}
        className={'react-panel-main absolute inset-y-0 left-0 flex min-h-0 min-w-0 flex-col overflow-hidden' + (mainCovered ? ' invisible' : '')}
        style={{ width: !open || full ? '100%' : columns.chatWidth || '100%' }}
        {...(mainCovered ? { inert: '' } : {})}
      >
        {children}
      </div>
      {(contentVisible || leaving) && (
        <div
          className="react-panel-side-target absolute"
          data-divided={!full}
          style={position}
        />
      )}
      {/* 切换会话、排序、进出完整视图都保持同一父节点与 key。PanelBody 与 TabContent 双层 memo：
          隐藏标签复用常量空样式，外壳改宽时跳过所有隐藏标签及内容重渲染。 */}
      {[...state.scopes].flatMap(([key, p]) => {
        if (!mountedScopeKeys.has(key)) return []
        return p.side.map((tab) => {
          const visible = key === state.scopeKey && contentVisible && p.sideActive === tab.id
          // 收起中的内容不交互、对辅助技术隐藏，网页仍按它的实时几何定位。
          const exiting = !visible && leaving?.key === key && leaving.sideId === tab.id
          return (
            <PanelBody
              key={('registration' in tab ? tab.registration.serial + ':' : '') + tab.id}
              tab={tab}
              visible={visible}
              exiting={exiting}
              position={visible || exiting ? position : HIDDEN_BODY_STYLE}
            />
          )
        })
      })}
      {/* 最窄等于最宽也能拖到收起或完整视图；拖动中把手保持挂载，才能继续拖回来。 */}
      {((contentVisible && !full) || state.resizing) && <ResizeHandle />}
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
      <FileCloseDialog />
    </div>
  )
}

/** 隐藏标签复用的空样式常量，避免外壳宽度变化时反复改写隐藏节点的 inline style。 */
const HIDDEN_BODY_STYLE: CSSProperties = {}

const PanelBody = memo(function PanelBody({
  tab,
  visible,
  exiting,
  position
}: {
  tab: PanelTab
  visible: boolean
  exiting: boolean
  position: CSSProperties
}) {
  return (
    <div
      id={'panel-body-' + tab.id}
      role="tabpanel"
      aria-labelledby={'panel-tab-' + tab.id}
      data-panel-surface="side"
      data-panel-tab-id={tab.id}
      className={
        'react-panel-body absolute flex min-h-0 min-w-0 flex-col overflow-hidden bg-background text-sm' +
        (exiting ? ' pointer-events-none' : '')
      }
      style={position}
      {...(exiting ? { 'aria-hidden': true } : !visible ? { hidden: true, inert: '', 'aria-hidden': true } : {})}
    >
      <TabContent tab={tab} visible={visible} />
    </div>
  )
})

/** 右栏把手挂到 body 以压在常驻内容层与 webview 之上，只叠加交互高亮，不接收键盘焦点。 */
const ResizeHandle = memo(function ResizeHandle() {
  const { panels } = useShell(),
    app = useApplication(),
    { t } = useCoreMessages(),
    state = useStore(
      panels.store,
      useShallow((s) => {
        const currentScope = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        return {
          width: s.width,
          height: s.height,
          left: s.left,
          top: s.top,
          ratio: s.ratio,
          fullView: s.fullView,
          open: s.available && (currentScope?.open ?? false),
          minWidth: activeMinWidth(currentScope)
        }
      })
    ),
    columns = resolveWorkspaceColumnLayout(state.width, state.open, state.ratio, state.fullView, state.minWidth),
    drag = useRef<{
      id: number
      start: number
      size: number
      /** 拖动开始时的工作区宽度：拖动中右栏开合、进出完整视图不改变吸附的判据（照 Codex）。 */
      workspace: number
      /** 最近一次指针给出的、没夹进范围的宽度，松手时决定写不写偏好。 */
      last: number
    } | null>(null),
    [dragging, setDragging] = useState(false)
  const finish = () => {
    const d = drag.current
    if (!d) return
    drag.current = null
    setDragging(false)
    document.body.classList.remove('change-sidebar-resizing')
    app.browserRuntime.blockInteraction(false)
    panels.setResizing(false)
    // 照 Codex：松手时不足 160（收起了）或在完整视图里，不写偏好；其余写下拖动中实时更新的比例。
    if (d.last >= CHANGE_PANEL_SNAP_WIDTH && !panels.store.getState().fullView)
      panels.setRatio(panels.store.getState().ratio)
  }
  useEffect(
    () => () => {
      if (!drag.current) return
      drag.current = null
      panels.setResizing(false)
      document.body.classList.remove('change-sidebar-resizing')
      app.browserRuntime.blockInteraction(false)
    },
    [app, panels]
  )
  const move = (e: PointerEvent) => {
    const d = drag.current
    if (!d || d.id !== e.pointerId || d.workspace <= 0) return
    // 指针给出的宽度不夹进范围，不足 160 收起、拖回来展开，拖过最宽吸附成完整视图；
    // 其余情况实时换成比例，松手时 `finish` 才写偏好。
    d.last = d.size + (d.start - e.clientX)
    const result = resolveChangePanelDrag(d.last, d.workspace, panels.current().sideActive != null)
    panels.setSideOpen(result.open)
    if (result.open) panels.setFullView(result.fullView)
    if (result.ratio !== null) panels.setRatio(result.ratio, false)
  }
  const pointer = {
    onPointerDown: (e: PointerEvent<HTMLDivElement>) => {
      if (e.button !== 0) return
      e.preventDefault()
      drag.current = {
        id: e.pointerId,
        start: e.clientX,
        size: columns.changePanelWidth,
        workspace: state.width,
        last: columns.changePanelWidth
      }
      panels.setResizing(true)
      e.currentTarget.setPointerCapture?.(e.pointerId)
      setDragging(true)
      document.body.classList.add('change-sidebar-resizing')
      app.browserRuntime.blockInteraction(true)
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
  const label = t('changes.panel.resize')
  return createPortal(
    <Tooltip>
      <TooltipTrigger asChild>
        <div
          role="separator"
          aria-orientation="vertical"
          aria-label={label}
          data-variant="workspace"
          data-dragging={dragging}
          className="react-panel-resize-handle change-sidebar-resize-handle fixed w-2 touch-none cursor-col-resize"
          style={{
            left: state.left + columns.chatWidth,
            top: state.top,
            height: state.height,
            zIndex: 45
          }}
          {...pointer}
        >
          <div aria-hidden className="col-resize-accent pointer-events-none absolute inset-y-0 left-0 w-px" />
        </div>
      </TooltipTrigger>
      <TooltipContent side="left">{label}</TooltipContent>
    </Tooltip>,
    document.body
  )
})
