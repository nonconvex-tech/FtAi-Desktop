import { createContext, forwardRef, useContext, useRef, type ComponentPropsWithoutRef, type HTMLAttributes } from 'react'
import * as Primitive from '@radix-ui/react-dropdown-menu'
import { IconCheck, IconChevronRight, IconCircleFilled } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { EscapeLayer } from './EscapeLayer'
import { stillWhileClosing } from './menu-item-pointer'
import { usePortalContainer } from './PortalContainer'

/**
 * 关闭菜单时归还焦点的依据：最近一次操作是鼠标还是键盘，以及触发器。
 * Radix 在鼠标按下打开菜单时阻止了默认行为，浏览器不会以鼠标方式聚焦触发器，仍沿用之前的键盘方式
 * （比如刚在输入框里打过字），关闭时 Radix 把焦点还给触发器，触发器就带上键盘焦点框。
 * 这里按最近一次操作区分：鼠标操作关闭后焦点仍回到触发器，但不显示焦点框；键盘操作照常显示。
 */
interface FocusReturn { input: 'pointer' | 'keyboard'; trigger: HTMLElement | null }
const FocusReturnContext = createContext<{ current: FocusReturn } | null>(null)

export function DropdownMenu(props: ComponentPropsWithoutRef<typeof Primitive.Root>) {
  const focus = useRef<FocusReturn>({ input: 'pointer', trigger: null })
  return <FocusReturnContext.Provider value={focus}><Primitive.Root {...props} /></FocusReturnContext.Provider>
}

export const DropdownMenuTrigger = forwardRef<
  HTMLButtonElement,
  ComponentPropsWithoutRef<typeof Primitive.Trigger>
>(function DropdownMenuTrigger({ onPointerDown, onKeyDown, ...props }, ref) {
  const focus = useContext(FocusReturnContext)
  return (
    <Primitive.Trigger
      ref={ref}
      {...props}
      onPointerDown={(event) => {
        if (focus) focus.current = { input: 'pointer', trigger: event.currentTarget }
        onPointerDown?.(event)
      }}
      onKeyDown={(event) => {
        if (focus) focus.current = { input: 'keyboard', trigger: event.currentTarget }
        onKeyDown?.(event)
      }}
    />
  )
})
export const DropdownMenuGroup = Primitive.Group
export const DropdownMenuRadioGroup = Primitive.RadioGroup

// 外壳几何与材质：popover-card 只用投影勾边，开合按方位淡入缩放；
// 键盘循环与碰撞边距沿用库默认（不循环、贴边 0），需要时由调用方显式传入。
// 菜单常压在侧栏、标题栏这些拖窗区域上，不退出拖窗时点击在系统层就被当成拖窗吞掉（同 Dialog）
const contentClass =
  'window-no-drag-clip popover-card outline-none z-50 max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] min-w-32 overflow-x-hidden overflow-y-auto overscroll-contain rounded-md p-1 text-popover-foreground data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-95 data-[state=open]:zoom-in-95 data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2'
const itemStateClass =
  'relative flex cursor-default select-none items-center rounded-sm text-sm data-[highlighted]:bg-accent/80 data-[highlighted]:text-accent-foreground data-[highlighted]:outline-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50'

