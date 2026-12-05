import { IconAlertCircle, IconCircleCheck, IconX } from "@tabler/icons-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "../lib/cn"
import { useComponentText } from "../lib/component-text"
import { usePortalContainer } from "../lib/portal-container"
import { Button, IconButton } from "./Button"

/*
 * 轻提示的规则：
 * - 窗口顶部居中（top 16px），最新一条在最前；
 * - 最多同时显示 3 条，后面的向下错开 8px、逐层缩小 0.05、降低不透明度；条数上限由提示的所有者维护：
 *   第 4 条进来时所有者把最旧的一条移出列表，这里让它直接退场；
 * - 悬停或键盘聚焦到提示区时展开成列表，全部计时暂停，移开后从剩余时间接着倒数；
 * - 普通提示 2.4 秒、带操作的 6 秒；
 * - 进场从上方 8px 下移 + 淡入（220ms ease-enter），退场淡出 + 缩到 96%（160ms ease-exit）。
 *   位置、缩放、透明度全用 CSS transition 而不是关键帧：快速连发时每条的目标位置不断变化，
 *   transition 会从当前值中途改向，关键帧只能从头播。
 * 外形取 rounded-lg + 固定 360px 宽：堆叠时各条同宽，后面的条目才能整齐地从底边露出一截；
 * 胶囊按内容撑宽，宽窄不一的条目叠在一起会从两侧穿帮，长报错也只能截断。
 *
 * 这里只管展示：列表由所有者（应用的提示控制器、Storybook 的演示状态）持有，Toaster 负责外观、叠放、动画与计时，
 * 到点或用户关闭时回调 onDismiss，由所有者把它移出列表；移出后这里继续画到退场结束。
 */

export type ToastType = "default" | "success" | "error"

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastItem {
  /** 同一个 Toaster 里唯一 */
  id: number | string
  type?: ToastType
  message: ReactNode
  /** 一个内联操作，如「撤销」；点击后先关闭提示再执行 */
  action?: ToastAction
  /** 关闭按钮，默认只有带操作的提示显示 */
  closeButton?: boolean
  /** 显示时长（毫秒），默认普通提示 2400、带操作 6000 */
  duration?: number
}

export type ToastDismissReason = "timeout" | "close" | "action"

const MAX_VISIBLE = 3
const DURATION_PLAIN = 2400
const DURATION_WITH_ACTION = 6000
/** 堆叠时每往后一层：缩小 0.05、不透明度降 0.25、底边比前一层多露 8px */
const STACK_SCALE_STEP = 0.05
const STACK_OPACITY_STEP = 0.25
const STACK_PEEK = 8
/** 展开成列表时条目间距 */
const LIST_GAP = 8

/* ── 外观 ── */

export interface ToastCardProps {
  type?: ToastType
  message: ReactNode
  action?: ToastAction
  closeButton?: boolean
  onAction?: () => void
  onClose?: () => void
  className?: string
}

/** 单条提示的外观。Toaster 内部使用，文档里也用它静态展示各类型。 */
export function ToastCard({ type = "default", message, action, closeButton = false, onAction, onClose, className }: ToastCardProps) {
  const text = useComponentText()
  return (
    <div
      className={cn(
        // 描边常驻透明：error 换成红色描边时高度不变，堆叠位置不跳
        "flex min-h-control-xl items-center gap-2 rounded-lg border border-transparent bg-popover py-2 pl-3.5 text-control text-popover-foreground shadow-overlay",
        action || closeButton ? "pr-2" : "pr-3.5",
        type === "error" && "border-destructive/30 text-destructive",
        className,
      )}
    >
      {type === "success" && <IconCircleCheck aria-hidden className="size-4 shrink-0 text-success" />}
      {type === "error" && <IconAlertCircle aria-hidden className="size-4 shrink-0" />}
      <div className="min-w-0 flex-1 break-words">{message}</div>
      {action && (
        <Button variant="link" size="sm" className="h-control-xs px-1" onClick={onAction}>
          {action.label}
        </Button>
      )}
      {closeButton && <IconButton label={text.close} size="xs" icon={<IconX />} className="text-muted-foreground" onClick={onClose} />}
    </div>
  )
}

/* ── 堆叠与动效 ── */

interface StackLayout {
  y: number
  scale: number
  opacity: number
  z: number
}

/** 正在画的一条：列表里还在的，和已被移出、正在退场的 */
interface Rendered {
  item: ToastItem
  exiting: boolean
}

