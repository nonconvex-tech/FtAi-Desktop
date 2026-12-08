import { isUnread } from '@/lib/sidebar-sessions'
import {
  cloneElement,
  Fragment,
  memo,
  type ReactElement,
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent
} from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  IconPlus, IconLoader2,
  IconX,
  IconWorldMap,
  IconMessageCirclePlus, IconMessages,
  IconRobotFace,
  IconAppWindow, IconFileText, IconGitCompare
} from '@tabler/icons-react'
import type { FeatureIcon, TabSurface } from '@ftai/plugin-sdk/features'
import { useShell } from '@/composables/react/useShell'
import { useApplication } from '@/composables/react/useApplication'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { featureTabValue, type PanelTab } from '@/stores/react/panels'
import type { WorkspaceView } from '../layout/workspace-view'
import { FileOpen } from './Files'
import { FileTypeIcon } from './FileTypeIcon'
import { sideChatTitle } from '@/lib/side-chat-title'
import { featureCommandKey } from '@/lib/feature-ids'
import { displayFileName, displayWorkspaceFilePath } from '@/lib/path-display'
import { resolveSessionWorkspace } from '@/lib/workspace'
import { resolveOpenTarget } from '@/lib/open-target'
import { revealInFileManagerKey } from '@/lib/reveal-label'
import { BROWSER_BLANK_URL, compactBrowserAddress } from '@shared/browser/browser-navigation'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '../ui/DropdownMenu'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { ShortcutHint } from '../common/ShortcutHint'
export const TAB_DRAG_TYPE = 'application/x-ftai-side-panel-tab'

/** 拖着标签悬停多久激活所指标签（与 VS Code 的 DRAG_OVER_OPEN_TAB_THRESHOLD 同值）。 */
const DRAG_OVER_ACTIVATE_MS = 1500
/** 标签菜单的动作等菜单退场后再执行。 */
const MENU_ACTION_DELAY_MS = 150
// 超长标题在右缘 12px 内渐隐，不显示省略号；短标题够不到渐变区，不受影响。
const TITLE_CLASS =
  'min-w-0 flex-1 overflow-hidden whitespace-nowrap [mask-image:linear-gradient(to_right,black_calc(100%-12px),transparent)]'

/** Windows/Linux 的菜单键与跨平台惯例 Shift+F10 都打开标签菜单；裸 F10 是菜单栏焦点键，不吞。 */
const isMenuKey = (event: KeyboardEvent) =>
  event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)

/**
 * 菜单锚定标签本身而不是右键坐标；标签被轨道横向裁切时，把对齐点推到实际可见的左缘，
 * 菜单才不会从看不见的位置弹出。
 */
function menuAlignOffset(tab: HTMLElement | null) {
  if (!tab) return 0
  const rect = tab.getBoundingClientRect(),
    track = tab.closest('.tab-strip-track')?.getBoundingClientRect()
  const visibleLeft = track ? Math.min(Math.max(rect.left, track.left), track.right) : rect.left
  return Math.max(0, visibleLeft - rect.left)
}

interface AddAction {
  id: string
  icon: FeatureIcon
  label: string
  shortcut?: string
  run(): unknown
}

const EMPTY_TABS: readonly PanelTab[] = []

