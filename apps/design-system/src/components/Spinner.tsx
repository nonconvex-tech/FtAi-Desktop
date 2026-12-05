import { cn } from "../lib/cn"

const SIZE = { xs: 12, sm: 14, md: 16, lg: 20 } as const

export interface SpinnerProps {
  size?: keyof typeof SIZE
  className?: string
  /** 读屏文字；放在按钮等已有 aria-busy 的容器里时留空 */
  label?: string
}

/**
 * 统一的等待指示：270° 弧线 + 淡色底环，0.8s 一圈（转得快的 spinner 让等待显得更短）。
 * 颜色跟随 currentColor，放在任何控件里都与文字同色。
 */
export function Spinner({ size = "md", className, label }: SpinnerProps) {
  const px = SIZE[size]
  return (
    <svg
      width={px}
      height={px}
      viewBox="0 0 16 16"
      fill="none"
      role={label ? "status" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className={cn("shrink-0 animate-spin", className)}
    >
      <circle cx="8" cy="8" r="6.25" stroke="currentColor" strokeOpacity="0.2" strokeWidth="1.5" />
      <path d="M8 1.75a6.25 6.25 0 0 1 6.25 6.25" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  )
}
