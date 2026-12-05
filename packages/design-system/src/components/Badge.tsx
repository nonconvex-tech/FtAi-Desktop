import { cva, type VariantProps } from "class-variance-authority"
import type { HTMLAttributes, ReactNode } from "react"
import { cn } from "../lib/cn"

/*
 * 只读的状态徽标：不可点、没有 hover。色调 = 8% 语义色浅底 + 加深一档的同色文字（-strong），
 * 两种主题下放在页面底、侧栏、卡片上，文字对浅底都 ≥ 4.5:1。
 * primary 的文字取链接色而不是 --primary：深色下实心蓝偏暗，作文字对比度不够。
 */
export const badgeVariants = cva(
  "inline-flex h-5 shrink-0 select-none items-center gap-1 whitespace-nowrap rounded-full px-2 text-caption font-medium [&_svg]:size-3 [&_svg]:shrink-0",
  {
    variants: {
      tone: {
        neutral: "bg-muted text-muted-foreground",
        primary: "bg-primary/8 text-link-strong",
        success: "bg-success/8 text-success-strong",
        warning: "bg-warning/8 text-warning-strong",
        danger: "bg-destructive/8 text-destructive-strong",
        info: "bg-info/8 text-info-strong",
      },
    },
    defaultVariants: { tone: "neutral" },
  },
)

export type BadgeTone = NonNullable<VariantProps<typeof badgeVariants>["tone"]>

export interface BadgeProps extends HTMLAttributes<HTMLSpanElement>, VariantProps<typeof badgeVariants> {
  /** 前置圆点；"pulse" 表示进行中（运行、同步），圆点外圈缓慢呼吸。与 icon 二选一 */
  dot?: boolean | "pulse"
  /** 前置图标，12px */
  icon?: ReactNode
}

export function Badge({ tone, dot, icon, className, children, ...props }: BadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone }), className)} {...props}>
      {dot && <StatusDot pulse={dot === "pulse"} />}
      {icon}
      {children}
    </span>
  )
}

/*
 * 呼吸只动外圈光晕的透明度（0 ↔ 25%），圆点本身不闪，不缩放：
 * 侧栏里可能同时有好几个运行中的会话，整颗点闪烁会抢眼。
 * 复用全局的 ds-fade-in 关键帧（from opacity 0 → 元素自身透明度），交替往返即一次呼吸，不另起关键帧。
 * 减少动态效果时由 extend.css 的规则去掉光晕，只留静态圆点。
 */
function StatusDot({ pulse }: { pulse: boolean }) {
  return (
    <span aria-hidden className="relative grid size-1.5 shrink-0 place-items-center">
      {pulse && (
        <span className="absolute -inset-[3px] rounded-full bg-current opacity-25 animate-breathe" />
      )}
      <span className="size-1.5 rounded-full bg-current" />
    </span>
  )
}

export interface CountBadgeProps extends Omit<HTMLAttributes<HTMLSpanElement>, "children">, VariantProps<typeof badgeVariants> {
  count: number
  /** 超过即显示「max+」，默认 99 */
  max?: number
}

/** 计数徽标：数字等宽，一位数时是正圆，超过 max 显示「99+」。为 0 时照常渲染，要不要隐藏由调用方决定。 */
export function CountBadge({ count, max = 99, tone, className, ...props }: CountBadgeProps) {
  return (
    <span className={cn(badgeVariants({ tone }), "min-w-5 justify-center px-1.5 tabular-nums", className)} {...props}>
      {count > max ? `${max}+` : count}
    </span>
  )
}
