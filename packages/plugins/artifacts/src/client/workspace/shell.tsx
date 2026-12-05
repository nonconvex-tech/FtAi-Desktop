/**
 * 产物面板的公共外壳：两种产物用同一套顶栏、侧栏、缩放、状态页、批注计数与导出菜单，
 * 只在各自的内容区与专属控件上不同。规格对齐应用的面板工具栏：
 * 顶栏 40px，图标按钮 28px（`icon-xs` + `page-toolbar-button`），
 * 提示一律用 Tooltip，分隔线用 `border-subtle`。
 */
import { useEffect, useRef, useState, type ComponentType, type ReactNode, type Ref } from 'react'
import {
  Button,
  IconButton,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  ScrollArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useMessages,
  useShellNotice,
  type AppLogger,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from '@ftai/plugin-sdk/features'
import {
  IconAlertTriangle,
  IconDownload,
  IconFileOff,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconLoader2,
  IconMinus,
  IconPlus,
  IconRefresh,
  IconSend,
} from '@tabler/icons-react'
import { MOTION } from './motion.ts'
import { SHORTCUT_LABELS } from './shortcuts.ts'
import { ZOOM_MAX, ZOOM_MIN } from './zoom.ts'

type Icon = ComponentType<{ className?: string | undefined }>

/** 提示气泡内容：说明文字加可选的快捷键（样式同应用的 ShortcutHint；面板快捷键都是单键，不按平台换算）。 */
function TooltipLabel(props: { readonly label: string; readonly shortcut?: string | undefined; readonly side: 'top' | 'bottom' }) {
  return (
    <TooltipContent side={props.side} className="flex items-center gap-1.5">
      <span>{props.label}</span>
      {props.shortcut && (
        <kbd className="inline-flex min-w-5 items-center justify-center rounded-full bg-muted px-1.5 py-0.5 font-sans text-2xs font-medium leading-none text-muted-foreground">
          {props.shortcut}
        </kbd>
      )}
    </TooltipContent>
  )
}

/**
 * 顶栏图标按钮：带 Tooltip；`count` 跟在图标后；`text` 在宽面板时显示为文字标签；`shortcut` 显示在提示里。
 * 没有「按下」状态：在两种状态间切换的按钮（侧栏展开/收起、阅读/源码、浏览/批注）由调用方换图标与文字，
 * 显示点了以后去到的那一边，不靠常亮的底色表达当前状态。`expanded` 只报给读屏，不改外观。
 */
export function ToolbarButton(props: {
  readonly label: string
  readonly icon: Icon
  readonly onClick: () => void
  readonly expanded?: boolean
  readonly disabled?: boolean
  readonly count?: number | undefined
  readonly text?: string | undefined
  readonly shortcut?: string | undefined
  readonly buttonRef?: Ref<HTMLButtonElement> | undefined
}) {
  const { label, icon: IconComponent, onClick, expanded, disabled, count, text, shortcut, buttonRef } = props
  const hasCount = typeof count === 'number' && count > 0
  const wide = hasCount || Boolean(text)
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {/* 有文字或计数时变宽，否则是 28px 的方块；同一个元素切换，计数出现时焦点不丢 */}
        <Button
          ref={buttonRef}
          variant="ghost"
          size={wide ? 'lg' : 'sm'}
          className={`page-toolbar-button ${wide ? 'gap-1 px-1.5' : 'w-control-sm px-0 [&_svg]:size-4'}`}
          disabled={disabled}
          onClick={onClick}
          aria-label={label}
          aria-expanded={expanded}
          icon={<IconComponent aria-hidden="true" />}
        >
          {text && <span>{text}</span>}
          {hasCount && <span className="text-2xs font-medium tabular-nums">{String(count)}</span>}
        </Button>
      </TooltipTrigger>
      <TooltipLabel label={label} shortcut={shortcut} side="bottom" />
    </Tooltip>
  )
}

export function ToolbarDivider() {
  return <div aria-hidden="true" className="mx-1 h-4 w-px shrink-0 bg-border-subtle" />
}

