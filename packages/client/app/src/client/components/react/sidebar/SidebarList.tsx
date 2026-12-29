import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useStore } from 'zustand'
import {
  IconAdjustmentsHorizontal,
  IconArchive,
  IconChevronDown,
  IconDots,
  IconEdit,
  IconFolder,
  IconFolderOpen,
  IconFolderPlus,
  IconPlus,
  IconRefresh,
  IconTrash
} from '@tabler/icons-react'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import { reconnectDevice } from '@/stores/react/device-chats'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { useDeviceName } from '@/composables/react/useRemoteDevice'
import { useRemoteDevicesState } from '@/composables/react/useSessionStates'
import { withListResize } from '@/lib/list-resize-motion'
import { cn } from '@/lib/utils'
import { deviceHealth } from '@/lib/remote-device-status'
import type { GroupEntry, ProjectEntry, SessionEntry, SidebarBlock, SidebarMore, SidebarSection } from '@/lib/sidebar-list'
import type { PinnedItemKey } from '@/lib/sidebar-order'
import type { SidebarOrganization } from '@/lib/sidebar-sessions'
import { DeviceProblem, DeviceStatusDot, deviceHealthKey } from '../remote/DeviceStatus'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/DropdownMenu'
import { SIDEBAR_AUX_INDENT, SIDEBAR_NESTED_INDENT, SIDEBAR_ROW_PADDING_X } from './indent'
import { ProjectRow } from './ProjectRow'
import { SessionRow } from './SessionRow'
import { DeviceTag, HeadingButton, StatusMark, Tip } from './SidebarParts'
import { sidebarRowVariants } from './SidebarRow'
import { SidebarSectionButton, SidebarSectionTitle } from './SidebarSectionTitle'
import { SidebarSortableItem, SidebarSortableList, type SidebarDragHandleProps } from './SidebarSortable'
import { SlotErrorBoundary } from '../SlotErrorBoundary'

/** 普通分区的标题、空状态与行尾操作。「置顶」没有内容时整个不出现，行尾也没有操作。 */
const PLAIN_SECTIONS: Record<
  'pinned' | 'projects' | 'chats' | 'recent' | 'local',
  { label: string; empty?: string; actions?: { newProject?: boolean; newChat?: boolean } }
> = {
  pinned: { label: 'sidebar.pinned' },
  projects: { label: 'sidebar.projects', empty: 'sidebar.noProjects', actions: { newProject: true } },
  chats: { label: 'sidebar.chats', empty: 'sidebar.noStandaloneChats', actions: { newChat: true } },
  recent: { label: 'sidebar.recentChats', empty: 'sidebar.noChats', actions: { newChat: true } },
  local: { label: 'sidebar.thisComputer', empty: 'sidebar.noChats', actions: { newProject: true, newChat: true } }
}

/** 侧栏的会话列表：照 lib/sidebar-list.ts 给出的结构画，不自己判断会话归哪、怎么分批。 */
export function SidebarList({
  app,
  shell,
  sections,
  viewport
}: {
  app: ReactApplication
  shell: ReactShell
  sections: readonly SidebarSection[]
  viewport: { current: HTMLElement | null }
}) {
  return (
    <div className="flex flex-col gap-4">
      {sections.map((section) => (
        <SectionView key={section.key} app={app} shell={shell} section={section} viewport={viewport} />
      ))}
    </div>
  )
}

