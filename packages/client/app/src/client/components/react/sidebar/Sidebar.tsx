import {
  Fragment,
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode
} from 'react'
import { flushSync } from 'react-dom'
import { animateListResizeAfter } from '@/lib/list-resize-motion'
import { useStore } from 'zustand'
import {
  IconMail,
  IconMailOpened,
  IconRefresh,
  IconDevices2,
  IconExternalLink,
  IconArchive,
  IconChevronDown,
  IconClock,
  IconDots,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconLoader2,
  IconPinned,
  IconPinnedFilled,
  IconPlus,
  IconSearch,
  IconTrash,
  IconPencil
} from '@tabler/icons-react'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { RemoteDeviceState } from '@/services/remote-devices.service'
import { onRemoteDevice } from '@/lib/session-location'
import { appOnly } from '@/lib/session-app'
import type { FeatureRegistration } from '@/stores/react/features'
import type { FeatureSessionGroup } from '@ftai/plugin-sdk/features'
import type { Project, Session } from '@/types'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName } from '@/composables/react/useRemoteDevice'
import { NO_REMOTE_DEVICES, useSessionStates } from '@/composables/react/useSessionStates'
import { sidebarMenuButtonVariants } from '@/components/ui/sidebar/variants'
import {
  SIDEBAR_ROW_PADDING_X,
  SIDEBAR_AUX_INDENT,
  SIDEBAR_NESTED_INDENT
} from '@/components/app/sidebar/indent'
import { visibleSlice } from '@/components/app/sidebar/list-paging'
import { displayWorkspaceFilePath } from '@/lib/path-display'
import { SHOW_BETA_TAG } from '@shared/app-name'
import ftaiLogo from '@/assets/ftai-logo.svg'
import { Button } from '../ui/Button'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator
} from '../ui/ContextMenu'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator
} from '../ui/DropdownMenu'
import { HoverCard, HoverCardTrigger, HoverCardContent } from '../ui/HoverCard'
import { Skeleton } from '../ui/Skeleton'
import { ScrollArea } from '../ui/ScrollArea'
import { OverflowLabel } from './OverflowLabel'
import { deviceHealth } from '@/lib/remote-device-status'
import { DeviceProblem, DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import { RenameSessionDialog } from './SidebarDialogs'
import {
  AggregateMark,
  AttentionToggle,
  BatchBar,
  DeviceTag,
  DrivenMark,
  OrganizeMenu,
  StatusMark
} from './SidebarParts'
import { isMac } from '@/lib/platform-info'
import { cn } from '@/lib/utils'
import {
  IDLE_STATE,
  aggregate,
  attentionRank,
  belongsToAttention,
  countsForAttention,
  groupByDay,
  isUnread,
  type Aggregate,
  type SessionState,
  type SessionStatus
} from '@/lib/sidebar-sessions'
import {
  orderPinnedItems,
  orderPinnedSessions,
  resolveProjectInsertBefore,
  type PinnedItemKey
} from '@/lib/sidebar-order'
import {
  SidebarSortableItem,
  SidebarSortableList,
  useSidebarDragging,
  type SidebarDragHandleProps
} from './SidebarSortable'

type HoverCardSide = ComponentPropsWithoutRef<typeof HoverCardContent>['side']
type HoverCardAlign = ComponentPropsWithoutRef<typeof HoverCardContent>['align']

export const sidebarRowClass = `${sidebarMenuButtonVariants({ size: 'sm' })} ${SIDEBAR_ROW_PADDING_X} [&>span:last-child]:text-clip`
// 分组头对齐 Codex 侧栏分区标题：25px 高、三级文字色再降到 75%。
const sectionTriggerClass = `app-shell-context-section-title group/row flex w-full items-center gap-1 ${SIDEBAR_ROW_PADDING_X} text-nav font-medium leading-5 text-text-tertiary/75`
// 会话行尾的置顶、归档：hover 行或行内按钮获得键盘焦点（:focus-visible）时淡入（对齐 Codex，更多操作走右键菜单）。
const trailingActions = 'absolute right-1 flex items-center gap-0.5'
const trailingHidden =
  'pointer-events-none opacity-0 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100'
// 右键与下拉菜单统一不透明底，避免毛玻璃把侧栏内容透进菜单。
const opaqueMenuStyle = {
  background: 'var(--popover)',
  WebkitBackdropFilter: 'none',
  backdropFilter: 'none'
}

/** 收起时折叠箭头常显；展开态悬停整个分区或键盘焦点（focus-visible）时出现（对齐 Codex），鼠标点击后不残留。 */
function chevronClass(open: boolean) {
  return `size-3.5 shrink-0 ${open ? 'opacity-0 group-hover/section:opacity-100 group-hover/row:opacity-100 group-focus-visible/row:opacity-100 group-has-[:focus-visible]/row:opacity-100' : '-rotate-90'}`
}
function Tip({
  label,
  side = 'top',
  children
}: {
  label: string
  side?: 'top' | 'bottom'
  children: ReactElement
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side={side}>{label}</TooltipContent>
    </Tooltip>
  )
}
/**
 * 侧栏行内次级按钮（项目行「更多」「新对话」，会话行置顶/归档）：按 UI-STYLE-GUIDE 用 rounded-md 圆角方块，
 * hover 底消费 sidebar-row-fill-strong；原生 disabled 不淡化。尺寸由调用方给出。
 */
const RowButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<'button'>>(
  function RowButton({ className = '', ...props }, ref) {
    return (
      <button
        ref={ref}
        type="button"
        {...props}
        className={`soft-ring flex items-center justify-center rounded-md hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground focus-visible:soft-ring-active ${className}`}
      />
    )
  }
)

/**
 * 展开、收起各做一段 200ms ease-out 高度过渡（与 list-resize-motion 同参数），
 * 容器常驻 overflow-hidden；收起时内容保留到动画结束再卸载。中途反向从当前高度起跑，减少动态效果时直接切换。
 */
function Collapse({
  open,
  className = '',
  children
}: {
  open: boolean
  className?: string
  children: ReactNode
}) {
  const element = useRef<HTMLDivElement>(null),
    motion = useRef<Animation | null>(null),
    previous = useRef(open),
    [present, setPresent] = useState(open)
  if (open && !present) setPresent(true)
  useLayoutEffect(() => {
    // 首次挂载与 StrictMode 的重复执行都不播放动画，只响应 open 的真实变化。
    if (previous.current === open) return
    previous.current = open
    const el = element.current
    if (
      !el ||
      typeof el.animate !== 'function' ||
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
    ) {
      motion.current?.cancel()
      motion.current = null
      if (!open) setPresent(false)
      return
    }
    const from = motion.current ? el.getBoundingClientRect().height : open ? 0 : el.scrollHeight
    motion.current?.cancel()
    const animation = el.animate(
      [{ height: `${from}px` }, { height: `${open ? el.scrollHeight : 0}px` }],
      { duration: 200, easing: 'ease-out' }
    )
    motion.current = animation
    animation.finished.then(
      () => {
        if (motion.current !== animation) return
        motion.current = null
        if (!open) setPresent(false)
      },
      () => {}
    )
  }, [open])
  useEffect(() => () => motion.current?.cancel(), [])
  return present ? (
    <div ref={element} className={`overflow-clip ${className}`}>
      {children}
    </div>
  ) : null
}
function Section({
  shell,
  section,
  label,
  icon,
  action,
  aggregate: summary = null,
  sticky = false,
  collapsible = true,
  children
}: {
  shell: ReactShell
  section: string
  label: string
  /** 组名前的小标记（远程设备组的连接状态点），收起时也在。 */
  icon?: ReactNode
  action?: ReactNode
  /** 收起时组头显示的聚合（待输入 > 待审批 > 出错 > 运行中 > 未读）；展开时不显示。 */
  aggregate?: Aggregate
  /** 「需要处理」视图的分区头粘顶（参考 Codex 侧栏的分区头）。 */
  sticky?: boolean
  collapsible?: boolean
  children: ReactNode
}) {
  const open = useStore(shell.sidebar.store, (state) => !collapsible || !state.collapsed.has(`section:${section}`))
  const toggle = () => shell.sidebar.toggle(`section:${section}`)
  const title = (
    <>
      {icon}
      <span className="min-w-0 truncate" title={label}>{label}</span>
      {collapsible && <IconChevronDown className={chevronClass(open)} />}
    </>
  )
  const mark = !open && summary ? <AggregateMark value={summary} /> : null
  const heading = !collapsible ? (
    <div className={`${sectionTriggerClass} ${sticky ? 'sidebar-sticky-heading' : ''}`}>
      <div className="flex min-w-0 flex-1 items-center gap-1">{title}</div>
      {action}
    </div>
  ) : action || mark ? (
    <div className={`${sectionTriggerClass} ${sticky ? 'sidebar-sticky-heading' : ''}`}>
      <button
        type="button"
        className="soft-ring flex min-w-0 flex-1 items-center gap-1 rounded-md text-left focus-visible:soft-ring-active"
        aria-expanded={open}
        onClick={toggle}
      >
        {title}
      </button>
      {mark && (
        <span
          className={`ml-auto flex shrink-0 items-center ${action ? 'group-hover/row:hidden group-has-[[data-state=open]]/row:hidden group-has-[:focus-visible]/row:hidden' : ''}`}
        >
          {mark}
        </span>
      )}
      {action && (
        <span
          className={
            mark
              ? 'hidden shrink-0 items-center group-hover/row:flex group-has-[[data-state=open]]/row:flex group-has-[:focus-visible]/row:flex'
              : 'flex shrink-0 items-center'
          }
        >
          {action}
        </span>
      )}
    </div>
  ) : (
    // 没有右侧操作的分组（置顶）整行就是折叠按钮，左右留白也可点。
    <button
      type="button"
      className={`${sectionTriggerClass} soft-ring rounded-md text-left focus-visible:soft-ring-active ${sticky ? 'sidebar-sticky-heading' : ''}`}
      aria-expanded={open}
      onClick={toggle}
    >
      {title}
    </button>
  )
  const stickyBody = (
    <div className="sidebar-sticky-content">
      <div className="sidebar-sticky-window">
        <div className="sidebar-sticky-clip pt-1">{children}</div>
      </div>
    </div>
  )
  return (
    <section data-sidebar-section={section} className="group/section">
      {heading}
      {sticky ? (
        collapsible ? (
          <Collapse open={open}>{stickyBody}</Collapse>
        ) : (
          stickyBody
        )
      ) : (
        <Collapse open={open} className="pt-1">
          {children}
        </Collapse>
      )}
    </section>
  )
}
/** 列表底部的无限滚动哨兵（参考 Codex 侧栏的无限滚动）：进入滚动视口附近自动加载下一批。 */
function InfiniteSentinel({
  root,
  count,
  onMore
}: {
  root: { current: HTMLElement | null }
  /** 已加载条数：每次加载后重挂观察，列表尚未撑满视口时继续补齐，不因哨兵持续相交而停滞。 */
  count: number
  onMore(): void
}) {
  const sentinel = useRef<HTMLDivElement>(null)
  const latest = useRef(onMore)
  latest.current = onMore
  useEffect(() => {
    const el = sentinel.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) latest.current()
      },
      { root: root.current, rootMargin: '120px 0px' }
    )
    observer.observe(el)
    return () => observer.disconnect()
  }, [root, count])
  return <div ref={sentinel} data-infinite-sentinel aria-hidden className="h-px shrink-0" />
}
/** 分组级空状态落在 16px 基准线；项目内的落在会话标题的 40px 线。 */
function Empty({ children, nested = false }: { children: ReactNode; nested?: boolean }) {
  return (
    <div
      className={`${nested ? `py-1 ${SIDEBAR_AUX_INDENT}` : `py-2 ${SIDEBAR_ROW_PADDING_X}`} text-nav leading-5 text-muted-foreground/60`}
    >
      {children}
    </div>
  )
}