/** 双击改名的标题。 */
function RenameableTitle(props: {
  readonly title: string
  readonly hint: string
  readonly placeholder: string
  readonly onRename: (next: string) => Promise<void>
}) {
  const { title, hint, placeholder, onRename } = props
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState('')
  const commit = () => {
    setEditing(false)
    const next = draft.trim()
    if (next && next !== title) void onRename(next)
  }
  if (editing) {
    return (
      <Input
        value={draft}
        autoFocus
        placeholder={placeholder}
        className="h-7 min-w-0 max-w-72 flex-1 text-sm"
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault()
            commit()
          } else if (event.key === 'Escape') {
            event.preventDefault()
            setEditing(false)
          }
        }}
      />
    )
  }
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onDoubleClick={() => {
            setDraft(title)
            setEditing(true)
          }}
          className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-left text-sm font-medium text-foreground hover:bg-muted"
        >
          {title}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{hint}</TooltipContent>
    </Tooltip>
  )
}

/** 顶栏：左侧栏开关、可改名的标题与元信息；`children` 是右侧的操作。 */
export function ArtifactToolbar(props: {
  readonly sidebarLabel: string
  readonly sidebarOpen: boolean
  readonly onToggleSidebar: () => void
  readonly title: string
  readonly renameHint: string
  readonly renamePlaceholder: string
  readonly onRename: (next: string) => Promise<void>
  /** 标题后的弱化信息（如字数）；窄面板时调用方不传。 */
  readonly meta?: string | undefined
  readonly children?: ReactNode
}) {
  return (
    <header className="flex h-10 shrink-0 items-center gap-1 border-b border-border-subtle bg-background px-2">
      {/* 同应用窗口栏的左侧栏开关：展开、收起换一对图标，不加按下底色 */}
      <ToolbarButton
        label={props.sidebarLabel}
        icon={props.sidebarOpen ? IconLayoutSidebarLeftCollapse : IconLayoutSidebarLeftExpand}
        expanded={props.sidebarOpen}
        onClick={props.onToggleSidebar}
      />
      <RenameableTitle
        title={props.title}
        hint={props.renameHint}
        placeholder={props.renamePlaceholder}
        onRename={props.onRename}
      />
      {props.meta && <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{props.meta}</span>}
      <div className="ml-auto flex shrink-0 items-center gap-0.5">{props.children}</div>
    </header>
  )
}

/**
 * 左侧栏：标题行带计数；窄面板时以浮层盖在内容上，点遮罩收起。父容器需为 `relative`。
 * 停靠时占位一次到位、只做轻微滑入；浮层整幅从左滑入，遮罩淡入（见 motion.ts）。
 */
export function ArtifactSidebar(props: {
  readonly title: string
  readonly count?: string
  readonly overlay: boolean
  readonly dismissLabel: string
  readonly onDismiss: () => void
  readonly children: ReactNode
}) {
  const { title, count, overlay, dismissLabel, onDismiss, children } = props
  const asideRef = useRef<HTMLElement | null>(null)

  // 浮层侧栏盖住内容，打开时把焦点移进来，键盘（方向键、Esc）直接作用于它；
  // 收起时条目或遮罩随之卸载，焦点落回 body，这时还给打开它的控件（通常是顶栏开关）。
  // 用户已把焦点移到别处时不抢。停靠侧栏不改焦点。
  useEffect(() => {
    if (!overlay) return
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null
    const node = asideRef.current
    node?.focus({ preventScroll: true })
    return () => {
      const active = document.activeElement
      const focusLost = !active || active === document.body || Boolean(node?.contains(active))
      if (focusLost && opener?.isConnected) opener.focus({ preventScroll: true })
    }
  }, [overlay])

  return (
    <>
      {overlay && (
        <button
          type="button"
          aria-label={dismissLabel}
          tabIndex={-1}
          onClick={onDismiss}
          className={`absolute inset-0 z-10 bg-foreground/10 ${MOTION.fade}`}
        />
      )}
      <aside
        ref={asideRef}
        tabIndex={-1}
        aria-label={title}
        className={`flex w-52 shrink-0 flex-col border-r border-border-subtle bg-background outline-none ${
          overlay ? `absolute inset-y-0 left-0 z-20 shadow-lg ${MOTION.sidebarOverlay}` : MOTION.sidebar
        }`}
      >
        <PanelHeader title={title} count={count} />
        <ScrollArea className="min-h-0 flex-1">{children}</ScrollArea>
      </aside>
    </>
  )
}

