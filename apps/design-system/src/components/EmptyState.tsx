import type { ReactNode } from "react"
import { cn } from "../lib/cn"

export interface EmptyStateProps {
  /** 16–20px 线性图标，放在圆形 muted 底座里 */
  icon: ReactNode
  title: ReactNode
  /** 一句话说明为什么是空的、怎么让它不空 */
  description?: ReactNode
  /** 可选的引导操作，通常一个 Button；default 用 md，compact 用 sm */
  action?: ReactNode
  /** default 用于主列与整页；compact 用于右栏、弹层等窄面板，整体低一档 */
  size?: "default" | "compact"
  className?: string
}

const SIZE = {
  default: {
    root: "gap-3 px-6 py-10",
    badge: "size-10 [&_svg]:size-5",
    title: "text-body",
    action: "mt-1",
  },
  compact: {
    root: "gap-2 px-4 py-6",
    badge: "size-8 [&_svg]:size-4",
    title: "text-control",
    action: "mt-0.5",
  },
} as const

/**
 * 空状态：图标底座、标题、描述、操作，居中排列。挂载时整体淡入（220ms ease-enter），不位移：
 * 它常常在列表清空、筛选落空时替换掉原内容，原地淡入比滑入更安静。
 * 描述两档都用 text-small：caption 只给时间戳、计数这类元信息，不给成句的说明。
 */
export function EmptyState({ icon, title, description, action, size = "default", className }: EmptyStateProps) {
  const s = SIZE[size]
  return (
    <div className={cn("flex animate-fade-in flex-col items-center text-center", s.root, className)}>
      <div aria-hidden className={cn("grid shrink-0 place-items-center rounded-full bg-muted text-muted-foreground", s.badge)}>
        {icon}
      </div>
      <div className="flex max-w-[320px] flex-col gap-1">
        <p className={cn("font-medium text-foreground", s.title)}>{title}</p>
        {description != null && <p className="text-small text-muted-foreground">{description}</p>}
      </div>
      {action != null && <div className={cn("flex items-center gap-2", s.action)}>{action}</div>}
    </div>
  )
}