export const TabsBar = memo(function TabsBar({
  surface,
  mainTab
}: {
  surface: TabSurface
  mainTab?: WorkspaceView['sidePanel']
}) {
  const app = useApplication(),
    shell = useShell(),
    { panels, features } = shell,
    { t } = useCoreMessages(),
    // 只订阅标签条消费的面板结构字段，避免 panels.setSize 等尺寸帧更新触发重渲染。
    state = useStore(
      panels.store,
      useShallow((s) => {
        const current = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        return {
          scopeKey: s.scopeKey,
          fullView: s.fullView,
          mainViewActive: s.mainViewActive,
          bottomAvailable: s.bottomAvailable,
          dragging: !!s.dragging,
          side: current?.side ?? EMPTY_TABS,
          bottom: current?.bottom ?? EMPTY_TABS,
          sideActive: current?.sideActive ?? null,
          bottomActive: current?.bottomActive ?? null,
        }
      })
    ),
    scope = state,
    bar = useRef<HTMLDivElement>(null),
    track = useRef<HTMLDivElement>(null),
    [fade, setFade] = useState(false),
    [menu, setMenu] = useState(false),
    [lockedWidth, setLockedWidth] = useState<number | null>(null),
    [indicator, setIndicator] = useState<{ id: string; side: 'left' | 'right' } | null>(null),
    dragHover = useRef<{ id: string; since: number } | null>(null),
    positions = useRef(new Map<string, number>()),
    closeMotion = useRef(false),
    animations = useRef(new Set<Animation>())
  const registrations = useStore(features.registry.store, (s) => s.registrations)
  useStore(features.registry.store, (s) => s.revision)
  useStore(app.browserRuntime.store, (s) => s.tabs)
  const projects = useStore(app.workspace.store, (s) => s.projects)
  useStore(app.mcpApps.store, (s) => s.entries)
  const sideChatTabs = useStore(app.sideChats.store, (s) => s.tabs)
  // 只订阅与本标签条展示相关的会话元数据签名，避免 AI 流式输出每个 token 替换 sessions Map 时连带重渲染标签条。
  const mainId = useStore(panels.store, (s) => s.mainSessionId)
  useStore(app.workspace.store, (s) => {
    const currentId = mainId
    const parentOk = currentId ? app.sideChats.parentAvailable(currentId) : false
    const parts: string[] = [currentId ?? '', parentOk ? '1' : '0']
    for (const tab of scope[surface]) {
      if (tab.kind === 'file' && tab.path) {
        parts.push(`f:${tab.id}:${resolveSessionWorkspace(s.sessions.get(tab.ownerId), [...s.projects]).cwd}`)
      }
    }
    return parts.join('\0')
  })
  // 侧聊标签的标题取自它的首条用户消息：订阅消息 store，只在标题变化时重渲染。
  useStore(app.workspace.messages.store, (s) => scope[surface].map(tab => {
    const sid = tab.kind === 'sideChat' ? sideChatTabs.get(tab.id)?.sessionId : undefined
    return sid ? `${tab.id}:${sideChatTitle(s.messages.get(sid) ?? [])}` : ''
  }).join('\0'))
  const homeDir = useStore(shell.sidebar.store, (s) => s.homeDir)
  const keys = useStore(app.foundation.keybindings.store, (s) => s.effective)
  const tabs = scope[surface],
    selected = scope[(surface + 'Active') as 'sideActive' | 'bottomActive'],
    showMain = !!mainTab && state.fullView && surface === 'side',
    mainShown = showMain && state.mainViewActive
  const measure = () => {
    const n = track.current
    if (n) setFade(n.scrollWidth - n.clientWidth - n.scrollLeft > 1)
  }
  useLayoutEffect(() => {
    const n = track.current
    if (!n) return
    // 由 ResizeObserver 在浏览器完成本帧布局后异步回调测宽，避免 useLayoutEffect 中同步读 scrollWidth 触发整页强制重排。
    const observer = new ResizeObserver(measure)
    observer.observe(n)
    return () => observer.disconnect()
  }, [tabs.length, state.fullView])
  useLayoutEffect(() => {
    const frame = requestAnimationFrame(() => {
      track.current
        ?.querySelector<HTMLElement>('[aria-selected="true"]')
        ?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      measure()
    })
    return () => cancelAnimationFrame(frame)
  }, [selected, mainShown])
  useLayoutEffect(() => {
    if (!closeMotion.current) return
    closeMotion.current = false
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return
    const nodes = [...(track.current?.querySelectorAll<HTMLElement>('[role="tab"][id]') ?? [])]
    for (const node of nodes) {
      const before = positions.current.get(node.id),
        now = node.getBoundingClientRect().left
      if (before === undefined || Math.abs(before - now) < 1 || !node.animate) continue
      const animation = node.animate(
        [{ transform: `translateX(${before - now}px)` }, { transform: 'translateX(0)' }],
        { duration: 150, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
      )
      animations.current.add(animation)
      void animation.finished.catch(() => {}).finally(() => animations.current.delete(animation))
    }
    positions.current.clear()
  }, [tabs])
  useLayoutEffect(
    () => () => {
      for (const animation of animations.current) animation.cancel()
      animations.current.clear()
    },
    []
  )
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
  }, [])
  // 拖拽从哪个标签条结束都要清掉本条的插入线与悬停计时。
  useEffect(() => {
    if (!state.dragging) {
      setIndicator(null)
      dragHover.current = null
    }
  }, [state.dragging])
  function closeFromPointer(id: string) {
    // 仅在真正点击关闭前采样一次各标签位置，避免作用域切换等常规 tabs 变化在 useLayoutEffect 中同步触发整页重排。
    const nodes = [...(track.current?.querySelectorAll<HTMLElement>('[role="tab"][id]') ?? [])]
    positions.current = new Map(nodes.map((n) => [n.id, n.getBoundingClientRect().left]))
    const node = document.getElementById('panel-tab-' + id)
    // 连续点关闭时锁住本轮标签宽度，避免剩余标签立即拉宽让关闭按钮逃开鼠标。
    if (node) setLockedWidth(node.getBoundingClientRect().width)
    closeMotion.current = true
    panels.close([id])
  }
  const activate = (id: string) => {
    panels.activate(id)
    document.getElementById('panel-tab-' + id)?.focus({ preventScroll: true })
  }
  /** 本标签条是否接受当前拖拽：同作用域内，同面板恒可排序，跨面板由 canMove 判定。 */
  function dragged() {
    const drag = panels.store.getState().dragging
    return drag && drag.scopeKey === state.scopeKey && panels.canMove(drag.id, surface) ? drag : null
  }
  /**
   * 悬停处的插入指示：命中标签按中线分左右；主视图标签固定在最前，落到它上面归为首个标签左缘；
   * 空白区和「＋」归为末尾标签右缘。
   */
  function dropPosition(event: DragEvent) {
    const target = event.target instanceof Element ? event.target : null
    if (target?.closest('[data-main-tab]') && tabs[0]) return { id: tabs[0].id, side: 'left' as const }
    const tab = target?.closest<HTMLElement>('[data-side-panel-tab-id]'),
      id = tab?.dataset.sidePanelTabId
    if (tab && id) {
      const rect = tab.getBoundingClientRect()
      return { id, side: event.clientX < rect.left + rect.width / 2 ? ('left' as const) : ('right' as const) }
    }
    const last = tabs[tabs.length - 1]
    return last ? { id: last.id, side: 'right' as const } : null
  }
  /** 拖着标签悬停同一个标签超过阈值就激活它：拖拽中也能翻看别的标签内容。 */
  function hoverActivate(event: DragEvent) {
    const id =
      event.target instanceof Element
        ? event.target.closest<HTMLElement>('[data-side-panel-tab-id]')?.dataset.sidePanelTabId
        : undefined
    if (!id) {
      dragHover.current = null
      return
    }
    if (dragHover.current?.id !== id) {
      dragHover.current = { id, since: Date.now() }
      return
    }
    if (Date.now() - dragHover.current.since >= DRAG_OVER_ACTIVATE_MS && (id !== selected || mainShown))
      panels.activate(id)
  }
  function drop(event: DragEvent) {
    const at = indicator
    setIndicator(null)
    dragHover.current = null
    const drag = dragged()
    if (!drag) return
    event.preventDefault()
    event.stopPropagation()
    // 插入线换算成「插到哪个标签之前」：左缘就是该标签，右缘是它的下一个，末尾不传。
    const index = at ? tabs.findIndex((tab) => tab.id === at.id) : -1
    panels.move(drag.id, surface, index < 0 ? undefined : at!.side === 'left' ? tabs[index].id : tabs[index + 1]?.id)
    panels.endDrag()
  }
  function key(event: KeyboardEvent, index: number) {
    if (event.nativeEvent.isComposing) return
    const all = showMain ? ['main', ...tabs.map((t) => t.id)] : tabs.map((t) => t.id),
      n = all.length,
      offset = all[0] === 'main' ? 1 : 0,
      at = index + offset
    const next =
      event.key === 'ArrowRight'
        ? (at + 1) % n
        : event.key === 'ArrowLeft'
          ? (at + n - 1) % n
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? n - 1
              : -1
    if (next >= 0) {
      event.preventDefault()
      if (all[next] === 'main') {
        panels.showMainView()
        bar.current?.querySelector<HTMLElement>('[data-main-tab]')?.focus()
      } else activate(all[next])
    }
  }
  function title(tab: PanelTab) {
    if ('registration' in tab) return tab.registration.feature.sidePanelTab!.title(featureTabValue(tab))
    if (tab.kind === 'review') return t('sidePanel.tabs.review')
    if (tab.kind === 'browser') {
      const source = app.browserRuntime.store.getState().tabs.get(tab.id)
      // 空白页判断在前：它没发起过导航，不该说成站点打不开；失败页没有文档标题，不能落到通用「浏览器」。
      if (source?.url === BROWSER_BLANK_URL) return t('sidePanel.browser.newTab')
      if (source?.failure) return t('sidePanel.browser.error.title.siteUnreachable')
      // 文档标题出来前退回主机名，通用「浏览器」既认不出是哪个标签，也看不出正在打开什么。
      return source?.title || compactBrowserAddress(source?.url ?? '') || t('sidePanel.tabs.browser')
    }
    if (tab.kind === 'mcpApp')
      return (
        app.mcpApps.store.getState().entries.get(tab.key)?.item.tool ?? t('sidePanel.tabs.mcpApp')
      )
    if (tab.kind === 'subAgent') return tab.label || t('sidePanel.tabs.subAgent')
    if (tab.kind === 'sideChat') return sideChatTabTitle(tab.id) || t('sidePanel.tabs.sideChat')
    // 空文件标签（尚未选择文件）
    return tab.path ? displayFileName(tab.path) : t('sidePanel.file.emptyTitle')
  }
  /** 悬停提示只给标签名之外的信息：文件给工作区内完整路径；浏览器的地址栏常驻显示地址，不重复弹。 */
  function tooltip(tab: PanelTab): string | undefined {
    if ('registration' in tab) return tab.registration.feature.sidePanelTab?.tooltip?.(featureTabValue(tab))
    if (tab.kind === 'subAgent') return tab.label
    if (tab.kind === 'sideChat') return sideChatTabTitle(tab.id) || undefined
    if (tab.kind === 'mcpApp') return app.mcpApps.store.getState().entries.get(tab.key)?.item.resourceUri
    if (tab.kind !== 'file' || !tab.path) return undefined
    const cwd = resolveSessionWorkspace(app.workspace.getSession(tab.ownerId), [...projects]).cwd
    return displayWorkspaceFilePath(tab.path, { cwd, homeDir })
  }
  function sideChatTabTitle(id: string) {
    const source = app.sideChats.store.getState().tabs.get(id)
    return sideChatTitle(source?.sessionId ? app.workspace.messages.get(source.sessionId) : [])
  }
  const add = () => panels.openBrowser(surface, selected ?? undefined)
  // 「＋」菜单依次为：浏览器、功能标签、侧边对话、审阅、文件、新建任务。
  const chat = !!state.scopeKey?.startsWith('chat:') && !panels.browserOnly(),
    sourceId = chat ? panels.mainSessionId() : null,
    opened = [...scope.side, ...scope.bottom]
  const actions: AddAction[] = [
    { id: 'browser', icon: IconWorldMap, label: t('sidePanel.actions.browser'), shortcut: 'mod+t', run: add },
    ...registrations
      .filter((r) => {
        const spec = r.feature.sidePanelTab
        return (
          !panels.browserOnly() && !!spec && spec.surfaces.includes(surface) && spec.create.available() &&
          // 单例已开着时不在菜单里重复列出
          !(spec.singleton && opened.some((tab) => tab.kind === 'feature:' + r.feature.id))
        )
      })
      .map((r) => {
        const spec = r.feature.sidePanelTab!
        return {
          id: 'feature:' + r.feature.id,
          icon: spec.icon,
          label: spec.create.label(),
          shortcut: spec.shortcutCommand ? keys.get(featureCommandKey(r.feature.id, spec.shortcutCommand)) : undefined,
          run: () => panels.openFeature(r.feature.id, surface)
        }
      }),
    ...(surface === 'side' && sourceId && app.sideChats.parentAvailable(sourceId)
      ? [{ id: 'sideChat', icon: IconMessages, label: t('sidePanel.actions.sideChat'), shortcut: keys.get('openSideChat'), run: () => app.sideChats.open(sourceId) }]
      : []),
    // 审阅与文件依赖会话绑定的工作区；审阅是单例，开着时不再列出。
    ...(surface === 'side' && chat && app.workbench && state.bottomAvailable
      ? [
          ...(scope.side.some((tab) => tab.kind === 'review')
            ? []
            : [{ id: 'review', icon: IconGitCompare, label: t('sidePanel.actions.review'), shortcut: keys.get('openReview'), run: () => panels.openReview() }]),
          { id: 'file', icon: IconFileText, label: t('sidePanel.actions.file'), shortcut: keys.get('openFileTab'), run: () => panels.openFile() }
        ]
      : [])
  ]
  return (
    <div
      ref={bar}
      className="flex min-w-0 flex-1 items-center gap-(--tab-strip-gap)"
      onPointerDown={() => panels.focusSurface(surface)}
      onMouseLeave={() => setLockedWidth(null)}
      onDragOver={(e) => {
        if (!dragged()) return
        // preventDefault 即声明本处可放下；不声明则浏览器显示禁止光标
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        const next = dropPosition(e)
        setIndicator((now) => (now?.id === next?.id && now?.side === next?.side ? now : next))
        hoverActivate(e)
      }}
      onDragLeave={(e) => {
        // 标签和「＋」属于同一落点区域，移到「＋」上时不清掉末尾插入线。
        if (e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget)) return
        setIndicator(null)
        dragHover.current = null
      }}
      onDrop={drop}
    >
      {showMain && (
        <MainTab
          title={mainTab!.mainTab.title}
          icon={mainTab!.mainTab.icon}
          selected={mainShown}
          onNavigate={(e) => key(e, -1)}
        />
      )}
      {
        // 轨道按内容标签数收缩最大宽度，「＋」独立占位紧跟在后，不覆盖标签。
        <div
          ref={track}
          className={'tab-strip-track window-no-drag-clip scrollbar-none ' + (fade ? 'is-right-faded' : '')}
          style={{
            maxWidth: `calc(${tabs.length} * ${lockedWidth === null ? 'var(--tab-strip-max-width)' : lockedWidth + 'px'} + ${Math.max(0, tabs.length - 1)} * var(--tab-strip-gap))`
          }}
          role="tablist"
          aria-label={t('sidePanel.tabs.label')}
          onScroll={measure}
        >
          {tabs.map((tab, index) => {
            const label = title(tab),
              tip = tooltip(tab),
              active = selected === tab.id && !mainShown,
              dimmed = 'registration' in tab && !!tab.registration.feature.sidePanelTab?.dimmed?.(featureTabValue(tab)),
              titleClass = TITLE_CLASS + (tab.kind === 'file' && tab.preview ? ' italic' : '') + (dimmed ? ' opacity-50' : '')
            return (
              <TabMenu key={tab.id} tab={tab} surface={surface} index={index}>
                {(openMenu) => (
                  <div
                    id={'panel-tab-' + tab.id}
                    role="tab"
                    aria-haspopup="menu"
                    aria-selected={active}
                    aria-controls={'panel-body-' + tab.id}
                    aria-label={t('sidePanel.tabs.ariaLabel', { title: label })}
                    data-side-panel-tab-id={tab.id}
                    tabIndex={active ? 0 : -1}
                    draggable
                    style={
                      lockedWidth === null
                        ? undefined
                        : {
                            flex: `0 0 ${lockedWidth}px`,
                            width: lockedWidth,
                            minWidth: lockedWidth,
                            maxWidth: lockedWidth
                          }
                    }
                    className={
                      'tab-strip-tab soft-ring focus-visible:soft-ring-active group text-xs' +
                      (indicator?.id === tab.id ? ' drop-target-' + indicator.side : '')
                    }
                    onClick={() => panels.activate(tab.id)}
                    onDoubleClick={() => {
                      // 双击把预览标签转为固定，只在标签窗格里生效
                      if (surface === 'side') panels.pinFile(tab.id)
                    }}
                    onAuxClick={(e) => {
                      if (e.button === 1) {
                        e.preventDefault()
                        panels.close([tab.id])
                      }
                    }}
                    onContextMenu={(e) => {
                      e.preventDefault()
                      openMenu()
                    }}
                    onKeyDown={(e) => {
                      if (isMenuKey(e)) {
                        e.preventDefault()
                        openMenu()
                      } else if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        panels.activate(tab.id)
                      } else key(e, index)
                    }}
                    onDragStart={(e) => {
                      panels.beginDrag(tab.id)
                      e.dataTransfer.setData(TAB_DRAG_TYPE, tab.id)
                      e.dataTransfer.effectAllowed = 'move'
                      // 拖哪个激活哪个（与 VS Code 一致）
                      panels.activate(tab.id)
                    }}
                    onDragEnd={panels.endDrag}
                  >
                    <TabIcon tab={tab} dimmed={dimmed} />
                    {tip ? (
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <span className={titleClass}>{label}</span>
                        </TooltipTrigger>
                        <TooltipContent side="bottom" className="max-w-80 break-all">{tip}</TooltipContent>
                      </Tooltip>
                    ) : (
                      <span className={titleClass}>{label}</span>
                    )}
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            tabIndex={-1}
                            className={
                              'tab-strip-close soft-ring focus-visible:soft-ring-active ' +
                              (active ? 'opacity-100' : 'opacity-0 group-hover:opacity-100 focus-visible:opacity-100')
                            }
                            aria-label={t('sidePanel.tabs.close')}
                            onPointerDown={(e) => e.stopPropagation()}
                            onClick={(e) => {
                              e.stopPropagation()
                              closeFromPointer(tab.id)
                            }}
                            onDoubleClick={(e) => e.stopPropagation()}
                          >
                            <IconX className="size-3" />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent side="bottom">{t('sidePanel.tabs.close')}</TooltipContent>
                      </Tooltip>
                  </div>
                )}
              </TabMenu>
            )
          })}
        </div>
      }
      {/* 左键新建标签页；右键或菜单键打开功能菜单。Trigger 禁用自带的左键展开，只作菜单锚点。 */}
      {tabs.length > 0 && (
        <DropdownMenu open={menu} onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild disabled>
            <div
              data-side-panel-tab-add
              className="group/add shrink-0"
              onContextMenu={(e) => {
                e.preventDefault()
                if (actions.length) setMenu(true)
              }}
            >
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    className="window-no-drag shrink-0 rounded-lg bg-transparent text-muted-foreground shadow-none hover:bg-sidebar-row-fill hover:text-foreground active:bg-sidebar-row-fill-strong group-data-[state=open]/add:bg-sidebar-row-fill group-data-[state=open]/add:text-foreground"
                    aria-label={t('sidePanel.tabs.addTab')}
                    aria-haspopup="menu"
                    onClick={() => add()}
                    onKeyDown={(e) => {
                      if (isMenuKey(e)) {
                        e.preventDefault()
                        if (actions.length) setMenu(true)
                      }
                    }}
                  >
                    <IconPlus />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom" className="flex items-center gap-2">
                  {t('sidePanel.tabs.addTab')}
                  <ShortcutHint keys="mod+t" />
                </TooltipContent>
              </Tooltip>
            </div>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="start"
            side="bottom"
            sideOffset={4}
            className="w-48 p-1"
            aria-label={t('sidePanel.newTab.tools')}
            onCloseAutoFocus={(e) => e.preventDefault()}
          >
            {actions.map(({ id, icon: Icon, label, shortcut, run }) => (
              <DropdownMenuItem key={id} className="cursor-pointer [&>svg]:text-muted-foreground" onSelect={() => void run()}>
                <Icon />
                <span className="flex-1">{label}</span>
                <ShortcutHint keys={shortcut} />
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  )
})

/**
 * 完整视图里标签条最前面的主视图标签：固定在滚动轨道之外，不可关闭、不可拖动；
 * 右键或菜单键可把主视图摆到分屏的左 / 右侧。
 */
function MainTab({
  title,
  icon: Icon,
  selected,
  onNavigate
}: {
  title: string
  icon: FeatureIcon
  selected: boolean
  onNavigate(event: KeyboardEvent): void
}) {
  const { panels } = useShell(),
    { t } = useCoreMessages(),
    node = useRef<HTMLDivElement>(null),
    [open, setOpen] = useState(false),
    [offset, setOffset] = useState(0)
  const openMenu = () => {
    setOffset(menuAlignOffset(node.current))
    setOpen(true)
  }
  /** 主视图落在哪一侧，标签窗格就在另一侧，并退回分屏。 */
  function moveTo(side: 'left' | 'right') {
    if (panels.store.getState().contentSide === side) panels.swap()
    if (panels.store.getState().fullView) panels.toggleFullView()
  }
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <div
        ref={node}
        data-main-tab
        id="workspace-main-tab"
        aria-controls="panel-main-view"
        role="tab"
        aria-haspopup="menu"
        aria-label={t('sidePanel.tabs.ariaLabel', { title })}
        aria-selected={selected}
        tabIndex={selected ? 0 : -1}
        className="tab-strip-tab window-no-drag soft-ring focus-visible:soft-ring-active flex-[0_1_var(--tab-strip-max-width)] text-xs"
        onClick={panels.showMainView}
        onContextMenu={(e) => {
          e.preventDefault()
          openMenu()
        }}
        onKeyDown={(e) => {
          if (isMenuKey(e)) {
            e.preventDefault()
            openMenu()
          } else if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            panels.showMainView()
          } else onNavigate(e)
        }}
      >
        <DropdownMenuTrigger asChild>
          <span className="pointer-events-none absolute inset-0" aria-hidden="true" tabIndex={-1} />
        </DropdownMenuTrigger>
        <Icon className="size-3.5 shrink-0" />
        <span className={TITLE_CLASS}>{title}</span>
      </div>
      <DropdownMenuContent
        side="bottom"
        align="start"
        alignOffset={offset}
        className="min-w-44"
        aria-label={t('sidePanel.tabMenu.ariaLabel')}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          node.current?.focus({ preventScroll: true })
        }}
      >
        <DropdownMenuItem onSelect={() => moveTo('left')}>
          {t('sidePanel.tabMenu.common.moveToLeftPane')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => moveTo('right')}>
          {t('sidePanel.tabMenu.common.moveToRightPane')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

function TabMenu({
  tab,
  surface,
  index,
  children
}: {
  tab: PanelTab
  surface: TabSurface
  index: number
  children: (open: () => void) => ReactElement<{ children: ReactNode }>
}) {
  const app = useApplication(),
    { panels } = useShell(),
    { t } = useCoreMessages(),
    [open, setOpen] = useState(false),
    [offset, setOffset] = useState(0),
    pending = useRef<number | undefined>(undefined),
    state = useStore(
      panels.store,
      useShallow((s) => {
        const current = s.scopeKey ? s.scopes.get(s.scopeKey) : undefined
        return {
          fullView: s.fullView,
          contentSide: s.contentSide,
          bottomAvailable: s.bottomAvailable,
          tabs: current?.[surface] ?? EMPTY_TABS,
        }
      })
    ),
    tabs = state.tabs
  useEffect(() => () => window.clearTimeout(pending.current), [])
  /**
   * 先让菜单完成退场，再执行可能切换应用、卸载标签或弹出系统界面的动作，
   * 避免菜单与动作结果在同一帧争抢焦点和视觉层级。
   */
  const later = (action: () => unknown) => () => {
    window.clearTimeout(pending.current)
    pending.current = window.setTimeout(() => {
      pending.current = undefined
      void action()
    }, MENU_ACTION_DELAY_MS)
  }
  // 移动项：底部标签只能移回标签窗格（选边）；标签窗格里分屏只给另一侧，
  // 完整视图两侧都给，再按类型与底部面板可用性加「移到底部面板」。空白文件标签没有移动项。
  const moveTargets: ('left' | 'right' | 'bottom')[] =
    tab.kind === 'file' && !tab.path
      ? []
      : surface === 'bottom'
        ? panels.canMove(tab.id, 'side') ? ['left', 'right'] : []
        : [
            ...(state.fullView ? (['left', 'right'] as const) : [state.contentSide === 'left' ? ('right' as const) : ('left' as const)]),
            ...(panels.canMove(tab.id, 'bottom') ? (['bottom'] as const) : [])
          ]
  const child = children(() => {
    setOffset(menuAlignOffset(document.getElementById('panel-tab-' + tab.id)))
    setOpen(true)
  })
  const close = (ids: string[]) => later(() => panels.close(ids))
  // 分组之间才画分隔线；关闭组恒为最后一组。
  const groups: ReactNode[] = []
  if (tab.kind === 'file' && tab.path && app.workbench) {
    const path = tab.path
    groups.push(<FileTargetItems path={path} later={later} />)
    groups.push(
      <>
        <DropdownMenuItem
          onSelect={later(() =>
            app.content.copy(path).then(
              () => app.foundation.notices.showNotice('success', t('sidePanel.tabMenu.file.pathCopied')),
              () => app.foundation.notices.showNotice('error', t('sidePanel.tabMenu.file.copyPathFailed'))
            )
          )}
        >
          {t('sidePanel.tabMenu.file.copyPath')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={later(() =>
            app.content
              .revealFile(path)
              .catch(() => app.foundation.notices.showNotice('error', t('sidePanel.tabMenu.file.revealFailed')))
          )}
        >
          {t(revealInFileManagerKey())}
        </DropdownMenuItem>
      </>
    )
  }
  if (tab.kind === 'browser') {
    groups.push(
      <DropdownMenuItem onSelect={later(() => panels.openBrowser(surface, tab.id))}>
        {t('sidePanel.tabMenu.browser.openRight')}
      </DropdownMenuItem>
    )
    groups.push(
      <>
        <DropdownMenuItem onSelect={later(() => app.browserRuntime.reload(tab.id))}>
          {t('sidePanel.tabMenu.browser.reload')}
        </DropdownMenuItem>
        <DropdownMenuItem
          onSelect={later(() =>
            panels.openBrowser(surface, tab.id, app.browserRuntime.store.getState().tabs.get(tab.id)?.url)
          )}
        >
          {t('sidePanel.tabMenu.browser.duplicate')}
        </DropdownMenuItem>
      </>
    )
  }
  if (moveTargets.length)
    groups.push(
      <>
        {moveTargets.map((target) => (
          <DropdownMenuItem
            key={target}
            // 在标签窗格内换边只改分屏位置，传下一个标签作插入点，标签保持原位不挪到末尾。
            onSelect={later(() => panels.move(tab.id, target, surface === 'side' && target !== 'bottom' ? tabs[index + 1]?.id : undefined))}
          >
            {t(
              'sidePanel.tabMenu.common.' +
                (target === 'left' ? 'moveToLeftPane' : target === 'right' ? 'moveToRightPane' : 'moveToBottom')
            )}
          </DropdownMenuItem>
        ))}
      </>
    )
  groups.push(
    <>
      <DropdownMenuItem onSelect={close([tab.id])}>
        <span className="flex-1">{t('sidePanel.tabMenu.common.close')}</span>
        <ShortcutHint keys="mod+w" />
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={tabs.length < 2}
        onSelect={close(tabs.filter((t) => t.id !== tab.id).map((t) => t.id))}
      >
        <span className="flex-1">{t('sidePanel.tabMenu.common.closeOthers')}</span>
        <ShortcutHint keys="mod+alt+w" />
      </DropdownMenuItem>
      <DropdownMenuItem
        disabled={tabs[tabs.length - 1]?.id === tab.id}
        onSelect={close(tabs.slice(index + 1).map((t) => t.id))}
      >
        <span className="flex-1">{t('sidePanel.tabMenu.common.closeRight')}</span>
      </DropdownMenuItem>
    </>
  )
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      {cloneElement(child, {
        children: (
          <>
            <DropdownMenuTrigger asChild>
              <span
                className="pointer-events-none absolute inset-0"
                aria-hidden="true"
                tabIndex={-1}
              />
            </DropdownMenuTrigger>
            {child.props.children}
          </>
        )
      })}
      <DropdownMenuContent
        side="bottom"
        align="start"
        alignOffset={offset}
        className="min-w-44"
        aria-label={t('sidePanel.tabMenu.ariaLabel')}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          document.getElementById('panel-tab-' + tab.id)?.focus({ preventScroll: true })
        }}
      >
        {groups.map((group, i) => (
          <Fragment key={i}>
            {i > 0 && <DropdownMenuSeparator />}
            {group}
          </Fragment>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * 文件标签菜单的打开项：「在 {应用} 中打开」用与标题栏同一份打开目标偏好；菜单打开才向系统查询可用应用，
 * 查询中或没有可用应用时禁用。「打开方式」子菜单复用文件面板的 FileOpen。
 */
function FileTargetItems({ path, later }: { path: string; later(action: () => unknown): () => void }) {
  const app = useApplication(),
    workbench = app.workbench!,
    { t } = useCoreMessages(),
    selection = useStore(workbench.store, (s) => s.fileOpenTarget),
    [targets, setTargets] = useState<Awaited<ReturnType<typeof workbench.services.launcher.targets>> | null>(null)
  useEffect(() => {
    let active = true
    setTargets(null)
    // 查询失败按没有可用应用处理，重试入口在「打开方式」子菜单里。
    void workbench.services.launcher.targets(path).then(
      (list) => {
        if (active) setTargets(list)
      },
      () => {
        if (active) setTargets([])
      }
    )
    return () => {
      active = false
    }
  }, [workbench, path])
  const target = targets ? resolveOpenTarget(targets, selection) : null
  return (
    <>
      <DropdownMenuItem
        disabled={!target}
        onSelect={() => {
          if (!target) return
          // 先同步默认目标，菜单关闭后主操作文案也不会回跳
          workbench.selectOpenTarget('file', target.id)
          later(() =>
            workbench.services.launcher.file(path, target.id).then(
              () => app.foundation.notices.showNotice('success', t('workspaceOpen.opened', { target: target.label })),
              () => app.foundation.notices.showNotice('error', t('workspaceOpen.errors.openFailed'))
            )
          )()
        }}
      >
        <span className="flex-1">
          {target ? t('workspaceOpen.openWith', { target: target.label }) : t('sidePanel.tabMenu.file.openInDefault')}
        </span>
      </DropdownMenuItem>
      <FileOpen path={path} inMenu />
    </>
  )
}

function TabIcon({ tab, dimmed }: { tab: PanelTab; dimmed: boolean }) {
  // 功能声明降灰的标签（如 shell 已退出的终端）图标与标题一起降灰
  if ('registration' in tab) {
    const Icon = tab.registration.feature.sidePanelTab!.icon
    return <Icon className={'size-3.5 shrink-0' + (dimmed ? ' opacity-50' : '')} />
  }
  if (tab.kind === 'review') return <IconGitCompare className="size-3.5 shrink-0" />
  if (tab.kind === 'subAgent') return <IconRobotFace className="size-3.5 shrink-0" />
  if (tab.kind === 'browser') return <BrowserTabIcon id={tab.id} />
  if (tab.kind === 'mcpApp') return <IconAppWindow className="size-3.5 shrink-0" />
  if (tab.kind === 'sideChat') return <SideChatTabIcon id={tab.id} />
  return tab.path ? <FileTypeIcon name={displayFileName(tab.path)} /> : <IconFileText className="size-3.5 shrink-0" />
}

/** 侧聊标签的状态位：待处理交互红点、未读回复主色点，否则是侧聊图标。 */
function SideChatTabIcon({ id }: { id: string }) {
  const app = useApplication(),
    { t } = useCoreMessages(),
    sessionId = useStore(app.sideChats.store, (s) => s.tabs.get(id)?.sessionId),
    action = useStore(app.interactions.store, (s) => !!sessionId && s.requests.some((item) => item.sessionId === sessionId)),
    unread = useStore(app.workspace.store, (s) => !!sessionId && isUnread(s.sessions.get(sessionId)?.readState))
  return (
    <span className="flex size-3.5 shrink-0 items-center justify-center">
      {action ? (
        <span className="size-2 rounded-full bg-destructive" aria-hidden="true" />
      ) : unread ? (
        <span className="size-2 rounded-full bg-primary" aria-hidden="true" />
      ) : (
        <IconMessageCirclePlus className="size-3.5" />
      )}
      {(action || unread) && (
        <span className="sr-only">{t(action ? 'sidebar.actionRequired' : 'sidebar.unreadReply')}</span>
      )}
    </span>
  )
}

function BrowserTabIcon({ id }: { id: string }) {
  const { browserRuntime } = useApplication(), tab = useStore(browserRuntime.store, s => s.tabs.get(id)), [failed, setFailed] = useState<string | null>(null)
  // Agent 正在控制的标签显示与光标同款的圆点（带外圈），不显示 favicon
  if (tab?.turnId)
    return (
      <span data-browser-tab-agent-icon className="flex size-3.5 shrink-0 items-center justify-center">
        <span className="relative flex size-3.5 items-center justify-center">
          <span
            className="absolute size-3.5 rounded-full"
            style={{ background: 'color-mix(in oklab, var(--primary) 16%, transparent)' }}
            aria-hidden="true"
          />
          <span
            className="relative size-2 rounded-full bg-primary"
            style={{ boxShadow: '0 0 0 1.5px var(--primary-foreground)' }}
            aria-hidden="true"
          />
        </span>
      </span>
    )
  // 加载中先顶掉 favicon：切走的后台标签也能看出还没加载完；空白页不发起导航，不算加载
  if (tab?.loading && tab.url !== BROWSER_BLANK_URL) return <IconLoader2 data-browser-tab-loading className="size-3.5 shrink-0 animate-spin" />
  return tab?.faviconUrl && tab.faviconUrl !== failed ? <img data-browser-tab-favicon src={tab.faviconUrl} alt="" aria-hidden="true" className="size-3.5 shrink-0 object-contain" onError={() => setFailed(tab.faviconUrl!)} /> : <IconWorldMap data-browser-tab-favicon-fallback className="size-3.5 shrink-0" />
}
