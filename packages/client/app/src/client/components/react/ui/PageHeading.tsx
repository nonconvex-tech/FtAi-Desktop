import type { ReactNode } from 'react'
import { IconArrowLeft } from '@tabler/icons-react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import { Button } from './Button'
import { Tooltip, TooltipContent, TooltipTrigger } from './Tooltip'

/**
 * 沿用页面标题公共几何；动作自然换行，不给插件另起一套标题尺寸。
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
    <header className={cn('page-heading', className)}>
      <div className="page-heading-leading">
        {onBack && <BackButton onBack={onBack} />}
        {leading}
        <div className="page-heading-copy">
          <div className="page-heading-title-row">
            <Heading className="page-heading-title text-2xl font-semibold tracking-tight">{title}</Heading>
            {titleSuffix}
          </div>
          {description && (
            <p className="page-heading-description text-sm leading-5 text-muted-foreground">{description}</p>
          )}
          {metadata && <div className="page-heading-metadata">{metadata}</div>}
        </div>
      </div>
      {actions && <div className="page-heading-actions">{actions}</div>}
    </header>
  )
}

function BackButton({ onBack }: { onBack(): void }) {
  const { t } = useCoreMessages()
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon-xs" className="page-toolbar-button" aria-label={t('common.back')} onClick={onBack}>
          <IconArrowLeft />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">{t('common.back')}</TooltipContent>
    </Tooltip>
  )
}
