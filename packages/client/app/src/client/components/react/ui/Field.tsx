import { useId, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 表单字段：标签 + 控件 + 说明。children 为函数时收到控件要用的 id，标签用 htmlFor 指向它；
 * 控件不止一个（地址、键值列表）或不是输入框（分段切换）时直接传节点，标签只作文字。
 * compact 用于展开区里的次级字段。
 */
export function Field({
  label,
  hint,
  aside,
  compact,
  className,
  children,
}: {
  label: string;
  hint?: string;
  /** 标签行右侧的附带操作（如去服务商那里创建 Key）。 */
  aside?: ReactNode;
  compact?: boolean;
  className?: string;
  children: ReactNode | ((id: string) => ReactNode);
}) {
  const id = useId();
  const labelClass = compact
    ? "text-xs font-medium text-muted-foreground"
    : "text-sm font-medium leading-none";
  return (
    <div className={cn("grid gap-1.5", className)}>
      <div className="flex items-center justify-between gap-3">
        {typeof children === "function" ? (
          <label htmlFor={id} className={labelClass}>
            {label}
          </label>
        ) : (
          <span className={labelClass}>{label}</span>
        )}
        {aside}
      </div>
      {typeof children === "function" ? children(id) : children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}
