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
 *   打开弹层的触发器（aria-haspopup）只深底色、不缩放，免得弹层跟着触发器晃；
 * - 键盘聚焦：2px 强调色外框，出现时不加过渡；
 * - loading：立即拦截重复点击（aria-disabled），300ms 后才出现 spinner，出现后至少保持 400ms，
 *   文字淡出但保留占位，按钮宽度不跳；
 * - 内容结构：不传 loading 时图标与文字直接是按钮的子元素，调用方的 flex 布局类与 `> svg` 选择器照常生效；
 *   传了 loading（含 false）才包一层内容层与 spinner 层。结构只看传没传、不看取值，loading 切换时 DOM 不变；
 * - disabled：40% 不透明度，不响应按压。
 */
const BASE = [
  "relative inline-flex shrink-0 select-none items-center justify-center whitespace-nowrap rounded-full font-medium",
  "focus-ring pressable",
  "disabled:pointer-events-none disabled:opacity-40",
  "aria-disabled:cursor-default",
]

const VARIANT = {
  primary: "bg-primary text-primary-foreground hover:bg-primary-hover active:bg-primary-pressed",
  secondary: "bg-muted text-foreground hover:bg-muted-hover active:bg-muted-pressed",
  outline: "border border-border-strong bg-transparent text-foreground hover:bg-hover active:bg-pressed",
  ghost: "bg-transparent text-foreground hover:bg-hover active:bg-pressed",
  // 次级操作：平时次级文字色，悬停、按下、打开了菜单或弹出层、切换开着（aria-pressed）时变正文色并加底色。
  // 打开态认 aria-haspopup 加 aria-expanded：不认 data-state，外面再套 Tooltip 时它会被提示的状态盖掉；
  // 也不只认 aria-expanded，侧栏开关这类展开面板的按钮平时就是展开的，不该一直带底色
  subtle:
    "bg-transparent text-muted-foreground hover:bg-hover hover:text-foreground active:bg-pressed active:text-foreground aria-pressed:bg-hover aria-pressed:text-foreground [&[aria-haspopup][aria-expanded=true]]:bg-hover [&[aria-haspopup][aria-expanded=true]]:text-foreground",
  destructive:
    "bg-destructive-solid text-destructive-foreground hover:bg-destructive-solid-hover active:bg-destructive-solid-pressed",
  "destructive-ghost": "bg-transparent text-destructive hover:bg-destructive/10 active:bg-destructive/16",
  link: "rounded-xs text-link underline-offset-4 hover:underline active:opacity-70 press-none",
}

export const buttonVariants = cva(BASE, {
  variants: {
    variant: VARIANT,
    size: {
      xs: "h-control-xs gap-1 px-2.5 text-small [&_svg]:size-3.5",
      sm: "h-control-sm gap-1.5 px-3 text-control [&_svg]:size-4",
      md: "h-control-md gap-1.5 px-3.5 text-control [&_svg]:size-4",
      lg: "h-control-lg gap-2 px-4 text-body [&_svg]:size-4",
      xl: "h-control-xl gap-2 px-5 text-body [&_svg]:size-[18px]",
    },
  },
  // 链接按钮贴着文字排版：去掉尺寸档给的高度与内边距（复合类排在尺寸类之后，合并时胜出）
  compoundVariants: [{ variant: "link", class: "h-auto px-0" }],
  defaultVariants: { variant: "secondary", size: "md" },
})

/*
 * 图标按钮的尺寸单独一张表：正方形，比文字按钮多一档 inline。
 * inline（20px，图标 14px）只给嵌在内容里的图标操作：消息操作行、芯片与列表预览里的行内操作、正文行尾的展开键、
 * 小窗画面上的控制键这类不能占一整档控件高度的地方。外观 20px，点击区域由 hit-area 补到 24px，不占布局。
 * 工具栏、标题栏、表单里的图标按钮仍从 xs（24px）起，与同一行的文字按钮、输入框同档。
 */
const iconButtonVariants = cva([BASE, "pressable-icon"], {
  variants: {
    variant: VARIANT,
    size: {
      inline: "hit-area size-5 [&_svg]:size-3.5",
      xs: "size-control-xs [&_svg]:size-3.5",
      sm: "size-control-sm [&_svg]:size-4",
      md: "size-control-md [&_svg]:size-4",
      lg: "size-control-lg [&_svg]:size-[18px]",
      xl: "size-control-xl [&_svg]:size-5",
    },
  },
  defaultVariants: { variant: "ghost", size: "md" },
})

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

type SpinnerSize = "xs" | "sm" | "md"

interface ButtonBaseProps extends Omit<ButtonProps, "variant" | "size"> {
  spinner: SpinnerSize
}

/** Button 与 IconButton 共用的行为：loading 的拦截、保留宽度的内容层与延迟出现的 spinner、asChild。外观由调用方算好经 className 传入 */
const ButtonBase = forwardRef<HTMLButtonElement, ButtonBaseProps>(function ButtonBase(
  { className, loading, icon, asChild, spinner, children, onClick, type = "button", ...props },
  ref,
) {
  const showSpinner = usePendingIndicator(loading ?? false)
  const Comp = asChild ? Slot : "button"
  return (
    <Comp
      ref={ref}
      type={asChild ? undefined : type}
      aria-busy={loading || undefined}
      aria-disabled={loading || undefined}
      // loading 期间吞掉点击但保留焦点：disabled 会让焦点掉回 body，键盘用户就丢了位置
      onClick={loading ? (event) => event.preventDefault() : onClick}
      className={className}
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
            {showSpinner && <Spinner size={spinner} />}
          </span>
        </>
      )}
    </Comp>
  )
})

// 转圈比同档图标小 2px：14px 图标配 12px，16px 图标配 14px
const SPINNER_SIZE: Record<ButtonSize, SpinnerSize> = { xs: "xs", sm: "sm", md: "sm", lg: "md", xl: "md" }

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button({ className, variant, size, ...props }, ref) {
  return (
    <ButtonBase
      ref={ref}
      className={cn(buttonVariants({ variant, size }), className)}
      spinner={SPINNER_SIZE[size ?? "md"]}
      {...props}
    />
  )
})

/** 图标按钮的尺寸：比文字按钮多一档 inline（20px），只给嵌在内容里的图标操作 */
export type IconButtonSize = "inline" | ButtonSize

export interface IconButtonProps extends Omit<ButtonProps, "icon" | "children" | "asChild" | "size"> {
  /** 必填：作为 aria-label。纯图标按钮应另配 Tooltip 显示同一文字 */
  label: string
  icon: ReactNode
  /** 默认 md（32px）；inline 是 20px，只给嵌在内容里的图标操作 */
  size?: IconButtonSize
}

const ICON_SPINNER: Record<IconButtonSize, SpinnerSize> = { inline: "xs", ...SPINNER_SIZE }

/** 正圆图标按钮：按压缩放幅度比文字按钮大（--press-scale-icon），默认 ghost。 */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { label, icon, size, variant, className, ...props },
  ref,
) {
  return (
    <ButtonBase
      ref={ref}
      aria-label={label}
      className={cn(iconButtonVariants({ variant, size }), className)}
      spinner={ICON_SPINNER[size ?? "md"]}
      {...props}
    >
      {icon}
    </ButtonBase>
  )
})
