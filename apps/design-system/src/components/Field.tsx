import { createContext, useContext, useId, type ReactNode } from "react"
import { cn } from "@ftai/design-system"

/*
 * 表单字段：标签 + 控件 + 提示或错误。
 * - Field 生成控件 id，经上下文交给里面的 Input / Textarea：label 的 htmlFor、控件的
 *   aria-describedby 与 aria-invalid 自动连好，调用方不用自己拼 id；
 * - 有 error 时错误文字替换提示文字，描边同步变红；错误文字以 160ms 淡入出现，换一句错误会重新淡入。
 */

export interface FieldControl {
  id: string
  /** 提示或错误文字的 id；两者都没有时为空 */
  describedBy: string | undefined
  invalid: boolean
}

const FieldContext = createContext<FieldControl | null>(null)

/** 控件读取所在字段的 id 与校验状态；不在 Field 里时返回 null。控件自己的 props 优先。 */
export function useFieldControl() {
  return useContext(FieldContext)
}

export interface FieldProps {
  label: ReactNode
  /** 填写说明：格式、用途、限制 */
  hint?: ReactNode
  /** 错误文字。有值即为错误态，替换提示文字显示 */
  error?: ReactNode
  /** 指定控件 id；不传时自动生成 */
  id?: string
  className?: string
  children: ReactNode
}

export function Field({ label, hint, error, id, className, children }: FieldProps) {
  const autoId = useId()
  const controlId = id ?? `${autoId}control`
  const messageId = `${autoId}message`
  const invalid = Boolean(error)
  const hasMessage = invalid || Boolean(hint)

  return (
    <div className={cn("flex flex-col gap-1.5", className)}>
      <label htmlFor={controlId} className="self-start text-control font-medium text-foreground">
        {label}
      </label>
      <FieldContext.Provider value={{ id: controlId, describedBy: hasMessage ? messageId : undefined, invalid }}>
        {children}
      </FieldContext.Provider>
      {invalid ? (
        <p
          // 换一句错误时重新挂载，让新文字也淡入一次；同一句错误重复出现不闪
          key={typeof error === "string" ? error : undefined}
          id={messageId}
          className="text-small text-destructive animate-appear"
        >
          {error}
        </p>
      ) : hint ? (
        <p id={messageId} className="text-small text-muted-foreground">
          {hint}
        </p>
      ) : null}
    </div>
  )
}
