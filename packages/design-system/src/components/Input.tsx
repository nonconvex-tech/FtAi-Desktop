import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type InputHTMLAttributes,
  type ReactNode,
  type RefObject,
  type TextareaHTMLAttributes,
} from "react"
import { cn } from "../lib/cn"
import { FIELD_ICON } from "../lib/field-trigger"
import { useFieldControl } from "./Field"

/*
 * 输入框的交互规则：
 * - hover：描边瞬时加深一档，不加过渡；聚焦与错误态不响应 hover；
 * - 聚焦：描边换成强调色 + 3px 柔光（focus-field），鼠标点击也显示，出现时不加过渡；
 * - 错误：描边与聚焦柔光都换成 destructive；需要提醒时改 shakeKey 抖一次；
 * - 禁用：40% 不透明度；
 * - 无边框形态（borderless）：嵌进工具栏、设置行这类已由外层容器给出边界的地方，没有描边、底色、hover 与聚焦柔光，
 *   描边位置留着透明的 1px，几何与有边框的同档完全一致；错误态仍显示红色描边。
 */

/** 与 Button、Select 同名同高：24 / 28 / 32 / 36 / 40px。同一行的控件取同一档。 */
export type InputSize = "xs" | "sm" | "md" | "lg" | "xl"

const BOX_SIZE: Record<InputSize, string> = {
  xs: "h-control-xs gap-1 px-1.5 text-small",
  sm: "h-control-sm gap-1.5 px-2 text-control",
  md: "h-control-md gap-2 px-2.5 text-control",
  lg: "h-control-lg gap-2 px-3 text-body",
  xl: "h-control-xl gap-2 px-3.5 text-body",
}

/*
 * hover 描边：语义层没有比 --input（= --border-strong，18%）更深的描边档，这里按同一写法取 30%。
 * 只在未聚焦时生效：hover 变体排在 focus-field 之后，不排除的话指针停在聚焦的输入框上会盖掉强调色描边。
 */
const HOVER_BORDER = "hover:not-focus-within:border-input-hover"

/** 输入框与多行输入共用的外壳。错误态把 --ring 换成 destructive，focus-field 的描边与柔光随之变红。 */
function fieldBox(invalid: boolean, disabled: boolean | undefined, borderless = false) {
  if (borderless)
    return cn("rounded-md border bg-transparent text-foreground", invalid ? "border-destructive" : "border-transparent", disabled && "opacity-40")
  return cn(
    "rounded-md border bg-card text-foreground focus-field",
    invalid ? "border-destructive [--ring:var(--destructive)]" : "border-input",
    !invalid && !disabled && HOVER_BORDER,
    disabled && "opacity-40",
  )
}

function joinIds(...ids: (string | undefined)[]) {
  return ids.filter(Boolean).join(" ") || undefined
}

/** 抖动时长取 --duration-slow（与 --animate-shake 同源），慢放时一起变长。减少动态效果时抖动被换成一次描边闪烁，同样到点收回。 */
function shakeMs(el: HTMLElement | null) {
  return el ? parseFloat(getComputedStyle(el).getPropertyValue("--duration-slow")) || 300 : 300
}

/**
 * shakeKey 每变一次抖一次，首次渲染不抖。
 * 抖动结束靠计时收回而不是 animationend：减少动态效果时没有动画，也就没有 animationend。
 */
function useShake(shakeKey: number | undefined, target: RefObject<HTMLElement>) {
  const [shaking, setShaking] = useState(false)
  const lastKey = useRef(shakeKey)

  useEffect(() => {
    if (shakeKey === lastKey.current) return
    lastKey.current = shakeKey
    // 正在抖时再次触发：类名不变不会重播，直接把进行中的动画倒回起点
    for (const animation of target.current?.getAnimations() ?? []) {
      if (animation instanceof CSSAnimation && animation.animationName === "ds-shake") animation.currentTime = 0
    }
    setShaking(true)
    const timer = window.setTimeout(() => setShaking(false), shakeMs(target.current))
    return () => window.clearTimeout(timer)
  }, [shakeKey, target])

  return shaking
}

export interface InputProps extends Omit<InputHTMLAttributes<HTMLInputElement>, "size" | "prefix"> {
  /** 高度 24 / 28 / 32 / 36 / 40，默认 md，与同一行的按钮、选择框取同一档 */
  size?: InputSize
  /** 无边框形态：只用在外层容器已给出边界的地方（工具栏里的查找框、设置行里的数字框），单独放的输入框不用 */
  borderless?: boolean
  /** 前缀：图标或短文字（如「https://」），颜色取次级文字 */
  prefix?: ReactNode
  /** 后缀：单位、清除或显示密码按钮 */
  suffix?: ReactNode
  /** 错误态；放在 Field 里时默认跟随 Field 的 error */
  invalid?: boolean
  /** 每次变化抖动一次，用于提交时提醒这一项有问题（通常配合 invalid） */
  shakeKey?: number
}

