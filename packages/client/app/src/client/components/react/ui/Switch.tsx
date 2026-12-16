import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@/lib/utils";
// 聚焦环用 focus-ring；不要再叠 outline-none，它排在后面会把聚焦环整个关掉。
// 两档尺寸：md 20×36 用于设置行，sm 16×28 用于菜单与工具条里的行内开关；不要用 scale 缩放。
const TRACK = { md: "h-5 w-9", sm: "h-4 w-7" } as const;
const THUMB = { md: "size-4", sm: "size-3" } as const;
const TRAVEL = { md: "translate-x-4", sm: "translate-x-3" } as const;
export const Switch = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<"button">, "onChange"> & {
    checked: boolean;
    onCheckedChange(value: boolean): void;
    size?: "md" | "sm";
  }
>(function Switch({ checked, onCheckedChange, size = "md", className, onClick, ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      // 先交给调用方的 onClick；它调用 preventDefault 时不切换
      onClick={(event) => {
        onClick?.(event);
        if (!event.defaultPrevented) onCheckedChange(!checked);
      }}
      className={cn(
        TRACK[size],
        "focus-ring inline-flex shrink-0 items-center rounded-full border-2 border-transparent transition-colors disabled:opacity-50",
        checked ? "bg-primary" : "bg-switch-track",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none block rounded-full bg-primary-foreground shadow-sm transition-transform",
          THUMB[size],
          checked ? TRAVEL[size] : "translate-x-0",
        )}
      />
    </button>
  );
});
