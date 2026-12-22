import type { ReactNode } from "react";
import type { TablerIcon } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

/**
 * 列表里一行字的空态与失败态，可带图标和一个操作；整页没有内容时用 EmptyState。
 * 默认带虚线框，用在页面上；plain 不带框，用在侧边树、菜单与浮层这类窄处。
 */
export function Placeholder({
  icon: Icon,
  tone = "muted",
  plain,
  className,
  children,
}: {
  icon?: TablerIcon;
  tone?: "muted" | "destructive";
  plain?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div
      className={cn(
        "flex items-center justify-center gap-2 text-xs",
        plain
          ? "px-3 py-5 text-center"
          : "min-h-24 rounded-xl border border-dashed border-(--settings-card-border) p-4",
        tone === "destructive" ? "text-destructive" : "text-muted-foreground",
        className,
      )}
    >
      {Icon && <Icon className="size-4 shrink-0" />}
      {children}
    </div>
  );
}