const EMPTY_SESSIONS: readonly Session[] = Object.freeze([])
const EMPTY_SELECTION: ReadonlySet<string> = new Set()
const EMPTY_FEATURE_OPEN: Readonly<Record<string, boolean>> = Object.freeze({})

function escapeAttrValue(value: string): string {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')
}

function sameSidebarSession(a: Session | undefined, b: Session | undefined): boolean {
  if (a === b) return true
  if (!a || !b) return false
  return (
    a.id === b.id &&
    a.projectId === b.projectId &&
    !!a.pending === !!b.pending &&
    !!a.archived === !!b.archived &&
    !!a.pinned === !!b.pinned &&
    a.updatedAt === b.updatedAt &&
    a.device === b.device &&
    appOnly(a) === appOnly(b)
  )
}

/**
 * 会话侧栏：按组织方式（按项目、按设备、单一列表）或「需要处理」视图生成分区。置顶在各种方式里都跨设备；
 * 远程设备上的会话与项目离开它的设备组就带设备标。目录只投影可见字段，正文流不需要重排整个侧栏。
 */
export const Sidebar = memo(function Sidebar({
  application: app,
  shell,
  primaryNav,
  contextPane,
  footer
}: {
  application: ReactApplication
  shell: ReactShell
  /** 紧跟在「新对话」下方的应用一级入口（插件、已安排、自选、更多等），与「新对话」同构竖排。 */
  primaryNav?: ReactNode
  /** 当已安排、主动助理等视图自带专属列表时，原地替换中间会话列表，顶部一级入口与底部常驻栏保持不动。 */
  contextPane?: ReactNode
  /** 固定在侧栏底部的常驻栏（账号 + 远程设备/更新 + 设置）。 */
  footer?: ReactNode
}) {
  const { t, n, d } = useCoreMessages(),
    sidebar = shell.sidebar
  const projects = useStore(app.workspace.store, (state) => state.projects)
  const pinnedOrder = useStore(app.workspace.store, (state) => state.pinnedOrder)
  // 会话目录首次到齐前显示骨架，不先闪出空分组文案。
  const ready = useStore(app.workspace.store, (state) => state.ready)
  const currentId = useStore(app.workspace.store, (state) => state.currentSessionId)
  const pendingNewChat = useStore(app.workspace.store, (state) =>
    state.currentSessionId ? !!state.sessions.get(state.currentSessionId)?.pending : false
  )
  const settingsOpen = useStore(shell.store, (state) => state.settingsOpen),
    coreView = useStore(shell.store, (state) => state.coreView),
    activeView = useStore(shell.features.store, (state) => state.view)
  const newChatActive = !settingsOpen && coreView === 'chat' && !activeView && pendingNewChat
  const selectVisibleSessions = useMemo(() => {
    let prevSessions: ReadonlyMap<string, Session> | null = null
    let prevSessionIds: readonly string[] | null = null
    let prevResult: readonly Session[] = EMPTY_SESSIONS
    return (state: { sessions: ReadonlyMap<string, Session>; sessionIds: readonly string[] }) => {
      if (state.sessions === prevSessions && state.sessionIds === prevSessionIds) {
        return prevResult
      }
      const oldSessions = prevSessions
      const oldSessionIds = prevSessionIds
      prevSessions = state.sessions
      prevSessionIds = state.sessionIds
      if (oldSessions && oldSessionIds === state.sessionIds) {
        let structuralChange = false
        for (let i = 0; i < state.sessionIds.length; i++) {
          const id = state.sessionIds[i]!
          const next = state.sessions.get(id)
          const prev = oldSessions.get(id)
          if (next !== prev && !sameSidebarSession(prev, next)) {
            structuralChange = true
            break
          }
        }
        if (!structuralChange) return prevResult
      }
      const nextIds = app.workspace.visibleIds(state.sessions, state.sessionIds)
      const nextSessions = nextIds.map((id) => state.sessions.get(id)!)
      if (
        nextSessions.length === prevResult.length &&
        nextSessions.every((s, index) => sameSidebarSession(prevResult[index], s))
      ) {
        return prevResult
      }
      prevResult = nextSessions
      return prevResult
    }
  }, [app])
  const sessions = useStore(app.workspace.store, selectVisibleSessions)
  const ids = useMemo(() => sessions.map((s) => s.id), [sessions])
  const states = useSessionStates(app, shell, ids)
  const stateOf = (id: string) => states.get(id) ?? IDLE_STATE
  const listViewport = useRef<HTMLDivElement>(null)
  const [allProjects, setAllProjects] = useState(false),
    [limits, setLimits] = useState<Readonly<Record<string, number>>>({}),
    [featureGroupOpen, setFeatureGroupOpen] = useState<Readonly<Record<string, boolean>>>({}),
    [scrolled, setScrolled] = useState(false)
  const devices = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) => state.devices)
  const devicesSupported = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) => state.supported)
  const devicesUnreadable = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) => state.loadFailed)
  const organization = useStore(sidebar.store, (state) => state.organization),
    attentionOn = useStore(sidebar.store, (state) => state.attention),
    kept = useStore(sidebar.store, (state) => state.attentionKept),
    selection = useStore(sidebar.store, (state) => state.selection),
    collapsed = useStore(sidebar.store, (state) => state.collapsed)
  const registrations = useStore(shellRegistry(shell).store, (state) => state.registrations)
  const registryRevision = useStore(shellRegistry(shell).store, (state) => state.revision)
  const effectiveSelection = selection.size ? selection : EMPTY_SELECTION
  // 存着「按设备」而设备都移除了：按项目显示，不改写偏好
  const mode = organization === 'device' && !devices.length ? 'project' : organization
  const onlineDevices = useMemo(
    () => new Set(devices.filter((d) => d.status.kind === 'ready').map((d) => d.serverId)),
    [devices]
  )
  const online = (device: string | undefined) => device === undefined || onlineDevices.has(device)
  const { projectById, pinnedProjects, normalProjects, pinnedProjectIds, normalProjectIds } = useMemo(() => {
    const byId = new Map<string, Project>()
    const pinnedList: Project[] = []
    const normalList: Project[] = []
    const pinnedIds = new Set<string>()
    const normalIds = new Set<string>()
    for (const p of projects) {
      byId.set(p.id, p)
      if (p.pinned) {
        pinnedList.push(p)
        pinnedIds.add(p.id)
      } else {
        normalList.push(p)
        normalIds.add(p.id)
      }
    }
    return {
      projectById: byId,
      pinnedProjects: pinnedList,
      normalProjects: normalList,
      pinnedProjectIds: pinnedIds,
      normalProjectIds: normalIds
    }
  }, [projects])
  const { pinned, unpinned, loose, unpinnedByProject } = useMemo(() => {
    const pinnedList: Session[] = []
    const unpinnedList: Session[] = []
    const looseList: Session[] = []
    const byProject = new Map<string, Session[]>()
    for (const s of sessions) {
      if (s.pinned) {
        pinnedList.push(s)
      } else {
        unpinnedList.push(s)
        if (s.projectId) {
          let bucket = byProject.get(s.projectId)
          if (!bucket) {
            bucket = []
            byProject.set(s.projectId, bucket)
          }
          bucket.push(s)
        } else {
          looseList.push(s)
        }
      }
    }
    return {
      pinned: pinnedList,
      unpinned: unpinnedList,
      loose: looseList,
      unpinnedByProject: byProject
    }
  }, [sessions])
  const pinnedItems = useMemo(
    () => orderPinnedItems(pinnedOrder, pinned, pinnedProjects),
    [pinnedOrder, pinned, pinnedProjects]
  )
  const pinnedKeys = useMemo(() => pinnedItems.map((item) => item.key), [pinnedItems])
  const pinnedItemByKey = useMemo(
    () => new Map(pinnedItems.map((item) => [item.key, item])),
    [pinnedItems]
  )
  const hasSessionGroups = useMemo(
    () => registrations.some((r) => !!r.feature.sessionGroups),
    [registrations]
  )
  const splitByProject = useMemo(() => {
    if (!hasSessionGroups) return null
    const map = new Map<string, ReturnType<typeof splitGroups>>()
    for (const [projectId, projectSessions] of unpinnedByProject) {
      map.set(projectId, splitGroups(projectSessions, registrations))
    }
    return map
  }, [hasSessionGroups, unpinnedByProject, registrations, registryRevision])
  const projectNameOf = (session: Session) =>
    session.projectId ? projectById.get(session.projectId)?.name : undefined

  // 记忆并恢复侧栏滚动位置（对齐 Codex：重挂或从设置页返回时均恢复滚动高度）。
  useLayoutEffect(() => {
    if (!ready || settingsOpen) return
    const viewport = listViewport.current
    if (!viewport) return
    const saved = sidebar.getScrollTop()
    if (saved > 0) viewport.scrollTop = saved
    setScrolled(viewport.scrollTop > 0)
  }, [sidebar, ready, settingsOpen])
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
      const top = target.getBoundingClientRect().top - viewport.getBoundingClientRect().top + viewport.scrollTop - 8
      viewport.scrollTo({ top, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' })
    }
    sidebar.revealed(revealing.revision)
  }, [sidebar, revealing, ready, mode])
  // 自动定位当前会话（对齐 Codex）：切换当前会话时自动展开其所属的折叠分区与项目，并把高亮行居中滚入视口。
  const prevRevealedSession = useRef<string | null>(null)
  const pendingScrollSession = useRef<string | null>(null)
  useLayoutEffect(() => {
    if (!ready || !currentId || settingsOpen || activeView || revealing) return
    if (prevRevealedSession.current !== currentId) {
      prevRevealedSession.current = currentId
      const target = sessions.find((s) => s.id === currentId)
      if (target) {
        const keys: string[] = []
        const isPinnedProject = target.projectId ? pinnedProjectIds.has(target.projectId) : false
        if (attentionOn) {
          const st = stateOf(target.id)
          const inAttention = !st.offline && (belongsToAttention(st.status) || kept.has(target.id))
          if (inAttention) keys.push('section:attention')
          else if (target.pinned) keys.push('section:pinned')
        } else if (mode === 'list') {
          keys.push(target.pinned ? 'section:pinned' : 'section:chats')
        } else if (mode === 'device') {
          if (target.pinned) keys.push('section:pinned')
          else if (isPinnedProject && target.projectId) keys.push('section:pinned', `project:${target.projectId}`)
          else {
            keys.push(`section:device:${target.device ?? 'local'}`)
            if (target.projectId) keys.push(`project:${target.projectId}`)
          }
        } else {
          if (target.pinned) keys.push('section:pinned')
          else if (target.projectId) keys.push(isPinnedProject ? 'section:pinned' : 'section:projects', `project:${target.projectId}`)
          else keys.push('section:chats')
        }
        sidebar.ensureOpen(keys)
        pendingScrollSession.current = currentId
      }
    }
    if (pendingScrollSession.current !== currentId) return
    const viewport = listViewport.current
    if (!viewport) return
    const rowButton = viewport.querySelector<HTMLElement>(
      `[data-session-row="${escapeAttrValue(currentId)}"] [data-active="true"]`
    )
    if (!rowButton) return
    pendingScrollSession.current = null
    if (viewport.clientHeight <= 0) return
    const rowRect = rowButton.getBoundingClientRect(),
      vpRect = viewport.getBoundingClientRect()
    const topInset = attentionOn ? 25 : 0
    const relTop = rowRect.top - vpRect.top
    if (relTop < topInset || relTop + rowRect.height > viewport.clientHeight) {
      const nextTop = Math.max(0, viewport.scrollTop + relTop + rowRect.height / 2 - viewport.clientHeight / 2)
      viewport.scrollTo({ top: nextTop, behavior: 'instant' as ScrollBehavior })
      sidebar.setScrollTop(viewport.scrollTop)
      setScrolled(viewport.scrollTop > 0)
    }
  }, [ready, currentId, settingsOpen, activeView, revealing, sessions, pinnedProjectIds, attentionOn, mode, kept, collapsed, sidebar])
  // Esc 清空多选；侧栏常驻挂载，不在首页聊天上下文或有菜单/弹窗优先消费 Esc 时不清空。
  const selecting = selection.size > 0
  useEffect(() => {
    if (!selecting) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      const s = shell.store.getState()
      const sb = sidebar.store.getState()
      if (
        s.settingsOpen ||
        s.coreView !== 'chat' ||
        shell.features.store.getState().view ||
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

  /** 一批的「展开显示」：每次多 10 条，展开状态只在这次挂载里保留。 */
  const limitOf = (key: string, initial: number) => limits[key] ?? initial
  const loadMore = useCallback((key: string, initial: number) => {
    setLimits((current) => ({ ...current, [key]: (current[key] ?? initial) + 10 }))
  }, [])
  const loadMoreProject = useCallback(
    (projectId: string) => loadMore(`project:${projectId}`, 5),
    [loadMore]
  )
  const toggleFeatureGroup = useCallback((key: string, nextOpen: boolean) => {
    setFeatureGroupOpen((current) =>
      current[key] === nextOpen ? current : { ...current, [key]: nextOpen }
    )
  }, [])
  const expand = (key: string, initial: number) => (container: HTMLElement | null) => {
    void animateListResizeAfter(
      container,
      () => flushSync(() => loadMore(key, initial)),
      () => Promise.resolve()
    )
  }
  const row = (
    session: Session,
    options: {
      topLevel?: boolean
      secondary?: string
      tag?: boolean
      dragHandleProps?: SidebarDragHandleProps
    } = {}
  ) => {
    const state = stateOf(session.id)
    return (
      <SessionRow
        key={session.id}
        app={app}
        shell={shell}
        id={session.id}
        topLevel={options.topLevel ?? true}
        status={state.status}
        fallbackStatus={state.fallbackStatus}
        offline={state.offline}
        selected={selection.has(session.id)}
        device={options.tag === false ? undefined : session.device}
        secondary={options.secondary}
        dragHandleProps={options.dragHandleProps}
      />
    )
  }
  /** 平铺的一批会话，超过 `initial` 条时分页；`infinite` 为真且支持 IntersectionObserver 时触底自动加载（对齐 Codex）。 */
  const paged = (
    key: string,
    items: readonly Session[],
    initial: number,
    options: { topLevel?: boolean; tag?: boolean; secondaryOf?: (session: Session) => string | undefined } = {},
    infinite = false
  ) => {
    const limit = limitOf(key, initial)
    const visible = visibleSlice(items, limit, currentId ? (s) => s.id === currentId : undefined)
    const hasMore = visible.length < items.length
    return (
      <div data-paged-list className="flex flex-col gap-px">
        {visible.map((session) =>
          row(session, { topLevel: options.topLevel, tag: options.tag, secondary: options.secondaryOf?.(session) })
        )}
        {hasMore &&
          (infinite && typeof IntersectionObserver !== 'undefined' ? (
            <InfiniteSentinel root={listViewport} count={visible.length} onMore={() => loadMore(key, initial)} />
          ) : (
            <Pager onClick={expand(key, initial)} />
          ))}
      </div>
    )
  }
  const group = (
    project: Project,
    inDeviceGroup = false,
    dragHandleProps?: SidebarDragHandleProps
  ) => {
    const projectSessions = unpinnedByProject.get(project.id) ?? EMPTY_SESSIONS
    const activeInProject =
      currentId && projectSessions.some((s) => s.id === currentId) ? currentId : null
    return (
      <ProjectGroup
        key={project.id}
        app={app}
        shell={shell}
        project={project}
        open={!collapsed.has(`project:${project.id}`)}
        sessions={projectSessions}
        split={splitByProject ? (splitByProject.get(project.id) ?? null) : null}
        featureGroupOpen={hasSessionGroups ? featureGroupOpen : EMPTY_FEATURE_OPEN}
        onToggleFeatureGroup={toggleFeatureGroup}
        limit={limitOf(`project:${project.id}`, 5)}
        onLoadMore={loadMoreProject}
        states={states}
        selection={effectiveSelection}
        currentId={activeInProject}
        device={inDeviceGroup ? undefined : project.device}
        offline={!online(project.device)}
        dragHandleProps={dragHandleProps}
      />
    )
  }
  const summary = (items: readonly Session[]) => aggregate(items.map((s) => stateOf(s.id)))
  // 「项目」只显示前 5 个；截断之外的项目，含当前会话或有待处理、未读、运行中会话的照常显示
  const important = (project: Project) =>
    (unpinnedByProject.get(project.id) ?? EMPTY_SESSIONS).some((s) => {
      const state = stateOf(s.id)
      return s.id === currentId || (!state.offline && state.status !== 'idle')
    })

  const visibleOrder: string[] = []
  const pushProjectOrder = (project: Project) => {
    if (collapsed.has(`project:${project.id}`)) return
    const projectSessions = unpinnedByProject.get(project.id) ?? EMPTY_SESSIONS
    if (!projectSessions.length) return
    const limit = limitOf(`project:${project.id}`, 5)
    const split = splitByProject?.get(project.id)
    if (split) {
      for (const entry of split.groups) {
        const gKey = `${entry.registration.serial}:${entry.group.id}`
        const gOpen =
          featureGroupOpen[gKey] ?? entry.registration.feature.sessionGroups!.defaultOpen(entry.group.id)
        if (gOpen) {
          for (const s of entry.sessions) visibleOrder.push(s.id)
        }
      }
      const visibleLoose = visibleSlice(
        split.loose,
        limit,
        currentId ? (s) => s.id === currentId : undefined
      )
      for (const s of visibleLoose) visibleOrder.push(s.id)
    } else {
      const visibleLoose = visibleSlice(
        projectSessions,
        limit,
        currentId ? (s) => s.id === currentId : undefined
      )
      for (const s of visibleLoose) visibleOrder.push(s.id)
    }
  }
  const pushPinnedOrder = () => {
    if (pinnedItems.length === 0 || collapsed.has('section:pinned')) return
    for (const item of pinnedItems) {
      if (item.kind === 'session') visibleOrder.push(item.session.id)
      else pushProjectOrder(item.project)
    }
  }
  const pushPagedOrder = (key: string, items: readonly Session[], initial: number) => {
    const visible = visibleSlice(
      items,
      limitOf(key, initial),
      currentId ? (s) => s.id === currentId : undefined
    )
    for (const s of visible) visibleOrder.push(s.id)
  }

  const handlePinnedReorder = useCallback(
    (activeKey: string, overKey: string) => {
      sidebar.reorderPinned(pinnedKeys, activeKey as PinnedItemKey, overKey as PinnedItemKey)
    },
    [pinnedKeys, sidebar]
  )
  const renderPinnedOverlay = useCallback(
    (activeKey: string) => {
      const item = pinnedItemByKey.get(activeKey as PinnedItemKey)
      if (!item) return null
      if (item.kind === 'session') {
        return <SessionDragOverlay title={item.session.title} device={item.session.device} />
      }
      return (
        <ProjectDragOverlay
          name={item.project.name}
          open={!collapsed.has(`project:${item.project.id}`)}
          device={item.project.device}
        />
      )
    },
    [collapsed, pinnedItemByKey]
  )
  const renderSortableProjects = (
    visibleProjects: readonly Project[],
    allDeviceProjects: readonly Project[],
    options: { inDeviceGroup?: boolean; sortable: boolean; segmentKey: string }
  ) => {
    const inDeviceGroup = !!options.inDeviceGroup
    if (!options.sortable || selecting || visibleProjects.length <= 1) {
      return (
        <Fragment key={options.segmentKey}>
          {visibleProjects.map((project) => group(project, inDeviceGroup))}
        </Fragment>
      )
    }
    const visibleIds = visibleProjects.map((p) => p.id)
    const allIds = allDeviceProjects.map((p) => p.id)
    return (
      <SidebarSortableList
        key={options.segmentKey}
        items={visibleIds}
        disabled={selecting}
        onReorder={(activeId, overId) => {
          const { changed, beforeProjectId } = resolveProjectInsertBefore(allIds, visibleIds, activeId, overId)
          if (changed) void sidebar.reorderProject(activeId, beforeProjectId)
        }}
        renderOverlay={(activeId) => {
          const project = projectById.get(activeId)
          if (!project) return null
          return (
            <ProjectDragOverlay
              name={project.name}
              open={!collapsed.has(`project:${project.id}`)}
              device={inDeviceGroup ? undefined : project.device}
            />
          )
        }}
      >
        {visibleProjects.map((project) => (
          <SidebarSortableItem key={project.id} id={project.id} disabled={selecting}>
            {({ dragHandleProps }) => group(project, inDeviceGroup, dragHandleProps)}
          </SidebarSortableItem>
        ))}
      </SidebarSortableList>
    )
  }

  const pinnedSection = pinnedItems.length > 0 && (
    <Section
      shell={shell}
      section="pinned"
      label={t('sidebar.pinned')}
      aggregate={summary([...pinned, ...unpinned.filter((s) => !!s.projectId && pinnedProjectIds.has(s.projectId))])}
    >
      <SidebarSortableList
        items={pinnedKeys}
        disabled={selecting}
        onReorder={handlePinnedReorder}
        renderOverlay={renderPinnedOverlay}
      >
        {pinnedItems.map((item) => (
          <SidebarSortableItem key={item.key} id={item.key} disabled={selecting}>
            {({ dragHandleProps }) =>
              item.kind === 'session'
                ? row(item.session, { dragHandleProps })
                : group(item.project, false, dragHandleProps)
            }
          </SidebarSortableItem>
        ))}
      </SidebarSortableList>
    </Section>
  )
  const newChatAction = (
    <Tip label={t('sidebar.newChat')}>
      <Button
        variant="ghost"
        size="icon-2xs"
        className="pointer-events-none shrink-0 text-muted-foreground opacity-0 hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
        aria-label={t('sidebar.newChat')}
        onClick={(event) => {
          event.stopPropagation()
          // 「对话」分组只承载无项目会话，显式传 null，不继承当前项目。
          sidebar.newChat(null)
        }}
      >
        <IconEdit className="size-3.5" />
      </Button>
    </Tip>
  )
  const prioritySecondary = (session: Session) => projectNameOf(session) || t('sidebar.chats')

  let body: ReactNode
  if (attentionOn) {
    // 「需要处理」视图（对齐 Codex Priority 视图）：需要处理 → 置顶 → 今天 → 昨天 → 具体星期几 → 更早；分区头粘顶，行带副行上下文。
    const attentionList = sessions
      .filter((s) => {
        const state = stateOf(s.id)
        return !state.offline && (belongsToAttention(state.status) || kept.has(s.id))
      })
      .sort((a, b) => attentionRank(stateOf(a.id).status) - attentionRank(stateOf(b.id).status) || b.updatedAt - a.updatedAt)
    const shown = new Set(attentionList.map((s) => s.id))
    const pinnedRest = orderPinnedSessions(
      pinnedOrder,
      sessions.filter((s) => s.pinned && !shown.has(s.id))
    )
    for (const s of pinnedRest) shown.add(s.id)
    const dayGroups = groupByDay([...sessions].filter((s) => !shown.has(s.id)).sort((a, b) => b.updatedAt - a.updatedAt))
    if (ready) {
      for (const s of attentionList) visibleOrder.push(s.id)
      if (pinnedRest.length > 0 && !collapsed.has('section:pinned')) {
        for (const s of pinnedRest) visibleOrder.push(s.id)
      }
      for (const entry of dayGroups) {
        if (entry.kind === 'earlier') pushPagedOrder('attention:earlier', entry.items, 10)
        else for (const s of entry.items) visibleOrder.push(s.id)
      }
    }
    const clearable = attentionList.some((s) => !belongsToAttention(stateOf(s.id).status))
    const dayLabel = (entry: (typeof dayGroups)[number]) =>
      entry.kind === 'today'
        ? t('time.today')
        : entry.kind === 'yesterday'
          ? t('time.yesterday')
          : entry.kind === 'weekday'
            ? d(entry.dayStart, { weekday: 'long' })
            : t('time.earlier')
    body = (
      <>
        <AttentionKeeper shell={shell} ids={attentionList.map((s) => s.id)} />
        <Section
          shell={shell}
          section="attention"
          label={t('sidebar.attention.section')}
          aggregate={summary(attentionList)}
          sticky
          collapsible={false}
          action={
            clearable && (
              <button
                type="button"
                className="soft-ring shrink-0 rounded-md text-xs font-normal text-primary hover:underline focus-visible:soft-ring-active"
                onClick={sidebar.clearRead}
              >
                {t('sidebar.attention.clearRead')}
              </button>
            )
          }
        >
          {attentionList.length ? (
            <div className="flex flex-col gap-px">
              {attentionList.map((s) => row(s, { secondary: prioritySecondary(s) }))}
            </div>
          ) : (
            <Empty>{t('sidebar.attention.empty')}</Empty>
          )}
        </Section>
        {pinnedRest.length > 0 && (
          <Section shell={shell} section="pinned" label={t('sidebar.pinned')} sticky>
            <div className="flex flex-col gap-px">
              {pinnedRest.map((s) => row(s, { secondary: prioritySecondary(s) }))}
            </div>
          </Section>
        )}
        {dayGroups.map((entry, index) => (
          <Section
            key={entry.key}
            shell={shell}
            section={entry.key}
            label={dayLabel(entry)}
            sticky
            collapsible={false}
          >
            {entry.kind === 'earlier' ? (
              paged(
                'attention:earlier',
                entry.items,
                10,
                { secondaryOf: prioritySecondary },
                index === dayGroups.length - 1
              )
            ) : (
              <div className="flex flex-col gap-px">
                {entry.items.map((s) => row(s, { secondary: prioritySecondary(s) }))}
              </div>
            )}
          </Section>
        ))}
      </>
    )
  } else if (mode === 'list') {
    // 单一列表（对齐 Codex list 模式）：隐藏项目区，直接呈「置顶 → 最近对话」平铺列表，触底自动加载。
    if (ready) {
      pushPinnedOrder()
      if (!collapsed.has('section:chats')) pushPagedOrder('list:chats', unpinned, 10)
    }
    body = (
      <>
        {pinnedSection}
        <Section
          shell={shell}
          section="chats"
          label={t('sidebar.recentChats')}
          aggregate={summary(unpinned)}
          action={
            <div className="flex shrink-0 items-center gap-1">
              <OrganizeMenu shell={shell} hasDevices={devices.length > 0} onViewArchived={() => app.sessionOperations.revealArchived()} />
              {newChatAction}
            </div>
          }
        >
          {unpinned.length ? paged('list:chats', unpinned, 10, {}, true) : <Empty>{t('sidebar.noChats')}</Empty>}
        </Section>
      </>
    )
  } else if (mode === 'device') {
    const localProjects = normalProjects.filter((p) => !onRemoteDevice(p)),
      localProjectIds = new Set(localProjects.map((p) => p.id)),
      localLoose = loose.filter((s) => !onRemoteDevice(s))
    if (ready) {
      pushPinnedOrder()
      if (!collapsed.has('section:device:local')) {
        for (const p of localProjects) pushProjectOrder(p)
        pushPagedOrder('device:local', localLoose, 10)
      }
    }
    body = (
      <>
        {pinnedSection}
        <Section
          shell={shell}
          section="device:local"
          label={t('sidebar.thisComputer')}
          aggregate={summary(unpinned.filter((s) => !onRemoteDevice(s) && (!s.projectId || localProjectIds.has(s.projectId))))}
          action={
            <div className="flex shrink-0 items-center gap-1">
              <OrganizeMenu shell={shell} hasDevices={devices.length > 0} onViewArchived={() => app.sessionOperations.revealArchived()} />
              <CreateProjectMenu shell={shell} />
              {newChatAction}
            </div>
          }
        >
          {localProjects.length || localLoose.length ? (
            <div className="flex flex-col gap-px">
              {renderSortableProjects(localProjects, localProjects, {
                inDeviceGroup: true,
                sortable: true,
                segmentKey: 'device:local'
              })}
              {paged('device:local', localLoose, 10, { tag: false })}
            </div>
          ) : (
            <Empty>{t('sidebar.noChats')}</Empty>
          )}
        </Section>
        {devices.map((device) => {
          const deviceProjects = normalProjects.filter((p) => p.device === device.serverId)
          const deviceProjectIds = new Set(deviceProjects.map((p) => p.id))
          const deviceSessions = unpinned.filter((s) => s.device === device.serverId)
          const deviceLoose = deviceSessions.filter((s) => !s.projectId)
          if (ready && !collapsed.has(`section:device:${device.serverId}`)) {
            for (const p of deviceProjects) pushProjectOrder(p)
            if (deviceLoose.length) pushPagedOrder(`device:${device.serverId}`, deviceLoose, 10)
          }
          return (
            <DeviceSection
              key={device.serverId}
              app={app}
              shell={shell}
              device={device}
              projects={deviceProjects}
              hasSessions={deviceSessions.length > 0}
              aggregate={summary(deviceSessions.filter((s) => !s.projectId || deviceProjectIds.has(s.projectId)))}
            >
              {renderSortableProjects(deviceProjects, deviceProjects, {
                inDeviceGroup: true,
                sortable: online(device.serverId),
                segmentKey: `device:${device.serverId}`
              })}
              {deviceLoose.length > 0 &&
                paged(`device:${device.serverId}`, deviceLoose, 10, { tag: false })}
            </DeviceSection>
          )
        })}
      </>
    )
  } else {
    // 按项目：本机与远程设备的项目同列（本机在前），「对话」放全部无项目的会话；组织菜单挂在分区头（对齐 Codex）。
    const filteredProjects = normalProjects.filter((p, index) => index < 5 || important(p))
    const limited = allProjects || normalProjects.length - filteredProjects.length <= 1 ? normalProjects : filteredProjects
    // 宿主项目顺序按设备独立维护（workspace.insertBefore），因此按设备分段支持同设备项目互拖，离线设备禁止拖拽。
    const projectSegments: { key: string; device: string | undefined; projects: Project[] }[] = []
    for (const project of limited) {
      const last = projectSegments[projectSegments.length - 1]
      if (last && last.device === project.device) last.projects.push(project)
      else projectSegments.push({ key: `projects:${project.device ?? 'local'}`, device: project.device, projects: [project] })
    }
    if (ready) {
      pushPinnedOrder()
      if (!collapsed.has('section:projects')) {
        for (const p of limited) pushProjectOrder(p)
      }
      if (!collapsed.has('section:chats')) {
        pushPagedOrder('chats', loose, 10)
      }
    }
    body = (
      <>
        {pinnedSection}
        <Section
          shell={shell}
          section="projects"
          label={t('sidebar.projects')}
          aggregate={summary(unpinned.filter((s) => !!s.projectId && normalProjectIds.has(s.projectId)))}
          action={
            <div className="flex shrink-0 items-center gap-1">
              <OrganizeMenu
                shell={shell}
                hasDevices={devices.length > 0}
                onViewArchived={() => app.sessionOperations.revealArchived()}
              />
              <CreateProjectMenu shell={shell} />
            </div>
          }
        >
          <div data-paged-list className="flex flex-col gap-px">
            {projectSegments.map((segment) =>
              renderSortableProjects(
                segment.projects,
                normalProjects.filter((p) => p.device === segment.device),
                {
                  sortable: online(segment.device),
                  segmentKey: segment.key
                }
              )
            )}
            {limited.length < normalProjects.length && (
              <Pager
                onClick={(container) => {
                  void animateListResizeAfter(
                    container,
                    () => flushSync(() => setAllProjects(true)),
                    () => Promise.resolve()
                  )
                }}
              />
            )}
          </div>
          {!normalProjects.length && <Empty>{t('sidebar.noProjects')}</Empty>}
        </Section>
        <Section
          shell={shell}
          section="chats"
          label={t('sidebar.chats')}
          aggregate={summary(loose)}
          action={
            <div className="flex shrink-0 items-center gap-1">
              <OrganizeMenu shell={shell} hasDevices={devices.length > 0} onViewArchived={() => app.sessionOperations.revealArchived()} />
              {newChatAction}
            </div>
          }
        >
          {loose.length ? paged('chats', loose, 10, {}, true) : <Empty>{t('sidebar.noStandaloneChats')}</Empty>}
        </Section>
      </>
    )
  }

  // 直接从渲染用的有序会话数据推导可见顺序并发布，替代挂在整棵列表上的 MutationObserver + querySelectorAll。
  const visibleOrderRef = useRef<readonly string[]>(visibleOrder)
  visibleOrderRef.current = visibleOrder
  const visibleOrderKey = visibleOrder.join('\n')
  useLayoutEffect(() => {
    sidebar.setOrder(visibleOrderRef.current)
  }, [sidebar, visibleOrderKey])

  const selected = sessions.filter((s) => selection.has(s.id))
  // 等配对的设备：底部出现「N 台设备等待配对」，是关掉配对对话框后找回验证码的入口。点击重新打开对话框，
  // 并把列表定位到那台设备（切到「按设备」、展开它的组），关掉对话框后组里第一行就是验证码。
  const waiting = devices.filter((device) => device.status.kind === 'pairing')
  const showPairing = (serverId: string) => {
    sidebar.revealDevice(serverId)
    sidebar.openPairing(serverId)
  }
  const attentionCount = sessions.filter((s) => {
    const state = stateOf(s.id)
    return !state.offline && countsForAttention(state.status)
  }).length
  return (
    <aside
      data-sidebar="sidebar"
      className="window-drag-region flex h-full min-h-0 flex-col px-1 pb-1 text-sidebar-foreground"
      aria-label={t('chatWorkspace.sessions')}
    >
      <div className="px-1 pb-1">
        <div className="app-shell-context-header">
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <img
              src={ftaiLogo}
              alt={t('common.appName')}
              className="app-shell-brand shrink-0 dark:brightness-0 dark:invert"
            />
            {SHOW_BETA_TAG && (
              <span className="rounded-full bg-muted px-1.5 py-px text-3xs font-medium">
                {t('sidebar.betaTag')}
              </span>
            )}
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            <AttentionToggle
              shell={shell}
              count={attentionCount}
              onActivate={contextPane ? () => shell.openHome() : undefined}
            />
            <Tip label={t('sidebar.search')} side="bottom">
              <Button
                variant="ghost"
                size="icon-xs"
                className="window-no-drag icon-button-tertiary rounded-md hover:bg-sidebar-row-fill-strong"
                aria-label={t('sidebar.search')}
                onClick={sidebar.openSearch}
              >
                <IconSearch className="size-4" />
              </Button>
            </Tip>
          </div>
        </div>
        <nav aria-label={t('sidebar.appNavigation')} className="window-no-drag flex flex-col gap-0.5">
          <button
            type="button"
            data-sidebar="menu-button"
            data-size="sm"
            data-active={newChatActive}
            data-feature-tip="rail:home"
            aria-current={newChatActive ? 'page' : undefined}
            className={`window-no-drag ${sidebarMenuButtonVariants({ size: 'sm' })} ${SIDEBAR_ROW_PADDING_X}`}
            onClick={() => sidebar.newChat()}
          >
            <IconEdit aria-hidden="true" />
            <span>{t('sidebar.newChat')}</span>
          </button>
          {primaryNav}
        </nav>
      </div>
      {/* 列表保留滚动与行交互，只占实际内容高度；列表外剩余空白沿用侧栏的原生拖窗区域。
          滚动条用覆盖式（ScrollArea）。外层是纵向 flex：滚动区按内容高度收缩、以剩余高度为上限，
          收缩后的高度是确定值，视口的 h-full 才能取到它并滚动（只写 max-h 时视口会撑到内容高度而滚不动）。
          滚出去的行仍压在标题栏上，所以只让滚动区自己退出拖窗，行本身不声明（window-no-drag-clip）。
          当 contextPane（已安排、主动助理）激活时，会话列表以 visibility: hidden 保活，切回首页无滚动回弹。 */}
      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          className="react-shell-sidebar-keepalive flex min-h-0 flex-1 flex-col"
          hidden={!!contextPane}
          {...(contextPane ? { inert: '', 'aria-hidden': true as const } : {})}
        >
          <ScrollArea
            className="window-no-drag-clip sidebar-scroll-mask mr-0.5 min-h-0"
            viewportRef={listViewport}
            data-scrolled={scrolled}
            data-sticky-sections={attentionOn ? 'true' : undefined}
            onScroll={(event) => {
              if (shell.store.getState().settingsOpen || contextPane) return
              const top = event.currentTarget.scrollTop
              sidebar.setScrollTop(top)
              setScrolled(top > 0)
            }}
          >
            {/* 顶部 8px 加上方头部的 4px，使一级导航区与首个分组头相隔 12px；分组间距 16px、分组头到首行 4px、行间 1px。 */}
            <div className="px-1 pt-2 pb-2 text-nav leading-5">
              {ready ? (
                <div className="flex flex-col gap-4">{body}</div>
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
        {contextPane && (
          <div className="react-shell-context-pane flex min-h-0 flex-1 flex-col overflow-hidden">
            {contextPane}
          </div>
        )}
      </div>
      {!contextPane && selected.length >= 2 && (
        <BatchBar shell={shell} ids={selected.map((s) => s.id)} allPinned={selected.every((s) => s.pinned)} />
      )}
      {/* 远程设备的入口在底部常驻栏的设备入口。只在有设备等配对时，侧栏底部、滚动区之外固定一行
          「N 台设备等待配对」，关掉配对对话框后从这里找回验证码；上方列表底部常驻的淡出遮罩已把它与列表分开，不另画分隔线。
          读不出加过的设备时也在这里说一声并给重试：这时侧栏没有设备组，不说的话像是设备都没了。 */}
      {!contextPane && devicesSupported && devicesUnreadable && (
        <div data-sidebar-footer className="flex flex-col gap-px px-1 pt-1">
          <div
            role="status"
            className={`flex h-7 items-center gap-2 ${SIDEBAR_ROW_PADDING_X} text-nav text-muted-foreground`}
            data-remote-devices-unreadable
          >
            <IconDevices2 className="size-4 shrink-0" aria-hidden />
            <span className="min-w-0 flex-1 truncate">{t('sidebar.remoteDevices.savedUnreadable')}</span>
            <Button variant="link" size="3xs" className="h-auto shrink-0 px-0 text-xs text-foreground" onClick={() => app.remoteDevices?.reload()}>
              {t('sidebar.remoteDevices.reload')}
            </Button>
          </div>
        </div>
      )}
      {!contextPane && devicesSupported && waiting.length > 0 && (
        <div data-sidebar-footer className="flex flex-col gap-px px-1 pt-1">
          <button
            type="button"
            data-sidebar="menu-button"
            data-size="sm"
            className={`window-no-drag ${sidebarMenuButtonVariants({ size: 'sm' })} ${SIDEBAR_ROW_PADDING_X} text-sidebar-foreground`}
            onClick={() => showPairing(waiting[0]!.serverId)}
          >
            <IconDevices2 />
            <span className="min-w-0 flex-1 truncate">
              {t('sidebar.remoteDevices.waiting', { count: n(waiting.length) }, waiting.length)}
            </span>
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-pending" />
          </button>
        </div>
      )}
      {footer}
    </aside>
  )
})
/** 把「需要处理」分区此刻显示的会话记下来，读过后仍留在分区里（见 sidebar store 的 attentionKept）。 */
function AttentionKeeper({ shell, ids }: { shell: ReactShell; ids: readonly string[] }) {
  const key = ids.join('\n')
  useEffect(() => {
    shell.sidebar.keepAttention(key ? key.split('\n') : [])
  }, [shell, key])
  return null
}

/**
 * 「按设备」里一台远程设备的分组：组头是设备名，行尾是新对话与设备菜单；没连上时组内第一行说明状态（连接中、等配对的验证码、失败原因），
 * 有上次同步的会话时再说明它们只是快照。组内先放这台设备的项目，再放它的无项目会话；置顶的在「置顶」组。
 */
function DeviceSection({
  app,
  shell,
  device,
  projects,
  hasSessions,
  aggregate: summary,
  children
}: {
  app: ReactApplication
  shell: ReactShell
  device: RemoteDeviceState
  projects: readonly Project[]
  hasSessions: boolean
  aggregate: Aggregate
  children: ReactNode
}) {
  const { t } = useCoreMessages(),
    [menu, setMenu] = useState(false)
  const name = useDeviceName(device)
  const ready = device.status.kind === 'ready'
  const empty = !projects.length && !hasSessions
  const reveal = `pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100`
  return (
    <Section
      shell={shell}
      section={`device:${device.serverId}`}
      label={name}
      icon={
        <Tip label={t(deviceHealthKey(deviceHealth(device.status)))}>
          <span className="inline-flex shrink-0 items-center pr-1">
            <DeviceStatusDot status={device.status} />
          </span>
        </Tip>
      }
      aggregate={summary}
      action={
        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu open={menu} onOpenChange={setMenu}>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-2xs"
                className={`text-muted-foreground hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground ${menu ? 'opacity-100' : reveal}`}
                aria-label={t('sidebar.remoteDevices.more', { device: name })}
              >
                <IconDots className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="start" className="min-w-44" style={opaqueMenuStyle}>
              <DropdownMenuItem disabled={!ready} onSelect={() => shell.sidebar.openRemoteProject(device.serverId)}>
                <IconFolderPlus className="size-4" />
                {t('sidebar.remoteDevices.newProject')}
                {/* 禁用时说明为什么，不只是灰掉 */}
                {!ready && <span className="ml-auto pl-3 text-xs">{t(deviceHealthKey(deviceHealth(device.status)))}</span>}
              </DropdownMenuItem>
              {!ready && (
                <DropdownMenuItem onSelect={() => app.remoteDevices?.retry(device.serverId)}>
                  <IconRefresh className="size-4" />
                  {t('sidebar.remoteDevices.reconnect')}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem className="text-destructive" onSelect={() => shell.sidebar.removeDevice(device.serverId)}>
                <IconTrash className="size-4" />
                {t('sidebar.remoteDevices.remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tip label={ready ? t('sidebar.newChat') : t('sidebar.remoteDevices.notConnected', { device: name })}>
            <Button
              variant="ghost"
              size="icon-2xs"
              className={`shrink-0 text-muted-foreground hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground ${reveal}`}
              aria-label={t('sidebar.remoteDevices.newChat', { device: name })}
              disabled={!ready}
              onClick={(event) => {
                event.stopPropagation()
                shell.sidebar.newChat(null, device.serverId)
              }}
            >
              <IconEdit className="size-3.5" />
            </Button>
          </Tip>
        </div>
      }
    >
      {!ready && (
        <div className={`${SIDEBAR_ROW_PADDING_X} py-1 text-nav leading-5 text-muted-foreground`} role="status">
          <DeviceProblem app={app} shell={shell} device={device} name={name} />
        </div>
      )}
      {!ready && !empty && (
        <div className={`${SIDEBAR_ROW_PADDING_X} py-1 text-nav leading-5 text-muted-foreground`}>
          {t('sidebar.remoteDevices.offlineCached')}
        </div>
      )}
      {!empty && <div className="flex flex-col gap-px">{children}</div>}
      {ready && empty && <Empty>{t('sidebar.remoteDevices.empty')}</Empty>}
    </Section>
  )
}

export function CreateProjectMenu({ shell, target }: { shell: ReactShell; target?: string }) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  return (
    <Tip label={t('sidebar.newProject')}>
      <span className="inline-flex shrink-0">
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            {/* 菜单打开时保持触发按钮可见并保留锚点；focus-visible 同时覆盖键盘访问，鼠标关闭后不残留常亮。 */}
            <Button
              variant="ghost"
              size="icon-2xs"
              className={`text-muted-foreground hover:bg-sidebar-row-fill-strong hover:text-sidebar-accent-foreground ${open ? 'opacity-100' : 'pointer-events-none opacity-0 group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100'}`}
              aria-label={t('sidebar.newProject')}
              disabled={!shell.sidebar.available}
            >
              <IconPlus className="size-3.5" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuItem className="gap-2" onSelect={() => shell.sidebar.openCreate(target)}>
              <IconFolderPlus className="size-4 shrink-0 text-muted-foreground" />
              <span>{t('sidebar.newBlankProject')}</span>
            </DropdownMenuItem>
            <DropdownMenuItem
              className="gap-2"
              onSelect={() => {
                void shell.sidebar.chooseFolder(target)
              }}
            >
              <IconFolderOpen className="size-4 shrink-0 text-muted-foreground" />
              <span>{t('sidebar.useExistingFolder')}</span>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </Tip>
  )
}
/** 分批列表的「展开显示」：只画纯文字，字号、颜色与缩进挂在行上。回调拿到所在的列表容器，给高度动画用。 */
function Pager({ onClick, nested = false }: { onClick(container: HTMLElement | null): void; nested?: boolean }) {
  const { t } = useCoreMessages()
  return (
    <div
      className={`flex items-center gap-3 py-1 text-nav leading-5 text-text-tertiary ${nested ? SIDEBAR_AUX_INDENT : SIDEBAR_ROW_PADDING_X}`}
    >
      <button
        type="button"
        className="soft-ring flex h-6 items-center rounded-md hover:text-foreground focus-visible:soft-ring-active"
        onClick={(event) => onClick(event.currentTarget.closest<HTMLElement>('[data-paged-list]'))}
      >
        {t('sidebar.expandItems')}
      </button>
    </div>
  )
}

const ProjectGroup = memo(function ProjectGroup({
  app,
  shell,
  project,
  open,
  sessions,
  split,
  featureGroupOpen,
  onToggleFeatureGroup,
  limit,
  onLoadMore,
  states,
  selection,
  currentId,
  device,
  offline,
  dragHandleProps
}: {
  app: ReactApplication
  shell: ReactShell
  project: Project
  open: boolean
  sessions: readonly Session[]
  split: ReturnType<typeof splitGroups> | null
  featureGroupOpen: Readonly<Record<string, boolean>>
  onToggleFeatureGroup(key: string, nextOpen: boolean): void
  limit: number
  onLoadMore(projectId: string): void
  states: ReadonlyMap<string, SessionState>
  selection: ReadonlySet<string>
  currentId: string | null
  /** 项目离开了它的设备组时的设备名（设备标）。 */
  device?: string
  /** 项目所在的远程设备没连上。 */
  offline: boolean
  dragHandleProps?: SidebarDragHandleProps
}) {
  const { t } = useCoreMessages()
  const stateOf = (id: string) => states.get(id) ?? IDLE_STATE
  const row = (session: Session) => {
    const state = stateOf(session.id)
    return (
      <SessionRow
        key={session.id}
        app={app}
        shell={shell}
        id={session.id}
        status={state.status}
        fallbackStatus={state.fallbackStatus}
        offline={state.offline}
        selected={selection.has(session.id)}
      />
    )
  }
  const looseItems = split ? split.loose : sessions
  const visibleLoose = visibleSlice(looseItems, limit, currentId ? (s) => s.id === currentId : undefined)
  return (
    <div data-project-group={project.id}>
      <ProjectRow
        app={app}
        shell={shell}
        project={project}
        open={open}
        device={device}
        offline={offline}
        aggregate={open ? null : aggregate(sessions.map((s) => stateOf(s.id)))}
        dragHandleProps={dragHandleProps}
      />
      {/* 展开区：行间 1px、顶部 1px、底部 8px，把相邻项目隔开 */}
      <Collapse open={open} className="pt-px pb-2">
        {sessions.length ? (
          <div data-paged-list className="flex flex-col gap-px">
            {split?.groups.map((entry) => {
              const gKey = `${entry.registration.serial}:${entry.group.id}`
              const gOpen =
                featureGroupOpen[gKey] ??
                entry.registration.feature.sessionGroups!.defaultOpen(entry.group.id)
              return (
                <FeatureGroup
                  key={gKey}
                  {...entry}
                  open={gOpen}
                  onToggle={(nextOpen) => onToggleFeatureGroup(gKey, nextOpen)}
                  row={row}
                />
              )
            })}
            {visibleLoose.map(row)}
            {visibleLoose.length < looseItems.length && (
              <Pager
                nested
                onClick={(container) => {
                  void animateListResizeAfter(
                    container,
                    () => flushSync(() => onLoadMore(project.id)),
                    () => Promise.resolve()
                  )
                }}
              />
            )}
          </div>
        ) : (
          <Empty nested>{t('sidebar.noChats')}</Empty>
        )}
      </Collapse>
    </div>
  )
})
// 注册表由 shell 直接提供，不经全局单例间接读取。
const shellRegistry = (shell: ReactShell) => shell.features.registry
interface GroupEntry {
  registration: FeatureRegistration
  group: FeatureSessionGroup
  sessions: Session[]
}
function splitGroups(sessions: readonly Session[], registrations: readonly FeatureRegistration[]) {
  const grouped = new Map<string, GroupEntry>(),
    loose: Session[] = []
  for (const session of sessions) {
    let claimed = false
    for (const registration of registrations) {
      const group = registration.feature.sessionGroups?.groupOf(session.id)
      if (!group) continue
      const key = `${registration.serial}:${group.id}`,
        entry = grouped.get(key)
      if (entry) entry.sessions.push(session)
      else grouped.set(key, { registration, group, sessions: [session] })
      claimed = true
      break
    }
    if (!claimed) loose.push(session)
  }
  return {
    loose,
    groups: [...grouped.values()]
      .sort((a, b) => b.group.createdAt - a.group.createdAt)
      .map((entry) => ({
        ...entry,
        sessions: entry.registration.feature.sessionGroups!.orderSessions(
          entry.group.id,
          entry.sessions
        )
      }))
  }
}
/** 组行由功能渲染、只拿到 groupId 与 open；包裹层接点击切换，组行内的操作按钮可 preventDefault 免于切换。 */
function FeatureGroup({
  registration,
  group,
  sessions,
  open,
  onToggle,
  row
}: GroupEntry & { open: boolean; onToggle(nextOpen: boolean): void; row(session: Session): ReactNode }) {
  const Row = registration.feature.sessionGroups!.row
  return (
    <div>
      <div
        onClick={(event) => {
          if (!event.defaultPrevented) onToggle(!open)
        }}
      >
        <Row groupId={group.id} open={open} />
      </div>
      <Collapse open={open}>
        <div className={`flex flex-col gap-px pt-px ${SIDEBAR_NESTED_INDENT}`}>
          {sessions.map(row)}
        </div>
      </Collapse>
    </div>
  )
}

/** 悬浮卡标题：点击变输入框，回车或失焦提交，Esc 取消；编辑态由卡片持有，用来锁住卡片不随指针离开收起。 */
function EditableTitle({
  title,
  rename,
  label,
  editing,
  setEditing
}: {
  title: string
  label: string
  rename(value: string): void
  editing: boolean
  setEditing(value: boolean): void
}) {
  const [draft, setDraft] = useState(title),
    cancel = useRef(false)
  if (!editing)
    return (
      <button
        type="button"
        className="min-w-0 flex-1 truncate rounded-md px-1.5 py-0.5 text-left text-sm font-medium hover:bg-accent"
        onClick={() => {
          setDraft(title)
          cancel.current = false
          setEditing(true)
        }}
      >
        {title}
      </button>
    )
  return (
    <input
      autoFocus
      aria-label={label}
      value={draft}
      className="min-w-0 flex-1 rounded-md bg-accent px-1.5 py-0.5 text-sm font-medium outline-none"
      onFocus={(event) => event.currentTarget.select()}
      onChange={(event) => setDraft(event.target.value)}
      onClick={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          cancel.current = true
          setEditing(false)
        }
        if (event.key === 'Enter') {
          event.preventDefault()
          event.stopPropagation()
          event.currentTarget.blur()
        }
      }}
      onBlur={() => {
        setEditing(false)
        if (!cancel.current && draft.trim() && draft.trim() !== title) rename(draft.trim())
      }}
    />
  )
}
/**
 * 项目与会话共用的悬浮信息卡：hover 整行 500ms 打开、离开 120ms 关闭。
 * 只有标题内联编辑时锁住卡片，点置顶、路径等按钮后指针移开照常收起。
 */
function InfoCard({
  children,
  title,
  rename,
  label,
  detail,
  onOpen,
  accessory,
  side = 'right',
  align = 'start',
  sideOffset,
  blocked = false
}: {
  children: ReactElement
  title: string
  rename(value: string): void
  label: string
  detail: ReactNode
  accessory?: ReactNode
  onOpen?(): void
  side?: HoverCardSide
  align?: HoverCardAlign
  sideOffset?: number
  /**
   * 行的菜单开着：不弹卡片。否则右键后指针停在行上，延时到了卡片会压到菜单上面，Esc 先关的是卡片，菜单关不掉。
   */
  blocked?: boolean
}) {
  const [open, setOpen] = useState(false),
    [editing, setEditing] = useState(false)
  return (
    <HoverCard
      openDelay={500}
      closeDelay={120}
      open={!blocked && (open || editing)}
      onOpenChange={(value) => {
        if (value && blocked) return
        setOpen(value)
        if (value) onOpen?.()
      }}
    >
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side={side} align={align} sideOffset={sideOffset} className="w-60 p-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <EditableTitle
            title={title}
            rename={rename}
            label={label}
            editing={editing}
            setEditing={setEditing}
          />
          {accessory}
        </div>
        {detail}
      </HoverCardContent>
    </HoverCard>
  )
}
function ProjectHoverCardDetail({
  app,
  shell,
  project
}: {
  app: ReactApplication
  shell: ReactShell
  project: Project
}) {
  const { t, n } = useCoreMessages()
  const count = useStore(app.workspace.store, (state) => {
    let total = 0
    for (let i = 0; i < state.sessionIds.length; i++) {
      const s = state.sessions.get(state.sessionIds[i]!)
      if (s && s.projectId === project.id && !s.pending && !s.archived) total += 1
    }
    return total
  })
  const homeDir = useStore(shell.sidebar.store, (state) => state.homeDir)
  const folderPath = project.folderPath?.trim()
  return (
    <dl className="grid grid-cols-[auto_1fr] items-baseline gap-x-3 gap-y-1 px-1.5 text-xs">
      <dt className="text-muted-foreground">{t('sidebar.projectCard.conversations')}</dt>
      <dd className="tabular-nums">{n(count)}</dd>
      {folderPath && onRemoteDevice(project) && (
        <>
          <dt className="text-muted-foreground">{t('sidebar.projectCard.folder')}</dt>
          <dd className="break-all font-mono">{folderPath}</dd>
        </>
      )}
      {folderPath && !onRemoteDevice(project) && (
        <>
          <dt className="text-muted-foreground">{t('sidebar.projectCard.folder')}</dt>
          <dd>
            <button
              type="button"
              className="group/path -mx-1 -my-0.5 flex w-[calc(100%+0.5rem)] items-start gap-1.5 rounded-md px-1 py-0.5 text-left hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
              aria-label={t('sidebar.revealProjectInFinder')}
              onClick={() => {
                void shell.sidebar.reveal(project.id)
              }}
            >
              <span className="min-w-0 flex-1 break-all font-mono">
                {displayWorkspaceFilePath(folderPath, { homeDir })}
              </span>
              {/* 常驻占位避免 hover 时路径重新计算宽度产生横向跳动 */}
              <IconExternalLink className="mt-0.5 size-3 shrink-0 text-muted-foreground opacity-0 group-hover/path:opacity-100 group-focus-visible/path:opacity-100" />
            </button>
          </dd>
        </>
      )}
    </dl>
  )
}

/**
 * 项目悬浮卡片：侧栏项目行与聊天顶栏的项目图标共用。
 * 标题可内联改名，右侧置顶；信息区是对话数（不含草稿与归档）与可点开访达的文件夹路径。
 * 详情延迟至卡片真正打开时才挂载订阅，关闭态不扫描 workspace.store。
 */
export function ProjectHoverCard({
  app,
  shell,
  project,
  side = 'right',
  align = 'start',
  sideOffset = 4,
  blocked,
  children
}: {
  app: ReactApplication
  shell: ReactShell
  project: Project
  side?: HoverCardSide
  align?: HoverCardAlign
  sideOffset?: number
  /** 见 InfoCard 的 blocked。 */
  blocked?: boolean
  children: ReactElement
}) {
  const { t } = useCoreMessages()
  return (
    <InfoCard
      side={side}
      align={align}
      sideOffset={sideOffset}
      blocked={blocked}
      accessory={
        <Tip label={t(project.pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')}>
          <Button
            variant="ghost"
            size="icon-2xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={t(project.pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')}
            onClick={() => {
              void shell.sidebar.togglePin(project.id)
            }}
          >
            {project.pinned ? (
              <IconPinnedFilled className="size-3.5 text-primary" />
            ) : (
              <IconPinned className="size-3.5" />
            )}
          </Button>
        </Tip>
      }
      title={project.name}
      label={t('sidebar.renameProject')}
      rename={(name) => {
        void shell.sidebar.renameProject(project.id, name)
      }}
      detail={<ProjectHoverCardDetail app={app} shell={shell} project={project} />}
    >
      {children}
    </InfoCard>
  )
}
const ProjectRow = memo(function ProjectRow({
  app,
  shell,
  project,
  open,
  device,
  offline,
  aggregate: summary,
  dragHandleProps
}: {
  app: ReactApplication
  shell: ReactShell
  project: Project
  open: boolean
  device?: string
  offline: boolean
  aggregate: Aggregate
  dragHandleProps?: SidebarDragHandleProps
}) {
  const { t } = useCoreMessages(),
    [menu, setMenu] = useState(false),
    openedByContext = useRef(false)
  const dragging = useSidebarDragging()
  return (
    <div
      className={`group/menu-item relative ${offline ? 'opacity-50' : ''}`}
      data-project-row={project.id}
      onContextMenu={(event) => {
        // 右键等价于点击「更多」：只切换同一个菜单，锚点与位置完全一致。
        event.preventDefault()
        event.stopPropagation()
        openedByContext.current = true
        setMenu(true)
      }}
    >
      <ProjectHoverCard app={app} shell={shell} project={project} blocked={menu || dragging}>
        <button
          type="button"
          data-sidebar="menu-button"
          data-size="sm"
          className={`${sidebarRowClass} ${dragging ? '' : 'group-hover/menu-item:pr-14 group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:pr-14'} ${menu ? 'pr-14' : ''}`}
          aria-expanded={open}
          onClick={() => shell.sidebar.toggle(`project:${project.id}`)}
          {...dragHandleProps}
        >
          {open ? <IconFolderOpen /> : <IconFolder />}
          {/* 名称按内容宽度排布；空间不足时先压缩名称触发溢出滚动 */}
          <span className="min-w-0 text-left">
            <OverflowLabel text={project.name} />
          </span>
          {device && <DeviceTag device={device} />}
          {/* 收起时的聚合：hover 或键盘聚焦行内按钮时让位给行内操作 */}
          {summary && !offline && (
            <span
              className={`ml-auto flex shrink-0 items-center ${dragging ? '' : 'group-hover/menu-item:hidden group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:hidden'} ${menu ? 'hidden' : ''}`}
            >
              <AggregateMark value={summary} />
            </span>
          )}
        </button>
      </ProjectHoverCard>
      {/* 右侧锚点始终保留几何位置：菜单关闭动画结束前若卸载，弹层会失去参照跳到视口左上角。 */}
      <div
        data-row-actions=""
        className={`absolute right-1 top-1/2 flex -translate-y-1/2 items-center gap-1.5 ${dragging ? 'pointer-events-none opacity-0' : menu ? 'opacity-100' : 'pointer-events-none opacity-0 group-hover/menu-item:pointer-events-auto group-hover/menu-item:opacity-100 has-[:focus-visible]:pointer-events-auto has-[:focus-visible]:opacity-100'}`}
      >
        <DropdownMenu open={menu} onOpenChange={setMenu}>
          <DropdownMenuTrigger asChild>
            <RowButton
              className="size-5"
              aria-label={t('sidebar.more')}
              onPointerDown={() => {
                openedByContext.current = false
              }}
            >
              <IconDots className="size-3.5" />
            </RowButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            side="bottom"
            align="start"
            className="min-w-44"
            style={opaqueMenuStyle}
            onCloseAutoFocus={(event) => {
              if (openedByContext.current) {
                openedByContext.current = false
                event.preventDefault()
              }
            }}
          >
            {!onRemoteDevice(project) && (
              <DropdownMenuItem
                onSelect={() => {
                  void shell.sidebar.reveal(project.id)
                }}
              >
                <IconFolderOpen className="size-4" />
                {t('sidebar.revealProjectInFinder')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() => {
                void shell.sidebar.togglePin(project.id)
              }}
            >
              <IconPinned className="size-4" />
              {t(project.pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={offline} onSelect={() => shell.sidebar.openRename(project.id)}>
              <IconPencil className="size-4" />
              {t('sidebar.renameProject')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={offline}
              onSelect={() => {
                void shell.sidebar.requestArchive(project.id)
              }}
            >
              <IconArchive className="size-4" />
              {t('sidebar.archiveProjectChats')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive"
              disabled={offline}
              onSelect={() => {
                void shell.sidebar.requestArchive(project.id, true)
              }}
            >
              <IconTrash className="size-4" />
              {t('sidebar.remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Tip label={t('sidebar.newChat')}>
          <RowButton
            className="size-5"
            aria-label={t('sidebar.newChat')}
            disabled={offline}
            onClick={() => shell.sidebar.newChat(project.id)}
          >
            <IconEdit className="size-3.5" />
          </RowButton>
        </Tip>
      </div>
    </div>
  )
})

/**
 * 会话行（对齐 Codex）：状态由侧栏统一算好传进来（一行只显示一种，待输入在当前选中行隐藏，定时任务仅空闲时补位，不画工作树图标与悬浮卡）。
 * 点击打开；当前激活行双击标题重命名；Shift 点击选范围、⌘/Ctrl 点击增减一行；hover 显示置顶与归档，更多操作走右键菜单，多选时右键选中行开批量菜单。
 */
const SessionRow = memo(function SessionRow({
  app,
  shell,
  id,
  topLevel = false,
  status,
  fallbackStatus,
  offline,
  selected,
  device,
  secondary,
  dragHandleProps
}: {
  app: ReactApplication
  shell: ReactShell
  id: string
  topLevel?: boolean
  status: SessionStatus
  fallbackStatus?: SessionStatus
  /** 所在的远程设备没连上：半透明、不显示状态、行内操作不可用、不能被多选。 */
  offline: boolean
  selected: boolean
  /** 会话离开了它的设备组时的设备名（设备标）。 */
  device?: string
  /** 「需要处理」视图里的第二行副文本（项目/来源上下文）。 */
  secondary?: string
  dragHandleProps?: SidebarDragHandleProps
}) {
  const { t } = useCoreMessages(),
    session = useStore(app.workspace.store, (state) => state.sessions.get(id)),
    [rename, setRename] = useState(false),
    [menuOpen, setMenuOpen] = useState(false),
    wasInactiveOnClick = useRef(false)
  const dragging = useSidebarDragging()
  const sidebar = shell.sidebar
  const isSelected = useStore(app.workspace.store, (state) => state.currentSessionId === id)
  const task = useStore(shell.sidebar.store, (state) =>
    state.tasks.some((task) => task.sessionId === id && task.status === 'active')
  )
  // 有控制端（手机或另一台电脑）正开着这个会话：取驱动它的功能名作提示。判定同审批路由的 sessionDriver，
  // 驱动的会话变了由功能显式 invalidate，注册表随之通知
  const driver = useStore(shell.features.registry.store, (state) =>
    state.registrations.find(({ feature }) => feature.sessionDriver?.drives(id))?.feature.name() ?? null
  )
  // 功能建的会话（`sessionMark`）：空闲时在行尾画功能的小图标，同已安排对话的时钟
  const mark = useStore(shell.features.registry.store, (state) =>
    state.registrations.find(({ feature }) => feature.sessionMark?.marks(id))?.feature.sessionMark ?? null
  )
  // 右键菜单真正打开时再读取多选集合，避免多选每勾选一行就唤醒全部已选行重渲染。
  const batchSelection = menuOpen ? sidebar.store.getState().selection : null
  const batch =
    batchSelection && batchSelection.size >= 2 && batchSelection.has(id)
      ? [...batchSelection]
      : null
  const pendingAction = useStore(app.sessionOperations.store, (state) => state.pending.get(id))
  const archiving = pendingAction === 'archive'
  const deleting = pendingAction === 'delete'
  useStore(app.workspace.store, (state) => state.operatingSessionIds.has(id))
  // 置顶、归档能否操作还看应用是否就绪；冷启动时列表先于就绪渲染，不订阅它按钮会一直停在禁用。
  useStore(app.store, (state) => state.phase)
  // 仅当前选中的行才关注设置页、核心视图与功能视图状态，非选中行切换页面时 isActive 恒为 false、不重渲染。
  // 切到「插件」「自选」等顶层页面时侧栏保持常驻，必须同时确认 coreView === 'chat' 才高亮当前会话行。
  const inChat = useStore(shell.store, (state) => isSelected && !state.settingsOpen && state.coreView === 'chat'),
    hasView = useStore(shell.features.store, (state) => isSelected && !!state.view)
  if (!session) return null
  const isActive = inChat && !hasView
  // 没连上的设备上的会话不显示状态；当前激活行隐藏「待输入」药丸并回落到次优状态（对齐 Codex）。
  const shownStatus: SessionStatus = offline
    ? 'idle'
    : isActive && status === 'question'
      ? (fallbackStatus ?? 'idle')
      : status
  const canPin = !offline && app.sessionOperations.canOperate(id, 'pin')
  const canArchive = !offline && !archiving && !deleting && app.sessionOperations.canRequestArchive(id)
  const canDelete = !offline && !archiving && !deleting && app.sessionOperations.canRequestDelete(id)
  const canRename = !offline && app.sessionOperations.canOperate(id, 'rename')
  const showScheduled = shownStatus === 'idle' && task
  const showMark = shownStatus === 'idle' && !task && mark
  const trailing = !!device || !!driver || shownStatus !== 'idle' || showScheduled || !!showMark
  return (
    <ContextMenu open={menuOpen} onOpenChange={setMenuOpen}>
      <ContextMenuTrigger asChild disabled={offline}>
        <div
          data-session-row={id}
          data-selected={selected || undefined}
          className={`group/menu-item relative isolate ${offline ? 'opacity-50' : ''}`}
        >
          {/* 多选的标记：垫在行按钮下面的一层淡主题色（isolate 内 -z-10，不盖住文字），与当前会话的强档 scrim 区分 */}
          {selected && <span aria-hidden className="pointer-events-none absolute inset-0 -z-10 rounded-md bg-primary/10 group-hover/menu-item:bg-primary/15" />}
          <button
            type="button"
            data-sidebar="menu-button"
            data-size="sm"
            data-active={isActive}
            data-multiline={secondary ? 'true' : undefined}
            aria-current={isActive ? 'page' : undefined}
            className={cn(
              sidebarRowClass,
              secondary && 'h-auto min-h-[var(--app-shell-context-row-height)] items-start py-1.5'
            )}
            onClick={(event) => {
              if (event.shiftKey) {
                event.preventDefault()
                sidebar.select(id, 'range')
                return
              }
              if (isMac ? event.metaKey : event.ctrlKey) {
                event.preventDefault()
                sidebar.select(id, 'toggle')
                return
              }
              if (event.detail === 1) wasInactiveOnClick.current = !isActive
              sidebar.clearSelection()
              app.chatNavigation.openSession(id)
            }}
            onDoubleClick={(event) => {
              const blocked = wasInactiveOnClick.current
              wasInactiveOnClick.current = false
              if (blocked || !isActive || !canRename) return
              if (!(event.target as Element | null)?.closest('[data-session-title]')) return
              event.preventDefault()
              setRename(true)
            }}
            {...dragHandleProps}
          >
            {/* 项目内会话保留空槽维持相对项目标题的缩进；顶层会话直接从 16px 基准线起笔。 */}
            {!topLevel && (
              <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden />
            )}
            <span
              className={`min-w-0 flex-1 ${secondary ? 'flex flex-col gap-0.5 text-left' : ''} ${dragging ? '' : 'group-hover/menu-item:pr-11 group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:pr-11'}`}
            >
              <span data-session-title className="block min-w-0">
                <OverflowLabel text={session.title} />
              </span>
              {secondary && (
                <span data-session-secondary className="block truncate text-xs leading-4 text-text-tertiary">
                  {secondary}
                </span>
              )}
            </span>
            {/* 行尾：设备标、「打开着」标记、单个最高优先级状态（空闲且绑着定时任务时才补时钟图标）。hover 或行内按钮获键盘焦点时让位给置顶与归档。 */}
            {trailing && (
              <span
                className={`flex shrink-0 items-center gap-1 text-muted-foreground ${dragging ? '' : 'group-hover/menu-item:hidden group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:hidden'} ${secondary ? 'mt-0.5' : ''}`}
              >
                {device && <DeviceTag device={device} />}
                {driver && <DrivenMark feature={driver} />}
                {shownStatus !== 'idle' ? (
                  <StatusMark status={shownStatus} />
                ) : (
                  showScheduled && (
                    <Tip label={t('sidebar.scheduledChat')}>
                      <span
                        className="flex size-4 shrink-0 items-center justify-center"
                        aria-label={t('sidebar.scheduledChat')}
                      >
                        <IconClock className="size-3" />
                      </span>
                    </Tip>
                  )
                )}
                {showMark && (
                  <Tip label={showMark.label()}>
                    <span className="flex size-4 shrink-0 items-center justify-center" aria-label={showMark.label()}>
                      <showMark.icon className="size-3" />
                    </span>
                  </Tip>
                )}
              </span>
            )}
          </button>
          {/* 行内按钮（对齐 Codex）：仅保留置顶与归档，更多操作走右键菜单。 */}
          <div
            data-row-actions=""
            className={`${trailingActions} ${dragging ? 'pointer-events-none opacity-0' : trailingHidden} ${secondary ? 'top-1.5' : 'top-1/2 -translate-y-1/2'}`}
            onDoubleClick={(event) => event.stopPropagation()}
          >
            <Tip label={t(session.pinned ? 'sidebar.unpinChat' : 'sidebar.pinChat')}>
              <RowButton
                className="size-4.5"
                aria-label={t(session.pinned ? 'sidebar.unpinChat' : 'sidebar.pinChat')}
                disabled={!canPin}
                onClick={(event) => {
                  event.stopPropagation()
                  void app.sessionOperations.setPinned(id, !session.pinned)
                }}
              >
                {/* 同形图钉：已置顶为 filled 加主题色，未置顶为描边，靠实心与否区分 */}
                {session.pinned ? (
                  <IconPinnedFilled className="size-3 text-primary" />
                ) : (
                  <IconPinned className="size-3 text-muted-foreground" />
                )}
              </RowButton>
            </Tip>
            <Tip label={t('sidebar.archiveChat')}>
              <RowButton
                className="size-4.5"
                aria-label={t('sidebar.archiveChat')}
                disabled={!canArchive}
                onClick={(event) => {
                  event.stopPropagation()
                  void app.sessionOperations.requestArchive(id)
                }}
              >
                {archiving ? (
                  <IconLoader2 className="size-3 animate-spin" />
                ) : (
                  <IconArchive className="size-3" />
                )}
              </RowButton>
            </Tip>
          </div>
          {rename && (
            <RenameSessionDialog
              app={app}
              id={id}
              title={session.title}
              close={() => setRename(false)}
            />
          )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="min-w-44" style={opaqueMenuStyle}>
        {batch ? (
          <BatchMenuItems app={app} shell={shell} ids={batch} />
        ) : (
          <>
            <ContextMenuItem disabled={!canRename} onSelect={() => setRename(true)}>
              <IconPencil className="size-4" />
              {t('sidebar.renameChat')}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canPin}
              onSelect={() => {
                void app.sessionOperations.setPinned(id, !session.pinned)
              }}
            >
              <IconPinned className="size-4" />
              {t(session.pinned ? 'sidebar.unpinChat' : 'sidebar.pinChat')}
            </ContextMenuItem>
            {/* 宿主不记已读的会话（旧版远程设备、还没建出来的新对话）没有这一项可用 */}
            <ContextMenuItem
              disabled={offline || !session.readState}
              onSelect={() => sidebar.markUnread(id, !isUnread(session.readState))}
            >
              {isUnread(session.readState) ? <IconMailOpened className="size-4" /> : <IconMail className="size-4" />}
              {t(isUnread(session.readState) ? 'sidebar.markRead' : 'sidebar.markUnread')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!canArchive}
              onSelect={() => {
                void app.sessionOperations.requestArchive(id)
              }}
            >
              <IconArchive className="size-4" />
              {t('sidebar.archiveChat')}
            </ContextMenuItem>
            <ContextMenuItem
              className="text-destructive"
              disabled={!canDelete}
              onSelect={() => {
                void app.sessionOperations.requestDelete(id)
              }}
            >
              <IconTrash className="size-4" />
              {t('sidebar.deleteChat')}
            </ContextMenuItem>
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  )
})

/** 选中多条时右键的批量菜单：同批量栏的置顶、已读、归档与删除。 */
function BatchMenuItems({ app, shell, ids }: { app: ReactApplication; shell: ReactShell; ids: readonly string[] }) {
  const { t, n } = useCoreMessages()
  const allPinned = ids.every((id) => app.workspace.getSession(id)?.pinned)
  const count = { count: n(ids.length) }
  return (
    <>
      <ContextMenuItem onSelect={() => void shell.sidebar.batchPin(ids)}>
        <IconPinned className="size-4" />
        {t(allPinned ? 'sidebar.batch.menuUnpin' : 'sidebar.batch.menuPin', count)}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => shell.sidebar.batchRead(ids)}>
        <IconMailOpened className="size-4" />
        {t('sidebar.batch.menuRead', count)}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => void shell.sidebar.requestBatchArchive(ids)}>
        <IconArchive className="size-4" />
        {t('sidebar.batch.menuArchive', count)}
      </ContextMenuItem>
      <ContextMenuItem className="text-destructive" onSelect={() => void shell.sidebar.requestBatchDelete(ids)}>
        <IconTrash className="size-4" />
        {t('sidebar.batch.menuDelete', count)}
      </ContextMenuItem>
    </>
  )
}

/** 拖拽中的单行浮层预览：项目即使处于展开态也仅呈现紧凑单行头，避免拖着大块列表遮挡落位。 */
function ProjectDragOverlay({ name, open, device }: { name: string; open: boolean; device?: string }) {
  return (
    <div
      data-drag-overlay="project"
      className={`${sidebarRowClass} pointer-events-none select-none cursor-grabbing border border-border/80 bg-popover text-sidebar-accent-foreground shadow-md`}
    >
      {open ? <IconFolderOpen /> : <IconFolder />}
      <span className="min-w-0 truncate text-left">{name}</span>
      {device && <DeviceTag device={device} />}
    </div>
  )
}

function SessionDragOverlay({ title, device }: { title: string; device?: string }) {
  return (
    <div
      data-drag-overlay="session"
      className={`${sidebarRowClass} pointer-events-none select-none cursor-grabbing border border-border/80 bg-popover text-sidebar-accent-foreground shadow-md`}
    >
      <span className="min-w-0 flex-1 truncate text-left">{title}</span>
      {device && <DeviceTag device={device} />}
    </div>
  )
}
