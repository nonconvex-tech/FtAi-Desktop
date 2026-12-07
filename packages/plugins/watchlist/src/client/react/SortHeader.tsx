import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import type { MouseEvent } from "react";
import {
  nextWatchlistSort,
  watchlistAriaSort,
  type RelatedSort,
  type WatchlistSortKey,
} from "../lib/watchlist-sort.ts";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";
import { cn } from "./status.tsx";

/**
 * 表头里的排序按钮：点击循环降序 → 升序 → 原顺序，只有当前排序列显示方向箭头。
 * 不拦 pointerdown，列头拖动换序仍由外层 th 接管。
 * mini：读写小窗自己的排序，不动主窗口的。
 * value 与 onToggle 同时传时改为受控：排序状态由调用方自己保存（如右栏成分股表），不读写运行时。
 */
export function SortHeader({
  sortKey,
  label,
  measureColumn,
  mini = false,
  value,
  onToggle,
}: {
  sortKey: WatchlistSortKey;
  label: string;
  measureColumn?: string;
  mini?: boolean;
  value?: { key: WatchlistSortKey; direction: "desc" | "asc" } | null;
  onToggle?(): void;
}) {
  const runtimeSort = useRuntimeSelector((state) => (mini ? state.miniSort : state.sort)),
    sort = onToggle ? value ?? null : runtimeSort,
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
      onClick={() =>
        onToggle ? onToggle() : mini ? runtime.toggleMiniSort(sortKey) : runtime.toggleSort(sortKey)
      }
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

/**
 * 表头单元格的点击：点在单元格空白处（文字按钮以外）也切换排序。
 * 只认单元格自身为目标：按钮自己会处理，列宽手柄等子元素的点击不算。
 * 拖动换序后浏览器把尾随的 click 派给捕获指针的 th；表格在捕获阶段对它 preventDefault，
 * 但 React 仍会把这次点击派到 th 的 onClick，所以这里看原生事件的 defaultPrevented 跳过它。
 */
export function sortCellClick(toggle: () => void) {
  return (event: MouseEvent<HTMLElement>) => {
    if (event.target === event.currentTarget && !event.nativeEvent.defaultPrevented) toggle();
  };
}

/**
 * 右栏相关股票与成分股两张表共用的现价、涨跌幅表头格：点文字按钮或单元格空白处都切换排序。
 * 排序受控，状态由调用方保存（换标的时由调用方清空）。
 */
export function RelatedSortHeaderCells({
  sort,
  onSort,
}: {
  sort: RelatedSort | null;
  onSort(update: (value: RelatedSort | null) => RelatedSort | null): void;
}) {
  const { t } = useMessages();
  return (["close", "change_rate"] as const).map((key) => {
    const toggle = () => onSort((value) => nextWatchlistSort(value, key));
    return (
      <th
        key={key}
        scope="col"
        className="cursor-pointer text-right"
        aria-sort={watchlistAriaSort(sort, key)}
        onClick={sortCellClick(toggle)}
      >
        <SortHeader
          sortKey={key}
          label={t(key === "close" ? "columns.close" : "columns.change")}
          value={sort}
          onToggle={toggle}
        />
      </th>
    );
  });
}
