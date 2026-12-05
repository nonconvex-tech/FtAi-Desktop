import { IconHelpCircle } from "@tabler/icons-react"
import { forwardRef, useId, type ButtonHTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { Tooltip, type TooltipProps } from "./Tooltip"

/*
 * 说明提示：跟在一个词、指标名或设置项后面的「?」，解释它是什么。它是文字的注脚，不是操作按钮。
 * - 大小跟随所在文字：圆圈 1em（不小于 12px），对齐文字中线；点击区域由 hit-area 补到 24px，不占布局；
 * - 平时次级文字色，悬停或键盘聚焦变成正文色；没有底色、不缩放（它不是按钮，也太小）；
 * - 短说明传 content：悬停或键盘聚焦时用提示显示，读屏把它当作描述读出；
 * - 长说明（几段文字、带标题）不塞进提示：不传 content，提示显示 label，点击由调用方打开 Popover 或 Dialog，
 *   可以套 PopoverTrigger asChild，也可以传 onClick。
 */

export interface InfoHintProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "content"> {
  /** 读屏名称，说清解释的是什么，如「MACD 说明」 */
  label: string
  /** 简短说明（一两句），悬停或聚焦时显示；不传时提示显示 label，详细说明由点击打开 */
  content?: ReactNode
  side?: TooltipProps["side"]
  align?: TooltipProps["align"]
}

export const InfoHint = forwardRef<HTMLButtonElement, InfoHintProps>(function InfoHint(
  { label, content, side = "top", align, className, type = "button", "aria-describedby": describedBy, ...props },
  ref,
) {
  const descriptionId = useId()
  return (
    <Tooltip content={content ?? label} side={side} align={align}>
      <button
        ref={ref}
        type={type}
        aria-label={label}
        // 说明常驻在隐藏节点里供读屏读取：提示只在悬停或键盘聚焦时挂载，读屏不该依赖它出现
        aria-describedby={[content ? descriptionId : undefined, describedBy].filter(Boolean).join(" ") || undefined}
        className={cn(
          "hit-area relative inline-flex size-[max(1em,12px)] shrink-0 items-center justify-center rounded-full align-middle",
          "text-muted-foreground hover:text-foreground focus-visible:text-foreground",
          "focus-ring disabled:pointer-events-none disabled:opacity-40",
          className,
        )}
        {...props}
      >
        <IconHelpCircle aria-hidden className="size-full" />
        {content && (
          <span id={descriptionId} hidden>
            {content}
          </span>
        )}
      </button>
    </Tooltip>
  )
})
