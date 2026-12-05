import { createContext, useContext, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { INDICATOR_MOTION, useSlidingIndicator } from "../lib/use-sliding-indicator"

/*
 * 标签页的交互规则：
 * - 选中：底部 2px 强调色指示条 220ms（ease-move）滑到新标签，宽度同步变化；文字颜色瞬时切换；
 * - hover：浅色底（上圆角），瞬时；按下再深一档；键盘聚焦显示 2px 强调色外框；
 * - 键盘：Tab 只停在选中的标签；←/→ 切换并直接选中（自动激活），Home/End 到首尾，禁用的标签跳过；
 * - 面板：只渲染选中的那个，切换时 100ms 淡入，不做位移。
 * - 两档：默认 md（36px、13px 字）；sm（28px、12px 字）给小窗顶栏、窄面板这类放不下默认档的地方。
 * 用于同一对象的几个并列视图（概览 / 持仓 / 成交）。互斥的筛选或时间粒度用分段控件。
 */

export type TabsSize = "sm" | "md"

const TRIGGER_SIZE: Record<TabsSize, string> = {
  sm: "h-control-sm gap-1 px-2 text-small [&_svg]:size-3.5",
  md: "h-control-lg gap-1.5 px-3 text-control [&_svg]:size-4",
}

interface TabsState {
  value: string | undefined
  select: (value: string) => void
  baseId: string
  size: TabsSize
}

const TabsContext = createContext<TabsState | null>(null)

function useTabs() {
  const state = useContext(TabsContext)
  if (!state) throw new Error("TabsList、TabsTrigger、TabsContent 必须放在 <Tabs> 里")
  return state
}

const tabId = (baseId: string, value: string) => `${baseId}tab-${value}`
const panelId = (baseId: string, value: string) => `${baseId}panel-${value}`

export interface TabsProps {
  value?: string
  /** 非受控时的初始标签。value 与 defaultValue 至少给一个，否则没有标签能被 Tab 键聚焦 */
  defaultValue?: string
  onValueChange?: (value: string) => void
  /** 标签高度，默认 md（36px） */
  size?: TabsSize
  className?: string
  children: ReactNode
}

export function Tabs({ value, defaultValue, onValueChange, size = "md", className, children }: TabsProps) {
  const [inner, setInner] = useState(defaultValue)
  const baseId = useId()
  const select = (next: string) => {
    if (value === undefined) setInner(next)
    onValueChange?.(next)
  }
  return (
    <TabsContext.Provider value={{ value: value ?? inner, select, baseId, size }}>
      <div className={cn("flex flex-col", className)}>{children}</div>
    </TabsContext.Provider>
  )
}

export interface TabsListProps {
  /**
   * 列表底部的 1px 分隔线，默认画。放进自带底边线的顶栏时传 false：列表撑满顶栏高度，
   * 标签贴底，选中指示条压在顶栏的底边线上，不再多出一条短线
   */
  divider?: boolean
  className?: string
  children: ReactNode
  "aria-label"?: string
  "aria-labelledby"?: string
}

export function TabsList({ divider = true, className, children, ...aria }: TabsListProps) {
  const { value, select } = useTabs()
  const listRef = useRef<HTMLDivElement>(null)
  const indicator = useSlidingIndicator(listRef, value)

  // 自动激活：方向键移到哪个标签就选中哪个，与 WAI-ARIA Tabs 的 automatic activation 一致
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]:not(:disabled)'))
    const index = tabs.indexOf(event.target as HTMLButtonElement)
    if (index < 0) return
    const targets: Record<string, number> = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: tabs.length - 1 }
    const target = targets[event.key]
    if (target === undefined) return
    event.preventDefault()
    const next = tabs[(target + tabs.length) % tabs.length]
    next.focus()
    if (next.dataset.value !== undefined) select(next.dataset.value)
  }

  return (
    <div
      ref={listRef}
      role="tablist"
      aria-orientation="horizontal"
      {...aria}
      onKeyDown={onKeyDown}
      className={cn("relative flex items-end gap-1", divider ? "border-b border-border" : "self-stretch", className)}
    >
      {children}
      {indicator && (
        <span
          aria-hidden
          // -bottom-px：压在列表的 1px 底边上，而不是浮在它上面
          className={cn("pointer-events-none absolute -bottom-px left-0 h-0.5 rounded-full bg-primary", indicator.animate && INDICATOR_MOTION)}
          style={{ width: indicator.width, transform: `translateX(${indicator.x}px)` }}
        />
      )}
    </div>
  )
}

export interface TabsTriggerProps {
  value: string
  disabled?: boolean
  /** 标签前的图标 */
  icon?: ReactNode
  className?: string
  children: ReactNode
}

export function TabsTrigger({ value, disabled, icon, className, children }: TabsTriggerProps) {
  const tabs = useTabs()
  const selected = tabs.value === value
  return (
    <button
      type="button"
      role="tab"
      id={tabId(tabs.baseId, value)}
      aria-selected={selected}
      aria-controls={panelId(tabs.baseId, value)}
      // 只有选中项进入 Tab 顺序，其余靠方向键到达
      tabIndex={selected ? 0 : -1}
      disabled={disabled}
      data-value={value}
      onClick={() => tabs.select(value)}
      className={cn(
        "inline-flex items-center rounded-md rounded-b-none font-medium whitespace-nowrap focus-ring",
        TRIGGER_SIZE[tabs.size],
        "hover:bg-hover active:bg-pressed disabled:pointer-events-none disabled:opacity-40",
        selected ? "text-foreground" : "text-muted-foreground hover:text-foreground",
        className,
      )}
    >
      {icon}
      {children}
    </button>
  )
}

export interface TabsContentProps {
  value: string
  className?: string
  children: ReactNode
}

export function TabsContent({ value, className, children }: TabsContentProps) {
  const tabs = useTabs()
  if (tabs.value !== value) return null
  return (
    <div
      role="tabpanel"
      id={panelId(tabs.baseId, value)}
      aria-labelledby={tabId(tabs.baseId, value)}
      tabIndex={0}
      className={cn("focus-ring animate-appear", className)}
    >
      {children}
    </div>
  )
}
