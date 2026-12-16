import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import { IconCheck, IconMinus } from '@tabler/icons-react'
import { cn } from '@/lib/utils'

/**
 * 复选框，全应用只此一份。checked 为 'indeterminate' 时画横线（部分选中）。
 * 是按钮而不是原生 input，外观在两个平台一致；label 用 htmlFor 指向它的 id 即可点击切换。
 */
export const Checkbox = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<'button'>, 'onChange'> & {
    checked: boolean | 'indeterminate'
    onCheckedChange(value: boolean): void
  }
>(function Checkbox({ checked, onCheckedChange, className, onClick, ...props }, ref) {
  const on = checked !== false
  return <button
    {...props}
    ref={ref}
    type="button"
    role="checkbox"
    aria-checked={checked === 'indeterminate' ? 'mixed' : checked}
    // 先交给调用方的 onClick；它调用 preventDefault 时不切换
    onClick={(event) => {
      onClick?.(event)
      if (!event.defaultPrevented) onCheckedChange(checked !== true)
    }}
    className={cn(
      'focus-ring inline-flex size-4 shrink-0 items-center justify-center rounded-[4px] border disabled:opacity-50',
      on ? 'border-primary bg-primary text-primary-foreground' : 'border-input bg-background',
      className,
    )}
  >
    {checked === 'indeterminate' ? <IconMinus aria-hidden className="size-3" stroke={3} /> : checked && <IconCheck aria-hidden className="size-3" stroke={3} />}
  </button>
})
