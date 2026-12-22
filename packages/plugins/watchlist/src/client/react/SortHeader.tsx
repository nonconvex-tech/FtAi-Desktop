import { cn } from "@ftai/plugin-sdk/app";
import { IconArrowDown, IconArrowUp } from "@tabler/icons-react";
import type { MouseEvent } from "react";
import {
  nextWatchlistSort,
  watchlistAriaSort,
  type RelatedSort,
  type WatchlistSortKey,
} from "../lib/watchlist-sort.ts";
import { useEnvironment, useMessages, useRuntimeSelector } from "./context.tsx";

/**
 * 表头里的排序按钮（受控）：只有当前排序列显示方向箭头。
 * 不拦 pointerdown，列头拖动换序仍由外层 th 接管。
 */
function SortButton({
  label,
  measureColumn,
  direction,
  onToggle,
}: {
  label: string;
  measureColumn?: string | undefined;
  direction: "desc" | "asc" | null;
  onToggle(): void;
}) {
  const { t } = useMessages();
  return (
    <button
      type="button"
      data-measure-column={measureColumn}
      className={cn(
        "focus-ring inline-flex max-w-full items-center gap-0.5 rounded-sm align-middle font-medium hover:text-foreground",
        direction && "text-foreground",
      )}
      aria-label={t("sort.toggle", { name: label })}
      onClick={onToggle}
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
 * 表头排序按钮：点击循环降序 → 升序 → 原顺序，读写运行时里的排序。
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
    { runtime } = useEnvironment();
  return (
    <SortButton
      label={label}
      measureColumn={measureColumn}
      direction={sort?.key === sortKey ? sort.direction : null}
      onToggle={() => (mini ? runtime.toggleMiniSort(sortKey) : runtime.toggleSort(sortKey))}
    />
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
 * 相关股票与成分股共用的表头，成分股额外支持按名称排序：点文字按钮或单元格空白处都切换排序。
 * 排序受控，状态由调用方保存（换标的时由调用方清空）。
 */
export function RelatedSortHeaderCells({
  sortableName,
  sort,
  onSort,
}: {
  sortableName: boolean;
  sort: RelatedSort | null;
  onSort(update: (value: RelatedSort | null) => RelatedSort | null): void;
}) {
  const { t } = useMessages();
  return (["name", "close", "change_rate"] as const).map((key) => {
    if (key === "name" && !sortableName)
      return <th key={key} scope="col" className="text-left text-muted-foreground">{t("columns.name")}</th>;
    const toggle = () => onSort((value) => nextWatchlistSort(value, key));
    return (
      <th
        key={key}
        scope="col"
        className={key === "name" ? "text-left" : "text-right"}
        aria-sort={watchlistAriaSort(sort, key)}
        onClick={sortCellClick(toggle)}
      >
        <SortButton
          label={t(key === "change_rate" ? "columns.change" : `columns.${key}`)}
          direction={sort?.key === key ? sort.direction : null}
          onToggle={toggle}
        />
      </th>
    );
  });
}
