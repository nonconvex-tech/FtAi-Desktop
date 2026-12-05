import type { ReactNode } from 'react'
import { ComponentTextProvider, TooltipProvider } from '@ftai/design-system'
import { useCoreMessages } from '@/composables/react/useCoreMessages'

/** 设计系统组件在根部要的两样：提示的共享计时，组件自带的文字（关闭、取消等）取核心文案，切换语言即时生效。 */
export function DesignSystemProviders({ children }: { children: ReactNode }) {
  const { t } = useCoreMessages()
  const text = {
    close: t('common.close'),
    cancel: t('common.cancel'),
    confirm: t('common.confirm'),
    notifications: t('common.notifications'),
    select: t('common.select'),
    increment: t('common.increment'),
    decrement: t('common.decrement'),
  }
  return (
    <ComponentTextProvider text={text}>
      <TooltipProvider>{children}</TooltipProvider>
    </ComponentTextProvider>
  )
}
