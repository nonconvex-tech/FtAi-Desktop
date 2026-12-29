import { onRemoteDevice } from '@/lib/session-location'
import { useState } from 'react'
import { displayWorkspaceFilePath } from '@/lib/path-display'
import { cn } from '@/lib/utils'
import { useStore } from 'zustand'
import {
  IconCircleXFilled,
  IconFolder,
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
import { Placeholder } from '../ui/Placeholder'
import { deviceHealthKey } from '../remote/DeviceStatus'
import { DevicePicker } from './DevicePicker'
import { WorktreeLaunchControls } from './WorktreeLaunchControls'
import { deviceHealth } from '@/lib/remote-device-status'
import { useDeviceName, useRemoteDevice } from '@/composables/react/useRemoteDevice'

/**
 * 新对话页的项目栏：依次是设备选择器（接入过远程设备才有）、项目选择器、工作树启动与分支选择。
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
    device = useRemoteDevice(session),
    deviceName = useDeviceName(device)
  if (!shell || !session?.pending || session.ephemeralKind) return null
  // 绑定判断看 projectId 本身：目录里暂时查不到项目时仍可解绑。
  const bound = !!session.projectId,
    current = projects.find((p) => p.id === session.projectId)
  const keyword = query.trim().toLowerCase()
  // 只列草稿所在设备上的项目，两台机器的不混在一起；换设备在左边的设备选择器里换。
  const choosable = projects.filter((p) => p.device === session.device),
    remote = onRemoteDevice(session)
  // 远程设备没连上时，它的项目选不了、也加不了，写明状态
  const unavailable = remote && device?.status.kind !== 'ready' ? t(deviceHealthKey(deviceHealth(device?.status ?? { kind: 'failed' }))) : null
  // 不进项目也能聊，命令在哪个目录里跑要说清楚；那台设备不在用户眼前。旧版宿主不报，就不写
  const { defaultDir, homeDir } = device?.hostInfo ?? {},
    runsIn = remote && !bound && defaultDir ? displayWorkspaceFilePath(defaultDir, { homeDir: homeDir ?? undefined }) : null
  const filtered = keyword ? choosable.filter((p) => p.name.toLowerCase().includes(keyword)) : choosable
  const unbind = () => {
    app.workspace.setPendingProject(sessionId, null)
  }
  return (
    // 新草稿的项目栏：垫在输入框卡片后面，底部 16px 被卡片盖住，只露出上圆角的一条。
    <div className="relative z-0 mx-3.25 -mb-4 rounded-t-2xl bg-code-block px-1 pb-4">
      {/* 项目名、分支名可能很长：整行不换行，放不下时横向滚动（不画滚动条，与 Codex 一致）。 */}
      <div className="flex min-w-0 items-center gap-2 overflow-x-auto overflow-y-hidden py-1.25 [scrollbar-width:none]">
        {!app.workspace.isDetachedChat(sessionId) && <DevicePicker sessionId={sessionId} device={session.device} />}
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
                    className="focus-ring flex h-7 max-w-56 shrink-0 items-center gap-1.5 rounded-full px-2 text-sm text-foreground hover:bg-foreground/5"
                    aria-label={t('sidebar.selectProject')}
                  >
                    <IconFolder
                      className={cn('size-4 shrink-0', bound && 'group-hover:opacity-0')}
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
                    className="absolute left-2 top-1/2 flex size-4 -translate-y-1/2 items-center justify-center text-muted-foreground opacity-0 hover:text-foreground group-hover:opacity-100"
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
                className="w-full border-0 bg-transparent text-sm outline-none placeholder:text-muted-foreground"
              />
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-1">
              {filtered.map((project) => (
                <DropdownMenuItem
                  key={project.id}
                  disabled={unavailable !== null}
                  onSelect={() => {
                    app.workspace.setPendingProject(sessionId, project.id)
                  }}
                >
                  <IconFolderOpen />
                  <span className="min-w-0 truncate">{project.name}</span>
                  {unavailable !== null && <span className="ml-auto shrink-0 pl-2 text-xs">{unavailable}</span>}
                </DropdownMenuItem>
              ))}
              {!filtered.length && (
                <Placeholder plain>
                  {remote && !choosable.length ? t('sidebar.devicePicker.noProjects', { device: deviceName }) : t('sidebar.noMatchingProjects')}
                </Placeholder>
              )}
            </div>
            <div className="shrink-0 p-1 pt-0">
              <DropdownMenuSeparator />
              {session.device !== undefined ? (
                // 远程设备上的目录在它自己的弹窗里选，本机的文件夹选择框选不到
                <DropdownMenuItem disabled={unavailable !== null} onSelect={() => shell.sidebar.openRemoteProject(session.device!)}>
                  <IconFolderPlus />
                  <span className="min-w-0 truncate">{t('sidebar.remoteDevices.newProjectTitle', { device: deviceName })}</span>
                </DropdownMenuItem>
              ) : (
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <IconFolderPlus />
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
                      onSelect={() => shell.sidebar.openCreate(sessionId)}
                    >
                      <IconFolderPlus />
                      <span>{t('sidebar.newBlankProject')}</span>
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      onSelect={() => {
                        void shell.sidebar.chooseFolder(sessionId)
                      }}
                    >
                      <IconFolderOpen />
                      <span>{t('sidebar.useExistingFolder')}</span>
                    </DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
              )}
              {/* 解除绑定：仅已选项目时显示，与触发行 hover 叉号等效。 */}
              {bound && (
                <DropdownMenuItem onSelect={unbind}>
                  <IconFolderX />
                  <span>{t('sidebar.noProject')}</span>
                </DropdownMenuItem>
              )}
            </div>
          </DropdownMenuContent>
        </DropdownMenu>
        {runsIn !== null && (
          <span className="max-w-80 shrink-0 truncate px-1 text-xs text-muted-foreground" title={defaultDir ?? undefined} data-default-directory>
            {t('sidebar.devicePicker.defaultDirectory', { path: runsIn })}
          </span>
        )}
        {/* 工作树启动与分支选择：仅当项目是 git 仓库时由它自己渲染。远程设备上的草稿没有（读的是本机的 Git）。 */}
        {shell.sidebar.launch && !remote && (
          <WorktreeLaunchControls app={app} launch={shell.sidebar.launch} sessionId={sessionId} />
        )}
      </div>
    </div>
  )
}
