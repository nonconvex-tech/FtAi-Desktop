import type { ReactNode } from 'react'
import { IconArrowLeft } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { IconButton } from './IconButton'
import { Tooltip, TooltipContent, TooltipTrigger } from './Tooltip'

/**
 * 设置页、功能页与能力中心共用的页头：标题 22px，动作放不下时换行。
 * 返回键与 leading 在标题左侧，metadata 在说明下方；标题默认 h1，设置等子页传 h2。
 */
export function PageHeading({
  title,
  description,
  titleSuffix,
  actions,
  leading,
  metadata,
  onBack,
  level: Heading = 'h1',
  className,
}: {
  title: string
  description?: ReactNode
  titleSuffix?: ReactNode
  actions?: ReactNode
  leading?: ReactNode
  metadata?: ReactNode
  /** 传入时在标题左侧显示返回键。 */
  onBack?(): void
  level?: 'h1' | 'h2'
  className?: string
}) {
  return (
    <header className={cn('flex min-w-0 flex-wrap items-start gap-4', className)}>
      <div className="flex min-w-0 flex-1 basis-72 items-start gap-2">
        {onBack && <BackButton onBack={onBack} />}
        {leading}
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <Heading className="min-w-0 text-[1.375rem] leading-7.5 font-semibold tracking-tight [overflow-wrap:anywhere]">{title}</Heading>
            {titleSuffix}
          </div>
          {description && (
            <p className="mt-1.5 text-sm leading-5 text-muted-foreground [overflow-wrap:anywhere]">{description}</p>
          )}
          {metadata && <div className="mt-2">{metadata}</div>}
        </div>
      </div>
      {actions && <div className="flex max-w-full flex-wrap items-center gap-1.5">{actions}</div>}
    </header>
  )
}

function BackButton({ onBack }: { onBack(): void }) {
  const { t } = useCoreMessages()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <IconButton aria-label={t('common.back')} onClick={onBack}>
          <IconArrowLeft />
        </IconButton>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('common.back')}</TooltipContent>
    </Tooltip>
  )
}
