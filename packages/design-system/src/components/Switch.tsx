import { forwardRef, type InputHTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"

/*
 * 开关的交互规则：
 * - 原生 <input type="checkbox" role="switch"> 本身就是轨道，空格切换、表单提交、读屏的「开/关」都走原生；
 * - 切换：滑块 160ms 弹簧曲线滑到另一端，轨道色同步 160ms 渐变（全系统唯一允许过渡颜色的地方：
 *   颜色和滑块是同一个状态变化，分开走会像两件事）；
 * - 按下：滑块横向拉宽（md 4px、sm 3px），开启态向左长、贴住右端；松开随切换弹回；
 * - 没有 hover 态：滑块本身已经说明可操作，轨道颜色又要留给开关状态；
 * - 开关即时生效，不放进需要「保存」的表单里，那种场景用复选框。
 */

export type SwitchSize = "sm" | "md"

/*
 * 滑块的几何（全部用间距单位，1 单位 = 4px）：轨道内边距 0.5。开启位移 = 轨道宽 − 滑块宽 − 1；
 * 按下拉宽后开启位移同步减去拉宽量，右端不动。md 拉宽 1（4px），sm 拉宽 0.75（3px）。
 * 拉宽是尺寸动画（width），只作用在 16px 的滑块上，代价可忽略；减少动态效果时不拉宽。
 */
const SIZES: Record<SwitchSize, { track: string; thumb: string; press: string }> = {
  md: {
    track: "h-5 w-9",
    thumb: "size-4 peer-checked:translate-x-4",
    press: "motion-safe:group-active/switch:w-5 motion-safe:group-active/switch:peer-checked:translate-x-3",
  },
  sm: {
    track: "h-4 w-7",
    thumb: "size-3 peer-checked:translate-x-3",
    press: "motion-safe:group-active/switch:w-3.75 motion-safe:group-active/switch:peer-checked:translate-x-2.25",
  },
}

export interface SwitchProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size" | "children" | "role"> {
  /** 轨道 36×20（默认）或 28×16 */
  size?: SwitchSize
  /** 标签文字，放在开关右侧，点击同样切换。要把开关放到行尾，给 className 加 flex-row-reverse justify-between */
  children?: ReactNode
}

/** 开关。ref 指向内部的 <input>；className 落在外层 <label> 上。 */
export const Switch = forwardRef<HTMLInputElement, SwitchProps>(function Switch(
  { size = "md", disabled, className, children, ...props },
  ref,
) {
  const geometry = SIZES[size]
  return (
    <label
      className={cn(
        "group/switch inline-flex items-center gap-2 text-control text-foreground select-none",
        disabled && "opacity-40",
        className,
      )}
    >
      <span className={cn("relative inline-flex shrink-0", geometry.track)}>
        <input
          ref={ref}
          type="checkbox"
          role="switch"
          disabled={disabled}
          className={cn(
            // 关闭态用控件描边色：两种主题下对周围底色与白色滑块都 ≥ 3:1（非文本对比度）
            "peer absolute inset-0 m-0 appearance-none rounded-full bg-border-control checked:bg-primary focus-ring",
            // 只过渡底色：transition-colors 会把 outline-color 也带上，焦点环就不跟手了
            "transition-[background-color] duration-(--duration-base) ease-enter",
          )}
          {...props}
        />
        <span
          aria-hidden
          className={cn(
            "pointer-events-none absolute top-0.5 left-0.5 rounded-full bg-white shadow-raised",
            "transition-[translate,width] duration-(--duration-base) ease-spring",
            geometry.thumb,
            // 按下 60ms 拉宽（与按钮按下同一档），松开回到弹簧曲线；用具名 group，外层列表行的按下不会误触发
            !disabled && ["group-active/switch:duration-(--duration-press) group-active/switch:ease-exit", geometry.press],
          )}
        />
      </span>
      {children != null && <span>{children}</span>}
    </label>
  )
})
