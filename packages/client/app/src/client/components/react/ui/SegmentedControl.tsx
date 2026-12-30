import type { KeyboardEvent, ReactNode } from 'react'
import { cn } from '@/lib/utils'
import { Tooltip, TooltipContent, TooltipTrigger } from './Tooltip'

export interface SegmentedControlOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  /** 悬停说明；`iconOnly` 时必给，看不到名称。 */
  tip?: ReactNode
  /** 叠在这一段右上角的标记，如状态圆点。 */
  mark?: ReactNode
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
   * - `xs`：紧凑面板筛选条（如侧边批注筛选）
   * - `sm`：对话卡片与工具栏切换（如行情卡周期）
   * - `md`：配置页与内页主切换（默认）
   */
  size?: 'xs' | 'sm' | 'md'
  /**
   * 语义角色：
   * - `group`（默认）：状态/筛选切换（`aria-pressed`）
   * - `radiogroup`：设置项单选（`role="radio"` + `aria-checked` + 方向键切段）
   * - `tablist`：内容面板切换（`role="tab"` + `aria-selected` + 方向键切段）
   */
  role?: 'group' | 'radiogroup' | 'tablist'
  /** 各段按最宽项等宽排列，适合短标签二选一/三选一。 */
  equalWidth?: boolean
  /** 只画图标，各段 28px 宽、紧挨着；名称留给读屏，另给 `tip`。 */
  iconOnly?: boolean
  disabled?: boolean
  className?: string
}

/** 三档总高 26 / 30 / 32px。各段撑满轨道，调用处需要对齐相邻控件时只改总高。 */
const SIZE = {
  xs: { track: 'h-6.5 p-0.5 text-xs', item: 'gap-1 px-2 [&>svg]:size-3' },
  sm: { track: 'h-7.5 p-0.5 text-xs', item: 'gap-1.5 px-2.5 [&>svg]:size-3.5' },
  md: { track: 'h-8 p-0.75 text-sm', item: 'gap-1.5 px-2.5 [&>svg]:size-3.5' },
}
/** 各角色里一段的语义与表示选中的属性。 */
const ITEM = {
  group: { role: undefined, selected: 'aria-pressed' },
  radiogroup: { role: 'radio', selected: 'aria-checked' },
  tablist: { role: 'tab', selected: 'aria-selected' },
} as const
const STEP: Record<string, number> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }

/** 全胶囊分段切换：设置项单选、内页标签、行情周期与面板筛选共用。 */
export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  label,
  size = 'md',
  role = 'group',
  equalWidth = false,
  iconOnly = false,
  disabled = false,
  className,
}: SegmentedControlProps<T>) {
  const item = ITEM[role]
  const enabled = options.filter((option) => !disabled && !option.disabled)
  // 单选与标签页整组只占一个 Tab 位，方向键在组内移动并选中；没有选中项时从第一段进入。
  const roving = role !== 'group'
  const entry = enabled.find((option) => option.value === value) ?? enabled[0]

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!roving || enabled.length < 2) return
    const step = STEP[event.key]
    const current = enabled.findIndex((option) => option.value === value)
    const target = event.key === 'Home' ? enabled[0]
      : event.key === 'End' ? enabled[enabled.length - 1]
        : step ? enabled[(Math.max(current, 0) + step + enabled.length) % enabled.length] : undefined
    if (!target) return
    event.preventDefault()
    onValueChange(target.value)
    for (const button of event.currentTarget.querySelectorAll<HTMLButtonElement>('[data-segmented-value]')) {
      if (button.dataset.segmentedValue === target.value) button.focus()
    }
  }

  return (
    <div
      role={role}
      aria-label={label}
      data-segmented
      className={cn(
        'shrink-0 rounded-full bg-(--settings-segmented-track-bg)',
        !iconOnly && 'gap-0.5',
        equalWidth ? 'inline-grid auto-cols-[minmax(max-content,1fr)] grid-flow-col' : 'inline-flex',
        SIZE[size].track,
        className,
      )}
      onKeyDown={handleKeyDown}
    >
      {options.map((option) => {
        const selected = option.value === value
        const segment = (
          <button
            key={option.value}
            id={option.id}
            type="button"
            role={item.role}
            tabIndex={roving ? (option === entry ? 0 : -1) : undefined}
            {...{ [item.selected]: selected }}
            aria-controls={option.controls}
            disabled={disabled || option.disabled}
            data-segmented-value={option.value}
            className={cn(
              'focus-ring relative inline-flex min-w-0 items-center justify-center rounded-full whitespace-nowrap disabled:opacity-50 [&>svg]:shrink-0',
              iconOnly ? 'w-7 [&>svg]:size-4' : SIZE[size].item,
              selected
                ? 'bg-(--settings-segmented-thumb-bg) font-medium text-foreground shadow-(--settings-segmented-thumb-shadow)'
                : 'text-muted-foreground enabled:hover:text-foreground',
            )}
            onClick={() => {
              if (!selected) onValueChange(option.value)
            }}
          >
            {option.icon}
            <span className={iconOnly ? 'sr-only' : 'min-w-0 truncate'}>{option.label}</span>
            {option.mark && <span aria-hidden className="absolute end-0.5 top-0.5 flex">{option.mark}</span>}
          </button>
        )
        return option.tip ? <Tooltip key={option.value}><TooltipTrigger asChild>{segment}</TooltipTrigger><TooltipContent side="bottom">{option.tip}</TooltipContent></Tooltip> : segment
      })}
    </div>
  )
}
