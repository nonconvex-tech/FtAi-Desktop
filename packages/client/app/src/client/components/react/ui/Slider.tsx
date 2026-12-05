import { forwardRef, type ComponentPropsWithoutRef } from "react";
import * as Primitive from "@radix-ui/react-slider";
import { cn } from "@ftai/design-system";

/** 通用滑块原语（基于 Radix Slider），用于媒体播放进度与音量控制，遵循项目语义色与柔焦环规范。 */
export const Slider = forwardRef<
  HTMLSpanElement,
  ComponentPropsWithoutRef<typeof Primitive.Root>
>(function Slider({ className, ...props }, ref) {
  return (
    <Primitive.Root
      ref={ref}
      className={cn(
        "relative flex w-full touch-none select-none items-center py-1.5 data-[disabled]:pointer-events-none data-[disabled]:opacity-50",
        className,
      )}
      {...props}
    >
      <Primitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-muted">
        <Primitive.Range className="absolute h-full bg-foreground" />
      </Primitive.Track>
      <Primitive.Thumb className="soft-ring block size-3 rounded-full border border-border bg-background shadow-xs transition-transform hover:scale-110 focus-visible:soft-ring-active" />
    </Primitive.Root>
  );
});
