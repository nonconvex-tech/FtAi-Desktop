import type { ReactElement } from 'react'
import { useCoreMessages } from '@/composables/react/useCoreMessages'
import { cn } from '@/lib/utils'
import type { ModelTag } from '@/types/host/models'
import type { ProviderModel } from '@/types/provider'
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/Tooltip'

const TAG_LABELS: Record<ModelTag, string> = {
  recommended: 'chat.composer.modelProfile.tagRecommended',
  expensive: 'chat.composer.modelProfile.tagExpensive',
  not_recommended: 'chat.composer.modelProfile.tagNotRecommended',
  beta: 'chat.composer.modelProfile.tagBeta',
}

const TAG_TONES: Record<ModelTag, string> = {
  recommended: 'bg-success/10 text-success',
  expensive: 'bg-warning/10 text-warning',
  // 只是提示，不是错误，不用 destructive
  not_recommended: 'bg-muted text-muted-foreground',
  beta: 'bg-primary/10 text-primary',
}

/** 模型行上的标识。标识只作提示，不影响选择与排序。 */
export function ModelTags({ model }: { model: ProviderModel }) {
  const { t } = useCoreMessages()
  const tags = model.profile?.tags ?? []
  if (!tags.length) return null
  return (
    <span className="flex shrink-0 items-center gap-1">
      {tags.map((tag) => (
        <span
          key={tag}
          className={cn('flex h-4 items-center rounded-full px-1.5 text-3xs font-medium', TAG_TONES[tag])}
        >
          {t(TAG_LABELS[tag])}
        </span>
      ))}
    </span>
  )
}

/** 资料卡的内容：只列服务端明确给出的项，未知的能力不显示。 */
export function ModelProfileDetails({ model }: { model: ProviderModel }) {
  const messages = useCoreMessages()
  const { t, n } = messages
  const profile = model.profile
  if (!profile) return null
  const description = profile.description?.[messages.locale()]
  const { multimodal, contextWindow } = profile
  return (
    <>
      <p className="break-words font-medium text-foreground">{model.name}</p>
      {description && <p className="mt-1 break-words text-muted-foreground">{description}</p>}
      {(multimodal !== undefined || contextWindow !== undefined) && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1">
          {multimodal !== undefined && (
            <>
              <dt className="text-muted-foreground">{t('chat.composer.modelProfile.multimodal')}</dt>
              <dd>
                {t(multimodal ? 'chat.composer.modelProfile.imagesSupported' : 'chat.composer.modelProfile.imagesUnsupported')}
              </dd>
            </>
          )}
          {contextWindow !== undefined && (
            <>
              <dt className="text-muted-foreground">{t('chat.composer.modelProfile.contextWindow')}</dt>
              <dd className="tabular-nums">{n(contextWindow, { notation: 'compact', maximumFractionDigits: 1 })}</dd>
            </>
          )}
        </dl>
      )}
    </>
  )
}

/**
 * 给模型菜单的一行包上资料卡，悬停或键盘聚焦到这一行时展开。用 Tooltip 而不是 HoverCard：卡片开着时按 Esc，
 * HoverCard 只关卡片、菜单要再按一次才关；Tooltip 在同一次 Esc 里撤下自己并把按键交给菜单，读屏也能读到内容。
 * 没有资料的模型（第三方提供方的都没有）原样返回这一行。
 */
export function ModelProfileCard({ model, children }: { model: ProviderModel; children: ReactElement }) {
  if (!model.profile) return children
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="left" align="start" sideOffset={8} className="w-64 p-3 text-xs">
        <ModelProfileDetails model={model} />
      </TooltipContent>
    </Tooltip>
  )
}
