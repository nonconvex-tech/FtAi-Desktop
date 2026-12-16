import { forwardRef, type ComponentPropsWithoutRef } from 'react'
import * as Primitive from '@radix-ui/react-tabs'
import { cn } from '@/lib/utils'

/**
 * 标签页（Radix）：标签与面板自动关联 id 和 aria-controls，方向键在标签间移动，只有当前标签进 Tab 序列。
 * 用 value / onValueChange 受控。只在「标签切换面板」时用；只切换筛选条件、没有对应面板的用 SegmentedControl。
 */
export const Tabs = Primitive.Root

export const TabsList = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.List>>(function TabsList({ className, ...props }, ref) {
  return <Primitive.List ref={ref} {...props} className={cn('flex min-w-0 items-center gap-1', className)} />
})

/** 标签：h-7，当前标签浅底、正文色，其余为次级文字色；图标尺寸由这里决定。 */
export const TabsTrigger = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<typeof Primitive.Trigger>>(function TabsTrigger({ className, ...props }, ref) {
  return <Primitive.Trigger ref={ref} {...props} className={cn(
    'focus-ring inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm text-muted-foreground hover:text-foreground disabled:pointer-events-none disabled:opacity-50 data-[state=active]:bg-accent data-[state=active]:text-foreground [&>svg]:size-4 [&>svg]:shrink-0',
    className,
  )} />
})

export const TabsContent = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.Content>>(function TabsContent({ className, ...props }, ref) {
  return <Primitive.Content ref={ref} {...props} className={cn('min-h-0 outline-none', className)} />
})
