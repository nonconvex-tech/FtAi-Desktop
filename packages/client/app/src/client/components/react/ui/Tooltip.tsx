import { forwardRef, useContext, useEffect, useState, type ComponentPropsWithoutRef, type FocusEvent } from 'react'
import { flushSync } from 'react-dom'
import { Slot } from '@radix-ui/react-slot'
import * as Primitive from '@radix-ui/react-tooltip'
import { cn } from '@/lib/utils'
import { EscapeLayerRefresh } from './EscapeLayer'
import { usePortalContainer } from './PortalContainer'

export function TooltipProvider(props: ComponentPropsWithoutRef<typeof Primitive.Provider>) {
  return <Primitive.Provider delayDuration={400} skipDelayDuration={0} disableHoverableContent {...props} />
}
export function Tooltip({ open, defaultOpen = false, onOpenChange, ...props }: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  const [localOpen, setLocalOpen] = useState(defaultOpen)
  const refreshLayer = useContext(EscapeLayerRefresh)
  useEffect(() => {
    if (!(open ?? localOpen)) return
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      // Radix 的 Tooltip 也会在 document 捕获阶段 preventDefault，不能让纯提示吞掉局部关闭/停止键。
      // 仅在这个原生按键回调同步撤下提示及其监听；不清除或绕过其他控件的 defaultPrevented。
      flushSync(() => { if (open === undefined) setLocalOpen(false); onOpenChange?.(false) })
      // 清理先完成，再让最近的内容层重新计算接管状态；同一次 Esc 可以继续关闭该层。
      if (refreshLayer) flushSync(refreshLayer)
    }
    window.addEventListener('keydown', escape, true)
    return () => window.removeEventListener('keydown', escape, true)
  }, [open, localOpen, onOpenChange, refreshLayer])
  // 始终向 Radix 传受控状态，让全局开启事件先于 Content 挂载发出。
  // 1.4.1 的非受控回调在 effect 中触发，React 18 下可能被自身刚装好的关闭监听接住。
  return <Primitive.Root {...props} open={open ?? localOpen} onOpenChange={next => {
    if (open === undefined) setLocalOpen(next)
    onOpenChange?.(next)
  }} />
}
type TriggerProps = ComponentPropsWithoutRef<typeof Primitive.Trigger>

/**
 * 只把键盘聚焦交给 Radix 的 Trigger：它的 onFocus 一触发就立刻开启，并清掉悬停的延迟计时。
 * - 沿用旧入口的 ignoreNonKeyboardFocus：关闭弹窗还焦点时，不因鼠标操作留下的焦点误弹提示。
 * - 菜单项随鼠标移动被脚本聚焦，可能继承 :focus-visible，也不算键盘聚焦：指针在上面时交给悬停的延迟，
 *   否则快速划过菜单时每一行都会立刻弹一次。
 * 不用 preventDefault 拦：asChild 时菜单项读的是同一个事件，会跳过自己的高亮（data-highlighted）。
 */
const KeyboardFocusGate = forwardRef<HTMLButtonElement, TriggerProps & { ownFocus?: TriggerProps['onFocus'] }>(function KeyboardFocusGate(
  { asChild, ownFocus, onFocus, ...props }, ref,
) {
  const Component = asChild ? Slot : 'button'
  return <Component {...props} ref={ref} onFocus={(event: FocusEvent<HTMLButtonElement>) => {
    ownFocus?.(event)
    const trigger = event.currentTarget
    if (trigger.matches(':focus-visible') && !trigger.matches(':hover')) onFocus?.(event)
  }} />
})

export const TooltipTrigger = forwardRef<HTMLButtonElement, TriggerProps>(function TooltipTrigger(
  { asChild, children, onFocus, ...props }, ref,
) {
  return <Primitive.Trigger {...props} ref={ref} asChild>
    <KeyboardFocusGate asChild={asChild} ownFocus={onFocus}>{children}</KeyboardFocusGate>
  </Primitive.Trigger>
})

export const TooltipContent = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.Content>>(function TooltipContent(
  { sideOffset = 4, collisionPadding = 8, className, style, ...props }, ref,
) {
  const container = usePortalContainer()
  // 入场动画会短暂盖住触发器，透明时也会抢走指针。用行内默认值避免被 Radix 在模态层写入的 auto 覆盖。
  // 需要移入提示时，给 Tooltip 传 disableHoverableContent={false}，并将内容的 style.pointerEvents 设为 'auto'。
  return <Primitive.Portal container={container}>
    <Primitive.Content {...props} ref={ref} sideOffset={sideOffset} collisionPadding={collisionPadding}
      style={{ pointerEvents: 'none', ...style }}
      className={cn(
        // 不保留退出动画：Radix 1.4.1 的旧 Content 会监听全局开启事件，退出期重开会把自己立即关掉。
        'surface-card glass-panel z-50 max-w-[min(15rem,calc(100vw-1rem))] overflow-hidden rounded-md px-2.5 py-1.5 text-xs text-popover-foreground [overflow-wrap:anywhere] animate-in fade-in-0 zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 motion-reduce:animate-none', className,
      )} />
  </Primitive.Portal>
})
