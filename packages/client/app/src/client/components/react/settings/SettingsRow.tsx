import type { ReactNode } from 'react'
import { IconChevronRight } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { RowFrame } from '../ui/RowFrame'

export interface SettingsRowProps {
  title: string
  description?: string
  truncateTitle?: boolean
  titleSuffix?: ReactNode
  /** 行首标识（服务商品牌等），放进统一的图标底座。同一张卡片里要么每行都有，要么都没有，文字左缘才对齐。 */
  icon?: ReactNode
  action?: ReactNode
  content?: ReactNode
  children?: ReactNode
  /** 要用户处理的行，整行铺警示底色。 */
  attention?: boolean
  className?: string
  /** 整行进入二级页：行变成按钮，右侧在 action 之后补一个箭头。action 只放状态文字，不放控件（按钮里不能再套按钮）。 */
  onOpen?: () => void
}

/** 行首图标的底座，设置行与模型页的服务商共用。 */
export function RowIcon({ children }: { children: ReactNode }) {
  return <span aria-hidden="true" className="flex size-7.5 shrink-0 items-center justify-center rounded-md bg-(--settings-row-icon-bg) text-foreground">{children}</span>
}

/** 整行宽内容单独放 content，避免编辑器被挤进左侧窄列；分隔线由所在的 SurfaceCard 画。 */
export function SettingsRow({ title, description, truncateTitle, titleSuffix, icon, action, content, children, attention = false, className, onOpen }: SettingsRowProps) {
  const stacked = content !== undefined && content !== null
  // 无副标题、无展开内容与自定义子块时判定为纯单行，自动收紧垂直高度。
  const singleLine = !description && !stacked && (children === undefined || children === null)
  // 后缀与标题并排时标题必须能截断，后缀才不会被挤出；单独的标题按 truncateTitle 决定。
  const titleText = <div className={cn('text-sm font-medium', (truncateTitle || titleSuffix) && 'truncate')}>{title}</div>
  const text = <div className="min-w-0">
    {titleSuffix ? <div className="flex min-w-0 items-center gap-2">{titleText}{titleSuffix}</div> : titleText}
    {description && <div className="mt-0.5 text-xs break-words text-muted-foreground">{description}</div>}
    {children}
  </div>
  const heading = icon ? <div className="flex min-w-0 items-center gap-3"><RowIcon>{icon}</RowIcon>{text}</div> : text
  const frame = { single: singleLine, attention, className }
  if (onOpen) return <RowFrame as="button" {...frame} onClick={onOpen}>
    {heading}
    <div className="flex min-w-40 shrink-0 items-center justify-end gap-2">{action}<IconChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" /></div>
  </RowFrame>
  return <RowFrame {...frame} stacked={stacked}>
    <div className={stacked ? 'flex items-center justify-between gap-6' : 'contents'}>
      {heading}
      {action && <div className="flex min-w-40 shrink-0 items-center justify-end gap-2">{action}</div>}
    </div>
    {content}
  </RowFrame>
}

