import { useId, type ReactNode } from 'react'
import { SurfaceCard } from '../ui/SurfaceCard'

export interface SettingsGroupProps {
  title?: string
  description?: ReactNode
  variant?: 'rows' | 'form' | 'plain'
  titlePrefix?: ReactNode
  titleSuffix?: ReactNode
  action?: ReactNode
  children?: ReactNode
}

export function SettingsGroup({ title, description, variant = 'rows', titlePrefix, titleSuffix, action, children }: SettingsGroupProps) {
  const titleId = useId()
  return <section aria-labelledby={title ? titleId : undefined}>
    {(title || description || action) && <div className="flex items-center justify-between gap-4 pb-2.5">
      <div className="min-w-0">
        {title && <div className="flex min-w-0 items-center gap-2">{titlePrefix}<h3 id={titleId} className="min-w-0 truncate text-sm font-semibold">{title}</h3>{titleSuffix}</div>}
        {description && <p className="mt-1 max-w-176 text-xs text-muted-foreground">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
    </div>}
    {variant === 'plain' ? children : <SurfaceCard as="div" variant={variant === 'form' ? 'form' : 'section'}>{children}</SurfaceCard>}
  </section>
}
