import { memo, useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import { useApplication } from '@/composables/react/useApplication'
import { usePanelSplit } from '@/composables/react/usePanelSplit'
import { useShell } from '@/composables/react/useShell'
import { isMac } from '@/lib/platform-info'
import type { PanelSplit } from '@/stores/react/panel-split'
import { panelView, type PanelScopeState, type PanelTab } from '@/stores/react/panel-state'
import type { ReactWorkbench } from '@/stores/react/workbench'
import { matchTabShortcutEvent } from '@shared/tab-shortcuts'
import { FileCloseDialog } from './FileCloseDialog'
import { mountedScopes } from './mounted-scopes'
import { ResizeHandle } from './ResizeHandle'
import { SideChatCloseDialog } from './SideChatCloseDialog'
import { TabContent } from './TabContent'

/** 含活跃浏览器、终端/插件功能标签、侧聊、MCP App、正在写的行内评论或进行中审阅操作的作用域始终保留，卸载后恢复不出来。 */
function isPinned(scope: PanelScopeState, workbench: ReactWorkbench | undefined): boolean {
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
export function PanelWorkspace({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  const shell = useShell(),
    app = useApplication(),
    { panels } = shell,
    state = useStore(
      panels.store,
      useShallow((s) => {
        const view = panelView(s)
        return {
          ...view,
          scopes: s.scopes,
          scopeKey: s.scopeKey,
          resizing: s.resizing,
          dragging: !!s.dragging
        }
      })
    ),
    leaving = useStore(panels.split.store, (s) => s.leaving),
    root = useRef<HTMLDivElement>(null),
    main = useRef<HTMLDivElement>(null),
    divider = useRef<HTMLDivElement>(null),
    recent = useRef<string[]>([])
  const { full } = state
  // 完整视图里显示标签内容时主列只设 visibility，
  // 保留原宽度排版与滚动位置，切回时不重排；设置打开时整个工作区已由 AppShell 移出可视区。
  const mainCovered = !state.main,
    contentVisible = !hidden && state.tabs
  usePanelSplit((split) => {
    main.current!.style.width = split && !full ? `${split.at}px` : '100%'
    placeSide(divider.current, split)
  })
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
  // 拖宽时的尺寸变化交给 BrowserContent 的 ResizeObserver 合帧，不按指针事件强制同步布局；开合动画由 panels.split 逐帧跟随。
  useLayoutEffect(() => {
    app.browserRuntime.syncGeometry()
  }, [app, state.scopes, state.scopeKey, contentVisible, full, hidden, leaving])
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
      const action = matchTabShortcutEvent(event, isMac)
      if (action && panels.shortcut(action)) event.preventDefault()
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [panels, hidden])
  const focus = (target: EventTarget) => {
    const id = (target as HTMLElement).closest?.<HTMLElement>('[data-chat-session]')?.dataset
      .chatSession
    if (id) app.chatNavigation.focus(id)
  }
  if (state.scopeKey) recent.current = [state.scopeKey, ...recent.current.filter((key) => key !== state.scopeKey && state.scopes.has(key))]
  const mounted = mountedScopes(state.scopes, {
    shown: [state.scopeKey, leaving?.key],
    recent: recent.current,
    pinned: (scope) => isPinned(scope, app.workbench)
  })
  // 外壳一律用 overflow-clip：hidden 只是藏起滚动条，聚焦和 scrollIntoView 仍会滚动它。右栏滑入时有一截在右缘外，
  // 别的会话保活的隐藏标签又一直占着横向溢出，滚过去就回不来，正文与顶栏从此错位。
  return (
    <div
      ref={root}
      className="react-panel-workspace relative flex min-h-0 min-w-0 flex-1 overflow-clip"
      data-layout={full ? 'full' : 'right'}
      onFocusCapture={(e) => focus(e.target)}
      onPointerDownCapture={(e) => focus(e.target)}
    >
      <div
        ref={main}
        id="panel-main-view"
        role={full ? 'tabpanel' : undefined}
        aria-labelledby={full ? 'workspace-main-tab' : undefined}
        className={'react-panel-main absolute inset-y-0 left-0 flex min-h-0 min-w-0 flex-col overflow-clip' + (mainCovered ? ' invisible' : '')}
        {...(mainCovered ? { inert: '' } : {})}
      >
        {children}
      </div>
      {(contentVisible || leaving) && (
        <div ref={divider} className="react-panel-side-target absolute inset-y-0" data-divided={!full} />
      )}
      {/* 切换会话、排序、进出完整视图都保持同一父节点与 key。 */}
      {[...state.scopes].flatMap(([key, p]) => {
        if (!mounted.has(key)) return []
        return p.side.map((tab) => {
          const visible = key === state.scopeKey && contentVisible && p.sideActive === tab.id
          // 收起中的内容不交互、对辅助技术隐藏，网页仍按它的实时几何定位。
          const exiting = !visible && leaving?.key === key && leaving.id === tab.id
          return (
            <PanelBody
              key={('registration' in tab ? tab.registration.serial + ':' : '') + tab.id}
              tab={tab}
              visible={visible}
              exiting={exiting}
            />
          )
        })
      })}
      {/* 最窄等于最宽也能拖到收起或完整视图；拖动中把手保持挂载，才能继续拖回来。 */}
      {((contentVisible && !full) || state.resizing) && <ResizeHandle />}
      <SideChatCloseDialog />
      <FileCloseDialog />
    </div>
  )
}

/**
 * 右栏一侧的节点占住分界线右边，开合时跟着淡入淡出。没有分界线时不动它：换会话时通知早于隐藏，
 * 这时清掉位置，内容的高度会塌掉、滚动归零。
 */
function placeSide(node: HTMLElement | null, split: PanelSplit | null) {
  if (!node || !split) return
  node.style.left = `${split.at}px`
  node.style.width = `${split.width}px`
  node.style.opacity = `${split.shown}`
}

const PanelBody = memo(function PanelBody({ tab, visible, exiting }: { tab: PanelTab; visible: boolean; exiting: boolean }) {
  const node = useRef<HTMLDivElement>(null)
  usePanelSplit((split) => placeSide(node.current, split), visible || exiting)
  return (
    <div
      ref={node}
      id={'panel-body-' + tab.id}
      role="tabpanel"
      aria-labelledby={'panel-tab-' + tab.id}
      data-panel-surface="side"
      data-panel-tab-id={tab.id}
      className={
        'react-panel-body absolute inset-y-0 flex min-h-0 min-w-0 flex-col overflow-clip bg-background text-sm' +
        (exiting ? ' pointer-events-none' : '')
      }
      {...(exiting ? { 'aria-hidden': true } : !visible ? { hidden: true, inert: '', 'aria-hidden': true } : {})}
    >
      <TabContent tab={tab} visible={visible} />
    </div>
  )
})
