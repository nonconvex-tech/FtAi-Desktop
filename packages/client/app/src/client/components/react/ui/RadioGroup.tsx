import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import * as Primitive from '@radix-ui/react-radio-group'
import { cn } from '@/lib/utils'

/**
 * 单选组（Radix）：只有选中项进 Tab 序列，方向键在选项间移动并选中，读屏按 radiogroup 朗读。
 * 用 value / onValueChange 受控；aria-label 或 aria-labelledby 给组命名。className 只用于布局。
 */
export const RadioGroup = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.Root>>(function RadioGroup({ className, ...props }, ref) {
  return <Primitive.Root ref={ref} {...props} className={cn('grid gap-1', className)} />
})

/**
 * 单选项：整行可点，左侧圆形标记，children 放标题与可选的说明（说明用 text-muted-foreground 另起一行）。
 * 外观只此一种，调用处不再写边框、底色或选中态。
 * 标记放在与一行文字同高（20px）的盒子里，默认对齐内容第一行；说明再长也不会跑到段落中间。
 * 内容第一行不是一行文字（如带头像的两行条目）时，调用处传 className="items-center" 让标记整体居中。
 */
export const RadioGroupItem = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<typeof Primitive.Item>>(function RadioGroupItem({ className, children, ...props }, ref) {
  return <Primitive.Item ref={ref} {...props} className={cn(
    'group focus-ring flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-accent/60 disabled:pointer-events-none disabled:opacity-50',
    className,
  )}>
    <span aria-hidden className="flex h-5 shrink-0 items-center">
      <span className="flex size-4 items-center justify-center rounded-full border border-input group-data-[state=checked]:border-primary">
        <Primitive.Indicator className="size-2 rounded-full bg-primary" />
      </span>
    </span>
    <span className="min-w-0 flex-1">{children}</span>
  </Primitive.Item>
})
