import { useId, type ReactNode } from 'react'
import type { MessageScope } from '@/i18n/react'
import { useMessages } from '@/composables/react/useMessages'
import { cn } from '@ftai/design-system'

export interface SegmentedOption { value: string; labelKey: string; icon?: ReactNode; disabled?: boolean }
export interface SettingsSegmentedProps {
  value: string
  onValueChange: (value: string) => void
  options: readonly SegmentedOption[]
  groupLabel: string
  messages: MessageScope
  disabled?: boolean
}

export function SettingsSegmented({ value, onValueChange, options, groupLabel, messages, disabled }: SettingsSegmentedProps) {
  const name = useId()
  const { t } = useMessages(messages)
  return <div className="settings-segmented" role="radiogroup" aria-label={groupLabel}>
    {/* 选项图标统一定为 14px 且不收缩，调用方只给图标本身。 */}
    {options.map(option => <label key={option.value} className={cn(
      'settings-segmented-item soft-ring has-[:focus-visible]:soft-ring-active [&>svg]:size-3.5 [&>svg]:shrink-0', value === option.value && 'is-selected',
      (disabled || option.disabled) && 'cursor-not-allowed opacity-50',
    )}>
      {/* 原生同名 radio 负责方向键与单一 Tab 入口；每个实例独立 name，不会互相取消选择。 */}
      <input className="sr-only" type="radio" name={name} value={option.value} checked={value === option.value}
        disabled={disabled || option.disabled} onChange={() => onValueChange(option.value)} />
      {option.icon}<span className="truncate">{t(option.labelKey)}</span>
    </label>)}
  </div>
}
