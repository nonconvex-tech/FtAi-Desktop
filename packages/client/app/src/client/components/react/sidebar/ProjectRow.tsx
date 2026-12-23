import { memo, useRef, useState } from 'react'
import { IconArchive, IconDots, IconEdit, IconFolder, IconFolderOpen, IconPencil, IconPinned, IconTrash } from '@tabler/icons-react'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { Project } from '@/types'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { onRemoteDevice } from '@/lib/session-location'
import type { Aggregate } from '@/lib/sidebar-sessions'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '../ui/DropdownMenu'
import { OverflowLabel } from './OverflowLabel'
import { ProjectHoverCard } from './ProjectHoverCard'
import { DeviceTag, RowActions, RowButton, StatusMark, Tip } from './SidebarParts'
import { SidebarRow } from './SidebarRow'
import { useSidebarDragging, type SidebarDragHandleProps } from './SidebarSortable'

/** 侧栏里的项目行：点击开合，右键与行尾「更多」是同一个菜单。 */
export const ProjectRow = memo(function ProjectRow({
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
        <SidebarRow
          overflow="clip"
          className={`${dragging ? '' : 'group-hover/menu-item:pr-14 group-has-[[data-row-actions]:has(:focus-visible)]/menu-item:pr-14'} ${menu ? 'pr-14' : ''}`}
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
              <StatusMark status={summary} inside />
            </span>
          )}
        </SidebarRow>
      </ProjectHoverCard>
      <RowActions open={menu} className="top-1/2 -translate-y-1/2 gap-1.5">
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
                <IconFolderOpen />
                {t('sidebar.revealProjectInFinder')}
              </DropdownMenuItem>
            )}
            <DropdownMenuItem
              onSelect={() => {
                void shell.sidebar.togglePin(project.id)
              }}
            >
              <IconPinned />
              {t(project.pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')}
            </DropdownMenuItem>
            <DropdownMenuItem disabled={offline} onSelect={() => shell.sidebar.openRename(project.id)}>
              <IconPencil />
              {t('sidebar.renameProject')}
            </DropdownMenuItem>
            <DropdownMenuItem
              disabled={offline}
              onSelect={() => {
                void shell.sidebar.requestArchive(project.id)
              }}
            >
              <IconArchive />
              {t('sidebar.archiveProjectChats')}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem
              variant="destructive"
              disabled={offline}
              onSelect={() => {
                void shell.sidebar.requestArchive(project.id, true)
              }}
            >
              <IconTrash />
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
      </RowActions>
    </div>
  )
})
