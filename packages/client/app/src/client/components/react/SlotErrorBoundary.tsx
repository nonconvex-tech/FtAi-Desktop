import { useState, type ReactNode } from 'react'
import { IconAlertTriangle } from '@tabler/icons-react'
import type { FeatureDefinition } from '@ftai/plugin-sdk/features'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { logger } from '@/lib/logger'
import { ReactErrorBoundary } from '@/lib/react-error-boundary'
import { Button } from './ui/Button'
import { EmptyState } from './ui/EmptyState'

/**
 * 插件画在应用里的一块。每块单独包一层：它渲染出错时只换掉这一块并上报，应用与别的插件照常。
 * 占一整页的（功能页、设置页、右栏标签）写 `page`，说明打不开并给重试；其余的小块直接不显示，或者用给的 `fallback`。
 */
export function SlotErrorBoundary({ feature, slot, page = false, fallback, children }: {
  feature: Pick<FeatureDefinition, 'id' | 'name'>
  slot: string
  page?: boolean
  fallback?: ReactNode
  children: ReactNode
}) {
  const [attempt, setAttempt] = useState(0)
  return <ReactErrorBoundary
    resetKey={attempt}
    onError={(error, info) => logger.error('[react:features] slot failed', { id: feature.id, slot, error, componentStack: info.componentStack })}
    fallback={page ? <SlotFailure feature={feature} onRetry={() => setAttempt(value => value + 1)} /> : fallback}
  >{children}</ReactErrorBoundary>
}

function SlotFailure({ feature, onRetry }: { feature: Pick<FeatureDefinition, 'name'>; onRetry(): void }) {
  const { t } = useCoreMessages()
  return <EmptyState
    fill
    tone="destructive"
    icon={<IconAlertTriangle />}
    title={t('shell.featureFailed', { name: feature.name() })}
    action={<Button variant="outline" size="sm" onClick={onRetry}>{t('common.retry')}</Button>}
  />
}
