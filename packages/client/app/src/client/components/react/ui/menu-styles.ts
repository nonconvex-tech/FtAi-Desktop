/**
 * 下拉菜单与右键菜单共用的外壳与菜单项样式，只此一份。
 *
 * 菜单项高亮只换底色，不改文字和图标颜色：说明文字保持灰色，危险项保持红色。
 * 图标跟随文字颜色（currentColor），尺寸由菜单项决定，调用处不给图标写尺寸、颜色或间距。
 * 危险项用 `variant="destructive"`，需要留意但不危险的项（如完全访问权限）用 `variant="warning"`；不要在调用处写颜色。
 * 菜单宽度默认 176–320px，长说明在 320px 内换行；调用处只在确有需要时改宽度。
 * 类名必须是字面量，Tailwind 才扫描得到，所以两种菜单各自拼上自己的可用高度变量。
 */
export const MENU_CONTENT =
  'window-no-drag-clip popover-card popover-menu-motion z-50 min-w-44 max-w-80 overflow-x-hidden overflow-y-auto overscroll-contain rounded-xl p-1.5 text-popover-foreground outline-none'

const MENU_ITEM_BASE =
  'relative flex cursor-default select-none items-center gap-2 rounded-lg py-1.5 text-sm outline-none data-[highlighted]:bg-accent data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[variant=destructive]:text-destructive data-[variant=destructive]:data-[highlighted]:bg-destructive/10 data-[variant=warning]:text-warning [&>svg]:size-4 [&>svg]:shrink-0'

export const MENU_ITEM = `${MENU_ITEM_BASE} px-2`

/** 勾选与单选项：选中标记一律是右侧对勾，右边始终留出标记位，未选中项与选中项文字等宽。 */
export const MENU_INDICATOR_ITEM = `${MENU_ITEM_BASE} pl-2 pr-8`

/** 右侧对勾的槽位。 */
export const MENU_INDICATOR = 'absolute right-2 flex size-4 items-center justify-center'

export const MENU_SUB_TRIGGER = `${MENU_ITEM} data-[state=open]:bg-accent`

export const MENU_LABEL = 'px-2 py-1 text-xs text-muted-foreground'

export const MENU_SEPARATOR = '-mx-1.5 my-1.5 h-px bg-border'

export type MenuItemVariant = 'default' | 'warning' | 'destructive'
