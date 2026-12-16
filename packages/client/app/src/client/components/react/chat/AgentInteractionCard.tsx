import { useId, type ReactNode, type Ref } from 'react'
import { cn } from '@/lib/utils'

/**
 * 两种交互共享几何与语义；业务变体不再各自构造卡片外壳。
 * `status` 是卡片的处境（useInteractionStatus）：在哪台设备上、设备断开答不了、上一次答复没送到；答不了时底部按钮不可操作。
 */
export function AgentInteractionCard({
  title,
  icon,
  actions,
  footer,
  children,
  cardRef,
  status,
}: {
  title: string
  icon: ReactNode
  actions?: ReactNode
  footer: ReactNode
  children: ReactNode
  cardRef?: Ref<HTMLElement>
  status?: { location: string | null; blocked: string | null; failed: string | null }
}) {
  const blocked = status?.blocked
  const problem = blocked ?? status?.failed
  const titleId = useId()
  return (
    <section
      ref={cardRef}
      className="agent-interaction-card"
      aria-labelledby={titleId}
    >
      <header className="agent-interaction-header">
        <div className="agent-interaction-heading">
          {icon}
          <h2 id={titleId} className="agent-interaction-title">
            {title}
          </h2>
        </div>
        {actions && (
          <div className="agent-interaction-header-actions">{actions}</div>
        )}
      </header>
      <div className="agent-interaction-content">
        {status?.location && <p className="agent-interaction-meta" data-interaction-location>{status.location}</p>}
        {children}
        {problem && <p role="alert" className={cn('agent-interaction-meta', blocked ? 'text-warning' : 'text-destructive')} data-interaction-problem>{problem}</p>}
      </div>
      <footer className={cn('agent-interaction-footer', blocked && 'opacity-50')} {...(blocked ? { inert: '' } : {})}>{footer}</footer>
    </section>
  )
}
