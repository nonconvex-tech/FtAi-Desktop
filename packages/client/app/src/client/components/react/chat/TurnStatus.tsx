import type { ReactNode } from 'react'
import { IconChevronRight } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

/** 一轮回复的状态行：处理中的计时、「用时 X」与「已停止」。行高至少 24px，流式与完成态切换时不跳。 */
export function TurnStatus({ children }: { children: ReactNode }) {
  return <div className="flex min-h-6 items-center gap-1.5 text-chat font-medium leading-normal tabular-nums text-muted-foreground">{children}</div>
}

/** 可点开执行轨迹的状态行（「用时 X」），行尾箭头指示展开。 */
export function TurnToggle({ open, onToggle, children }: { open: boolean; onToggle(): void; children: ReactNode }) {
  return <TurnStatus>
    <button type="button" className="group/turn focus-ring -ml-1 inline-flex items-center gap-1 rounded-sm px-1 py-0.5 text-left hover:text-foreground" aria-expanded={open} onClick={onToggle}>
      {children}
      <IconChevronRight className={cn('size-3.5 shrink-0 text-tertiary group-hover/turn:text-foreground group-focus-visible/turn:text-foreground', open && 'rotate-90')} aria-hidden="true" />
    </button>
  </TurnStatus>
}