/** 侧栏与批注抽屉共用的标题行。 */
export function PanelHeader(props: {
  readonly title: string
  readonly count?: string | undefined
  readonly children?: ReactNode
}) {
  return (
    <div className="flex h-9 shrink-0 items-center gap-2 border-b border-border-subtle px-3">
      <span className="truncate text-xs font-medium text-muted-foreground">{props.title}</span>
      {props.count && <span className="shrink-0 text-2xs tabular-nums text-muted-foreground">{props.count}</span>}
      {props.children && <div className="ml-auto flex shrink-0 items-center gap-0.5">{props.children}</div>}
    </div>
  )
}

/** 侧栏条目上的未解决批注数；有待发批注时用警示色。`solid` 用于压在缩略图上，需要不透明底。 */
export function CommentCountBadge(props: { readonly total: number; readonly hasDraft: boolean; readonly solid?: boolean }) {
  const { total, hasDraft, solid } = props
  const tone = solid
    ? hasDraft
      ? 'bg-warning text-background'
      : 'bg-primary text-primary-foreground'
    : hasDraft
      ? 'bg-warning/15 text-warning'
      : 'bg-primary/15 text-link'
  return (
    <span
      className={`inline-flex min-w-5 shrink-0 items-center justify-center rounded-full px-1.5 py-0.5 text-3xs font-medium tabular-nums ${tone}`}
    >
      {String(total)}
    </span>
  )
}

/** 画布右下角的浮动缩放条；点中间的百分比回到 100%。父容器需为 `relative`。 */
export function ZoomControl(props: {
  readonly zoom: number
  readonly onZoomIn: () => void
  readonly onZoomOut: () => void
  readonly onReset: () => void
  readonly labels: { readonly zoomIn: string; readonly zoomOut: string; readonly reset: string }
}) {
  const { zoom, onZoomIn, onZoomOut, onReset, labels } = props
  const iconButton = (label: string, shortcut: string, icon: Icon, onClick: () => void, disabled: boolean) => {
    const IconComponent = icon
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <IconButton
            variant="ghost"
            size="xs"
            className="rounded-full"
            disabled={disabled}
            onClick={onClick}
            label={label}
            icon={<IconComponent aria-hidden="true" />}
          />
        </TooltipTrigger>
        <TooltipLabel label={label} shortcut={shortcut} side="top" />
      </Tooltip>
    )
  }
  return (
    <div
      className={`absolute right-3 bottom-3 z-10 flex items-center gap-0.5 rounded-full border border-border-subtle bg-background/90 p-0.5 shadow-sm backdrop-blur ${MOTION.fade}`}
    >
      {iconButton(labels.zoomOut, SHORTCUT_LABELS.zoomOut, IconMinus, onZoomOut, zoom <= ZOOM_MIN)}
      <Tooltip>
        <TooltipTrigger asChild>
          <Button variant="ghost" size="xs" className="min-w-12 rounded-full tabular-nums" onClick={onReset}>
            {`${String(Math.round(zoom * 100))}%`}
          </Button>
        </TooltipTrigger>
        <TooltipLabel label={labels.reset} shortcut={SHORTCUT_LABELS.zoomReset} side="top" />
      </Tooltip>
      {iconButton(labels.zoomIn, SHORTCUT_LABELS.zoomIn, IconPlus, onZoomIn, zoom >= ZOOM_MAX)}
    </div>
  )
}

/**
 * 面板的状态页：加载中与生成中转圈；找不到给说明；加载失败给重试。
 * 整个面板与画布内（生成中、本页生成中）都用它，保证字号、图标与间距一致。
 */
