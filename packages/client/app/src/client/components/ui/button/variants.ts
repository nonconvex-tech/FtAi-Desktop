import type { VariantProps } from "class-variance-authority"
import { cva } from "class-variance-authority"

export const buttonAppearance = cva(
  // macOS 风格：按钮统一胶囊形（icon 尺寸即为正圆），实底按钮带极轻投影；按压时轻微加深而非缩放
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 active:bg-primary/80",
        destructive:
          "bg-destructive text-destructive-foreground shadow-xs hover:bg-destructive/90 active:bg-destructive/80",
        outline:
          "border border-input bg-background shadow-xs hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        secondary:
          "bg-secondary text-secondary-foreground shadow-xs hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        ghost: "hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        link: "text-primary underline-offset-4 hover:underline",
      },
      // 四档高度 24/28/32/36，默认 32。图标尺寸由档位决定，调用处不再给按钮里的图标写 size-*。
      // xl（44）只给整窗引导、登录、授权页上的全宽主操作，其他场景不用。
      size: {
        "xs": "h-6 gap-1 px-2 text-xs [&_svg]:size-3.5",
        "sm": "h-7 gap-1.5 px-2.5 [&_svg]:size-4",
        "md": "h-8 gap-1.5 px-3 [&_svg]:size-4",
        "lg": "h-9 gap-2 px-4 [&_svg]:size-4",
        "xl": "h-11 gap-2 px-6 text-base [&_svg]:size-4",
        "icon-xs": "size-6 [&_svg]:size-3.5",
        "icon-sm": "size-7 [&_svg]:size-4",
        "icon": "size-8 [&_svg]:size-4",
        "icon-lg": "size-9 [&_svg]:size-4",
      },
    },
    // 只有图标的 ghost 按钮（工具条、侧栏、关闭钮等）默认用次级色，悬停、展开、按下时回到正文色。
    // 调用处不要再写 text-muted-foreground / hover:text-foreground。
    compoundVariants: [
      {
        variant: "ghost",
        size: ["icon-xs", "icon-sm", "icon", "icon-lg"],
        class: "text-muted-foreground data-[state=open]:text-accent-foreground aria-pressed:text-accent-foreground",
      },
    ],
    defaultVariants: {
      variant: "default",
      size: "md",
    },
  },
)

export type ButtonVariants = VariantProps<typeof buttonAppearance>
