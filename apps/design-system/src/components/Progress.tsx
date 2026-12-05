import type { HTMLAttributes, SVGAttributes } from "react"
import { cn } from "@ftai/design-system"
import "./Progress.css"

export type ProgressTone = "primary" | "success" | "warning" | "danger"

const BAR_TONE: Record<ProgressTone, string> = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  danger: "bg-destructive",
}
const RING_TONE: Record<ProgressTone, string> = {
  primary: "text-primary",
  success: "text-success",
  warning: "text-warning",
  danger: "text-destructive",
}

function toPercent(value: number, max: number) {
  if (max <= 0) return 0
  return Math.min(100, Math.max(0, (value / max) * 100))
}

export interface ProgressProps extends Omit<HTMLAttributes<HTMLDivElement>, "children"> {
  /** 当前值，0 到 max；不传或传 null 为不确定进度（只知道在进行，不知道还要多久） */
  value?: number | null
  max?: number
  /** 色调随结果切换（完成 success、失败 danger），颜色瞬时变化 */
  tone?: ProgressTone
}

/**
 * 进度条：4px 高的胶囊。必须给 aria-label 或 aria-labelledby 说明是什么在进行。
 * 确定进度用整条填充块左右平移表示（只动 transform），值变化时 220ms ease-move 过渡，
 * 连续的小步更新会被过渡抹平成平滑前进。
 */
export function Progress({ value, max = 100, tone = "primary", className, ...props }: ProgressProps) {
  const indeterminate = value == null
  const percent = indeterminate ? 0 : toPercent(value, max)
  return (
    <div
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={indeterminate ? undefined : Math.min(max, Math.max(0, value))}
      className={cn("relative h-1 w-full overflow-hidden rounded-full bg-muted", className)}
      {...props}
    >
      {/* 两种形态用不同的 key：从不确定切到确定时直接换元素，避免平移过渡从动画中途的位置起步 */}
      {indeterminate ? (
        <div key="indeterminate" className={cn("ds-progress-indeterminate h-full rounded-full", BAR_TONE[tone])} />
      ) : (
        <div
          key="determinate"
          className={cn("h-full w-full rounded-full transition-transform duration-(--duration-moderate) ease-move", BAR_TONE[tone])}
          style={{ transform: `translateX(${percent - 100}%)` }}
        />
      )}
    </div>
  )
}

const RING_SIZE = { sm: 14, md: 16, lg: 20 } as const

export interface ProgressRingProps extends Omit<SVGAttributes<SVGSVGElement>, "children"> {
  value: number
  max?: number
  /** 与 Spinner 同档：14 / 16 / 20px，可以和 Spinner 在同一位置互换 */
  size?: keyof typeof RING_SIZE
  tone?: ProgressTone
}

/**
 * 小号环形进度：放在列表行尾、按钮里、文件图标旁。外观与 Spinner 一致（1.5px 线、20% 底环），
 * 不知道进度时直接用 Spinner。弧长变化同样 220ms ease-move。
 */
export function ProgressRing({ value, max = 100, size = "md", tone = "primary", className, ...props }: ProgressRingProps) {
  const percent = toPercent(value, max)
  const px = RING_SIZE[size]
  return (
    <svg
      role="progressbar"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={Math.min(max, Math.max(0, value))}
      width={px}
      height={px}
      viewBox="0 0 16 16"
      fill="none"
      className={cn("shrink-0", RING_TONE[tone], className)}
      {...props}
    >
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
      {/* pathLength=100 让虚线偏移直接等于百分比；0% 时隐藏，否则圆头线帽会在顶端留一个点 */}
      <circle
        cx="8"
        cy="8"
        r="6.25"
        stroke="currentColor"
        strokeOpacity={percent > 0 ? 1 : 0}
        strokeWidth="1.5"
        strokeLinecap="round"
        pathLength={100}
        strokeDasharray="100"
        transform="rotate(-90 8 8)"
        className="transition-[stroke-dashoffset] duration-(--duration-moderate) ease-move"
        style={{ strokeDashoffset: 100 - percent }}
      />
    </svg>
  )
}
