import { Slot } from "@radix-ui/react-slot"
import { cva, type VariantProps } from "class-variance-authority"
import { forwardRef, type ElementType, type HTMLAttributes } from "react"
import { cn } from "../lib/cn"

/*
 * 卡片三种：
 * - plain：内容区默认，靠描边划界，没有阴影；
 * - raised：真正浮起的面（输入框外壳、悬浮工具条），阴影自带 0.5px 外圈，不再叠描边；
 * - interactive：整卡可点。hover 描边加深到 border-strong，按下叠一层 pressed 状态色，键盘聚焦显示外框。
 *   不做按压缩放：卡片面积大、里面是成段文字，缩放会让整块内容和相邻卡片的边缘一起晃，
 *   与列表行同一条规则——大面积可点区域按下只换底色。
 * 颜色变化全部瞬时，卡片自身没有任何过渡。
 */
export const cardVariants = cva("flex flex-col gap-3 rounded-lg bg-card p-4 text-card-foreground", {
  variants: {
    variant: {
      plain: "border border-border",
      raised: "shadow-raised",
      interactive: [
        "select-none border border-border text-left focus-ring",
        "hover:border-border-strong",
        // 按下的状态色叠在卡片底色之上（background-image 盖在 background-color 上），
        // 直接换 bg-pressed 会把卡片底换成半透明，透出下面的面
        "active:[background-image:linear-gradient(var(--state-pressed),var(--state-pressed))]",
      ],
    },
  },
  defaultVariants: { variant: "plain" },
})

export type CardVariant = NonNullable<VariantProps<typeof cardVariants>["variant"]>

export interface CardProps extends HTMLAttributes<HTMLElement> {
  /** plain（默认）、raised、interactive */
  variant?: CardVariant
  /** 把卡片样式交给唯一的子元素，用于整卡是链接的情况：<Card variant="interactive" asChild><a href…/></Card> */
  asChild?: boolean
}

/**
 * interactive 默认渲染 <button type="button">，其余渲染 <div>。
 * 按钮里只能放短语内容，可点卡片的内容用 span 与图标拼；下面的子部件是 div，给 plain 与 raised 用。
 */
export const Card = forwardRef<HTMLElement, CardProps>(function Card({ variant, asChild, className, ...props }, ref) {
  const interactive = variant === "interactive"
  const Comp: ElementType = asChild ? Slot : interactive ? "button" : "div"
  return (
    <Comp
      ref={ref}
      type={interactive && !asChild ? "button" : undefined}
      className={cn(cardVariants({ variant }), className)}
      {...props}
    />
  )
})

export function CardHeader({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex flex-col gap-0.5", className)} {...props} />
}

export function CardTitle({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("text-body font-medium text-foreground", className)} {...props} />
}

export function CardDescription({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("text-small text-muted-foreground", className)} {...props} />
}

export function CardContent({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("text-control text-foreground", className)} {...props} />
}

export function CardFooter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <div className={cn("flex items-center gap-2", className)} {...props} />
}
