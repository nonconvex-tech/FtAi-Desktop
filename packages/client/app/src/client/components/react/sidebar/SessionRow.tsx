import { memo, useRef, useState } from 'react'
import { useStore } from 'zustand'
import {
  IconArchive,
  IconClock,
  IconLoader2,
  IconMail,
  IconMailOpened,
  IconPencil,
  IconPinned,
  IconPinnedFilled,
  IconTrash
} from '@tabler/icons-react'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { isMac } from '@/lib/platform-info'
import { isUnread, type SessionStatus } from '@/lib/sidebar-sessions'
import { cn } from '@/lib/utils'
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from '../ui/ContextMenu'
import { OverflowLabel } from './OverflowLabel'
import { RenameSessionDialog } from './SidebarDialogs'
import { DeviceTag, DrivenMark, RowActions, RowButton, StatusMark, Tip } from './SidebarParts'
import { SidebarRow } from './SidebarRow'
import { useSidebarDragging, type SidebarDragHandleProps } from './SidebarSortable'

/**
 * 会话行（对齐 Codex）：状态由列表结构给出（一行只显示一种，待输入在当前选中行隐藏，定时任务仅空闲时补位，不画工作树图标与悬浮卡）。
 * 点击打开；当前激活行双击标题重命名；Shift 点击选范围、⌘/Ctrl 点击增减一行；hover 显示置顶与归档，更多操作走右键菜单，多选时右键选中行开批量菜单。
 */
export const SessionRow = memo(function SessionRow({
  app,
  shell,
  id,
  nested = false,
  status,
  fallbackStatus,
  offline,
  device,
  projectName,
  dragHandleProps
}: {
  app: ReactApplication
  shell: ReactShell
  id: string
  /** 列在项目里：标题缩进到项目名下面。 */
  nested?: boolean
  status: SessionStatus
  fallbackStatus?: SessionStatus
  /** 所在的远程设备没连上：半透明、不显示状态、行内操作不可用、不能被多选。 */
  offline: boolean
  /** 会话离开了它的设备组时，所在设备的 serverId（设备标）。 */
  device?: string
  /** 「需要处理」视图的副行，见 SessionEntry。 */
  projectName?: string | null
  dragHandleProps?: SidebarDragHandleProps
}) {
  const { t } = useCoreMessages(),
    session = useStore(app.workspace.store, (state) => state.sessions.get(id)),
    [rename, setRename] = useState(false),
    [menuOpen, setMenuOpen] = useState(false),
    wasInactiveOnClick = useRef(false)
  const dragging = useSidebarDragging()
  const sidebar = shell.sidebar
  const secondary = projectName === undefined ? undefined : projectName || t('sidebar.chats')
  const selected = useStore(sidebar.store, (state) => state.selection.has(id))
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
          <SidebarRow
            active={isActive}
            multiline={!!secondary}
            overflow="none"
            className={cn(
              // 右键菜单打开时 Radix 会把 data-state 放在触发器的外层，且菜单模态期间指针事件被禁用，
              // hover 会失效；这里按外层打开态保留与 hover 相同的灰底，当前会话仍由 data-active 的强档覆盖。
              !isActive &&
                'group-data-[state=open]/menu-item:bg-sidebar-row-fill group-data-[state=open]/menu-item:text-sidebar-accent-foreground'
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
            {nested && (
              <span className="flex size-4 shrink-0 items-center justify-center" aria-hidden />
            )}
            <span
              className={`min-w-0 flex-1 ${secondary ? 'flex flex-col gap-0.5 text-left' : ''} ${dragging ? '' : 'group-hover/menu-item:pr-11 group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:pr-11'}`}
            >
              <span data-session-title className="block min-w-0">
                <OverflowLabel text={session.title} />
              </span>
              {secondary && (
                <span data-session-secondary className="block truncate text-xs leading-4 text-tertiary">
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
          </SidebarRow>
          {/* 行内按钮（对齐 Codex）：仅保留置顶与归档，更多操作走右键菜单。 */}
          <RowActions
            className={`gap-0.5 ${secondary ? 'top-1.5' : 'top-1/2 -translate-y-1/2'}`}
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
          </RowActions>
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
      <ContextMenuContent>
        {batch ? (
          <BatchMenuItems app={app} shell={shell} ids={batch} />
        ) : (
          <>
            <ContextMenuItem disabled={!canRename} onSelect={() => setRename(true)}>
              <IconPencil />
              {t('sidebar.renameChat')}
            </ContextMenuItem>
            <ContextMenuItem
              disabled={!canPin}
              onSelect={() => {
                void app.sessionOperations.setPinned(id, !session.pinned)
              }}
            >
              <IconPinned />
              {t(session.pinned ? 'sidebar.unpinChat' : 'sidebar.pinChat')}
            </ContextMenuItem>
            {/* 宿主不记已读的会话（旧版远程设备、还没建出来的新对话）没有这一项可用 */}
            <ContextMenuItem
              disabled={offline || !session.readState}
              onSelect={() => sidebar.markUnread(id, !isUnread(session.readState))}
            >
              {isUnread(session.readState) ? <IconMailOpened /> : <IconMail />}
              {t(isUnread(session.readState) ? 'sidebar.markRead' : 'sidebar.markUnread')}
            </ContextMenuItem>
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={!canArchive}
              onSelect={() => {
                void app.sessionOperations.requestArchive(id)
              }}
            >
              <IconArchive />
              {t('sidebar.archiveChat')}
            </ContextMenuItem>
            <ContextMenuItem
              variant="destructive"
              disabled={!canDelete}
              onSelect={() => {
                void app.sessionOperations.requestDelete(id)
              }}
            >
              <IconTrash />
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
        <IconPinned />
        {t(allPinned ? 'sidebar.batch.menuUnpin' : 'sidebar.batch.menuPin', count)}
      </ContextMenuItem>
      <ContextMenuItem onSelect={() => shell.sidebar.batchRead(ids)}>
        <IconMailOpened />
        {t('sidebar.batch.menuRead', count)}
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onSelect={() => void shell.sidebar.requestBatchArchive(ids)}>
        <IconArchive />
        {t('sidebar.batch.menuArchive', count)}
      </ContextMenuItem>
      <ContextMenuItem variant="destructive" onSelect={() => void shell.sidebar.requestBatchDelete(ids)}>
        <IconTrash />
        {t('sidebar.batch.menuDelete', count)}
      </ContextMenuItem>
    </>
  )
}
