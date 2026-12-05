import type { VariantProps } from "class-variance-authority"
import { cva } from "class-variance-authority"

export const buttonAppearance = cva(
  // macOS 风格：按钮统一胶囊形（icon 尺寸即为正圆），实底按钮带极轻投影；按压时轻微加深而非缩放
  "inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-full text-sm font-medium disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground shadow-xs hover:bg-primary/90 active:bg-primary/80",
        destructive:
          "bg-destructive-solid text-destructive-foreground shadow-xs hover:bg-destructive-solid-hover active:bg-destructive-solid-pressed",
        outline:
          "border border-input bg-background shadow-xs hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        secondary:
          "bg-secondary text-secondary-foreground shadow-xs hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        ghost: "hover:bg-accent hover:text-accent-foreground active:bg-accent/70",
        link: "text-link underline-offset-4 hover:underline",
      },
      size: {
        "default": "h-10 px-4 py-2",
        "sm": "h-9 px-3",
        "xs": "h-8 gap-1.5 px-3 text-xs [&_svg]:size-3.5",
        // 标题栏 28px 控制行内的文字按钮，与 icon-xs 同高
        "2xs": "h-7 gap-1.5 px-2.5 text-xs [&_svg]:size-3.5",
        // 带边框线的 28px 工具行内的文字按钮：24px 高，选中态胶囊与上下边框各留 2px，不贴线
        "3xs": "h-6 gap-1 px-2 text-xs [&_svg]:size-3.5",
        "lg": "h-11 px-8",
        "icon": "h-10 w-10",
        "icon-sm": "size-9",
        "icon-lg": "size-11",
        // 紧凑图标档：icon-xs 用于标题栏/工具条（28px），icon-2xs 用于密集列表行内（24px）
        "icon-xs": "size-7 [&_svg]:size-3.5",
        "icon-2xs": "size-6 [&_svg]:size-3.5",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
)

// 在纯样式上叠 ring 式聚焦环；Button 组件直接用 buttonAppearance，另加规范的 soft-ring。
export const buttonVariants = (props?: Parameters<typeof buttonAppearance>[0]) =>
  `${buttonAppearance(props)} focus-visible:outline-none focus-visible:ring-[3px] focus-visible:ring-ring/25`

export type ButtonVariants = VariantProps<typeof buttonAppearance>
