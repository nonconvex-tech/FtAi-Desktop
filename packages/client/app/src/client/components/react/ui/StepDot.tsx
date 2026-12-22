import { IconCheck } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

const STATES = {
  pending: 'border border-(--settings-card-divider) bg-(--settings-row-icon-bg) text-muted-foreground',
  active: 'bg-primary text-primary-foreground',
  done: 'border border-success/30 bg-success/10 text-success',
}

/** 步骤前的序号圆点。只列步骤、不跟踪进度时用默认的 `pending`；`done` 打勾。 */
export function StepDot({ index, state = 'pending' }: { index: number; state?: keyof typeof STATES }) {
  return (
    <span
      className={cn(
        'flex size-6 shrink-0 items-center justify-center rounded-full text-xs font-medium tabular-nums',
        STATES[state],
      )}
    >
      {state === 'done' ? <IconCheck className="size-3.5" /> : index}
    </span>
  )
}