/** 单行输入框，默认撑满容器宽度（与 Textarea 一致）。className 落在外壳上（用来定宽），其余属性交给内部的 <input>，ref 也指向 <input>。 */
export const Input = forwardRef<HTMLInputElement, InputProps>(function Input(
  { size = "md", borderless = false, prefix, suffix, invalid, shakeKey, className, id, disabled, "aria-describedby": describedBy, ...props },
  ref,
) {
  const field = useFieldControl()
  const isInvalid = invalid ?? field?.invalid ?? false
  const boxRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  useImperativeHandle(ref, () => inputRef.current as HTMLInputElement, [])
  const shaking = useShake(shakeKey, boxRef)

  return (
    <div
      ref={boxRef}
      className={cn("flex w-full items-center", BOX_SIZE[size], fieldBox(isInvalid, disabled, borderless), shaking && "animate-shake", className)}
      // 点在前后缀图标或内边距上也把焦点交给输入框；阻止默认行为，免得先失焦再聚焦闪一下。前后缀里的按钮照常处理
      onMouseDown={(event) => {
        const target = event.target as HTMLElement
        if (target === inputRef.current || target.closest("button, a")) return
        event.preventDefault()
        inputRef.current?.focus()
      }}
    >
      {prefix && <span className={cn("flex shrink-0 items-center text-muted-foreground", FIELD_ICON[size])}>{prefix}</span>}
      <input
        ref={inputRef}
        id={id ?? field?.id}
        disabled={disabled}
        aria-invalid={isInvalid || undefined}
        aria-describedby={joinIds(field?.describedBy, describedBy)}
        className="h-full min-w-0 flex-1 bg-transparent [text-align:inherit] outline-none placeholder:text-faint-foreground disabled:cursor-not-allowed"
        {...props}
      />
      {suffix && <span className={cn("flex shrink-0 items-center text-muted-foreground", FIELD_ICON[size])}>{suffix}</span>}
    </div>
  )
})

/** 上下内边距 6px ×2 + 描边 1px ×2，换算自动增高的最小、最大高度时要加上 */
const TEXTAREA_CHROME = "14px"

export interface TextareaProps extends TextareaHTMLAttributes<HTMLTextAreaElement> {
  invalid?: boolean
  shakeKey?: number
  /** 随内容增高：rows 作最少行数，超过 maxRows 后出现滚动条。高度变化跟手，不做动画 */
  autoGrow?: boolean
  /** 自动增高的上限，默认 8 行 */
  maxRows?: number
}

/** 多行输入。外观、错误态与抖动同 Input，没有前后缀。 */
export const Textarea = forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  {
    invalid,
    shakeKey,
    autoGrow = false,
    rows = 3,
    maxRows = 8,
    className,
    style,
    id,
    disabled,
    "aria-describedby": describedBy,
    ...props
  },
  ref,
) {
  const field = useFieldControl()
  const isInvalid = invalid ?? field?.invalid ?? false
  const innerRef = useRef<HTMLTextAreaElement>(null)
  useImperativeHandle(ref, () => innerRef.current as HTMLTextAreaElement, [])
  const shaking = useShake(shakeKey, innerRef)

  return (
    <textarea
      ref={innerRef}
      id={id ?? field?.id}
      rows={rows}
      disabled={disabled}
      aria-invalid={isInvalid || undefined}
      aria-describedby={joinIds(field?.describedBy, describedBy)}
      className={cn(
        "block w-full px-2.5 py-1.5 text-control outline-none placeholder:text-faint-foreground disabled:cursor-not-allowed",
        fieldBox(isInvalid, disabled),
        // field-sizing: content 让浏览器按内容算高度（Chromium 123+，Electron 与 Storybook 都满足），不用逐次量 scrollHeight
        autoGrow ? "resize-none [field-sizing:content]" : "resize-y",
        shaking && "animate-shake",
        className,
      )}
      style={
        autoGrow
          ? { minHeight: `calc(${rows}lh + ${TEXTAREA_CHROME})`, maxHeight: `calc(${maxRows}lh + ${TEXTAREA_CHROME})`, ...style }
          : style
      }
      {...props}
    />
  )
})