export function ArtifactStatus(props: {
  readonly kind: 'progress' | 'not-found' | 'failed'
  /** 缩略图等小区域只转圈，不写字。 */
  readonly message?: string
  readonly retry?: { readonly label: string; readonly onRetry: () => void }
}) {
  const { kind, message, retry } = props
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-2 px-6 text-center text-sm text-muted-foreground">
      {kind === 'progress' && <IconLoader2 className="size-5 animate-spin" aria-hidden="true" />}
      {kind === 'not-found' && <IconFileOff className="size-6" aria-hidden="true" />}
      {kind === 'failed' && <IconAlertTriangle className="size-6 text-warning" aria-hidden="true" />}
      {message && <p className={kind === 'failed' ? 'text-foreground' : undefined}>{message}</p>}
      {kind === 'failed' && retry && (
        <Button variant="outline" size="sm" onClick={retry.onRetry} className="mt-1">
          <IconRefresh aria-hidden="true" />
          <span>{retry.label}</span>
        </Button>
      )}
    </div>
  )
}

/** 批注抽屉收起且有待发批注时，顶栏上的一键发送。 */
export function SendDraftsButton(props: {
  readonly label: string
  readonly compactLabel: string
  readonly compact: boolean
  readonly disabled: boolean
  readonly onSend: () => void
}) {
  return (
    <Button variant="primary" size="sm" disabled={props.disabled} onClick={props.onSend} className="mr-0.5 gap-1">
      <IconSend aria-hidden="true" />
      <span>{props.compact ? props.compactLabel : props.label}</span>
    </Button>
  )
}

export interface ExportMenuItem {
  readonly key: string
  readonly icon: Icon
  readonly label: string
  /** 返回 `{ canceled: true }` 表示用户在保存框里取消，不提示成功。 */
  readonly run: () => Promise<{ readonly canceled?: boolean } | void>
  readonly successMessage: string
  /** 缺省用「导出失败」。 */
  readonly failureMessage?: string
}

/** 顶栏导出菜单：各类型只提供菜单项，忙碌态、成功与失败提示由这里统一处理。 */
export function ExportMenu(props: {
  readonly items: readonly ExportMenuItem[]
  readonly disabled: boolean
  readonly compact: boolean
  readonly messages: MessageScope
  readonly logger: AppLogger
  readonly artifactId: string
}) {
  const { items, disabled, compact, messages, logger, artifactId } = props
  const { t } = useMessages(messages)
  const { showNotice } = useShellNotice()
  const [busy, setBusy] = useState<string | null>(null)

  const run = async (item: ExportMenuItem) => {
    if (busy) return
    setBusy(item.key)
    try {
      const result = await item.run()
      if (!result?.canceled) showNotice('success', item.successMessage)
    } catch (error) {
      logger.warn('artifact export failed', { artifactId, kind: item.key, error })
      showNotice('error', item.failureMessage ?? t('export.failed'))
    } finally {
      setBusy(null)
    }
  }

  const label = busy !== null ? t('export.exporting') : t('toolbar.export')
  const trigger = (
    <DropdownMenuTrigger asChild>
      <Button
        variant="outline"
        size={compact ? 'sm' : 'lg'}
        disabled={disabled || busy !== null}
        aria-label={label}
        className={`ml-0.5${compact ? ' w-control-sm px-0 [&_svg]:size-4' : ''}`}
        icon={
          busy !== null ? (
            <IconLoader2 className="animate-spin" aria-hidden="true" />
          ) : (
            <IconDownload aria-hidden="true" />
          )
        }
      >
        {!compact && <span>{label}</span>}
      </Button>
    </DropdownMenuTrigger>
  )

  return (
    <DropdownMenu>
      {compact ? (
        <Tooltip>
          <TooltipTrigger asChild>{trigger}</TooltipTrigger>
          <TooltipContent side="bottom">{label}</TooltipContent>
        </Tooltip>
      ) : (
        trigger
      )}
      <DropdownMenuContent align="end" side="bottom">
        {items.map((item) => {
          const ItemIcon = item.icon
          return (
            <DropdownMenuItem key={item.key} disabled={busy !== null} onSelect={() => void run(item)}>
              <ItemIcon className="mr-2 size-4 text-muted-foreground" aria-hidden="true" />
              <span>{item.label}</span>
            </DropdownMenuItem>
          )
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
