import { forwardRef, type ComponentPropsWithoutRef } from "react";
import { cn } from "@ftai/design-system";
// 聚焦环按规范用 soft-ring（outline 已为透明，不再叠 outline-none）。
export const Switch = forwardRef<
  HTMLButtonElement,
  Omit<ComponentPropsWithoutRef<"button">, "onChange"> & {
    checked: boolean;
    onCheckedChange(value: boolean): void;
  }
>(function Switch({ checked, onCheckedChange, className, ...props }, ref) {
  return (
    <button
      {...props}
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onCheckedChange(!checked)}
      className={cn(
        "soft-ring inline-flex h-6 w-11 shrink-0 cursor-pointer items-center rounded-full border-2 border-transparent transition-colors focus-visible:soft-ring-active disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-primary" : "bg-switch-track",
        className,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "pointer-events-none block size-5 rounded-full bg-primary-foreground shadow-lg transition-transform",
          checked ? "translate-x-5" : "translate-x-0",
        )}
      />
    </button>
  );
});
