import { IconChevronDown, IconChevronUp } from "@tabler/icons-react"
import { forwardRef, useState, type FocusEvent, type KeyboardEvent } from "react"
import { cn } from "../lib/cn"
import { useComponentText } from "../lib/component-text"
import { Input, type InputProps, type InputSize } from "./Input"

/*
 * 数字输入框：Input 加一对步进键，值只在「提交」时交给调用方。
 * - 输入过程中只改草稿，不回调；失焦或回车时提交。回车只提交数值，不提交外层表单；
 * - 提交时空值或解析不出数字 → 回到原值；超出 min / max → 收到边界；按 step 对齐（以 min 为起点，没有 min 时以 0 为起点）。
 *   所以调用方拿到的永远是合法值，不用再各自兜底；
 * - 只能键入数字，min 小于 0（或没有 min）时允许负号，step 带小数时允许小数点；
 * - ↑ / ↓ 加减一个 step，PageUp / PageDown 加减十个，Home / End 跳到 min / max（有才响应），都立即提交；
 *   不响应滚轮，免得滚动页面时误改；
 * - 步进键竖排在后缀里：悬停或聚焦输入框时出现（位置一直占着），到边界时对应的键禁用；
 *   不进 Tab 顺序（方向键已能改值），按下时不抢走输入框的焦点；禁用的输入框不显示步进键；
 * - 读屏按 spinbutton 读出当前值与上下限。
 */

export interface NumberFieldProps
  extends Omit<InputProps, "value" | "defaultValue" | "onChange" | "type" | "min" | "max" | "step" | "suffix" | "inputMode"> {
  /** 当前值（已提交的） */
  value: number
  /** 提交时调用，参数已按 min、max、step 校正；值没变时不调用 */
  onValueChange: (value: number) => void
  min?: number
  max?: number
  /** 步长，默认 1；带小数时允许输入小数 */
  step?: number
}

/** 步进键那一列的高度：比输入框矮 8px，上下各留 4px */
const STEPPER_HEIGHT: Record<InputSize, string> = { xs: "h-4", sm: "h-5", md: "h-6", lg: "h-7", xl: "h-8" }

function decimals(step: number) {
  const text = String(step)
  const dot = text.indexOf(".")
  return dot === -1 ? 0 : text.length - dot - 1
}

export const NumberField = forwardRef<HTMLInputElement, NumberFieldProps>(function NumberField(
  { value, onValueChange, min, max, step = 1, size = "md", disabled, className, onBlur, onKeyDown, ...props },
  ref,
) {
  const text = useComponentText()
  // 正在编辑的文字；null 表示没在编辑，显示 value
  const [draft, setDraft] = useState<string | null>(null)
  const precision = decimals(step)
  const allowNegative = min === undefined || min < 0
  const pattern = new RegExp(`^${allowNegative ? "-?" : ""}\\d*${precision > 0 ? "(\\.\\d*)?" : ""}$`)

  // 收到边界、对齐步长；toFixed 去掉 0.1 + 0.2 这类浮点尾数
  function normalize(next: number) {
    const origin = min ?? 0
    let result = origin + Math.round((next - origin) / step) * step
    if (min !== undefined) result = Math.max(min, result)
    if (max !== undefined) result = Math.min(max, result)
    return Number(result.toFixed(precision))
  }
  function commit(next: number) {
    setDraft(null)
    const result = normalize(next)
    if (result !== value) onValueChange(result)
  }
  function parsedDraft() {
    if (draft === null) return value
    const trimmed = draft.trim()
    const parsed = Number(trimmed)
    return trimmed === "" || trimmed === "-" || !Number.isFinite(parsed) ? null : parsed
  }
  function commitDraft() {
    if (draft === null) return
    const parsed = parsedDraft()
    if (parsed === null) setDraft(null)
    else commit(parsed)
  }
  // 从草稿（若有效）出发加减，键入一半直接按方向键也接着键入的数走
  function stepBy(count: number) {
    commit((parsedDraft() ?? value) + count * step)
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    onKeyDown?.(event)
    if (event.defaultPrevented) return
    const actions: Record<string, (() => void) | undefined> = {
      ArrowUp: () => stepBy(1),
      ArrowDown: () => stepBy(-1),
      PageUp: () => stepBy(10),
      PageDown: () => stepBy(-10),
      Home: min === undefined ? undefined : () => commit(min),
      End: max === undefined ? undefined : () => commit(max),
      Enter: commitDraft,
    }
    const action = actions[event.key]
    if (!action) return
    event.preventDefault()
    action()
  }
  function handleBlur(event: FocusEvent<HTMLInputElement>) {
    commitDraft()
    onBlur?.(event)
  }

  const stepper = (direction: 1 | -1) => (
    <button
      type="button"
      tabIndex={-1}
      aria-label={direction === 1 ? text.increment : text.decrement}
      disabled={direction === 1 ? max !== undefined && value >= max : min !== undefined && value <= min}
      // 不让按下夺走输入框的焦点：焦点一走就会触发失焦提交，键盘也接不着改
      onMouseDown={(event) => event.preventDefault()}
      onClick={() => stepBy(direction)}
      className="flex w-4 flex-1 items-center justify-center rounded-xs text-muted-foreground hover:bg-hover hover:text-foreground active:bg-pressed disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-3"
    >
      {direction === 1 ? <IconChevronUp aria-hidden /> : <IconChevronDown aria-hidden />}
    </button>
  )

  return (
    <Input
      ref={ref}
      {...props}
      size={size}
      disabled={disabled}
      className={cn("group/number-field", className)}
      type="text"
      inputMode={precision > 0 ? "decimal" : "numeric"}
      autoComplete="off"
      role="spinbutton"
      aria-valuenow={value}
      aria-valuemin={min}
      aria-valuemax={max}
      value={draft ?? String(value)}
      // 键入与粘贴先在 beforeinput 里按插入后的结果判断，不合法就不让浏览器改值：文字与选区都原样保留。
      // 若等到 onChange 再拒，受控值被 React 写回时选区会塌到末尾，全选后误敲一个字母，下一个数字就接在旧值后面
      onBeforeInput={(event) => {
        const data = (event.nativeEvent as Event & { data?: string | null }).data
        if (!data) return
        const input = event.currentTarget
        const next = input.value.slice(0, input.selectionStart ?? input.value.length) + data + input.value.slice(input.selectionEnd ?? input.value.length)
        if (!pattern.test(next)) event.preventDefault()
      }}
      // beforeinput 覆盖不到的输入（拖放文字、自动填充）在这里兜底
      onChange={(event) => {
        if (pattern.test(event.target.value)) setDraft(event.target.value)
      }}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
      suffix={
        !disabled && (
          <span
            className={cn(
              "-me-1 flex flex-col opacity-0 group-hover/number-field:opacity-100 group-focus-within/number-field:opacity-100",
              STEPPER_HEIGHT[size],
            )}
          >
            {stepper(1)}
            {stepper(-1)}
          </span>
        )
      }
    />
  )
})
