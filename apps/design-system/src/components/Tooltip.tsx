import * as TooltipPrimitive from "@radix-ui/react-tooltip"
import { useEffect, type ReactElement, type ReactNode } from "react"
import { cn } from "@ftai/design-system"

/*
 * 提示的交互规则：
 * - 首次悬停等 400ms 才出现，避免指针划过时到处闪；
 * - 关闭后 300ms 内移到相邻目标，零延迟出现，而且不播进场（Radix 给 data-state="instant-open"），
 *   扫过一排图标按钮时文字直接替换，不会一个个弹；
 * - 只有首次出现（data-state="delayed-open"）播进场：淡入 + 从触发点方向放大，160ms ease-enter；
 * - 关闭立即消失，不播退场：closed 态没有动画，Radix 的 Presence 读到 animation-name 为 none 就直接卸载；
 * - 聚焦触发元素也会弹出，但只在最近一次输入来自键盘时：菜单、对话框关闭后焦点会被挪回触发按钮，
 *   鼠标用户这时不该看到提示冒出来。不能用 :focus-visible 判断——Radix 菜单的触发按钮按下时不取焦点，
 *   之后程序挪回的焦点在 Chromium 里会被算作 focus-visible。
 * 配色用反色（foreground 底、background 字）：提示常落在菜单、弹层、对话框这些 popover 色的面上，
 * 用同色会糊成一片，靠阴影才分得开；反色在任何表面上都一眼可辨，也表明它只是标签、不可交互。
 */

export interface TooltipProviderProps {
  children: ReactNode
  /** 首次悬停到出现的等待，默认 400ms */
  delayDuration?: number
  /** 关闭后这段时间内移到相邻目标零延迟出现，默认 300ms */
  skipDelayDuration?: number
}

/** 最近一次输入是否来自键盘，由 TooltipProvider 在捕获阶段维护 */
let keyboardModality = false

/** 应用根部挂一个。相邻目标的零延迟靠它共享计时，所以不要每个提示各包一个。 */
export function TooltipProvider({ children, delayDuration = 400, skipDelayDuration = 300 }: TooltipProviderProps) {
  useEffect(() => {
    const onKeyDown = () => {
      keyboardModality = true
    }
    const onPointerDown = () => {
      keyboardModality = false
    }
    document.addEventListener("keydown", onKeyDown, true)
    document.addEventListener("pointerdown", onPointerDown, true)
    return () => {
      document.removeEventListener("keydown", onKeyDown, true)
      document.removeEventListener("pointerdown", onPointerDown, true)
    }
  }, [])
  return (
    <TooltipPrimitive.Provider delayDuration={delayDuration} skipDelayDuration={skipDelayDuration}>
      {children}
    </TooltipPrimitive.Provider>
  )
}

export interface TooltipProps {
  /** 提示文字；为空时只渲染触发元素 */
  content: ReactNode
  /** 快捷键提示，如 "⌘N"，以较淡的颜色跟在文字后面 */
  shortcut?: string
  /** 触发元素：单个能转发 ref 的元素，如 Button、IconButton */
  children: ReactElement
  side?: TooltipPrimitive.TooltipContentProps["side"]
  align?: TooltipPrimitive.TooltipContentProps["align"]
  /** 受控打开，文档演示用；平时不传 */
  open?: boolean
  onOpenChange?: (open: boolean) => void
}

export function Tooltip({ content, shortcut, children, side = "top", align = "center", open, onOpenChange }: TooltipProps) {
  if (content == null || content === "") return children
  return (
    <TooltipPrimitive.Root open={open} onOpenChange={onOpenChange}>
      <TooltipPrimitive.Trigger
        asChild
        // preventDefault 让 Radix 跳过它自己的聚焦打开（composeEventHandlers 认 defaultPrevented）
        onFocus={(event) => {
          if (!keyboardModality) event.preventDefault()
        }}
      >
        {children}
      </TooltipPrimitive.Trigger>
      <TooltipPrimitive.Portal>
        <TooltipPrimitive.Content
          side={side}
          align={align}
          sideOffset={6}
          collisionPadding={8}
          className={cn(
            "z-(--z-overlay) flex max-w-[240px] select-none items-baseline gap-2 rounded-md bg-foreground px-2 py-1 text-small text-background",
            "origin-(--radix-tooltip-content-transform-origin)",
            // 只有等过延迟的首次出现才播进场；不加 pop-from-side，只缩放不位移
            "data-[state=delayed-open]:animate-pop-in",
          )}
        >
          <span className="min-w-0">{content}</span>
          {shortcut && <kbd className="shrink-0 font-sans text-background/60">{shortcut}</kbd>}
        </TooltipPrimitive.Content>
      </TooltipPrimitive.Portal>
    </TooltipPrimitive.Root>
  )
}
