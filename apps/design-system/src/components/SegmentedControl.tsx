import { useId, useRef, useState, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { INDICATOR_MOTION, useSlidingIndicator } from "../lib/use-sliding-indicator"

/*
 * 分段控件的交互规则：
 * - 每段是原生单选框（radio），方向键切换、Tab 只停在选中项、读屏的「第 2 项，共 3 项」都走原生；
 * - 选中：白色滑块 220ms（ease-move）滑到新位置，宽度同步变化；文字颜色瞬时切换，不等滑块；
 * - hover：未选项文字变深，瞬时；键盘聚焦显示 2px 强调色外框；
 * - 适合 2–5 个互斥选项、切换后当场生效（视图、时间粒度）。选项多或要配说明时用下拉或单选列表。
 */


export interface SegmentedOption<T extends string = string> {
  value: T
  label: ReactNode
  icon?: ReactNode
  disabled?: boolean
}

export type SegmentedControlSize = "sm" | "md"

const SIZES: Record<SegmentedControlSize, { root: string; item: string }> = {
  sm: { root: "h-control-sm", item: "px-2.5 [&_svg]:size-3.5" },
  md: { root: "h-control-md", item: "px-3 [&_svg]:size-4" },
}

export interface SegmentedControlProps<T extends string = string> {
  options: readonly SegmentedOption<T>[]
  value?: T
  defaultValue?: T
  onValueChange?: (value: T) => void
  /** 高度 28 / 32，默认 md */
  size?: SegmentedControlSize
  disabled?: boolean
  /** 单选框的 name，参与表单提交时传；不传自动生成 */
  name?: string
  className?: string
  /** 分组的可访问名称，与 aria-labelledby 二选一必填 */
  "aria-label"?: string
  "aria-labelledby"?: string
}

/** 分段控件。宽度随内容；要撑满父级，给 className 加 flex 与 [&>label]:flex-1。 */
export function SegmentedControl<T extends string>({
  options,
  value,
  defaultValue,
  onValueChange,
  size = "md",
  disabled = false,
  name,
  className,
  ...aria
}: SegmentedControlProps<T>) {
  const [inner, setInner] = useState(defaultValue)
  const current = value ?? inner
  const autoName = useId()
  const listRef = useRef<HTMLDivElement>(null)
  const indicator = useSlidingIndicator(listRef, current)

  const select = (next: T) => {
    if (value === undefined) setInner(next)
    onValueChange?.(next)
  }

  return (
    <div
      ref={listRef}
      role="radiogroup"
      aria-disabled={disabled || undefined}
      {...aria}
      className={cn(
        "relative inline-flex rounded-md bg-muted p-0.5 text-control",
        SIZES[size].root,
        disabled && "opacity-40",
        className,
      )}
    >
      {indicator && (
        <span
          aria-hidden
          className={cn(
            // 暗色下 popover 与 muted 同为 gray-4，滑块会融进轨道，改取高两档的 muted-pressed
            "absolute inset-y-0.5 left-0 rounded-sm bg-thumb shadow-raised",
            indicator.animate && INDICATOR_MOTION,
          )}
          style={{ width: indicator.width, transform: `translateX(${indicator.x}px)` }}
        />
      )}
      {options.map((option) => (
        <label
          key={option.value}
          data-value={option.value}
          className={cn("relative flex items-center justify-center", SIZES[size].item, option.disabled && !disabled && "opacity-40")}
        >
          {/* 透明的原生单选框铺满整段：接收点击与焦点，focus-ring 直接画在它上面 */}
          <input
            type="radio"
            name={name ?? autoName}
            value={option.value}
            checked={current === option.value}
            disabled={disabled || option.disabled}
            onChange={() => select(option.value)}
            className="peer absolute inset-0 m-0 appearance-none rounded-sm focus-ring"
          />
          <span className="pointer-events-none relative flex items-center gap-1.5 font-medium whitespace-nowrap text-muted-foreground peer-checked:text-foreground peer-enabled:peer-hover:text-foreground">
            {option.icon}
            {option.label}
          </span>
        </label>
      ))}
    </div>
  )
}
