import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { forwardRef, type ButtonHTMLAttributes, type ReactNode } from "react"
import { cn } from "../lib/cn"
import { usePendingIndicator } from "../lib/use-pending-indicator"
import { Spinner } from "./Spinner"

/*
 * 按钮的交互规则（全部组件共用，见 Storybook「基础 / 动效」）：
 * - hover：底色瞬时切换，不加过渡；
 * - 按下：底色再深一档 + 缩到 --press-scale（60ms），松开用弹簧回弹（160ms）；
 * - 键盘聚焦：2px 强调色外框，出现时不加过渡；
 * - loading：立即拦截重复点击（aria-disabled），300ms 后才出现 spinner，出现后至少保持 400ms，
 *   文字淡出但保留占位，按钮宽度不跳；
 * - 内容结构：不传 loading 时图标与文字直接是按钮的子元素，调用方的 flex 布局类与 `> svg` 选择器照常生效；
 *   传了 loading（含 false）才包一层内容层与 spinner 层。结构只看传没传、不看取值，loading 切换时 DOM 不变；
 * - disabled：40% 不透明度，不响应按压。
 */
export const buttonVariants = cva(
  [
    "relative inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-full font-medium",
    "focus-ring pressable",
    "disabled:pointer-events-none disabled:opacity-40",
    "aria-disabled:cursor-default",
  ],
  {
    variants: {
      variant: {
        primary: "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed",
        secondary: "bg-muted text-foreground hover:bg-muted-hover active:bg-muted-pressed",
        outline: "border border-border-strong bg-transparent text-foreground hover:bg-hover active:bg-pressed",
        ghost: "bg-transparent text-foreground hover:bg-hover active:bg-pressed",
        destructive:
          "bg-destructive-solid text-destructive-foreground hover:bg-destructive-solid-hover active:bg-destructive-solid-pressed",
        "destructive-ghost": "bg-transparent text-destructive hover:bg-destructive/10 active:bg-destructive/16",
        link: "rounded-xs text-link underline-offset-4 hover:underline active:opacity-70 press-none",
      },
      size: {
        xs: "h-control-xs gap-1 px-2.5 text-small [&_svg]:size-3.5",
        sm: "h-control-sm gap-1.5 px-3 text-control [&_svg]:size-3.5",
        md: "h-control-md gap-1.5 px-3.5 text-control [&_svg]:size-4",
        lg: "h-control-lg gap-2 px-4 text-body [&_svg]:size-4",
        xl: "h-control-xl gap-2 px-5 text-body [&_svg]:size-[18px]",
      },
    },
    // 链接按钮贴着文字排版：去掉尺寸档给的高度与内边距（复合类排在尺寸类之后，合并时胜出）
    compoundVariants: [{ variant: "link", class: "h-auto px-0" }],
    defaultVariants: { variant: "secondary", size: "md" },
  },
)

export type ButtonVariant = NonNullable<VariantProps<typeof buttonVariants>["variant"]>
export type ButtonSize = NonNullable<VariantProps<typeof buttonVariants>["size"]>

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement>, VariantProps<typeof buttonVariants> {
  /**
   * 异步操作进行中：立即拦截点击，等待超过 300ms 才显示 spinner。
   * 有异步状态的按钮始终传（空闲时传 false），内容才会包进保留宽度的内容层。
   */
  loading?: boolean
  /** 前置图标（16px 档会自动缩放） */
  icon?: ReactNode
  asChild?: boolean
}

const SPINNER_SIZE: Record<ButtonSize, "xs" | "sm" | "md"> = { xs: "xs", sm: "xs", md: "sm", lg: "md", xl: "md" }

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { className, variant, size, loading, icon, asChild, children, onClick, type = "button", ...props },
  ref,
) {
  const showSpinner = usePendingIndicator(loading ?? false)
  const Comp = asChild ? Slot : "button"
  const resolvedSize = size ?? "md"
  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : type}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      // loading 期间吞掉点击但保留焦点：disabled 会让焦点掉回 body，键盘用户就丢了位置
      onClick={loading ? (event) => event.preventDefault() : onClick}
      className={cn(buttonVariants({ variant, size }), className)}
      {...props}
    >
      {asChild ? (
        children
      ) : loading === undefined ? (
        <>
          {icon}
          {children}
        </>
      ) : (
        <>
          {/* 内容层沿用按钮自己的对齐与间距，调用方写在按钮上的 justify-between、截断等照常生效 */}
          <span
            className={cn(
              "inline-flex min-w-0 flex-auto gap-[inherit] [align-items:inherit] [justify-content:inherit]",
              "transition-opacity duration-(--duration-base) ease-enter",
              showSpinner && "opacity-0",
            )}
          >
            {icon}
            {children}
          </span>
          <span
            aria-hidden
            className={cn(
              "absolute inset-0 grid place-items-center transition-opacity duration-(--duration-base) ease-enter",
              showSpinner ? "opacity-100" : "pointer-events-none opacity-0",
            )}
          >
            {showSpinner && <Spinner size={SPINNER_SIZE[resolvedSize]} />}
          </span>
        </>
      )}
    </Comp>
  )
})

export interface IconButtonProps extends Omit<ButtonProps, "icon" | "children" | "asChild"> {
  /** 必填：作为 aria-label。纯图标按钮应另配 Tooltip 显示同一文字 */
  label: string
  icon: ReactNode
}

const ICON_SIZE: Record<ButtonSize, string> = {
  xs: "w-control-xs px-0 [&_svg]:size-3.5",
  sm: "w-control-sm px-0 [&_svg]:size-4",
  md: "w-control-md px-0 [&_svg]:size-4",
  lg: "w-control-lg px-0 [&_svg]:size-[18px]",
  xl: "w-control-xl px-0 [&_svg]:size-5",
}

/** 正圆图标按钮：按压缩放幅度比文字按钮大（--press-scale-icon），默认 ghost。 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size, variant = "ghost", className, ...props },
  ref,
) {
  const resolvedSize = size ?? "md"
  return (
    <Button
      ref={ref}
      aria-label={label}
      variant={variant}
      size={resolvedSize}
      className={cn("pressable-icon", ICON_SIZE[resolvedSize], className)}
      {...props}
    >
      {icon}
    </Button>
  )
})
