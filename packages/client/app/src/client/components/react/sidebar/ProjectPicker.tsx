import { onRemoteDevice } from '@/lib/session-location'
import { useState } from 'react'
import { useStore } from 'zustand'
import {
  IconCircleXFilled,
  IconFolder,
  IconServer,
  IconFolderOpen,
  IconFolderPlus,
  IconFolderX,
  IconSearch
} from '@tabler/icons-react'
import { useApplication } from '@/composables/react/useApplication'
import { useOptionalShell } from '@/composables/react/useShell'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent
} from '../ui/DropdownMenu'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'
import { WorktreeLaunchControls } from './WorktreeLaunchControls'
import { DeviceTag } from './SidebarParts'
import { NO_REMOTE_DEVICES } from '@/composables/react/useSessionStates'

/**
 * 新对话页的项目栏：左侧项目选择器，右侧工作树启动与分支选择。
 * 选择器只允许修改尚未提交的目标草稿；已有宿主会话不被本机选择悄悄改写。
 *
 * 菜单向上弹出，按「搜索框 / 项目列表 / 底部操作」三段弹性列排布，只有中间列表滚动：
 * 不能只给列表写死高度，否则搜索框与底部操作会顶破菜单的可用高度。
 */
export function ProjectPicker({ sessionId }: { sessionId: string }) {
  const app = useApplication(),
    shell = useOptionalShell(),
    { t } = useCoreMessages(),
    [query, setQuery] = useState(''),
    [menuOpen, setMenuOpen] = useState(false),
    [tipOpen, setTipOpen] = useState(false)
  const session = useStore(app.workspace.store, (state) => state.sessions.get(sessionId)),
    projects = useStore(app.workspace.store, (state) => state.projects),
    devices = useStore(app.remoteDevices?.store ?? NO_REMOTE_DEVICES, (state) => state.devices)
  if (!shell || !session?.pending || session.ephemeralKind) return null
  // 绑定判断看 projectId 本身：目录里暂时查不到项目时仍可解绑。
  const bound = !!session.projectId,
    current = projects.find((p) => p.id === session.projectId)
  const keyword = query.trim().toLowerCase()
  // 已安排页的引导聊天只能放在本机项目里（见 workspace 的 detachedDrafts）。
  const choosable = app.workspace.isDetachedChat(sessionId) ? projects.filter((p) => p.device === undefined) : projects
  const filtered = keyword ? choosable.filter((p) => p.name.toLowerCase().includes(keyword)) : choosable
  const unbind = () => {
    app.workspace.setPendingProject(sessionId, null)
  }
  return (
    <div className="chat-intro-project-bar">
      <div className="chat-intro-project-bar-track">
        <DropdownMenu
          open={menuOpen}
          onOpenChange={(open) => {
            setMenuOpen(open)
            // 打开时清空搜索词，避免上次残留；同时收起提示，否则模态菜单关闭后它会重新冒出来。
            if (open) { setQuery(''); setTipOpen(false) }
          }}
        >
          {/* group 容器：已选项目时 hover 左侧图标原地换成实心叉号，点它只解绑、不开菜单。 */}
          <div className="group relative flex shrink-0 items-center">
            <Tooltip open={tipOpen && !menuOpen} onOpenChange={setTipOpen}>
              <TooltipTrigger asChild>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className="soft-ring flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-full px-2 text-composer text-foreground outline-none hover:bg-foreground/5 focus-visible:soft-ring-active"
                    aria-label={t('sidebar.selectProject')}
                  >
                    <IconFolder
                      className={`size-4 shrink-0 ${bound ? 'group-hover:opacity-0' : ''}`}
                    />
                    <span className="min-w-0 truncate">
                      {current?.name ?? t('sidebar.selectProject')}
                    </span>
                  </button>
                </DropdownMenuTrigger>
              </TooltipTrigger>
              <TooltipContent side="top">{t('sidebar.projectChipTooltip')}</TooltipContent>
            </Tooltip>
            {bound && (
              <Tooltip>
                <TooltipTrigger asChild>
                  {/* 实心叉号的圆用 currentColor 填充、叉镂空透出底色，随亮/暗色自动反相。 */}
                  <button
                    type="button"
                    className="absolute left-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center text-foreground/60 opacity-0 hover:text-foreground group-hover:opacity-100"
                    aria-label={t('sidebar.noProject')}
                    onClick={(event) => {
                      event.stopPropagation()
                      unbind()
                    }}
                  >
                    <IconCircleXFilled className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">{t('sidebar.noProject')}</TooltipContent>
              </Tooltip>
            )}
          </div>
          <DropdownMenuContent
            align="start"
            side="top"
            sideOffset={6}
            className="flex max-h-[min(22rem,var(--radix-dropdown-menu-content-available-height))] w-64 flex-col overflow-hidden p-0"
          >
            {/* 普通输入框：阻止按键冒泡，免得被菜单的项目导航拦截。 */}
            <div className="flex shrink-0 items-center gap-2 border-b px-2.5 py-2">
              <IconSearch className="size-3.5 shrink-0 text-muted-foreground" />
              <input
                autoFocus
                value={query}
                aria-label={t('sidebar.searchProjects')}
                placeholder={t('sidebar.searchProjects')}
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => event.stopPropagation()}
                className="w-full border-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground/70"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
              {filtered.map((project) => {
                // 远程项目标出设备；设备没连上时不能选，说明为什么
                const offline = project.device !== undefined && !devices.some((d) => d.serverId === project.device && d.status.kind === 'ready')
                return (
                  <DropdownMenuItem
                    key={project.id}
                    className="gap-2"
                    disabled={offline}
                    onSelect={() => {
                      app.workspace.setPendingProject(sessionId, project.id)
                    }}
                  >
                    {project.device === undefined ? (
                      <IconFolderOpen className="size-4 shrink-0 text-muted-foreground" />
                    ) : (
                      <IconServer className="size-4 shrink-0 text-muted-foreground" />
                    )}
                    <span className="min-w-0 truncate">{project.name}</span>
                    {project.device !== undefined && (
                      <span className="ml-auto flex shrink-0 items-center gap-1.5 pl-2">
                        {offline && <span className="text-xs">{t('sidebar.remoteDevices.health.offline')}</span>}
                        <DeviceTag device={project.device} />
                      </span>
                    )}
                  </DropdownMenuItem>
                )
              })}
              {!filtered.length && (
                <div className="px-2 py-3 text-center text-xs text-muted-foreground/60">
                  {t('sidebar.noMatchingProjects')}
                </div>
              )}
            </div>
            <div className="shrink-0 p-1 pt-0">
              <DropdownMenuSeparator />
              <DropdownMenuSub>
                <DropdownMenuSubTrigger className="gap-2">
                  <IconFolderPlus className="size-4 shrink-0 text-muted-foreground" />
                  <span>{t('sidebar.newProject')}</span>
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent
                  className="w-44"
                  style={{
                    background: 'var(--popover)',
                    WebkitBackdropFilter: 'none',
                    backdropFilter: 'none'
                  }}
                >
                  <DropdownMenuItem
                    className="gap-2"
                    onSelect={() => shell.sidebar.openCreate(sessionId)}
                  >
                    <IconFolderPlus className="size-4 shrink-0 text-muted-foreground" />
                    <span>{t('sidebar.newBlankProject')}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="gap-2"
                    onSelect={() => {
                      void shell.sidebar.chooseFolder(sessionId)
                    }}
                  >
                    <IconFolderOpen className="size-4 shrink-0 text-muted-foreground" />
                    <span>{t('sidebar.useExistingFolder')}</span>
                  </DropdownMenuItem>
                </DropdownMenuSubContent>
              </DropdownMenuSub>
              {/* 解除绑定：仅已选项目时显示，与触发行 hover 叉号等效。 */}
              {bound && (
                <DropdownMenuItem className="gap-2" onSelect={unbind}>
                  <IconFolderX className="size-4 shrink-0 text-muted-foreground" />
                  <span>{t('sidebar.noProject')}</span>
                </DropdownMenuItem>
              )}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
        {/* 工作树启动与分支选择：仅当项目是 git 仓库时由它自己渲染。远程设备上的草稿没有（读的是本机的 Git）。 */}
        {shell.sidebar.launch && !onRemoteDevice(session) && (
          <WorktreeLaunchControls app={app} launch={shell.sidebar.launch} sessionId={sessionId} />
        )}
      </div>
    </div>
  )
}
