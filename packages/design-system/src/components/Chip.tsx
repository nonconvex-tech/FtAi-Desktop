import { IconX } from "@tabler/icons-react"
import { forwardRef, type HTMLAttributes, type KeyboardEvent, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { IconButton } from "./Button"
import { Tooltip } from "./Tooltip"

/*
 * 芯片：用户附加上去的一个对象，如输入框草稿里的引用、选区、目标，可以移除。只读的状态用 Badge。
 * - 一档 28px（与 sm 档按钮同高），胶囊形、muted 底、12px 文字，标签一行截断；
 * - 传 onRemove 时末尾常驻移除键（inline 档图标按钮，点击区域补到 24px），宽度始终占好，芯片不会忽宽忽窄；
 *   焦点在芯片上时按 Backspace / Delete 同样移除。移除后焦点由调用方安排（它持有列表，知道下一个落点）；
 * - 芯片本体不可点击、没有 hover。要悬停看详情时，把 Tooltip / HoverCardTrigger 套在芯片上并传 tabIndex={0}：
 *   ref 与 DOM 属性都落在芯片本体（图标 + 标签）上，不含移除键，提示与移除键各管各的。
 */

type ChipRemoval =
  | { onRemove?: undefined; removeLabel?: undefined }
  | {
      /** 传入即显示移除键 */
      onRemove: () => void
      /** 移除键的读屏名称与提示文字，如「移除 3 条批注」 */
      removeLabel: string
    }

export type ChipProps = Omit<HTMLAttributes<HTMLSpanElement>, "children"> &
  ChipRemoval & {
    /** 前置图标，14px，次级文字色 */
    icon?: ReactNode
    /** 标签，一行截断；限宽用 className（落在本体上） */
    children: ReactNode
  }

export const Chip = forwardRef<HTMLSpanElement, ChipProps>(function Chip(
  { icon, onRemove, removeLabel, className, children, ...props },
  ref,
) {
  function onKeyDown(event: KeyboardEvent<HTMLSpanElement>) {
    if (!onRemove || event.defaultPrevented) return
    if (event.key !== "Backspace" && event.key !== "Delete") return
    event.preventDefault()
    onRemove()
  }
  return (
    <span
      // 焦点框画在整枚芯片上（本体获焦时），不只圈住标签那一段；移除键获焦时用它自己的焦点框
      className="inline-flex h-control-sm min-w-0 max-w-full shrink-0 items-center rounded-full bg-muted text-small text-foreground outline-2 outline-offset-2 outline-transparent has-[[data-chip-body]:focus-visible]:outline-ring"
      onKeyDown={onKeyDown}
    >
      <span
        ref={ref}
        data-chip-body=""
        className={cn(
          "inline-flex h-full min-w-0 items-center gap-1.5 rounded-full outline-none",
          icon ? "pl-2" : "pl-2.5",
          onRemove ? "pr-1" : "pr-2.5",
          className,
        )}
        {...props}
      >
        {icon && (
          <span aria-hidden className="flex shrink-0 text-muted-foreground [&_svg]:size-3.5">
            {icon}
          </span>
        )}
        <span className="min-w-0 truncate">{children}</span>
      </span>
      {onRemove && (
        <Tooltip content={removeLabel}>
          <IconButton
            size="inline"
            label={removeLabel}
            icon={<IconX />}
            className="me-1 text-muted-foreground hover:text-foreground"
            onClick={onRemove}
          />
        </Tooltip>
      )}
    </span>
  )
})
