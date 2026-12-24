import { createContext, forwardRef, useContext, useRef, type ComponentPropsWithoutRef, type HTMLAttributes } from 'react'
import * as Primitive from '@radix-ui/react-dropdown-menu'
import { IconCheck, IconChevronRight } from '@tabler/icons-react'
import { cn } from '@/lib/utils'
import { EscapeLayer } from './EscapeLayer'
import { focusMovedAway } from './menu-focus'
import { stillWhileClosing } from './menu-item-pointer'
import { usePortalContainer } from './PortalContainer'
import { MENU_CONTENT, MENU_INDICATOR, MENU_INDICATOR_ITEM, MENU_ITEM, MENU_LABEL, MENU_SEPARATOR, MENU_SUB_TRIGGER, type MenuItemVariant } from './menu-styles'

/**
 * 关闭菜单时归还焦点的依据：最近一次操作是鼠标还是键盘，以及触发器。
 * Radix 在鼠标按下打开菜单时阻止了默认行为，浏览器不会以鼠标方式聚焦触发器，仍沿用之前的键盘方式
 * （比如刚在输入框里打过字），关闭时 Radix 把焦点还给触发器，触发器就带上键盘焦点框。
 * 这里按最近一次操作区分：鼠标操作关闭后焦点仍回到触发器，但不显示焦点框；键盘操作照常显示。
 */
interface FocusReturn { input: 'pointer' | 'keyboard'; trigger: HTMLElement | null }
const FocusReturnContext = createContext<{ current: FocusReturn } | null>(null)

/** 菜单收起动画的时长：会切换应用、卸载标签或弹出系统界面的动作等它收完再执行，避免同一帧争抢焦点。 */
export const MENU_ACTION_DELAY_MS = 150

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

// 外壳几何与材质见 menu-styles.ts；开合走纯 opacity+transform（不经 filter），键盘循环与碰撞边距沿用库默认。
// 窗口较矮时由 --radix-dropdown-menu-content-available-height 兜底裁剪。
const contentClass = `${MENU_CONTENT} max-h-[min(24rem,var(--radix-dropdown-menu-content-available-height))]`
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
          if (focusMovedAway(event, trigger)) event.preventDefault()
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
export const DropdownMenuItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Item> & { variant?: MenuItemVariant }
>(function DropdownMenuItem({ className, variant = 'default', ...props }, ref) {
  return <Primitive.Item ref={ref} {...stillWhileClosing(props)} data-variant={variant} className={cn(MENU_ITEM, className)} />
})
export const DropdownMenuLabel = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.Label>
>(function DropdownMenuLabel({ className, ...props }, ref) {
  return <Primitive.Label ref={ref} {...props} className={cn(MENU_LABEL, className)} />
})
export const DropdownMenuRadioItem = forwardRef<
  HTMLDivElement,
  ComponentPropsWithoutRef<typeof Primitive.RadioItem> & { variant?: MenuItemVariant }
>(function DropdownMenuRadioItem({ className, children, variant = 'default', ...props }, ref) {
  return (
    <Primitive.RadioItem ref={ref} {...stillWhileClosing(props)} data-variant={variant} className={cn(MENU_INDICATOR_ITEM, className)}>
      {children}
      <span className={MENU_INDICATOR}>
        <Primitive.ItemIndicator>
          <IconCheck className="size-4" />
        </Primitive.ItemIndicator>
      </span>
    </Primitive.RadioItem>
  )
})
// 勾选只有两态（布尔值），与右键菜单一致，不对插件暴露 Radix 的 indeterminate。
export const DropdownMenuCheckboxItem = forwardRef<
  HTMLDivElement,
  Omit<ComponentPropsWithoutRef<typeof Primitive.CheckboxItem>, 'checked' | 'onCheckedChange'> & {
    checked?: boolean
    onCheckedChange?(checked: boolean): void
    variant?: MenuItemVariant
  }
>(function DropdownMenuCheckboxItem({ className, children, onCheckedChange, variant = 'default', ...props }, ref) {
  return (
    <Primitive.CheckboxItem
      ref={ref}
      {...stillWhileClosing(props)}
      data-variant={variant}
      onCheckedChange={(checked) => onCheckedChange?.(checked === true)}
      className={cn(MENU_INDICATOR_ITEM, className)}
    >
      {children}
      <span className={MENU_INDICATOR}>
        <Primitive.ItemIndicator>
          <IconCheck className="size-4" />
        </Primitive.ItemIndicator>
      </span>
    </Primitive.CheckboxItem>
  )
})
export function DropdownMenuSeparator({ className, ...props }: ComponentPropsWithoutRef<typeof Primitive.Separator>) {
  return <Primitive.Separator {...props} className={cn(MENU_SEPARATOR, className)} />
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
      className={cn(MENU_SUB_TRIGGER, className)}
    >
      {children}
      <IconChevronRight className="ml-auto text-muted-foreground" />
    </Primitive.SubTrigger>
  )
})
export const DropdownMenuSubContent = forwardRef<HTMLDivElement, ComponentPropsWithoutRef<typeof Primitive.SubContent>>(function DropdownMenuSubContent({ className, ...props }, ref) {
  const container = usePortalContainer()
  return <EscapeLayer>{revision => <Primitive.Portal container={container}><Primitive.SubContent ref={ref} {...props} data-react-escape-layer="" data-react-escape-revision={revision} className={cn(contentClass, className)} /></Primitive.Portal>}</EscapeLayer>
})
