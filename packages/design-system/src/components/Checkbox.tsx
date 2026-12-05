import { forwardRef, useImperativeHandle, useLayoutEffect, useRef, type InputHTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"

/*
 * 复选框的交互规则：
 * - 原生 <input type="checkbox"> 本身就是那个 16px 方框（appearance: none），语义、键盘（空格）、
 *   表单提交与读屏都走原生；对勾与横线是叠在上面的 SVG，不接收指针；
 * - 勾选：底色瞬时换成 primary，对勾沿路径描画 160ms（ease-enter）；取消：对勾 100ms 淡出（ease-exit），
 *   淡出后再把描线复位，不倒着擦掉；
 * - 按下：方框缩到 --press-scale-icon（60ms），松开弹簧回弹；按在文字标签上同样生效；
 * - hover：未选时描边加深、已选时底色加深，瞬时切换；
 * - 可控、非受控两种用法都靠原生 :checked / :indeterminate 驱动外观，组件不另存状态。
 */

/**
 * 按下缩放：按住整个标签（含文字）都算按下，所以挂在 group-active 上而不是方框自己的 :active。
 * 用具名 group（/checkbox），放进带 group 的列表行时不会被行的 hover、按下误触发。
 */
const PRESS =
  "transition-transform duration-(--duration-base) ease-spring group-active/checkbox:scale-(--press-scale-icon) group-active/checkbox:duration-(--duration-press) group-active/checkbox:ease-exit"

/*
 * 对勾与横线的描画：pathLength=1 把路径长度归一，stroke-dasharray / dashoffset 写在 <svg> 上靠继承传给 path，
 * 这样能用 peer-checked 这类兄弟选择器驱动（path 不是 input 的兄弟）。
 * 未选态的过渡：透明度 100ms 淡出，dashoffset 等淡出结束（延迟 100ms）后瞬间复位。
 */
const MARK =
  "pointer-events-none absolute inset-0 size-4 text-primary-foreground opacity-0 [stroke-dasharray:1] [stroke-dashoffset:1] transition-[opacity,stroke-dashoffset] duration-(--duration-fast) ease-exit [transition-delay:0s,var(--duration-fast)]"
const CHECK_ON =
  "peer-checked:opacity-100 peer-checked:[stroke-dashoffset:0] peer-checked:duration-(--duration-base) peer-checked:ease-enter peer-checked:[transition-delay:0s] peer-indeterminate:invisible"
const DASH_ON =
  "peer-indeterminate:opacity-100 peer-indeterminate:[stroke-dashoffset:0] peer-indeterminate:duration-(--duration-base) peer-indeterminate:ease-enter peer-indeterminate:[transition-delay:0s]"

/** 未选态 hover 描边加深一档（--border-control-hover）；已选、部分选时整块是底色，hover 改底色 */
const BOX_HOVER =
  "group-hover/checkbox:[&:not(:checked,:indeterminate)]:border-border-control-hover group-hover/checkbox:checked:bg-primary-hover group-hover/checkbox:indeterminate:bg-primary-hover"

export interface CheckboxProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "size" | "children"> {
  /** 部分选中：显示横线，读屏读作「部分选中」。点击后浏览器会清掉它，受控用法需在 onChange 里同步 */
  indeterminate?: boolean
  /** 错误态：未选时描边与焦点环变红，例如必须勾选的协议 */
  invalid?: boolean
  /** 标签文字，点击文字同样切换 */
  children?: ReactNode
}

/** 复选框。ref 指向内部的 <input>；className 落在外层 <label> 上。 */
export const Checkbox = forwardRef<HTMLInputElement, CheckboxProps>(function Checkbox(
  { indeterminate = false, invalid = false, disabled, className, children, ...props },
  ref,
) {
  const inputRef = useRef<HTMLInputElement>(null)
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement, [])

  // indeterminate 只能经 DOM 属性设置。每次渲染都按 props 同步：点击后浏览器会自己清掉它，以 props 为准
  useLayoutEffect(() => {
    if (inputRef.current) inputRef.current.indeterminate = indeterminate
  })

  return (
    <label
      className={cn(
        "group/checkbox inline-flex items-start gap-2 text-control text-foreground select-none",
        disabled && "opacity-40",
        className,
      )}
    >
      <span className={cn("relative grid size-4 shrink-0", children != null && "mt-px", !disabled && PRESS)}>
        <input
          ref={inputRef}
          type="checkbox"
          disabled={disabled}
          aria-invalid={invalid || undefined}
          className={cn(
            "peer absolute inset-0 m-0 size-4 appearance-none rounded-xs border bg-card focus-ring",
            "checked:border-transparent checked:bg-primary indeterminate:border-transparent indeterminate:bg-primary",
            invalid ? "border-destructive [--ring:var(--destructive)]" : "border-border-control",
            !disabled && !invalid && BOX_HOVER,
          )}
          {...props}
        />
        <svg aria-hidden viewBox="0 0 16 16" fill="none" className={cn(MARK, CHECK_ON)}>
          <path d="M4.25 8.25 6.75 10.75 11.75 5.25" pathLength={1} stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        <svg aria-hidden viewBox="0 0 16 16" fill="none" className={cn(MARK, DASH_ON)}>
          <path d="M4.75 8h6.5" pathLength={1} stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" />
        </svg>
      </span>
      {children != null && <span>{children}</span>}
    </label>
  )
})
