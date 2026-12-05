import { useState, type HTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { usePendingIndicator } from "../lib/use-pending-indicator"

/*
 * 骨架块：muted 底 + 一道 muted-hover 的光泽从左扫到右（animate-shimmer，1.6s 一轮）。
 * 渐变宽 200%，光泽只占中间一半（25%–75%），两端是纯 muted；静止位置定在 150%（与动画起点相同），
 * 此时块内落在渐变两端，「减少动态效果」停掉动画后骨架是一块均匀的 muted，不会停着一条亮带。
 */
export function Skeleton({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      aria-hidden
      className={cn(
        "rounded-md bg-muted animate-shimmer",
        "bg-[linear-gradient(90deg,var(--muted)_25%,var(--muted-hover)_50%,var(--muted)_75%)] [background-size:200%_100%] [background-position:150%_0]",
        className,
      )}
      {...props}
    />
  )
}

export interface SkeletonTextProps {
  /** 行数，默认 3；多于一行时末行缩到 60%，看起来像一段话的结尾 */
  lines?: number
  className?: string
}

/** 多行文字骨架：12px 高的条，行距 10px，对应正文 14/22 的一段文字。 */
export function SkeletonText({ lines = 3, className }: SkeletonTextProps) {
  return (
    <div aria-hidden className={cn("flex flex-col gap-2.5", className)}>
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton key={index} className={cn("h-3", lines > 1 && index === lines - 1 && "w-3/5")} />
      ))}
    </div>
  )
}

export interface PendingProps {
  /** 数据是否还没到 */
  loading: boolean
  /** 等待超过 300ms 后显示的占位，通常是按内容形状拼的骨架 */
  fallback: ReactNode
  children: ReactNode
  className?: string
}

/**
 * 等数据时的占位节奏，与按钮的 loading 一致（usePendingIndicator）：
 * - 300ms 内到达：不出现骨架，内容直接淡入；
 * - 超过 300ms：骨架淡入，出现后至少停留 400ms，内容到达后再淡入替换。
 * 只用于「还没有内容可显示」的首次加载；刷新已有内容时保留旧内容，不要退回骨架。
 */
export function Pending({ loading, fallback, children, className }: PendingProps) {
  const showFallback = usePendingIndicator(loading)
  // 一开始就有内容（缓存命中）时直接显示，不做淡入：淡入只用来标记「内容刚到」
  const [hasWaited, setHasWaited] = useState(loading)
  if (loading && !hasWaited) setHasWaited(true)

  const waiting = loading || showFallback
  return (
    <div className={className} aria-busy={waiting || undefined}>
      {waiting ? (
        // 延迟期间占位已经挂载但不可见：先把高度撑住，骨架出现时周围内容不跳
        <div key="fallback" className={showFallback ? "animate-fade-in" : "invisible"}>
          {fallback}
        </div>
      ) : (
        <div key="content" className={cn(hasWaited && "animate-fade-in")}>
          {children}
        </div>
      )}
    </div>
  )
}
