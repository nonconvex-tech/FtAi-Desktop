import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

/**
 * 检查候选行里标记了 `data-suggestion-truncate` 的标题或说明是否实际发生了横向截断。
 * 留 1px 容差，避免缩放屏下亚像素舍入导致未截断条目误触发。
 */
export function isSuggestionTruncated(container: HTMLElement | null): boolean {
  if (!container) return false
  for (const node of container.querySelectorAll<HTMLElement>('[data-suggestion-truncate]')) {
    if (node.scrollWidth - node.clientWidth > 1) return true
  }
  return false
}

/**
 * 联想浮层候选行的完整信息悬浮提示（主输入框 `/`、`@` 联想与消息编辑态 `@` 联想共用）：
 * - 仅在悬停且标题或说明确实被单行截断时展开，避免短条目频繁弹窗干扰；
 * - 复用封装的 `Tooltip`（Esc 一次透传关闭联想浮层、不截获指针），键盘上下切换候选时按钮不获焦也不会误弹；
 * - 键盘把高亮移离当前行时主动收起已展开的提示，避免旧提示压在新选中行上方。
 */
export function SuggestionTooltip({
  label,
  description,
  badge,
  monoLabel = false,
  align = 'end',
  active = false,
  children,
}: {
  label: string
  description?: string
  badge?: string
  monoLabel?: boolean
  align?: 'start' | 'center' | 'end'
  active?: boolean
  children: ReactElement
}) {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!active) setOpen(false)
  }, [active])
  const handleOpenChange = useCallback((next: boolean) => {
    if (!next) {
      setOpen(false)
      return
    }
    if (isSuggestionTruncated(triggerRef.current)) setOpen(true)
  }, [])
  return (
    <Tooltip open={open} onOpenChange={handleOpenChange}>
      <TooltipTrigger asChild ref={triggerRef}>
        {children}
      </TooltipTrigger>
      <TooltipContent
        side="top"
        align={align}
        sideOffset={6}
        className="react-composer-suggestion-tooltip"
      >
        <div className="flex flex-wrap items-baseline gap-1.5">
          <span className={cn('font-medium text-foreground', monoLabel && 'font-mono')}>
            {label}
          </span>
          {badge && (
            <span className="font-mono text-muted-foreground">{badge}</span>
          )}
        </div>
        {description && (
          <p className="mt-1 whitespace-pre-wrap text-muted-foreground">
            {description}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  )
}
