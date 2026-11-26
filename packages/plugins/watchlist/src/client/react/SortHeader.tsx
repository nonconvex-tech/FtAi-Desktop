import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import type { WatchlistSortKey } from "../lib/watchlist-sort.ts";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";
import { cn } from "./status.tsx";

/**
 * 表头里的排序按钮：点击循环降序 → 升序 → 原顺序，只有当前排序列显示方向箭头。
 * 不拦 pointerdown，列头拖动换序仍由外层 th 接管。
 * mini：读写小窗自己的排序，不动主窗口的。
 */
export function SortHeader({
  sortKey,
  label,
  measureColumn,
  mini = false,
}: {
  sortKey: WatchlistSortKey;
  label: string;
  measureColumn?: string;
  mini?: boolean;
}) {
  const sort = useRuntimeSelector((state) => (mini ? state.miniSort : state.sort)),
    { runtime } = useEnvironment(),
    { t } = useMessages();
  const direction = sort?.key === sortKey ? sort.direction : null;
  return (
    <button
      type="button"
      data-measure-column={measureColumn}
      className={cn(
        "soft-ring inline-flex max-w-full items-center gap-0.5 rounded-sm align-middle font-medium hover:text-foreground focus-visible:soft-ring-active",
        direction && "text-foreground",
      )}
      aria-label={t("sort.toggle", { name: label })}
      onClick={() => (mini ? runtime.toggleMiniSort(sortKey) : runtime.toggleSort(sortKey))}
    >
      <span className="min-w-0 truncate">{label}</span>
      {direction === "desc" && (
        <IconArrowDown className="size-3 shrink-0" aria-hidden="true" />
      )}
      {direction === "asc" && (
        <IconArrowUp className="size-3 shrink-0" aria-hidden="true" />
      )}
    </button>
  );
}
