import { useState, type ReactNode } from 'react'
import { IconChevronDown, IconChevronRight } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

/**
 * 输入框上方状态卡里各段共用的几何与字号。状态卡是输入框的附注，不和输入框抢视线：
 * 每行 28px、12px 字，标题次级色，说明用三级文字色；行首图标 14px。
 */
export const STATUS_ROW = 'flex h-7 shrink-0 items-center gap-2 px-3'
/** 整行可点时（展开、打开会话）叠在 STATUS_ROW 上的部分。 */
export const STATUS_ROW_BUTTON = 'focus-ring w-full rounded-md text-left'
export const STATUS_ICON = 'size-3.5 shrink-0 text-muted-foreground'
export const STATUS_TITLE = 'shrink-0 text-xs font-medium text-muted-foreground'
export const STATUS_DETAIL = 'min-w-0 truncate text-xs text-tertiary'
export const STATUS_CHEVRON = 'size-3.5 shrink-0 text-tertiary'
/** 相邻两段之间的分隔线；卡片最前面的提示行不带它，与下面的第一段之间就没有线。 */
export const STATUS_DIVIDED = '[&+&]:border-t [&+&]:border-border/60'
/** 正文可以滚动的一段：卡片放不下时压缩正文，至少留下完整的一行（线另算，不占这 28px）。 */
export const STATUS_SECTION = `${STATUS_DIVIDED} box-content flex min-h-7 flex-col`

/** 状态卡里带标题行的一段。给了 `onOpen` 是点了去别处，否则点标题行展开 `children`。 */
export function StatusItem({ label, icon, title, detail, summary, meta, tooltip, actions, busy, className, bodyClassName, onOpen, children }: {
  /** 这一段的无障碍名称。 */
  label?: string
  icon: ReactNode
  title: ReactNode
  /** 标题后的说明，一直显示。 */
  detail?: ReactNode
  /** 收起时才显示的说明，展开后正文里有。 */
  summary?: ReactNode
  /** 行尾的计数或状态。 */
  meta?: ReactNode
  tooltip?: string
  /** 标题行后面的按钮，不属于展开的点击范围。 */
  actions?: ReactNode
  busy?: boolean
  className?: string
  bodyClassName?: string
  onOpen?(): void
  children?: ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  return (
    <section aria-label={label} aria-busy={busy} className={cn(STATUS_SECTION, className)}>
      <div className="flex shrink-0 items-center">
        <button
          type="button"
          className={cn(STATUS_ROW, STATUS_ROW_BUTTON, 'min-w-0 flex-1')}
          title={tooltip}
          aria-expanded={onOpen ? undefined : expanded}
          onClick={onOpen ?? (() => setExpanded(!expanded))}
        >
          {icon}
          <span className="flex min-w-0 flex-1 items-baseline gap-1.5">
            <span className={STATUS_TITLE}>{title}</span>
            {detail && <span className={STATUS_DETAIL}>{detail}</span>}
            {summary && !expanded && <span className={STATUS_DETAIL}>{summary}</span>}
          </span>
          {meta && <span className="shrink-0 text-xs tabular-nums text-tertiary">{meta}</span>}
          {onOpen
            ? <IconChevronRight className={STATUS_CHEVRON} aria-hidden="true" />
            : <IconChevronDown className={cn(STATUS_CHEVRON, expanded && 'rotate-180')} aria-hidden="true" />}
        </button>
        {actions}
      </div>
      {/* 内边距放在滚动区里面：正文可以一直压到没有，不会伸出这一段、盖住下一段 */}
      {expanded && <div className="min-h-0 overflow-y-auto overscroll-contain"><div className={bodyClassName}>{children}</div></div>}
    </section>
  )
}
