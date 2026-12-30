import { memo, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import { useShallow } from 'zustand/react/shallow'
import {
  IconArchive,
  IconBell,
  IconCheck,
  IconDevices2,
  IconEdit,
  IconPinned,
  IconSearch,
  IconTrash,
  IconX
} from '@tabler/icons-react'
import { SHOW_BETA_TAG } from '@shared/app-name'
import { featurePageOf, homeOf, isHomeShown, isShowing, WORK_MODE } from '@/lib/shell-place'
import ftaiLogo from '@/assets/ftai-logo.svg'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { ModeRegistration } from '@/stores/react/feature-host'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useRemoteDevicesState, useSidebarList } from '@/composables/react/useSessionStates'
import { Button } from '../ui/Button'
import { IconButton } from '../ui/IconButton'
import { ScrollArea } from '../ui/ScrollArea'
import { Skeleton } from '../ui/Skeleton'
import { SIDEBAR_ROW_PADDING_X } from './indent'
import { SidebarHeader } from './SidebarHeader'
import { SidebarList, finishCollapses } from './SidebarList'
import { Tip } from './SidebarParts'
import { SidebarRow } from './SidebarRow'
import { SlotErrorBoundary } from '../SlotErrorBoundary'

const NO_MODES: readonly ModeRegistration[] = Object.freeze([])

function escapeAttrValue(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')
}

