import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { Spinner } from "./Spinner";

/** 读取中：转圈加一行灰字。fill 撑满所在区域并居中；列表与菜单里不传，上下留白与 Placeholder 的 plain 相同。 */
export function LoadingRow({
  label,
  fill,
  className,
}: {
  label: ReactNode;
  fill?: boolean;
  className?: string;
}) {
  return (
    <div
      role="status"
      className={cn(
        "flex items-center justify-center gap-2 px-3 text-xs text-muted-foreground",
        fill ? "h-full min-h-0 flex-1" : "py-5",
        className,
      )}
    >
      <Spinner />
      {label}
    </div>
  );
}
