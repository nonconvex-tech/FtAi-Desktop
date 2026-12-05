import { IconChevronRight } from "@tabler/icons-react"
import { useId, useState, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { Button } from "./Button"

/*
 * 折叠：一行可点的标题，点开显示下面的内容。用于默认收起的次要内容：表单里的「高级」、错误卡片里的「技术详情」、
 * 「12 条结果」这类展开看全部的列表。不用原生 <details>：各浏览器的三角标记与焦点样式不一，也接不上设计系统的按钮。
 * - 标题是 subtle 按钮：平时次级文字色，悬停变正文色加浅底；前面一个右箭头，展开时转到朝下；
 * - 两档：xs（24px、12px 字）给卡片、消息里的附加信息；sm（28px、13px 字）给表单里的分组；
 * - 标题最宽占满外层，超出时一行截断（如「工具名 + 参数」）；
 * - 收起时内容用 hidden 隐藏而不卸载，里面输入框的状态与页面内查找都保留；展开时淡入，不做高度动画；
 * - 标题按钮带 aria-expanded 与 aria-controls，读屏读出展开状态。
 */

export type DisclosureSize = "xs" | "sm"

export interface DisclosureProps {
  /** 标题文字 */
  label: ReactNode
  /** 受控的展开状态；不传时由组件自己管理 */
  open?: boolean
  /** 非受控时的初始状态，默认收起；要随数据重置时配合 key 使用 */
  defaultOpen?: boolean
  onOpenChange?: (open: boolean) => void
  /** 标题按钮的档位，默认 sm */
  size?: DisclosureSize
  /** 落在外层容器上，只放布局类（外边距、宽度） */
  className?: string
  /** 落在内容容器上，只放布局类（与标题的间距、内边距） */
  contentClassName?: string
  children: ReactNode
}

export function Disclosure({
  label,
  open,
  defaultOpen = false,
  onOpenChange,
  size = "sm",
  className,
  contentClassName,
  children,
}: DisclosureProps) {
  const [inner, setInner] = useState(defaultOpen)
  const expanded = open ?? inner
  const contentId = useId()
  const toggle = () => {
    if (open === undefined) setInner(!expanded)
    onOpenChange?.(!expanded)
  }
  return (
    <div className={cn("flex flex-col items-start", className)}>
      {/* max-w-full 加标签的 min-w-0 truncate：按钮默认不收缩、不换行，长标题会撑出容器 */}
      <Button variant="subtle" size={size} aria-expanded={expanded} aria-controls={contentId} onClick={toggle} className="max-w-full">
        <IconChevronRight
          aria-hidden
          className={cn("transition-transform duration-(--duration-base) ease-enter motion-reduce:transition-none", expanded && "rotate-90")}
        />
        <span className="min-w-0 truncate">{label}</span>
      </Button>
      <div id={contentId} hidden={!expanded} className={cn("animate-appear self-stretch", contentClassName)}>
        {children}
      </div>
    </div>
  )
}