/** 一个分区：标题、行尾操作与空状态按种类定，里面的行都由 {@link SectionBody} 画。 */
function SectionView({
  app,
  shell,
  section,
  viewport
}: {
  app: ReactApplication
  shell: ReactShell
  section: SidebarSection
  viewport: { current: HTMLElement | null }
}) {
  const { t, d } = useCoreMessages()
  const body = (empty?: string) => (
    <SectionBody app={app} shell={shell} section={section} viewport={viewport} empty={empty && t(empty)} />
  )
  if (section.type === 'device')
    return (
      <DeviceSection app={app} shell={shell} section={section}>
        {body()}
      </DeviceSection>
    )
  if (section.type === 'day')
    return (
      <Section
        shell={shell}
        section={section}
        label={section.day === 'weekday' ? d(section.dayStart, { weekday: 'long' }) : t(`time.${section.day}`)}
      >
        {body()}
      </Section>
    )
  if (section.type === 'attention')
    return (
      <Section
        shell={shell}
        section={section}
        label={t('sidebar.attention.section')}
        action={
          section.clearable && (
            <button
              type="button"
              className="focus-ring shrink-0 rounded-md text-xs font-normal text-primary hover:underline"
              onClick={shell.sidebar.clearRead}
            >
              {t('sidebar.attention.clearRead')}
            </button>
          )
        }
      >
        <AttentionKeeper shell={shell} section={section} />
        {body('sidebar.attention.empty')}
      </Section>
    )
  const { label, empty, actions } = PLAIN_SECTIONS[section.type]
  return (
    <Section shell={shell} section={section} label={t(label)} action={actions && <SectionActions app={app} shell={shell} {...actions} />}>
      {body(empty)}
    </Section>
  )
}

/** 分区头行尾的操作：组织方式菜单，按需加「新项目」「新对话」。 */
function SectionActions({
  app,
  shell,
  newProject = false,
  newChat = false
}: {
  app: ReactApplication
  shell: ReactShell
  newProject?: boolean
  newChat?: boolean
}) {
  const { t } = useCoreMessages()
  const hasDevices = useRemoteDevicesState(app, (state) => state.devices.length > 0)
  return (
    <div className="flex shrink-0 items-center gap-1">
      <OrganizeMenu shell={shell} hasDevices={hasDevices} onViewArchived={() => shell.openSettings('archivedProjects')} />
      {newProject && <CreateProjectMenu shell={shell} />}
      {newChat && (
        <Tip label={t('sidebar.newChat')}>
          <HeadingButton
            aria-label={t('sidebar.newChat')}
            onClick={(event) => {
              event.stopPropagation()
              // 分区里的「新对话」不归项目，显式传 null，不继承当前项目。
              shell.sidebar.newChat(null)
            }}
          >
            <IconEdit />
          </HeadingButton>
        </Tip>
      )}
    </div>
  )
}

