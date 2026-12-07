import { useId, type ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface SettingsGroupProps {
  title?: string
  description?: ReactNode
  variant?: 'rows' | 'form' | 'plain'
  cardClassName?: string
  titlePrefix?: ReactNode
  titleSuffix?: ReactNode
  action?: ReactNode
  children?: ReactNode
}

export function SettingsGroup({ title, description, variant = 'rows', cardClassName, titlePrefix, titleSuffix, action, children }: SettingsGroupProps) {
  const titleId = useId()
  return <section aria-labelledby={title ? titleId : undefined}>
    {(title || description || action) && <div className="settings-group-header flex items-center justify-between gap-4">
      <div className="min-w-0">
        {title && <div className="flex min-w-0 items-center gap-2">{titlePrefix}<h3 id={titleId} className="min-w-0 truncate text-sm font-semibold">{title}</h3>{titleSuffix}</div>}
        {description && <p className="settings-group-description text-xs text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>}
    {variant === 'plain' ? children : <div className={cn(variant === 'form' ? 'settings-card is-form' : 'settings-card', cardClassName)}>{children}</div>}
  </section>
}
