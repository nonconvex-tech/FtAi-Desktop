import type { KeyboardEvent, ReactNode } from 'react'
import { cn } from '@/lib/utils'

export interface SegmentedControlOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
  /** 关联内容区 id（用于 tablist 或 group 的 `aria-controls`）。 */
  controls?: string
  /** 选项按钮 id（配合 `role="tabpanel"` 的 `aria-labelledby`）。 */
  id?: string
}

export interface SegmentedControlProps<T extends string = string> {
  value: T
  onValueChange(value: NoInfer<T>): void
  options: readonly SegmentedControlOption<T>[]
  /** 读屏分组名称。 */
  label: string
  /**
   * 尺寸档位：
   * - `xs`：紧凑面板筛选条（22px 项高，11px 字号，如侧边批注筛选）
   * - `sm`：对话卡片与工具栏切换（26px 项高，12px 字号，如行情卡周期）
   * - `md`：配置页与内页主切换（28px 项高，12.5px 字号，默认）
   */
  size?: 'xs' | 'sm' | 'md'
  /**
   * 语义角色：
   * - `group`（默认）：状态/筛选切换（`role="group"` + `aria-pressed`）
   * - `tablist`：内容面板切换（`role="tablist"` + `role="tab"` + `aria-selected` + 方向键切段）
   */
  role?: 'group' | 'tablist'
  /** 各段按最宽项等宽排列，适合短标签二选一/三选一。 */
  equalWidth?: boolean
  disabled?: boolean
  className?: string
}

/**
 * 全胶囊分段切换控件：浅色 5.5% 轨道 + 纯白浮起滑块，深色 7% 轨道 + `#2d2d2d` 滑块。
 * 统一承载内页 Tab、对话行情卡周期与紧凑面板筛选，替代手写方角 `bg-muted/60` 拼接。
 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  label,
  size = 'md',
  role = 'group',
  equalWidth = false,
  disabled = false,
  className,
}: SegmentedControlProps<T>) {
  const isTablist = role === 'tablist'

  // tablist 语义下支持左右方向键与 Home/End 在可用项间循环切换，遵循 WAI-ARIA Tabs 交互预期。
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!isTablist || disabled) return
    const enabled = options.filter((opt) => !opt.disabled)
    if (enabled.length < 2) return
    const currentIndex = enabled.findIndex((opt) => opt.value === value)
    let nextIndex = -1
    if (event.key === 'ArrowRight') nextIndex = (currentIndex + 1) % enabled.length
    else if (event.key === 'ArrowLeft') nextIndex = (currentIndex - 1 + enabled.length) % enabled.length
    else if (event.key === 'Home') nextIndex = 0
    else if (event.key === 'End') nextIndex = enabled.length - 1
    if (nextIndex < 0) return

    event.preventDefault()
    const target = enabled[nextIndex]
    if (!target) return
    onValueChange(target.value)
    const buttons = event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-segmented-value]')
    for (const button of buttons) {
      if (button.dataset.segmentedValue === target.value) {
        button.focus()
        break
      }
    }
  }

  return (
    <div
      role={role}
      aria-label={label}
      data-size={size}
      data-equal-width={equalWidth ? 'true' : undefined}
      className={cn('ui-segmented', className)}
      onKeyDown={handleKeyDown}
    >
      {options.map((option) => {
        const selected = option.value === value
        const itemDisabled = disabled || Boolean(option.disabled)
        return (
          <button
            key={option.value}
            id={option.id}
            type="button"
            role={isTablist ? 'tab' : undefined}
            tabIndex={isTablist ? (selected ? 0 : -1) : undefined}
            aria-selected={isTablist ? selected : undefined}
            aria-pressed={isTablist ? undefined : selected}
            aria-controls={option.controls}
            disabled={itemDisabled}
            data-selected={selected ? 'true' : 'false'}
            data-segmented-value={option.value}
            className="ui-segmented-item soft-ring focus-visible:soft-ring-active"
            onClick={() => {
              if (!itemDisabled && !selected) onValueChange(option.value)
            }}
          >
            {option.icon}
            <span className="inline-flex min-w-0 items-center gap-1 truncate">{option.label}</span>
          </button>
        )
      })}
    </div>
  )
}