/** 分区头的「组织侧边栏」选项菜单（对齐 Codex 分区头选项按钮）：三选一组织方式 + 已归档对话快捷入口；「按设备」只在加过远程设备时出现。 */
function OrganizeMenu({
  shell,
  hasDevices,
  onViewArchived
}: {
  shell: ReactShell
  hasDevices: boolean
  onViewArchived(): void
}) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  const organization = useStore(shell.sidebar.store, (state) => state.organization)
  const shown = organization === 'device' && !hasDevices ? 'project' : organization
  const options: [SidebarOrganization, string][] = [
    ['project', t('sidebar.organize.byProject')],
    ...(hasDevices ? ([['device', t('sidebar.organize.byDevice')]] as [SidebarOrganization, string][]) : []),
    ['list', t('sidebar.organize.oneList')]
  ]
  return (
    <Tip label={t('sidebar.organize.title')}>
      <span className="inline-flex shrink-0">
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <HeadingButton open={open} aria-label={t('sidebar.organize.title')}>
              <IconAdjustmentsHorizontal />
            </HeadingButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-44">
            <DropdownMenuLabel>{t('sidebar.organize.title')}</DropdownMenuLabel>
            <DropdownMenuRadioGroup
              value={shown}
              onValueChange={(value) => shell.sidebar.setOrganization(value as SidebarOrganization)}
            >
              {options.map(([value, label]) => (
                <DropdownMenuRadioItem key={value} value={value}>
                  {label}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onViewArchived}>
              <IconArchive />
              {t('sidebar.viewArchived')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </Tip>
  )
}

function CreateProjectMenu({ shell }: { shell: ReactShell }) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false)
  return (
    <Tip label={t('sidebar.newProject')}>
      <span className="inline-flex shrink-0">
        <DropdownMenu open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <HeadingButton open={open} aria-label={t('sidebar.newProject')} disabled={!shell.sidebar.available}>
              <IconPlus />
            </HeadingButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="w-44">
            <DropdownMenuItem onSelect={() => shell.sidebar.openCreate()}>
              <IconFolderPlus />
              {t('sidebar.newBlankProject')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void shell.sidebar.chooseFolder()}>
              <IconFolderOpen />
              {t('sidebar.useExistingFolder')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </Tip>
  )
}

function SectionBody({
  app,
  shell,
  section,
  viewport,
  empty
}: {
  app: ReactApplication
  shell: ReactShell
  section: SidebarSection
  viewport: { current: HTMLElement | null }
  empty?: string
}) {
  if (!section.blocks.length) return empty ? <Empty>{empty}</Empty> : null
  return (
    <div data-paged-list className="flex flex-col gap-px">
      {section.blocks.map((block) => (
        <BlockRows key={block.key} app={app} shell={shell} block={block} />
      ))}
      {section.more && <More shell={shell} more={section.more} viewport={viewport} />}
    </div>
  )
}

/** 分区里连续的一段行；段内能互相换位置的外面包一层拖拽容器，多选时停用。 */
function BlockRows({ app, shell, block }: { app: ReactApplication; shell: ReactShell; block: SidebarBlock }) {
  const selecting = useStore(shell.sidebar.store, (state) => state.selection.size > 0)
  const { entries, sort } = block
  // 只有一行时没有可换的位置
  const fixed = selecting || entries.length < 2
  const view = (entry: SidebarBlock['entries'][number], dragHandleProps?: SidebarDragHandleProps) =>
    entry.kind === 'project' ? (
      <ProjectGroup key={entry.key} app={app} shell={shell} entry={entry} dragHandleProps={dragHandleProps} />
    ) : (
      <SessionRow
        key={entry.key}
        app={app}
        shell={shell}
        id={entry.id}
        {...entry.state}
        device={entry.device}
        projectName={entry.projectName}
        dragHandleProps={dragHandleProps}
      />
    )
  if (!sort) return <>{entries.map((entry) => view(entry))}</>
  const keys = entries.map((entry) => entry.key)
  return (
    <SidebarSortableList
      items={keys}
      disabled={fixed}
      onReorder={(active, over) => {
        if (sort === 'pinned') shell.sidebar.reorderPinned(keys, active as PinnedItemKey, over as PinnedItemKey)
        else {
          const idOf = (key: string) => key.slice('project:'.length)
          void shell.sidebar.reorderProject(keys.map(idOf), idOf(active), idOf(over))
        }
      }}
      renderOverlay={(active) => {
        const entry = entries.find((entry) => entry.key === active)
        if (!entry) return null
        return entry.kind === 'project' ? (
          <DragPreview kind="project" icon={entry.open ? <IconFolderOpen /> : <IconFolder />} label={entry.project.name} device={entry.device} />
        ) : (
          <DragPreview kind="session" label={app.workspace.getSession(entry.id)?.title ?? ''} device={entry.device} />
        )
      }}
    >
      {entries.map((entry) => (
        <SidebarSortableItem key={entry.key} id={entry.key} disabled={fixed}>
          {({ dragHandleProps }) => view(entry, dragHandleProps)}
        </SidebarSortableItem>
      ))}
    </SidebarSortableList>
  )
}

/** 把「需要处理」分区此刻显示的会话记下来，读过后仍留在分区里（见 sidebar store 的 attentionKept）。 */
function AttentionKeeper({ shell, section }: { shell: ReactShell; section: SidebarSection }) {
  const key = section.blocks.flatMap((block) => block.entries.flatMap((entry) => (entry.kind === 'session' ? [entry.id] : []))).join('\n')
  useEffect(() => {
    shell.sidebar.keepAttention(key ? key.split('\n') : [])
  }, [shell, key])
  return null
}

/**
 * 拖拽时跟着指针走的单行预览：展开着的项目也只画行头，免得大块列表挡住落点。
 * 高 28px、图标用默认描边，比列表里的行矮 2px。
 */
function DragPreview({ kind, icon, label, device }: { kind: 'project' | 'session'; icon?: ReactNode; label: string; device?: string }) {
  return (
    <div
      data-drag-overlay={kind}
      className={cn(
        sidebarRowVariants({ overflow: 'clip' }),
        'h-7 [&>svg]:[stroke-width:2] pointer-events-none select-none cursor-grabbing border border-border/80 bg-popover text-sidebar-accent-foreground shadow-md'
      )}
    >
      {icon}
      <span className={cn('min-w-0 truncate text-left', kind === 'session' && 'flex-1')}>{label}</span>
      {device && <DeviceTag device={device} />}
    </div>
  )
}

/**
 * 「按设备」里一台远程设备的分组：组头是设备名，行尾是新对话与设备菜单；没连上时组内第一行说明状态（连接中、等配对的验证码、失败原因），
 * 有上次同步的会话时再说明它们只是快照。组内先放这台设备的项目，再放它的无项目会话；置顶的在「置顶」组。
 */
function DeviceSection({
  app,
  shell,
  section,
  children
}: {
  app: ReactApplication
  shell: ReactShell
  section: Extract<SidebarSection, { type: 'device' }>
  children: ReactNode
}) {
  const { t } = useCoreMessages(),
    [menu, setMenu] = useState(false)
  const device = useRemoteDevicesState(app, (state) => state.devices.find(({ serverId }) => serverId === section.serverId))
  const name = useDeviceName(device)
  if (!device) return null
  const ready = device.status.kind === 'ready',
    { empty } = section
  return (
    <Section
      shell={shell}
      section={section}
      label={name}
      icon={
        <Tip label={t(deviceHealthKey(deviceHealth(device.status)))}>
          <span className="inline-flex shrink-0 items-center pr-1">
            <DeviceStatusDot status={device.status} />
          </span>
        </Tip>
      }
      action={
        <div className="flex shrink-0 items-center gap-1">
          <DropdownMenu open={menu} onOpenChange={setMenu}>
            <DropdownMenuTrigger asChild>
              <HeadingButton open={menu} aria-label={t('sidebar.remoteDevices.more', { device: name })}>
                <IconDots />
              </HeadingButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent side="bottom" align="start">
              <DropdownMenuItem disabled={!ready} onSelect={() => shell.sidebar.openRemoteProject(device.serverId)}>
                <IconFolderPlus />
                {t('sidebar.remoteDevices.newProject')}
                {/* 禁用时说明为什么，不只是灰掉 */}
                {!ready && <span className="ml-auto pl-3 text-xs">{t(deviceHealthKey(deviceHealth(device.status)))}</span>}
              </DropdownMenuItem>
              {!ready && (
                <DropdownMenuItem onSelect={() => reconnectDevice(app, shell, device.serverId)}>
                  <IconRefresh />
                  {t('sidebar.remoteDevices.reconnect')}
                </DropdownMenuItem>
              )}
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onSelect={() => shell.sidebar.removeDevice(device.serverId)}>
                <IconTrash />
                {t('sidebar.remoteDevices.remove')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <Tip label={ready ? t('sidebar.newChat') : t('sidebar.remoteDevices.notConnected', { device: name })}>
            <HeadingButton
              aria-label={t('sidebar.remoteDevices.newChat', { device: name })}
              disabled={!ready}
              onClick={(event) => {
                event.stopPropagation()
                shell.sidebar.newChat(null, device.serverId)
              }}
            >
              <IconEdit />
            </HeadingButton>
          </Tip>
        </div>
      }
    >
      {!ready && (
        <div className={`${SIDEBAR_ROW_PADDING_X} py-1 text-base leading-5 text-muted-foreground`} role="status">
          <DeviceProblem app={app} shell={shell} device={device} name={name} />
        </div>
      )}
      {!ready && !empty && (
        <div className={`${SIDEBAR_ROW_PADDING_X} py-1 text-base leading-5 text-muted-foreground`}>
          {t('sidebar.remoteDevices.offlineCached')}
        </div>
      )}
      {children}
      {ready && empty && <Empty>{t('sidebar.remoteDevices.empty')}</Empty>}
    </Section>
  )
}

function ProjectGroup({
  app,
  shell,
  entry,
  dragHandleProps
}: {
  app: ReactApplication
  shell: ReactShell
  entry: ProjectEntry
  dragHandleProps?: SidebarDragHandleProps
}) {
  const { t } = useCoreMessages()
  const { project, open, entries, more } = entry
  const row = ({ id, state }: SessionEntry) => <SessionRow key={id} app={app} shell={shell} id={id} nested {...state} />
  return (
    <div data-project-group={project.id}>
      <ProjectRow
        app={app}
        shell={shell}
        project={project}
        open={open}
        device={entry.device}
        offline={entry.offline}
        aggregate={open ? null : entry.aggregate}
        dragHandleProps={dragHandleProps}
      />
      {/* 展开区：行间 1px、顶部 1px、底部 8px，把相邻项目隔开 */}
      <Collapse open={open} className="pt-px pb-2">
        {entries.length ? (
          <div data-paged-list className="flex flex-col gap-px">
            {entries.map((item) =>
              item.kind === 'session' ? row(item) : <FeatureGroup key={item.key} shell={shell} entry={item} row={row} />
            )}
            {more && <More shell={shell} more={more} nested />}
          </div>
        ) : (
          <Empty nested>{t('sidebar.noChats')}</Empty>
        )}
      </Collapse>
    </div>
  )
}

/** 组行由功能渲染、只拿到 groupId 与 open；包裹层接点击切换，组行内的操作按钮可 preventDefault 免于切换。 */
function FeatureGroup({ shell, entry, row }: { shell: ReactShell; entry: GroupEntry; row(session: SessionEntry): ReactNode }) {
  const { key, open, groupId, entries } = entry,
    Row = entry.source.groups.row
  return (
    <div>
      <div
        onClick={(event) => {
          if (!event.defaultPrevented) shell.sidebar.setGroupOpen(key, !open)
        }}
      >
        {/* 组行坏了也要能展开里面的会话 */}
        <SlotErrorBoundary feature={entry.source.feature} slot="sessionGroup" fallback={<span className="block truncate px-2 py-1.5 text-sm">{entry.source.feature.name()}</span>}><Row groupId={groupId} open={open} /></SlotErrorBoundary>
      </div>
      <Collapse open={open}>
        <div className={`flex flex-col gap-px pt-px ${SIDEBAR_NESTED_INDENT}`}>{entries.map(row)}</div>
      </Collapse>
    </div>
  )
}

/** 一批后面的「展开显示」。滚动区末尾的批次滚到附近自动加载（对齐 Codex），不支持 IntersectionObserver 时仍是按钮。 */
function More({
  shell,
  more,
  viewport,
  nested = false
}: {
  shell: ReactShell
  more: SidebarMore
  viewport?: { current: HTMLElement | null }
  nested?: boolean
}) {
  const { t } = useCoreMessages()
  const showMore = () => shell.sidebar.showMore(more)
  if (viewport && more.kind === 'sessions' && more.auto && typeof IntersectionObserver !== 'undefined')
    return <InfiniteSentinel root={viewport} count={more.shown} onMore={showMore} />
  return (
    <div className={`flex items-center gap-3 py-1 text-base leading-5 text-tertiary ${nested ? SIDEBAR_AUX_INDENT : SIDEBAR_ROW_PADDING_X}`}>
      <button
        type="button"
        className="focus-ring flex h-6 items-center rounded-md hover:text-foreground"
        onClick={(event) => void withListResize(event.currentTarget.closest<HTMLElement>('[data-paged-list]'), showMore)}
      >
        {t('sidebar.expandItems')}
      </button>
    </div>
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
      className={`${nested ? `py-1 ${SIDEBAR_AUX_INDENT}` : `py-2 ${SIDEBAR_ROW_PADDING_X}`} text-base leading-5 text-muted-foreground/60`}
    >
      {children}
    </div>
  )
}

/** 收起时折叠箭头常显；展开态悬停整个分区或键盘焦点（focus-visible）时出现（对齐 Codex），鼠标点击后不残留。 */
function chevronClass(open: boolean) {
  return `size-3.5 shrink-0 ${open ? 'opacity-0 group-hover/section:opacity-100 group-hover/row:opacity-100 group-focus-visible/row:opacity-100 group-has-[:focus-visible]/row:opacity-100' : '-rotate-90'}`
}

function Section({
  shell,
  section: { id, key, open, collapsible, sticky, aggregate: summary },
  label,
  icon,
  action,
  children
}: {
  shell: ReactShell
  section: SidebarSection
  label: string
  /** 组名前的小标记（远程设备组的连接状态点），收起时也在。 */
  icon?: ReactNode
  action?: ReactNode
  children: ReactNode
}) {
  const toggle = () => shell.sidebar.toggle(key)
  const title = (
    <>
      {icon}
      <span className="min-w-0 truncate" title={label}>{label}</span>
      {collapsible && <IconChevronDown className={chevronClass(open)} />}
    </>
  )
  const mark = !open && summary ? <StatusMark status={summary} inside /> : null
  const heading = !collapsible ? (
    <SidebarSectionTitle className={sticky ? 'sidebar-sticky-heading' : undefined}>
      <div className="flex min-w-0 flex-1 items-center gap-1">{title}</div>
      {action}
    </SidebarSectionTitle>
  ) : action || mark ? (
    <SidebarSectionTitle className={sticky ? 'sidebar-sticky-heading' : undefined}>
      <button
        type="button"
        className="focus-ring flex min-w-0 flex-1 items-center gap-1 rounded-md text-left"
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
    </SidebarSectionTitle>
  ) : (
    // 没有右侧操作的分组（置顶）整行就是折叠按钮，左右留白也可点。
    <SidebarSectionButton className={sticky ? 'sidebar-sticky-heading' : undefined} aria-expanded={open} onClick={toggle}>
      {title}
    </SidebarSectionButton>
  )
  const stickyBody = (
    <div className="sidebar-sticky-content">
      <div className="sidebar-sticky-window">
        <div className="sidebar-sticky-clip pt-1">{children}</div>
      </div>
    </div>
  )
  return (
    <section data-sidebar-section={id} className="group/section">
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

const COLLAPSE_ANIMATION = 'sidebar-collapse'
/**
 * 让列表里正在进行的展开、收起直接走完。刚展开时高度还从 0 起步，这时量到的位置和能滚到的范围都不是最终的，
 * 定位之前先调它；不用等动画放完再滚。
 */
export function finishCollapses(viewport: HTMLElement) {
  for (const animation of viewport.getAnimations?.({ subtree: true }) ?? []) if (animation.id === COLLAPSE_ANIMATION) animation.finish()
}

/**
 * 展开、收起各做一段 200ms ease-out 高度过渡（与 list-resize-motion 同参数），
 * 收起时内容保留到动画结束再卸载。中途反向从当前高度起跑，减少动态效果时直接切换。
 *
 * 裁切只在过渡期间打开：行的聚焦环画在行外 2px，而行的左右缘贴着本容器，常驻裁切会把环的左右两边（末行还有下边）切掉。
 * 收起时先把容器自身的高度落到 0：动画不保持末态，结束到 React 卸载内容之间至少隔一帧，
 * 不这样内容会按自然高度闪现一下。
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
      // 上一次带过渡的收起可能留下了行内的高度与裁切，直接切换时一并清掉。
      if (el) el.style.overflow = el.style.height = ''
      if (!open) setPresent(false)
      return
    }
    const from = motion.current ? el.getBoundingClientRect().height : open ? 0 : el.scrollHeight
    motion.current?.cancel()
    el.style.overflow = 'clip'
    el.style.height = open ? '' : '0px'
    const animation = el.animate(
      [{ height: `${from}px` }, { height: `${open ? el.scrollHeight : 0}px` }],
      { id: COLLAPSE_ANIMATION, duration: 200, easing: 'ease-out' }
    )
    motion.current = animation
    animation.finished.then(
      () => {
        if (motion.current !== animation) return
        motion.current = null
        if (open) el.style.overflow = ''
        else setPresent(false)
      },
      () => {}
    )
  }, [open])
  useEffect(() => () => motion.current?.cancel(), [])
  return present ? (
    <div ref={element} className={className}>
      {children}
    </div>
  ) : null
}