/** 会话侧栏的外壳：头部、一级入口、滚动区与底部。中间的会话列表照 lib/sidebar-list.ts 给出的结构画（{@link SidebarList}）。 */
export const Sidebar = memo(function Sidebar({
  application: app,
  shell,
  primaryNav,
  contextPane,
  contextLayout = 'above',
  modes = NO_MODES,
  footer
}: {
  application: ReactApplication
  shell: ReactShell
  /** 紧跟在「新对话」下方的应用一级入口（插件、已安排、自选、更多等），与「新对话」同构竖排。 */
  primaryNav?: ReactNode
  /** 当前视图自带的专属列表（如已安排），摆法见 contextLayout。 */
  contextPane?: ReactNode
  /** `above`：置顶自适应展示（超出 45% 上限内部滚动），下方顺延保留「项目 / 对话」；`replace`：占满导航下方，会话列表保活隐藏。 */
  contextLayout?: 'above' | 'replace' | undefined
  /** 进过的、功能声明的模式；它们的列表占会话列表的位置，离开后仍挂着、只隐藏。 */
  modes?: readonly ModeRegistration[]
  /** 固定在侧栏底部的常驻栏（账号 + 远程设备/更新 + 设置）。 */
  footer?: ReactNode
}) {
  const { t, n } = useCoreMessages(),
    sidebar = shell.sidebar
  // 会话目录首次到齐前显示骨架，不先闪出空分组文案。
  const ready = useStore(app.workspace.store, (state) => state.ready)
  const currentId = useStore(app.workspace.store, (state) => state.currentSessionId)
  const pendingNewChat = useStore(app.workspace.store, (state) =>
    state.currentSessionId ? !!state.sessions.get(state.currentSessionId)?.pending : false
  )
  const modeId = useStore(shell.store, (place) => place.mode)
  const mode = modes.find(({ feature }) => feature.mode.id === modeId)?.feature.mode
  const homeShown = useStore(shell.store, (place) => isShowing(place, homeOf(modeId)))
  const newChatActive = homeShown && (mode ? !!mode.isNewChat?.() : pendingNewChat)
  const away = useStore(shell.store, (place) => !!place.settings || place.mode !== WORK_MODE || featurePageOf(place) !== null)
  const list = useSidebarList(app, shell)
  const listViewport = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const devices = useRemoteDevicesState(app, (state) => state.devices)
  const devicesSupported = useRemoteDevicesState(app, (state) => state.supported)
  const devicesUnreadable = useRemoteDevicesState(app, (state) => state.loadFailed)
  const attentionOn = useStore(sidebar.store, (state) => state.attention),
    selecting = useStore(sidebar.store, (state) => state.selection.size > 0)
  // 专属列表独占侧栏：会话列表看不见，只作用于它的控件（「需要处理」开关、多选批量栏）也一并收起。
  const replaced = !!contextPane && contextLayout === 'replace'
  // 在功能声明的模式里也一样，那里列的是模式自己的列表。
  const listHidden = replaced || !!mode

  // 定位到远程设备组（sidebar.revealDevice）：切到「按设备」的那次渲染提交后再滚，组头才在 DOM 里。
  // 少滚 8px：滚动后列表顶部有 10px 的淡出遮罩，组头贴着顶边会被遮淡。找不到那一组（设备刚被移除）时只清掉请求。
  const revealing = useStore(sidebar.store, (state) => state.revealing)
  useLayoutEffect(() => {
    if (!revealing || !ready) return
    const viewport = listViewport.current,
      target = viewport?.querySelector<HTMLElement>(
        `[data-sidebar-section="${escapeAttrValue(`device:${revealing.serverId}`)}"]`
      )
    if (viewport && target) {
      finishCollapses(viewport)
      const top = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop - 8
      viewport.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
    sidebar.revealed(revealing.revision)
  }, [sidebar, revealing, ready, list])

  // 切换当前会话时把它露出来（对齐 Codex）：先展开它所在的分区与项目，行出现后若在可视区外就滚到中间。
  // 每次切换只做一次，之后用户自己收起、滚走都不再拉回来。
  const locatedSession = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!ready || !currentId || away || revealing || locatedSession.current === currentId) return
    const viewport = listViewport.current,
      listed = sidebar.expandTo(currentId),
      row = viewport?.querySelector<HTMLElement>(`[data-session-row="${escapeAttrValue(currentId)}"]`)
    // 刚展开的行要等这次更新提交后才在，列表结构随之变化，会再进来一次。
    if (listed && !row) return
    locatedSession.current = currentId
    if (!viewport?.clientHeight || !row) return
    finishCollapses(viewport)
    const { top, height } = row.getBoundingClientRect(),
      offset = top - viewport.getBoundingClientRect().top,
      // 上下缘的淡出遮罩（.sidebar-scroll-mask）里不算看得见；「需要处理」视图的分区头粘在顶部，占得更多。
      covered = { top: attentionOn ? 25 : 10, bottom: 20 }
    if (offset < covered.top || offset + height > viewport.clientHeight - covered.bottom)
      viewport.scrollTo({ top: viewport.scrollTop + offset + height / 2 - viewport.clientHeight / 2, behavior: 'instant' })
  }, [ready, currentId, away, revealing, list, attentionOn, sidebar])

  // 会话列表被换下时清空多选：选中的行已经看不见，不能留到回来后再被批量归档、删除。
  useEffect(() => {
    if (listHidden) sidebar.clearSelection()
  }, [listHidden, sidebar])

  // Esc 清空多选；侧栏常驻挂载，不在首页聊天上下文或有菜单/弹窗优先消费 Esc 时不清空。
  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const sb = sidebar.store.getState()
      if (
        !isHomeShown(shell.store.getState()) ||
        sb.searchOpen ||
        sb.dialog ||
        app.sessionOperations.store.getState().archivePrompt ||
        app.sessionOperations.store.getState().deletePrompt
      )
        return
      sidebar.clearSelection()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [selecting, sidebar, shell, app])

  // 等配对的设备：底部出现「N 台设备等待配对」，是关掉配对对话框后找回验证码的入口。点击重新打开对话框，
  // 并把列表定位到那台设备（切到「按设备」、展开它的组），关掉对话框后组里第一行就是验证码。
  const waiting = devices.filter((device) => device.status.kind === 'pairing')
  const showPairing = (serverId: string) => {
    sidebar.revealDevice(serverId)
    sidebar.openPairing(serverId)
  }
  return (
    <aside
      data-sidebar="sidebar"
      className="flex h-full min-h-0 select-none flex-col px-1 pb-1 text-sidebar-foreground"
      aria-label={t('chatWorkspace.sessions')}
    >
      <div className="px-1 pb-1">
        <SidebarHeader>
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <img
              src={ftaiLogo}
              alt={t('common.appName')}
              className="h-4.5 w-auto shrink-0 dark:brightness-0 dark:invert"
            />
            {SHOW_BETA_TAG && (
              <span className="rounded-full bg-muted px-1.5 py-px text-xs font-medium">
                {t('sidebar.betaTag')}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {!listHidden && <AttentionToggle shell={shell} count={list.attentionCount} />}
            {(!mode || mode.openSearch) && (
              <Tip label={t('sidebar.search')} side="bottom">
                <IconButton aria-label={t('sidebar.search')} onClick={shell.openSearch}>
                  <IconSearch />
                </IconButton>
              </Tip>
            )}
          </div>
        </SidebarHeader>
        <nav aria-label={t('sidebar.appNavigation')} className="flex flex-col gap-0.5">
          <SidebarRow
            active={newChatActive}
            data-feature-tip="rail:home"
            onClick={shell.newChat}
          >
            <IconEdit aria-hidden="true" />
            <span>{t('sidebar.newChat')}</span>
          </SidebarRow>
          {primaryNav}
        </nav>
      </div>
      {/* 列表保留滚动与行交互，只占实际内容高度。
          滚动条用覆盖式（ScrollArea）。外层是纵向 flex：滚动区按内容高度收缩、以剩余高度为上限，
          收缩后的高度是确定值，视口的 h-full 才能取到它并滚动（只写 max-h 时视口会撑到内容高度而滚不动）。
          视图自带专属列表（contextPane）时：缺省置顶按内容自适应展示（超出 45% 上限内部滚动），
          中间以 1px 纯静发丝线分隔，原项目与对话列表顺延保持可见与可交互；
          `replace` 时专属列表占满这一块，会话列表与打开设置时一样保活隐藏，返回后滚动位置不变。
          在功能声明的模式里，会话列表的位置换成模式自己的列表，两边都保活。 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        {contextPane && (
          <>
            <div className="react-shell-context-pane flex min-h-0 flex-col overflow-hidden" data-layout={replaced ? 'replace' : 'above'}>
              {contextPane}
            </div>
            {!replaced && <div aria-hidden="true" data-sidebar-context-divider className="mx-2 my-1 h-px shrink-0 bg-border/60" />}
          </>
        )}
        {modes.map(({ serial, feature }) => {
          const hidden = replaced || feature.mode.id !== modeId, List = feature.mode.sidebar
          return (
            <div key={serial} className="react-shell-sidebar-keepalive flex min-h-0 flex-1 flex-col" hidden={hidden} {...(hidden ? { inert: '', 'aria-hidden': true as const } : {})}>
              <div className="react-shell-context-pane flex min-h-0 flex-col overflow-hidden" data-layout="replace">
                <SlotErrorBoundary feature={feature} slot="modeSidebar" page><List /></SlotErrorBoundary>
              </div>
            </div>
          )
        })}
        <div className="react-shell-sidebar-keepalive flex min-h-0 flex-1 flex-col" hidden={listHidden} {...(listHidden ? { inert: '', 'aria-hidden': true as const } : {})}>
          <ScrollArea
            className="sidebar-scroll-mask -mr-1 min-h-0"
            viewportRef={listViewport}
            data-scrolled={scrolled}
            data-sticky-sections={attentionOn ? 'true' : undefined}
            onScroll={(event) => setScrolled(event.currentTarget.scrollTop > 0)}
          >
            {/* 滚动区向右伸到侧栏右缘（-mr-1 抵掉侧栏自身的内边距），覆盖式滚动条贴边显示；
                右侧 8px 留白与上方一级导航行的右缘对齐，滚动条正好落在这段留白里，不另留轨道，也不盖住行内容。
                无上下文区时顶部 8px 加上方头部 4px，使一级导航区与首个分组头相隔 12px；有分隔线时收紧为 4px。
                底部留白与滚动区底部常驻的 20px 渐隐（.sidebar-scroll-mask）等高：列表不满一屏、滚动区收缩到内容高度时，
                渐隐只落在留白上，不会把最后一行的底部淡成白色。 */}
            <div className={`pl-1 pr-2 ${contextPane ? 'pt-1' : 'pt-2'} pb-5 text-base leading-5`}>
              {ready ? (
                <SidebarList app={app} shell={shell} sections={list.sections} viewport={listViewport} />
              ) : (
                <div aria-busy="true" className="space-y-2 p-1">
                  {[0, 1, 2].map((index) => (
                    <Skeleton key={index} aria-hidden className="h-8 w-full" />
                  ))}
                </div>
              )}
            </div>
          </ScrollArea>
        </div>
      </div>
      {!listHidden && <SelectionBar app={app} shell={shell} />}
      {/* 远程设备的入口在底部常驻栏的设备入口。只在有设备等配对时，侧栏底部、滚动区之外固定一行
          「N 台设备等待配对」，关掉配对对话框后从这里找回验证码；上方列表底部常驻的淡出遮罩已把它与列表分开，不另画分隔线。
          读不出加过的设备时也在这里说一声并给重试：这时侧栏没有设备组，不说的话像是设备都没了。 */}
      {devicesSupported && devicesUnreadable && (
        <div data-sidebar-footer className="flex flex-col gap-px px-1 pt-1">
          <div
            role="status"
            className={`flex h-7 items-center gap-2 ${SIDEBAR_ROW_PADDING_X} text-base text-muted-foreground`}
            data-remote-devices-unreadable
          >
            <IconDevices2 className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{t('sidebar.remoteDevices.savedUnreadable')}</span>
            <Button variant="link" size="xs" className="h-auto shrink-0 px-0 text-xs text-foreground" onClick={() => app.remoteDevices?.reload()}>
              {t('sidebar.remoteDevices.reload')}
            </Button>
          </div>
        </div>
      )}
      {devicesSupported && waiting.length > 0 && (
        <div data-sidebar-footer className="flex flex-col gap-px px-1 pt-1">
          <SidebarRow className="text-sidebar-foreground" onClick={() => showPairing(waiting[0]!.serverId)}>
            <IconDevices2 />
            <span className="min-w-0 flex-1 truncate">
              {t('sidebar.remoteDevices.waiting', { count: n(waiting.length) }, waiting.length)}
            </span>
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-pending" />
          </SidebarRow>
        </div>
      )}
      {footer}
    </aside>
  )
})