export const DropdownMenuContent = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Content>
>(function DropdownMenuContent({ className, sideOffset = 4, onKeyDownCapture, onPointerDownCapture, onPointerDownOutside, onCloseAutoFocus, ...props }, ref) {
  const focus = useContext(FocusReturnContext)
  const container = usePortalContainer()
  const record = (input: FocusReturn['input']) => { if (focus) focus.current = { ...focus.current, input } }
  return (
    <EscapeLayer>{revision => <Primitive.Portal container={container}>
      <Primitive.Content
        ref={ref}
        sideOffset={sideOffset}
        {...props}
        onKeyDownCapture={(event) => { record('keyboard'); onKeyDownCapture?.(event) }}
        onPointerDownCapture={(event) => { record('pointer'); onPointerDownCapture?.(event) }}
        onPointerDownOutside={(event) => { record('pointer'); onPointerDownOutside?.(event) }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event)
          const trigger = focus?.current.trigger
          if (event.defaultPrevented || focus?.current.input !== 'pointer' || !trigger) return
          // Radix 随后同步把焦点还给触发器；等它做完，鼠标操作的这次换成不显示焦点框的聚焦，焦点位置不变。
          queueMicrotask(() => {
            if (document.activeElement !== trigger || !trigger.matches(':focus-visible')) return
            trigger.blur()
            trigger.focus({ preventScroll: true, focusVisible: false })
          })
        }}
        data-react-escape-layer=""
        data-react-escape-revision={revision}
        className={cn(contentClass, className)}
      />
    </Primitive.Portal>}</EscapeLayer>
  )
})
// 高亮时连同后代一起换成 accent-foreground，行内说明与图标不保留各自的灰色。
export const DropdownMenuItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Item>
>(function DropdownMenuItem({ className, ...props }, ref) {
  return (
    <Primitive.Item ref={ref} {...stillWhileClosing(props)} className={cn(itemStateClass, 'gap-2 px-2 py-1.5 data-[highlighted]:[&_*]:text-accent-foreground [&>svg]:size-4 [&>svg]:shrink-0', className)} />
  )
})
export const DropdownMenuLabel = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Label>
>(function DropdownMenuLabel({ className, ...props }, ref) {
  return <Primitive.Label ref={ref} {...props} className={cn('px-2 py-1.5 text-sm font-semibold', className)} />
})
export type DropdownMenuRadioItemProps = ComponentPropsWithoutRef<typeof Primitive.RadioItem> & {
  /** 选中标记：默认左侧实心圆点；check 为对勾。 */
  indicator?: 'dot' | 'check'
  /** 标记位置，另一侧不预留空位。 */
  indicatorPosition?: 'left' | 'right'
}
export const DropdownMenuRadioItem = forwardRef<HTMLDivElement, DropdownMenuRadioItemProps>(function DropdownMenuRadioItem(
  { className, children, indicator = 'dot', indicatorPosition = 'left', ...props }, ref,
) {
  const right = indicatorPosition === 'right'
  return (
    <Primitive.RadioItem
      ref={ref}
      {...stillWhileClosing(props)}
      className={cn(itemStateClass, 'py-1.5', right ? 'pl-2 pr-8' : 'pl-8 pr-2', className)}
    >
      {/* 标记槽位始终占位，未选中项的文字起点与选中项一致。 */}
      <span className={cn('absolute flex size-3.5 items-center justify-center', right ? 'right-2' : 'left-2')}>
        <Primitive.ItemIndicator>
          {indicator === 'check' ? <IconCheck className="size-3.5" /> : <IconCircleFilled className="size-2" />}
        </Primitive.ItemIndicator>
      </span>
      {children}
    </Primitive.RadioItem>
  )
})
export const DropdownMenuCheckboxItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.CheckboxItem>
>(function DropdownMenuCheckboxItem({ className, children, ...props }, ref) {
  return (
    <Primitive.CheckboxItem
      ref={ref}
      {...stillWhileClosing(props)}
      className={cn(itemStateClass, 'py-1.5 pl-8 pr-2', className)}
    >
      {/* 只画勾不画框；需要三态方框的菜单在调用处自画。 */}
      <span className="absolute left-2 flex size-3.5 items-center justify-center">
        <Primitive.ItemIndicator>
          <IconCheck className="size-4" />
        </Primitive.ItemIndicator>
      </span>
      {children}
    </Primitive.CheckboxItem>
  )
})
export function DropdownMenuSeparator({ className, ...props }: ComponentPropsWithoutRef<typeof Primitive.Separator>) {
  return <Primitive.Separator {...props} className={cn('-mx-1 my-1 h-px bg-muted', className)} />
}
export function DropdownMenuShortcut({ className, ...props }: HTMLAttributes<HTMLSpanElement>) {
  return <span {...props} className={cn('ml-auto text-xs tracking-widest opacity-60', className)} />
}

export const DropdownMenuSub = Primitive.Sub
export const DropdownMenuSubTrigger = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.SubTrigger>>(function DropdownMenuSubTrigger({ className, children, ...props }, ref) {
  return (
    <Primitive.SubTrigger
      ref={ref}
      {...stillWhileClosing(props)}
      className={cn('flex cursor-default select-none items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-none hover:bg-accent/80 hover:text-accent-foreground data-[highlighted]:bg-accent/80 data-[highlighted]:text-accent-foreground data-[highlighted]:[&_*]:text-accent-foreground data-[state=open]:bg-accent/80 data-[state=open]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&>svg]:size-4 [&>svg]:shrink-0', className)}
    >
      {children}
      <IconChevronRight className="ml-auto size-4 text-muted-foreground" />
    </Primitive.SubTrigger>
  )
})
export const DropdownMenuSubContent = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.SubContent>>(function DropdownMenuSubContent({ className, ...props }, ref) {
  const container = usePortalContainer()
  return <EscapeLayer>{revision => <Primitive.Portal container={container}><Primitive.SubContent ref={ref} {...props} data-react-escape-layer="" data-react-escape-revision={revision} className={cn(contentClass, className)} /></Primitive.Portal>}</EscapeLayer>
})
