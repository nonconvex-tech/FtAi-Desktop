import * as SliderPrimitive from "@radix-ui/react-slider"
import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from "react"
import { cn } from "../lib/cn"

/*
 * 滑块：连续取值，用于媒体播放进度与音量。
 * - 轨道 4px，已选部分用正文色；滑块 12px 白底描边，悬停放大到 110%（只有 transform 过渡）；
 * - 键盘方向键调整，聚焦时滑块显示统一焦点框；禁用 40% 不透明。
 */
export const Slider = forwardRef<ComponentRef<typeof SliderPrimitive.Root>, ComponentPropsWithoutRef<typeof SliderPrimitive.Root>>(
  function Slider({ className, ...props }, ref) {
    return (
      <SliderPrimitive.Root
        ref={ref}
        className={cn(
          "relative flex w-full touch-none select-none items-center py-1.5 data-[disabled]:pointer-events-none data-[disabled]:opacity-40",
          className,
        )}
        {...props}
      >
        <SliderPrimitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-muted">
          <SliderPrimitive.Range className="absolute h-full bg-foreground" />
        </SliderPrimitive.Track>
        <SliderPrimitive.Thumb className="focus-ring block size-3 rounded-full border border-border bg-background shadow-raised transition-transform duration-(--duration-fast) hover:scale-110" />
      </SliderPrimitive.Root>
    )
  },
)
