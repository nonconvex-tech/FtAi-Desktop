import { useRef, useState, type ComponentPropsWithoutRef, type ReactElement } from 'react'
import { useStore } from 'zustand'
import { IconExternalLink, IconPinned, IconPinnedFilled } from '@tabler/icons-react'
import type { ReactApplication } from '@/stores/react/application'
import type { ReactShell } from '@/stores/react/shell'
import type { Project } from '@/types'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { displayWorkspaceFilePath } from '@/lib/path-display'
import { onRemoteDevice } from '@/lib/session-location'
import { Button } from '../ui/Button'
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../ui/HoverCard'
import { Tip } from './SidebarParts'

/**
 * 项目悬浮卡片：侧栏项目行与聊天顶栏的项目图标共用。悬停 500ms 打开、离开 120ms 关闭。
 * 标题可内联改名，右侧置顶；信息区是对话数（不含草稿与归档）与可点开访达的文件夹路径。
 * 只有改名时锁住卡片，点置顶、路径等按钮后指针移开照常收起。详情到卡片真正打开时才挂载，关着时不订阅会话目录。
 */
export function ProjectHoverCard({
  app,
  shell,
  project,
  blocked = false,
  children,
  side = 'right',
  align = 'start',
  sideOffset = 4
}: {
  app: ReactApplication
  shell: ReactShell
  project: Project
  /**
   * 行的菜单开着或正在拖拽：不弹卡片。否则右键后指针停在行上，延时到了卡片会压到菜单上面，Esc 先关的是卡片，菜单关不掉。
   */
  blocked?: boolean
  children: ReactElement
} & Pick<ComponentPropsWithoutRef<typeof HoverCardContent>, 'side' | 'align' | 'sideOffset'>) {
  const { t } = useCoreMessages(),
    [open, setOpen] = useState(false),
    [editing, setEditing] = useState(false)
  const pinLabel = t(project.pinned ? 'sidebar.unpinProject' : 'sidebar.pinProject')
  return (
    <HoverCard
      openDelay={500}
      closeDelay={120}
      open={!blocked && (open || editing)}
      onOpenChange={(value) => {
        if (value && blocked) return
        setOpen(value)
      }}
    >
      <HoverCardTrigger asChild>{children}</HoverCardTrigger>
      <HoverCardContent side={side} align={align} sideOffset={sideOffset} className="w-60 p-2.5">
        <div className="mb-1.5 flex items-center justify-between gap-2">
          <EditableTitle
            title={project.name}
            label={t('sidebar.renameProject')}
            rename={(name) => void shell.sidebar.renameProject(project.id, name)}
            editing={editing}
            setEditing={setEditing}
          />
          <Tip label={pinLabel}>
            <Button
              variant="ghost"
              size="icon-xs"
              className="shrink-0"
              aria-label={pinLabel}
              onClick={() => void shell.sidebar.togglePin(project.id)}
            >
              {project.pinned ? <IconPinnedFilled className="text-primary" /> : <IconPinned />}
            </Button>
          </Tip>
        </div>
        <ProjectDetail app={app} shell={shell} project={project} />
      </HoverCardContent>
    </HoverCard>
  )
}

/** 卡片标题：点击变输入框，回车或失焦提交，Esc 取消；编辑态由卡片持有，用来锁住卡片不随指针离开收起。 */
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

function ProjectDetail({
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
