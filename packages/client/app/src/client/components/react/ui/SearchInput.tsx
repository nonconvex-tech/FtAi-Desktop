import { forwardRef, type ChangeEvent, type ComponentPropsWithoutRef } from 'react'
import { IconSearch, IconX } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

export interface SearchInputProps extends Omit<ComponentPropsWithoutRef<'input'>, 'size'> {
  /**
   * 视觉形态：
   * - `pill`（默认）：全胶囊软凹槽（常态无硬边，聚焦转清晰输入面；适合域 C 工具栏与密集视图）
   * - `surface`：柔和圆角实体面（适合域 B 配置页、能力中心与弹窗搜索）
   */
  variant?: 'pill' | 'surface'
  /** 高度档位：`sm`（28px，工具栏默认）或 `md`（36px，页面/弹窗搜索）。 */
  size?: 'sm' | 'md'
  /** 便捷值变更回调，可与原生 `onChange` 并存。 */
  onValueChange?: (value: string) => void
  /** 提供后在有输入值时显示胶囊清空按钮，并作为该按钮的 `aria-label`。 */
  clearLabel?: string
  /** 点击清空按钮时触发；未提供时回退调用 `onValueChange('')`。 */
  onClear?: () => void
  /** 外层容器附加类名（如控制宽度或弹性收缩）。 */
  containerClassName?: string
}

/**
 * 统一搜索框原语：内置左侧搜索图标、可选右侧清空按钮与明暗成对表面阶梯，
 * 完整转发原生 `<input>` ref 与 ARIA 属性，可直接承接 combobox 键盘检索。
 */
export const SearchInput = forwardRef<HTMLInputElement, SearchInputProps>(function SearchInput(
  {
    variant = 'pill',
    size = 'sm',
    onValueChange,
    clearLabel,
    onClear,
    containerClassName,
    className,
    value,
    onChange,
    disabled,
    ...props
  },
  ref,
) {
  const hasClear =
    typeof value === 'string' &&
    value.length > 0 &&
    Boolean(clearLabel) &&
    Boolean(onClear || onValueChange) &&
    !disabled

  const handleChange = (event: ChangeEvent<HTMLInputElement>) => {
    onChange?.(event)
    onValueChange?.(event.target.value)
  }

  const handleClear = () => {
    if (onClear) onClear()
    else onValueChange?.('')
  }

  return (
    <div
      className={cn('ui-search-field', containerClassName)}
      data-variant={variant}
      data-size={size}
    >
      <IconSearch aria-hidden="true" className="ui-search-icon" />
      <input
        {...props}
        ref={ref}
        value={value}
        disabled={disabled}
        onChange={handleChange}
        className={cn(
          'ui-search-input soft-ring focus-visible:soft-ring-active',
          hasClear && 'has-clear',
          className,
        )}
      />
      {hasClear && (
        <button
          type="button"
          className="ui-search-clear soft-ring focus-visible:soft-ring-active"
          aria-label={clearLabel}
          onClick={handleClear}
        >
          <IconX className="size-3.5" aria-hidden="true" />
        </button>
      )}
    </div>
  )
})
