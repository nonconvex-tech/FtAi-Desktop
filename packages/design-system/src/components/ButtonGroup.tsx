import { forwardRef, type HTMLAttributes } from "react"
import { cn } from "../lib/cn"

/*
 * 按钮组：把相邻的按钮连成一体，如分裂按钮（主操作 + 下拉箭头）。
 * - 子元素相邻的一侧去掉圆角，整组只有两端是圆的；后一个压住前一个 1px，接缝画一条当前文字色 20% 的分隔线：
 *   outline 的两条边框叠成一条，实底按钮之间露出一条细缝；
 * - 组内按钮按下不缩放（各段单独缩放会把整体拆开）；键盘聚焦的那一段浮在上面，焦点框不被邻居盖住；
 * - 子元素用同一个 variant 与 size。读屏按 group 读出，传 aria-label 说明这一组是什么。
 */
export const ButtonGroup = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(function ButtonGroup(
  { className, ...props },
  ref,
) {
  return (
    <div
      ref={ref}
      role="group"
      {...props}
      className={cn(
        "isolate inline-flex [--press-scale-icon:1] [--press-scale:1]",
        "[&>*:not(:first-child)]:-ms-px [&>*:not(:first-child)]:rounded-s-none [&>*:not(:last-child)]:rounded-e-none",
        "[&>*:not(:first-child)]:border-s [&>*:not(:first-child)]:border-s-[color-mix(in_oklab,currentColor_20%,transparent)]",
        "[&>*:focus-visible]:z-10",
        className,
      )}
    />
  )
})