/** 头部的「需要处理」开关：数字是待处理与未读的会话数（运行中不计）。 */
function AttentionToggle({ shell, count }: { shell: ReactShell; count: number }) {
  const { t, n } = useCoreMessages()
  const on = useStore(shell.sidebar.store, (state) => state.attention)
  const label = count ? t('sidebar.attention.toggleCount', { count: n(count) }) : t('sidebar.attention.toggle')
  return (
    <Tip label={label}>
      <IconButton
        wide={count > 0}
        aria-label={label}
        aria-pressed={on}
        onClick={shell.sidebar.toggleAttention}
      >
        <IconBell />
        {count > 0 && <span className="text-xs font-medium tabular-nums">{n(count)}</span>}
      </IconButton>
    </Tip>
  )
}

const NO_IDS: readonly string[] = Object.freeze([])
/** 多选两条及以上时滚动区下方的批量栏，选中后又从列表里消失的会话不算。拆成计数行与操作行，238–288px 宽时中英文都不溢出。 */
function SelectionBar({ app, shell }: { app: ReactApplication; shell: ReactShell }) {
  const { t, n } = useCoreMessages(),
    { sidebar } = shell
  const selection = useStore(sidebar.store, (state) => state.selection)
  const ids = useStore(app.workspace.store, useShallow((state) =>
    selection.size < 2 ? NO_IDS : app.workspace.visibleIds(state.sessions, state.sessionIds).filter((id) => selection.has(id))
  ))
  const allPinned = useStore(app.workspace.store, (state) => ids.every((id) => state.sessions.get(id)?.pinned))
  if (ids.length < 2) return null
  return (
    <div data-sidebar-batch className="flex flex-col gap-1 px-3 pt-1" role="toolbar" aria-label={t('sidebar.batch.selected', { count: n(ids.length) })}>
      <div className="flex items-center justify-between gap-2">
        <span className="truncate text-xs text-muted-foreground">
          {t('sidebar.batch.selected', { count: n(ids.length) })}
        </span>
        <Tip label={t('sidebar.batch.cancel')}>
          <Button variant="ghost" size="icon-xs" aria-label={t('sidebar.batch.cancel')} onClick={sidebar.clearSelection}>
            <IconX />
          </Button>
        </Tip>
      </div>
      <div className="flex flex-wrap items-center gap-1">
        <Button variant="ghost" size="sm" onClick={() => void sidebar.batchPin(ids)}>
          <IconPinned />
          {t(allPinned ? 'sidebar.batch.unpin' : 'sidebar.batch.pin')}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => sidebar.batchRead(ids)}>
          <IconCheck />
          {t('sidebar.batch.read')}
        </Button>
        <Button variant="ghost" size="sm" onClick={() => void sidebar.requestBatchArchive(ids)}>
          <IconArchive />
          {t('sidebar.batch.archive')}
        </Button>
        <Button
          variant="ghost"
          size="sm"
          onClick={() => void sidebar.requestBatchDelete(ids)}
        >
          <IconTrash />
          {t('sidebar.batch.delete')}
        </Button>
      </div>
    </div>
  )
}