export interface ToasterProps {
  /** 当前的提示，最新在前；所有者保证不超过 3 条 */
  toasts: readonly ToastItem[]
  /** 到点（timeout）、点关闭（close）或点操作（action）时回调；所有者据此把这一条移出列表 */
  onDismiss: (id: ToastItem["id"], reason: ToastDismissReason) => void
  /** 落在定位层上，用于调整与窗口顶边的距离 */
  className?: string
}

/** 应用里只挂一个。渲染到挂载点（默认 body），盖过对话框（--z-toast）。 */
export function Toaster({ toasts, onDismiss, className }: ToasterProps) {
  const text = useComponentText()
  const container = usePortalContainer()
  const [rendered, setRendered] = useState<Rendered[]>([])
  const [heights, setHeights] = useState<Record<string, number>>({})
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  // 展开与暂停是同一件事：用户在看、在操作时既要看清每一条，也不能让它们自己消失
  const expanded = hovered || focused

  // 与所有者的列表对齐：新来的按顺序排在前面，被移出的留下来退场，已在退场的保持原样
  useLayoutEffect(() => {
    setRendered((prev) => {
      const ids = new Set(toasts.map((item) => item.id))
      const current: Rendered[] = toasts.map((item) => ({ item, exiting: false }))
      const leaving = prev.filter((entry) => !ids.has(entry.item.id)).map((entry) => ({ ...entry, exiting: true }))
      return [...current, ...leaving]
    })
  }, [toasts])

  const reportHeight = useCallback((id: ToastItem["id"], height: number) => {
    setHeights((prev) => (prev[id] === height ? prev : { ...prev, [id]: height }))
  }, [])

  const handleRemoved = useCallback((id: ToastItem["id"]) => {
    setRendered((prev) => prev.filter((entry) => !(entry.exiting && entry.item.id === id)))
    setHeights((prev) => {
      const next = { ...prev }
      delete next[id]
      return next
    })
  }, [])

  useEffect(() => {
    // 获得焦点的按钮随提示卸载时浏览器不发 blur，列表一变就按实际焦点重算，否则会一直停在暂停状态
    setFocused(containerRef.current?.contains(document.activeElement) ?? false)
    // 列表清空后容器高度归零，指针停在原处收不到 mouseleave；不复位的话下一条一出现就是暂停的
    if (toasts.length === 0) setHovered(false)
  }, [toasts])

  // 退场中的条目不参与排位，其余按新旧顺序算位置：展开时依次排开，收起时叠在最前一条后面
  const active = rendered.filter((entry) => !entry.exiting)
  const frontHeight = active.length > 0 ? (heights[active[0].item.id] ?? 0) : 0
  const layouts = new Map<ToastItem["id"], StackLayout>()
  let stackHeight = 0
  let listOffset = 0
  active.forEach(({ item }, index) => {
    const height = heights[item.id] ?? 0
    const z = MAX_VISIBLE - index
    if (expanded) {
      layouts.set(item.id, { y: listOffset, scale: 1, opacity: 1, z })
      listOffset += height + LIST_GAP
      stackHeight = listOffset - LIST_GAP
      return
    }
    const scale = 1 - STACK_SCALE_STEP * index
    // 缩放原点在顶边，条目的可见底边 = y + 高度 × 缩放。要让第 index 层的底边比最前一条低 PEEK × index：
    // y = 最前一条高度 + PEEK × index − 本条高度 × 缩放。本条比最前一条高很多时 y 会小于 0、从最前一条顶上冒出来，
    // 所以夹到 0，宁可底下多露一截。
    const y = index === 0 ? 0 : Math.max(0, frontHeight + STACK_PEEK * index - height * scale)
    layouts.set(item.id, { y, scale, opacity: 1 - STACK_OPACITY_STEP * index, z })
    stackHeight = Math.max(stackHeight, y + height * scale)
  })

  if (rendered.length === 0) return null
  return createPortal(
    <section
      aria-label={text.notifications}
      className={cn("pointer-events-none fixed inset-x-0 top-4 z-(--z-toast) flex justify-center px-4", className)}
    >
      <div
        ref={containerRef}
        // 门户到 body 后不在拖窗区域里，盖在标题栏上时要自己退出拖窗，提示里的按钮才点得到
        className="window-no-drag-clip pointer-events-auto relative w-[360px] max-w-full"
        // 容器高度跟着堆叠或展开后的总高走：它是悬停的命中区，展开后指针在条目间的缝隙里移动也不会收起
        style={{ height: stackHeight }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
        }}
      >
        {rendered.map(({ item, exiting }) => (
          <ToastView
            key={item.id}
            item={item}
            exiting={exiting}
            layout={layouts.get(item.id)}
            paused={expanded}
            onHeight={reportHeight}
            onRemoved={handleRemoved}
            onDismiss={onDismiss}
          />
        ))}
      </div>
    </section>,
    container ?? document.body,
  )
}

