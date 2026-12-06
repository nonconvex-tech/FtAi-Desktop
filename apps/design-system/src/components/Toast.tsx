import { IconAlertCircle, IconCircleCheck, IconX } from "@tabler/icons-react"
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react"
import { createPortal } from "react-dom"
import { cn } from "../lib/cn"
import { Button, IconButton } from "./Button"

/*
 * 轻提示的规则：
 * - 窗口顶部居中（沿用现产品 top 16px），最新一条在最前；
 * - 最多同时显示 3 条，后面的向下错开 8px、逐层缩小 0.05、降低不透明度；第 4 条进来时最旧的一条直接退场；
 * - 悬停或键盘聚焦到提示区时展开成列表，全部计时暂停，移开后从剩余时间接着倒数；
 * - 普通提示 2.4 秒、带操作的 6 秒（沿用现产品时长）；
 * - 进场从上方 8px 下移 + 淡入（220ms ease-enter），退场淡出 + 缩到 96%（160ms ease-exit）。
 *   位置、缩放、透明度全用 CSS transition 而不是关键帧：快速连发时每条的目标位置不断变化，
 *   transition 会从当前值中途改向，关键帧只能从头播。
 * 外形取 rounded-lg + 固定 360px 宽：堆叠时各条同宽，后面的条目才能整齐地从底边露出一截；
 * 胶囊按内容撑宽，宽窄不一的条目叠在一起会从两侧穿帮，长报错也只能截断。
 */

export type ToastType = "default" | "success" | "error"

export interface ToastAction {
  label: string
  onClick: () => void
}

export interface ToastOptions {
  type?: ToastType
  /** 一个内联操作，如「撤销」；点击后关闭提示再执行 */
  action?: ToastAction
  /** 显示时长（毫秒），默认普通提示 2400、带操作 6000 */
  duration?: number
  /** 关闭按钮，默认只有带操作的提示显示 */
  closeButton?: boolean
}

interface ToastRecord {
  id: number
  message: ReactNode
  type: ToastType
  action?: ToastAction
  closeButton: boolean
  duration: number
  /** 已进入退场：继续渲染到淡出结束，再从列表里删掉 */
  exiting: boolean
}

const MAX_VISIBLE = 3
const DURATION_PLAIN = 2400
const DURATION_WITH_ACTION = 6000
/** 堆叠时每往后一层：缩小 0.05、不透明度降 0.25、底边比前一层多露 8px */
const STACK_SCALE_STEP = 0.05
const STACK_OPACITY_STEP = 0.25
const STACK_PEEK = 8
/** 展开成列表时条目间距 */
const LIST_GAP = 8

/* ── store：模块级单例，toast() 在任何地方都能调用，<Toaster /> 订阅它渲染 ── */

let records: ToastRecord[] = [] // 最新在前
let nextId = 1
const listeners = new Set<() => void>()

function setRecords(next: ToastRecord[]) {
  records = next
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getSnapshot() {
  return records
}

function show(message: ReactNode, options: ToastOptions = {}): number {
  const id = nextId++
  const record: ToastRecord = {
    id,
    message,
    type: options.type ?? "default",
    action: options.action,
    closeButton: options.closeButton ?? Boolean(options.action),
    duration: options.duration ?? (options.action ? DURATION_WITH_ACTION : DURATION_PLAIN),
    exiting: false,
  }
  // 超出上限时最旧的一条直接退场，而不是排队等位：提示是即时反馈，轮到它时已经失去意义
  let visible = 0
  setRecords(
    [record, ...records].map((item) => {
      if (item.exiting) return item
      visible += 1
      return visible > MAX_VISIBLE ? { ...item, exiting: true } : item
    }),
  )
  return id
}

/** 关闭指定提示；不传 id 关闭全部。关闭会先播退场。 */
function dismiss(id?: number) {
  const matches = (item: ToastRecord) => !item.exiting && (id === undefined || item.id === id)
  if (!records.some(matches)) return
  setRecords(records.map((item) => (matches(item) ? { ...item, exiting: true } : item)))
}

function remove(id: number) {
  setRecords(records.filter((item) => item.id !== id))
}

export const toast = Object.assign(show, {
  success: (message: ReactNode, options?: Omit<ToastOptions, "type">) => show(message, { ...options, type: "success" }),
  error: (message: ReactNode, options?: Omit<ToastOptions, "type">) => show(message, { ...options, type: "error" }),
  dismiss,
})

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
      {closeButton && <IconButton label="关闭" size="xs" icon={<IconX />} className="text-muted-foreground" onClick={onClose} />}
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

/** 应用里只挂一个。渲染到 body，盖过对话框（--z-toast）。 */
export function Toaster() {
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
  const [heights, setHeights] = useState<Record<number, number>>({})
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)
  const containerRef = useRef<HTMLDivElement>(null)
  // 展开与暂停是同一件事：用户在看、在操作时既要看清每一条，也不能让它们自己消失
  const expanded = hovered || focused

  const reportHeight = useCallback((id: number, height: number) => {
    setHeights((prev) => (prev[id] === height ? prev : { ...prev, [id]: height }))
  }, [])

  const handleRemoved = useCallback((id: number) => {
    remove(id)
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
    if (items.length === 0) setHovered(false)
  }, [items])

  // 退场中的条目不参与排位，其余按新旧顺序算位置：展开时依次排开，收起时叠在最前一条后面
  const active = items.filter((item) => !item.exiting)
  const frontHeight = active.length > 0 ? (heights[active[0].id] ?? 0) : 0
  const layouts = new Map<number, StackLayout>()
  let stackHeight = 0
  let listOffset = 0
  active.forEach((item, index) => {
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

  return createPortal(
    <section aria-label="通知" className="pointer-events-none fixed inset-x-0 top-4 z-(--z-toast) flex justify-center px-4">
      <div
        ref={containerRef}
        className="pointer-events-auto relative w-[360px] max-w-full"
        // 容器高度跟着堆叠或展开后的总高走：它是悬停的命中区，展开后指针在条目间的缝隙里移动也不会收起
        style={{ height: stackHeight }}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        onFocus={() => setFocused(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false)
        }}
      >
        {items.map((item) => (
          <ToastView
            key={item.id}
            record={item}
            layout={layouts.get(item.id)}
            paused={expanded}
            onHeight={reportHeight}
            onRemoved={handleRemoved}
          />
        ))}
      </div>
    </section>,
    document.body,
  )
}

interface ToastViewProps {
  record: ToastRecord
  /** 退场中的条目没有新位置，停在最后一次的位置上淡出 */
  layout: StackLayout | undefined
  paused: boolean
  onHeight: (id: number, height: number) => void
  onRemoved: (id: number) => void
}

function ToastView({ record, layout, paused, onHeight, onRemoved }: ToastViewProps) {
  const { id, type, exiting, duration } = record
  const ref = useRef<HTMLDivElement>(null)
  const [entered, setEntered] = useState(false)
  const lastLayout = useRef<StackLayout>(layout ?? { y: 0, scale: 1, opacity: 1, z: 0 })
  if (layout) lastLayout.current = layout
  const { y, scale, opacity, z } = lastLayout.current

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
    const timer = window.setTimeout(() => dismiss(id), remaining.current)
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
        message={record.message}
        action={record.action}
        closeButton={record.closeButton}
        onAction={() => {
          dismiss(id)
          record.action?.onClick()
        }}
        onClose={() => dismiss(id)}
      />
    </div>
  )
}
