import type { ReactNode } from "react";
import type { TablerIcon } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

/** 列表里一行字的空态与失败态，可带图标和一个操作；整页没有内容时用 EmptyState。 */
export function Placeholder({
  icon: Icon,
  tone = "muted",
  className,
  children,
}: {
  icon?: TablerIcon;
  tone?: "muted" | "destructive";
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex min-h-24 items-center justify-center gap-2 rounded-xl border border-dashed border-(--settings-card-border) p-4 text-xs",
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
        className,
      )}
    >
      {Icon && <Icon className="size-4 shrink-0" />}
      {children}
    </div>
  );
}
