import { useId, type ComponentPropsWithoutRef, type ReactNode, type Ref } from 'react'
import type { Icon } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { ComposerCard } from './ComposerCard'
import { TranscriptCard } from './TranscriptCard'

/**
 * 审批卡与提问卡共用的外壳：出现时占着输入框的位置，所以外观就是 `ComposerCard`。
 * `status` 是卡片的处境（useInteractionStatus）：在哪台设备上、设备断开答不了、上一次答复没送到；答不了时底部按钮不可操作。
 */
export function AgentInteractionCard({
  title,
  icon: TitleIcon,
  actions,
  footer,
  children,
  cardRef,
  status,
}: {
  title: string
  icon: Icon
  actions?: ReactNode
  footer: ReactNode
  children: ReactNode
  cardRef?: Ref<HTMLDivElement>
  status?: { location: string | null; blocked: string | null; failed: string | null }
}) {
  const blocked = status?.blocked
  const problem = blocked ?? status?.failed
  const titleId = useId()
  return (
    <ComposerCard ref={cardRef} role="region" aria-labelledby={titleId} className="flex w-full min-w-0 flex-col gap-2.5 px-4 py-3.5">
      <header className="flex min-w-0 items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-sm font-semibold leading-5">
          <TitleIcon className="size-4 shrink-0" aria-hidden />
          <h2 id={titleId} className="min-w-0 [overflow-wrap:anywhere]">{title}</h2>
        </div>
        {actions && <div className="flex shrink-0 items-center gap-0.5">{actions}</div>}
      </header>
      <div className="flex min-w-0 flex-col gap-2">
        {status?.location && <InteractionText data-interaction-location>{status.location}</InteractionText>}
        {children}
        {problem && <InteractionText role="alert" tone={blocked ? 'warning' : 'error'} data-interaction-problem>{problem}</InteractionText>}
      </div>
      <footer className={cn('flex min-w-0 items-center justify-end gap-2 pt-1', blocked && 'opacity-50')} {...(blocked ? { inert: '' } : {})}>{footer}</footer>
    </ComposerCard>
  )
}

const TONE = { warning: 'text-warning', error: 'text-destructive' }

/** 卡片里的说明：原因、来源、所在设备与出错提示。`clamp` 用于长网址，先只显示三行。 */
export function InteractionText({ tone, clamp = false, className, ...props }: ComponentPropsWithoutRef<'p'> & { tone?: keyof typeof TONE; clamp?: boolean }) {
  return <p {...props} className={cn('min-w-0 text-xs leading-5 text-muted-foreground [overflow-wrap:anywhere]', tone && TONE[tone], clamp && 'line-clamp-3', className)} />
}

/** 限高的滚动区：卡片叠在输入框的位置上，内容再长也不能把按钮顶出窗口。 */
export const INTERACTION_SCROLL = 'max-h-44 min-w-0 overflow-x-hidden overflow-y-auto overscroll-contain [scrollbar-gutter:stable]'

/** 凹槽面板：待审批的命令、文件清单、计划全文，与过程行展开后的卡片同一套外观。 */
export function InteractionPanel({ children }: { children: ReactNode }) {
  return <TranscriptCard><div className={cn(INTERACTION_SCROLL, 'p-2.5')}>{children}</div></TranscriptCard>
}
