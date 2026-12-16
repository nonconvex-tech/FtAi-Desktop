import { useRef, useState } from "react";
import type { ColResizeHandleProps } from "@ftai/plugin-sdk/app";
import { Tooltip, TooltipContent, TooltipTrigger } from "./Tooltip";
import { cn } from "@/lib/utils";

export function ColResizeHandle({
  tooltip,
  highlight = true,
  disabled = false,
  edge = "left",
  className,
  onPointerDown,
  onPointerMove,
  onPointerUp,
  onPointerCancel,
  ...props
}: ColResizeHandleProps) {
  // 高亮由 CSS 的 hover 与 data-dragging 决定；拖动时指针可能已离开手柄，所以拖动态要单独记。
  const [dragging, setDragging] = useState(false);
  const pointer = useRef<number>();
  const handle = (
    <div
      {...props}
      role="separator"
      aria-orientation="vertical"
      aria-label={tooltip}
      aria-disabled={disabled || undefined}
      data-dragging={dragging || undefined}
      className={cn(
        "change-sidebar-resize-handle group absolute inset-y-0 z-30 flex w-2 touch-none items-center",
        edge === "right" ? "right-0 justify-end" : "left-0 justify-start",
        disabled ? "cursor-default" : "cursor-col-resize",
        className,
      )}
      onPointerDown={(event) => {
        if (disabled) return;
        if (event.button === 0) {
          pointer.current = event.pointerId;
          setDragging(true);
        }
        onPointerDown?.(event);
      }}
      onPointerMove={(event) => {
        if (!disabled || pointer.current === event.pointerId)
          onPointerMove?.(event);
      }}
      onPointerUp={(event) => {
        if (pointer.current !== event.pointerId) return;
        pointer.current = undefined;
        setDragging(false);
        onPointerUp?.(event);
      }}
      onPointerCancel={(event) => {
        if (pointer.current !== event.pointerId) return;
        pointer.current = undefined;
        setDragging(false);
        onPointerCancel?.(event);
      }}
      onLostPointerCapture={(event) => {
        if (pointer.current === event.pointerId) {
          pointer.current = undefined;
          setDragging(false);
          onPointerCancel?.(event);
        }
      }}
    >
      <div className="col-resize-track h-full w-px bg-border/70" />
      {highlight && !disabled && (
        <div
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-y-0 w-px bg-linear-to-b from-transparent via-foreground to-transparent opacity-0 transition-opacity duration-(--app-motion-duration) ease-(--app-motion-ease) group-hover:opacity-30 group-data-[dragging]:opacity-30",
            edge === "right" ? "right-0" : "left-0",
          )}
        />
      )}
    </div>
  );
  // 有提示文案就始终挂提示，禁用态悬停也能看到；disabled 切换不换元素树，悬停与拖拽状态不丢。
  return tooltip ? (
    <Tooltip>
      <TooltipTrigger asChild>{handle}</TooltipTrigger>
      <TooltipContent side={edge}>{tooltip}</TooltipContent>
    </Tooltip>
  ) : (
    handle
  );
}