interface ToastViewProps {
  item: ToastItem
  exiting: boolean
  /** 退场中的条目没有新位置，停在最后一次的位置上淡出 */
  layout: StackLayout | undefined
  paused: boolean
  onHeight: (id: ToastItem["id"], height: number) => void
  onRemoved: (id: ToastItem["id"]) => void
  onDismiss: ToasterProps["onDismiss"]
}

function ToastView({ item, exiting, layout, paused, onHeight, onRemoved, onDismiss }: ToastViewProps) {
  const { id, type = "default", action } = item
  const duration = item.duration ?? (action ? DURATION_WITH_ACTION : DURATION_PLAIN)
  const ref = useRef<HTMLDivElement>(null)
  const [entered, setEntered] = useState(false)
  const lastLayout = useRef<StackLayout>(layout ?? { y: 0, scale: 1, opacity: 1, z: 0 })
  if (layout) lastLayout.current = layout
  const { y, scale, opacity, z } = lastLayout.current
  // 回调可能每次渲染都换新函数，计时器只认最新的一份，不因此重新计时
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss

  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    // 读 offsetHeight 会强制浏览器先按初始样式（透明、上移 8px）算一遍，紧接着切到目标样式，进场过渡才有起点。
    // 高度不受 transform 影响；之后文字换行变化（窗口变窄）由 ResizeObserver 补报。
    onHeight(id, node.offsetHeight)
    setEntered(true)
    const observer = new ResizeObserver(() => onHeight(id, node.offsetHeight))
    observer.observe(node)
    return () => observer.disconnect()
  }, [id, onHeight])

  const remaining = useRef(duration)
  useEffect(() => {
    if (paused || exiting) return
    const startedAt = Date.now()
    const timer = window.setTimeout(() => dismissRef.current(id, "timeout"), remaining.current)
    // 暂停时记下还剩多少，恢复后接着倒数而不是重新计时：悬停看完移开，提示不会因此多停一整轮
    return () => {
      window.clearTimeout(timer)
      remaining.current -= Date.now() - startedAt
    }
  }, [paused, exiting, id])

  useEffect(() => {
    if (!exiting || !ref.current) return
    // 平常等透明度过渡结束（onTransitionEnd）再卸载，时长跟着 token 走，「动效慢放」时也对得上。
    // 此刻透明度已经是 0（还没进场就被挤掉，或进场样式还没生效就退场）时不会产生过渡、等不到 transitionend，直接卸载。
    if (getComputedStyle(ref.current).opacity === "0") onRemoved(id)
  }, [exiting, id, onRemoved])

  const hidden = !entered || exiting
  // 进场起点在目标位置上方 8px（弹层位移量的两倍），退场缩到当前缩放的 96%；两个幅度都随「减少动态效果」归零
  const translate = entered ? `${y}px` : `calc(${y}px + var(--enter-offset) * -2)`
  const finalScale = exiting ? `calc(${scale} * var(--enter-scale))` : `${scale}`

  return (
    <div
      ref={ref}
      role={type === "error" ? "alert" : "status"}
      aria-atomic="true"
      className={cn(
        "absolute inset-x-0 top-0 origin-top transition-[transform,opacity]",
        exiting ? "pointer-events-none duration-(--duration-base) ease-exit" : "duration-(--duration-moderate) ease-enter",
      )}
      style={{ zIndex: z, opacity: hidden ? 0 : opacity, transform: `translateY(${translate}) scale(${finalScale})` }}
      onTransitionEnd={(event) => {
        // 只认自身透明度过渡的结束：位移过渡、按钮冒泡上来的过渡都不算
        if (exiting && event.target === event.currentTarget && event.propertyName === "opacity") onRemoved(id)
      }}
    >
      <ToastCard
        type={type}
        message={item.message}
        action={action}
        closeButton={item.closeButton ?? Boolean(action)}
        onAction={() => {
          if (exiting) return
          onDismiss(id, "action")
          action?.onClick()
        }}
        onClose={() => {
          if (!exiting) onDismiss(id, "close")
        }}
      />
    </div>
  )
}
