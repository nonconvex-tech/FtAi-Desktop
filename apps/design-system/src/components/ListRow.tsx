import { forwardRef, useId, type ElementType, type HTMLAttributes, type ReactNode } from "react"
import { cn } from "@ftai/design-system"

/*
 * 结构：行容器里铺一个撑满整行的 <button>/<a>（承担点击、底色与焦点），内容叠在它上面并让出指针事件。
 * 这样行尾的操作按钮是主按钮的兄弟而不是子元素——<button> 里不能再嵌 <button>。
 * 主按钮自身没有文字，可访问名称经 aria-labelledby 取标题，描述与行尾经 aria-describedby 读出。
 *
 * 显隐：操作按钮在悬停、键盘聚焦到这一行、或它触发的菜单打开（data-state=open）时出现，
 * 同时隐藏行尾的时间/徽标。两者叠在同一个网格格子里，宽度取较大者，切换时标题不会重新截断。
 * 显隐与底色变化都是瞬时的。
 */
const REVEAL = "invisible group-hover/row:visible group-has-[:focus-visible]/row:visible group-has-[[data-state=open]]/row:visible"
const CONCEAL = "group-hover/row:invisible group-has-[:focus-visible]/row:invisible group-has-[[data-state=open]]/row:invisible"

export interface ListRowProps extends Omit<HTMLAttributes<HTMLElement>, "children"> {
  /** 标题，单行截断 */
  children: ReactNode
  /** 前置图标，16px；未选中 muted-foreground，选中 foreground */
  icon?: ReactNode
  /** 第二行描述，单行截断；有描述时行高随内容 */
  description?: ReactNode
  /** 行尾的只读信息：时间、徽标、进度环。不放可点的东西 */
  trailing?: ReactNode
  /** 悬停或键盘聚焦时才出现的操作按钮，通常是 xs 号 IconButton；出现时替换掉 trailing */
  actions?: ReactNode
  /** 当前项：bg-selected + 标题加粗，并设 aria-current="page"。选中后再悬停不再加深 */
  selected?: boolean
  disabled?: boolean
  /** default 32px（设置、能力中心），compact 28px（侧栏会话列表） */
  density?: "default" | "compact"
  /** 传了就渲染成 <a>，否则是 <button> */
  href?: string
}

/**
 * 侧栏、设置导航、会话列表的行。大面积可点区域不做按压缩放，按下只换 bg-pressed。
 * className 作用在整行容器上；其余属性（onClick、title、data-*）交给可点的那个元素。
 */
export const ListRow = forwardRef<HTMLElement, ListRowProps>(function ListRow(
  { children, icon, description, trailing, actions, selected = false, disabled = false, density = "default", href, className, ...props },
  ref,
) {
  const id = useId()
  const titleId = `${id}title`
  const descriptionId = `${id}description`
  const trailingId = `${id}trailing`
  const describedBy =
    [description != null && descriptionId, trailing != null && trailingId].filter(Boolean).join(" ") || undefined
  const compact = density === "compact"
  const isLink = href != null && !disabled
  // 断言成宽类型：否则 TS 收窄成 "a" | "button"，转发的 HTMLElement ref 两边都对不上
  const Comp = (isLink ? "a" : "button") as ElementType

  return (
    <div
      className={cn(
        "group/row relative flex items-center gap-2 rounded-md px-2",
        description != null ? (compact ? "py-1" : "py-1.5") : compact ? "h-control-sm" : "h-control-md",
        disabled && "opacity-40",
        className,
      )}
    >
      <Comp
        ref={ref}
        href={isLink ? href : undefined}
        type={isLink ? undefined : "button"}
        disabled={isLink ? undefined : disabled}
        aria-current={selected ? "page" : undefined}
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        className={cn(
          // 焦点环向内收 2px：行常在滚动容器里贴边，外扩的环会被裁掉
          "absolute inset-0 rounded-md focus-ring focus-visible:-outline-offset-2",
          selected ? "bg-selected" : !disabled && "group-hover/row:bg-hover group-has-[[data-state=open]]/row:bg-hover",
          !disabled && "active:bg-pressed",
        )}
        {...props}
      />
      {icon != null && (
        <span
          className={cn(
            "pointer-events-none relative flex shrink-0 [&_svg]:size-4",
            selected ? "text-foreground" : "text-muted-foreground",
          )}
        >
          {icon}
        </span>
      )}
      <span className="pointer-events-none relative flex min-w-0 flex-1 flex-col">
        <span id={titleId} className={cn("truncate text-control text-foreground", selected && "font-medium")}>
          {children}
        </span>
        {description != null && (
          <span id={descriptionId} className="truncate text-small text-muted-foreground">
            {description}
          </span>
        )}
      </span>
      {(trailing != null || actions != null) && (
        <span className="relative grid shrink-0 items-center justify-items-end *:[grid-area:1/1]">
          {trailing != null && (
            <span
              id={trailingId}
              className={cn(
                "pointer-events-none flex items-center gap-1.5 text-small text-faint-foreground tabular-nums",
                actions != null && CONCEAL,
              )}
            >
              {trailing}
            </span>
          )}
          {actions != null && <span className={cn("flex items-center gap-0.5", REVEAL)}>{actions}</span>}
        </span>
      )}
    </div>
  )
})
