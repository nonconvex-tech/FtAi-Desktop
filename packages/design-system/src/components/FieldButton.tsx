import { IconChevronDown } from "@tabler/icons-react"
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { FIELD_ICON, fieldTrigger } from "../lib/field-trigger"
import type { InputSize } from "./Input"

/*
 * 字段按钮：长得像输入框的按钮，给 Popover / DropdownMenu 当触发器，用在「选一个值」但选项不是一张简单列表的地方
 * （带搜索的列表、日期、多级选项）。选项是一张简单列表时用 Select。
 * - 外观与 Input、Select 的触发器是同一份样式，五档同名同高，默认占满容器宽度（要定宽时调用方写 w-*）；
 * - 左边是当前值（一行截断），右边一个下箭头；没有值时显示 placeholder，文字取占位色；
 * - 它是字段不是按钮：没有按压缩放，悬停只加深描边；
 * - 无边框（borderless）与 Input、Select 的同名形态一致，用在外层已给出边界的设置行、工具栏里。
 */

export interface FieldButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children"> {
  size?: InputSize
  /** 无边框：嵌进设置行、工具栏这类外层已给出边界的地方 */
  borderless?: boolean
  /** 前置图标，尺寸随档位，次级文字色 */
  icon?: ReactNode
  /** 当前值；为空时显示 placeholder */
  children?: ReactNode
  placeholder?: string
}

export const FieldButton = forwardRef<HTMLButtonElement, FieldButtonProps>(function FieldButton(
  { size = "md", borderless = false, icon, children, placeholder, className, type = "button", ...props },
  ref,
) {
  const empty = children === undefined || children === null || children === false || children === ""
  return (
    <button
      ref={ref}
      type={type}
      {...props}
      data-placeholder={empty ? "" : undefined}
      className={cn(fieldTrigger(size, borderless), "w-full text-start", className)}
    >
      {icon && (
        <span aria-hidden className={cn("flex shrink-0 text-muted-foreground", FIELD_ICON[size])}>
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{empty ? placeholder : children}</span>
      <IconChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground" />
    </button>
  )
})
