import * as DropdownMenuPrimitive from "@radix-ui/react-dropdown-menu"
import { IconCheck, IconChevronRight, IconMinus } from "@tabler/icons-react"
import { createContext, forwardRef, useContext, useRef, type ComponentPropsWithoutRef, type ComponentRef, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { EscapeLayer } from "../lib/escape-layer"
import { stillWhileClosing } from "../lib/menu-pointer"
import { usePortalContainer } from "../lib/portal-container"

/*
 * 菜单的交互规则（下拉菜单与右键菜单共用外观，见 ContextMenu.tsx）：
 * - 进场：从触发点长出来（transform-origin 由 Radix 给），朝弹出方向位移 4px + 从 96% 放大，160ms ease-enter；
 * - 退场：只淡出，100ms ease-exit，不反向缩放；
 * - 菜单项 hover 与键盘高亮都用 data-highlighted，底色瞬时切换；
 * - 最多 288px 高（10 行），超出在菜单内部滚动；
 * - 圆角同心：菜单 12px + 内边距 4px → 菜单项 8px；
 * - 菜单项单行 28px，文字超长截断；带 description 时标题加说明两行，随内容增高；
 * - 多行形态（multiline）：标题与说明折行、不截断，图标与对勾对齐首行，所在菜单固定 320px 宽，折行位置不随内容跳；
 *   只给读不全会误事的选项用（审批选项、带说明的模式选择），其余菜单项一行截断；
 * - 勾选项默认只画对勾；box 画成复选框方框，给长的多选清单用（没勾的行也有框，一眼看出哪些没选）；
 *   checked 取 "indeterminate" 时显示横线（部分选中，读屏读作 mixed）；
 * - 关闭动画期间菜单项不响应指针（stillWhileClosing），鼠标关闭后焦点回到触发器但不显示焦点框。
 * 内容挂到 PortalContainerProvider 给的挂载点；Esc 交还见 EscapeLayer。
 */

/** 菜单外观的共享类：DropdownMenu 与 ContextMenu 只在定位变量和动效上不同，其余一律用这里的类。 */
export const menuStyles = {
  content: [
    // 菜单常压在侧栏、标题栏这些拖窗区域上，要自己退出拖窗（同 Dialog）
    "window-no-drag-clip z-(--z-overlay) min-w-[180px] max-w-[320px] overflow-y-auto overscroll-contain rounded-lg bg-popover p-1 text-popover-foreground shadow-overlay outline-none",
    // 有多行项的菜单取最宽档：宽度固定，折行位置稳定
    "has-[[data-multiline]]:w-[320px]",
  ].join(" "),
  item: [
    "group relative flex min-h-control-sm cursor-default select-none items-center gap-2 rounded-md px-2 py-1 text-control outline-none",
    "data-[highlighted]:bg-hover data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
    "data-[multiline]:items-start",
    "data-[destructive]:text-destructive data-[destructive]:data-[highlighted]:bg-destructive/10",
    // inset：没有图标的项留出图标位，与同一菜单里带图标或勾选的项对齐（8 + 16 + 8 = 32px）
    "data-[inset]:pl-8",
  ].join(" "),
  /** 子菜单打开期间触发项保持高亮，指针移进子菜单时不丢失位置感 */
  subTrigger: "data-[state=open]:bg-hover",
  label: "flex h-control-xs select-none items-center px-2 text-caption font-medium text-faint-foreground data-[inset]:pl-8",
  separator: "-mx-1 my-1 h-px bg-border-subtle",
  // 多行形态下与首行（18px 行高）居中对齐
  icon: "flex size-4 shrink-0 items-center justify-center text-muted-foreground group-data-[destructive]:text-current group-data-[multiline]:mt-px [&>svg]:size-4",
  indicator: "flex size-4 shrink-0 items-center justify-center group-data-[multiline]:mt-px [&>svg]:size-4",
  shortcut: "ml-auto shrink-0 pl-4 font-sans text-small tracking-wide text-faint-foreground",
  chevron: "ml-auto size-4 shrink-0 text-faint-foreground",
} as const

export interface MenuItemBodyProps {
  icon?: ReactNode
  shortcut?: string
  /** 标题下的一行说明，小一号、弱化色；有说明时标题加粗一档 */
  description?: ReactNode
  /** 多行形态：标题与说明折行显示、不截断，所在菜单固定 320px 宽 */
  multiline?: boolean
  children?: ReactNode
}

/** 菜单项内部排布：图标位、文字（默认超长截断）与说明、右侧快捷键。两种菜单的各类菜单项共用。 */
export function MenuItemBody({ icon, shortcut, description, multiline, children }: MenuItemBodyProps) {
  const line = multiline ? "[overflow-wrap:anywhere]" : "truncate"
  return (
    <>
      {icon && <span className={menuStyles.icon}>{icon}</span>}
      {description == null ? (
        <span className={cn("min-w-0 flex-1", line)}>{children}</span>
      ) : (
        <span className="flex min-w-0 flex-1 flex-col">
          <span className={cn("font-medium", line)}>{children}</span>
          <span className={cn("text-small text-muted-foreground", line)}>{description}</span>
        </span>
      )}
      {shortcut && <kbd className={menuStyles.shortcut}>{shortcut}</kbd>}
    </>
  )
}

/** 勾选项与单选项共用的属性：与操作项相同，只是不需要 inset（对勾位本身就占着图标位） */
export interface MenuSelectableItemProps extends Omit<MenuItemBodyProps, "children"> {
  destructive?: boolean
}

/** 勾选项的属性，两种菜单共用 */
export interface MenuCheckboxItemProps extends MenuSelectableItemProps {
  /** "indeterminate" 是部分选中：显示横线 */
  checked?: boolean | "indeterminate"
  /** 画成复选框方框：长的多选清单（如按分类勾选的数据源）里没勾的行也有框 */
  box?: boolean
}

/**
 * 勾选项的指示位。Radix 的勾选项只有受控用法，checked 一定由调用方给出，直接按它画，
 * 不经 ItemIndicator（两种菜单各有一份 ItemIndicator，这样两边共用一个实现）。
 */
export function MenuCheckIndicator({ checked, box }: Pick<MenuCheckboxItemProps, "checked" | "box">) {
  const mark = checked === "indeterminate" ? <IconMinus /> : checked ? <IconCheck /> : null
  if (!box) return <span className={menuStyles.indicator}>{mark}</span>
  return (
    <span className={menuStyles.indicator}>
      <span
        className={cn(
          "flex size-4 items-center justify-center rounded-xs border text-primary-foreground [&>svg]:size-3 [&>svg]:stroke-[3]",
          checked ? "border-transparent bg-primary" : "border-border-control bg-card",
        )}
      >
        {mark}
      </span>
    </span>
  )
}

/**
 * 关闭菜单时归还焦点的依据：最近一次操作是鼠标还是键盘，以及触发器。
 * Radix 在鼠标按下打开菜单时阻止了默认行为，浏览器不会以鼠标方式聚焦触发器，仍沿用之前的键盘方式
 * （比如刚在输入框里打过字），关闭时 Radix 把焦点还给触发器，触发器就带上键盘焦点框。
 * 这里按最近一次操作区分：鼠标操作关闭后焦点仍回到触发器，但不显示焦点框；键盘操作照常显示。
 */
interface FocusReturn {
  input: "pointer" | "keyboard"
  trigger: HTMLElement | null
}
const FocusReturnContext = createContext<{ current: FocusReturn } | null>(null)

export function DropdownMenu(props: ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Root>) {
  const focus = useRef<FocusReturn>({ input: "pointer", trigger: null })
  return (
    <FocusReturnContext.Provider value={focus}>
      <DropdownMenuPrimitive.Root {...props} />
    </FocusReturnContext.Provider>
  )
}

export const DropdownMenuTrigger = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Trigger>
>(function DropdownMenuTrigger({ onPointerDown, onKeyDown, ...props }, ref) {
  const focus = useContext(FocusReturnContext)
  return (
    <DropdownMenuPrimitive.Trigger
      ref={ref}
      {...props}
      onPointerDown={(event) => {
        if (focus) focus.current = { input: "pointer", trigger: event.currentTarget }
        onPointerDown?.(event)
      }}
      onKeyDown={(event) => {
        if (focus) focus.current = { input: "keyboard", trigger: event.currentTarget }
        onKeyDown?.(event)
      }}
    />
  )
})
export const DropdownMenuGroup = DropdownMenuPrimitive.Group
export const DropdownMenuRadioGroup = DropdownMenuPrimitive.RadioGroup
export const DropdownMenuSub = DropdownMenuPrimitive.Sub

export const DropdownMenuContent = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.Content>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Content>
>(function DropdownMenuContent(
  {
    className,
    sideOffset = 6,
    align = "start",
    collisionPadding = 8,
    onKeyDownCapture,
    onPointerDownCapture,
    onPointerDownOutside,
    onCloseAutoFocus,
    ...props
  },
  ref,
) {
  const focus = useContext(FocusReturnContext)
  const container = usePortalContainer()
  const record = (input: FocusReturn["input"]) => {
    if (focus) focus.current = { ...focus.current, input }
  }
  return (
    <EscapeLayer>
      {(layer) => (
        <DropdownMenuPrimitive.Portal container={container}>
          <DropdownMenuPrimitive.Content
            ref={ref}
            sideOffset={sideOffset}
            align={align}
            collisionPadding={collisionPadding}
            {...props}
            {...layer}
            onKeyDownCapture={(event) => {
              record("keyboard")
              onKeyDownCapture?.(event)
            }}
            onPointerDownCapture={(event) => {
              record("pointer")
              onPointerDownCapture?.(event)
            }}
            onPointerDownOutside={(event) => {
              record("pointer")
              onPointerDownOutside?.(event)
            }}
            onCloseAutoFocus={(event) => {
              onCloseAutoFocus?.(event)
              const trigger = focus?.current.trigger
              if (event.defaultPrevented || focus?.current.input !== "pointer" || !trigger) return
              // Radix 随后同步把焦点还给触发器；等它做完，鼠标操作的这次换成不显示焦点框的聚焦，焦点位置不变
              queueMicrotask(() => {
                if (document.activeElement !== trigger || !trigger.matches(":focus-visible")) return
                trigger.blur()
                trigger.focus({ preventScroll: true, focusVisible: false } as FocusOptions)
              })
            }}
            className={cn(
              menuStyles.content,
              "max-h-[min(288px,var(--radix-dropdown-menu-content-available-height))]",
              "origin-(--radix-dropdown-menu-content-transform-origin) pop-from-side",
              "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
              className,
            )}
          />
        </DropdownMenuPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})

export interface DropdownMenuItemProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Item>, Omit<MenuItemBodyProps, "children"> {
  /** 删除、移除等不可撤销的操作：红字，高亮时浅红底 */
  destructive?: boolean
  /** 没有图标时留出图标位，与同组带图标的项对齐 */
  inset?: boolean
}

export const DropdownMenuItem = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.Item>, DropdownMenuItemProps>(
  function DropdownMenuItem({ className, icon, shortcut, description, multiline, destructive, inset, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.Item
        ref={ref}
        data-destructive={destructive || undefined}
        data-inset={inset || undefined}
        data-multiline={multiline || undefined}
        className={cn(menuStyles.item, className)}
        {...stillWhileClosing(props)}
      >
        <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
          {children}
        </MenuItemBody>
      </DropdownMenuPrimitive.Item>
    )
  },
)

export interface DropdownMenuCheckboxItemProps
  extends Omit<ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.CheckboxItem>, "checked">,
    MenuCheckboxItemProps {}

/** 勾选项：对勾占最前的图标位，未勾选时留空，文字与带图标的项对齐；再给 icon 时图标排在对勾后面。 */
export const DropdownMenuCheckboxItem = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.CheckboxItem>,
  DropdownMenuCheckboxItemProps
>(function DropdownMenuCheckboxItem({ className, checked, box, icon, shortcut, description, multiline, destructive, children, ...props }, ref) {
  return (
    <DropdownMenuPrimitive.CheckboxItem
      ref={ref}
      checked={checked}
      data-destructive={destructive || undefined}
      data-multiline={multiline || undefined}
      className={cn(menuStyles.item, className)}
      {...stillWhileClosing(props)}
    >
      <MenuCheckIndicator checked={checked} box={box} />
      <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
        {children}
      </MenuItemBody>
    </DropdownMenuPrimitive.CheckboxItem>
  )
})

export interface DropdownMenuRadioItemProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.RadioItem>, MenuSelectableItemProps {}

/** 单选项：与勾选项同一个对勾（对齐 macOS），读屏靠 menuitemradio 角色区分。 */
export const DropdownMenuRadioItem = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.RadioItem>, DropdownMenuRadioItemProps>(
  function DropdownMenuRadioItem({ className, icon, shortcut, description, multiline, destructive, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.RadioItem
        ref={ref}
        data-destructive={destructive || undefined}
        data-multiline={multiline || undefined}
        className={cn(menuStyles.item, className)}
        {...stillWhileClosing(props)}
      >
        <span className={menuStyles.indicator}>
          <DropdownMenuPrimitive.ItemIndicator>
            <IconCheck />
          </DropdownMenuPrimitive.ItemIndicator>
        </span>
        <MenuItemBody icon={icon} shortcut={shortcut} description={description} multiline={multiline}>
          {children}
        </MenuItemBody>
      </DropdownMenuPrimitive.RadioItem>
    )
  },
)

export interface DropdownMenuLabelProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Label> {
  inset?: boolean
}

export const DropdownMenuLabel = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.Label>, DropdownMenuLabelProps>(
  function DropdownMenuLabel({ className, inset, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.Label ref={ref} data-inset={inset || undefined} className={cn(menuStyles.label, className)} {...props} />
    )
  },
)

export const DropdownMenuSeparator = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.Separator>
>(function DropdownMenuSeparator({ className, ...props }, ref) {
  return <DropdownMenuPrimitive.Separator ref={ref} className={cn(menuStyles.separator, className)} {...props} />
})

export interface DropdownMenuSubTriggerProps extends ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubTrigger> {
  icon?: ReactNode
  inset?: boolean
}

export const DropdownMenuSubTrigger = forwardRef<ComponentRef<typeof DropdownMenuPrimitive.SubTrigger>, DropdownMenuSubTriggerProps>(
  function DropdownMenuSubTrigger({ className, icon, inset, children, ...props }, ref) {
    return (
      <DropdownMenuPrimitive.SubTrigger
        ref={ref}
        data-inset={inset || undefined}
        className={cn(menuStyles.item, menuStyles.subTrigger, className)}
        {...stillWhileClosing(props)}
      >
        <MenuItemBody icon={icon}>{children}</MenuItemBody>
        <IconChevronRight className={menuStyles.chevron} />
      </DropdownMenuPrimitive.SubTrigger>
    )
  },
)

/**
 * 子菜单：与父菜单留 2px 缝（sideOffset 6 = 父菜单内边距 4 + 2），
 * 上移 4px 让子菜单第一项与触发项同一行。放进 Portal，免得被父菜单的滚动容器裁掉。
 */
export const DropdownMenuSubContent = forwardRef<
  ComponentRef<typeof DropdownMenuPrimitive.SubContent>,
  ComponentPropsWithoutRef<typeof DropdownMenuPrimitive.SubContent>
>(function DropdownMenuSubContent({ className, sideOffset = 6, alignOffset = -4, collisionPadding = 8, ...props }, ref) {
  const container = usePortalContainer()
  return (
    <EscapeLayer>
      {(layer) => (
        <DropdownMenuPrimitive.Portal container={container}>
          <DropdownMenuPrimitive.SubContent
            ref={ref}
            sideOffset={sideOffset}
            alignOffset={alignOffset}
            collisionPadding={collisionPadding}
            {...props}
            {...layer}
            className={cn(
              menuStyles.content,
              "max-h-[min(288px,var(--radix-dropdown-menu-content-available-height))]",
              "origin-(--radix-dropdown-menu-content-transform-origin) pop-from-side",
              "data-[state=open]:animate-pop-in data-[state=closed]:animate-pop-out",
              className,
            )}
          />
        </DropdownMenuPrimitive.Portal>
      )}
    </EscapeLayer>
  )
})
