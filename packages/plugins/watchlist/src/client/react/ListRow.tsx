import { IconPin } from "@tabler/icons-react";
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react";
import { cn, Button, Skeleton, StockChart } from "@ftai/plugin-sdk/app";
import { IconRefresh } from "@tabler/icons-react";
import {
  findWatchlistItem,
  useEnvironment,
  useMessages,
  useRuntimeSelector,
} from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { SelectBox } from "./SelectBox.tsx";
import { isWatchlistPinned } from "../lib/watchlist-sort.ts";
import type { ListColumn } from "../lib/list-columns.ts";
import type { createWatchlistColumns } from "../lib/watchlist-columns.ts";
import type { RowVisibility } from "../lib/row-visibility.ts";
import {
  createWatchlistFormat,
  getChangeRateClass,
  getPriceClass,
  getDetailValueClass,
  getWatchlistHeatTier,
  parseWatchlistNumber,
  watchlistLotSize,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";

export type ListLayout = ReturnType<typeof createWatchlistColumns<ListColumn>>;

/** 列表这一刻的列几何：列序、每列的单元格样式与类名。由 View 按列布局版本与勾选列算一次，表头与各行共用。 */
export interface ListGeometry {
  ordinalLeft: number;
  columns: readonly ListColumn[];
  style: Readonly<Record<string, Record<string, string>>>;
  className: Readonly<Record<string, string>>;
  /** 拖动或拉宽列的手势进行中：期间不测列宽（坐标基准不能被测量改变）。 */
  gesture: boolean;
}

/** 量出单元格里文字的实际宽度，交给列布局按需加宽（只增不减，见 autoColumnWidth）。 */
export function measureCells(root: ParentNode, layout: ListLayout) {
  const range = document.createRange();
  for (const cell of root.querySelectorAll<HTMLElement>(
    "[data-measure-column]",
  )) {
    range.selectNodeContents(cell);
    layout.measure(
      cell.dataset.measureColumn!,
      Math.ceil(range.getBoundingClientRect().width) + 10,
    );
  }
}

// 单元格开了 tabular-nums，数字等宽：把数字都换成 0 后文字不变，渲染宽度就不会变，不必重新测量。
const widthShape = (text: string) => text.replace(/\d/g, "0");

interface ListRowProps {
  symbol: string;
  layout: ListLayout;
  geometry: ListGeometry;
  ordinal: number | undefined;
  selecting: boolean;
  checked: boolean;
  batchDeleting: boolean;
  visibility: RowVisibility;
  onToggleSelected(symbol: string): void;
  onFocusList(): void;
}

/**
 * 列表的一行。只订阅这一只的条目、小图、选中与删除中状态：一批报价只让换了报价的行重渲染，
 * 其余行与整张表、右侧详情都不动。父组件传入的回调与几何对象须保持引用稳定，memo 才有效。
 */
export const ListRow = memo(function ListRow({
  symbol,
  layout,
  geometry,
  ordinal,
  selecting,
  checked,
  batchDeleting,
  visibility,
  onToggleSelected,
  onFocusList,
}: ListRowProps) {
  const { runtime, ui } = useEnvironment(),
    messages = useMessages(),
    { t } = messages,
    { formatClose, formatChangeRate, formatWatchlistValue } =
      createWatchlistFormat(messages);
  const { item, charts, active, pending, pinned } = useRuntimeSelector(
    (state) => {
      const item = findWatchlistItem(state.items, symbol);
      return {
        item,
        charts: state.charts[symbol],
        active: state.activeSymbol === symbol,
        pending: state.pending.has(symbol),
        pinned: item && isWatchlistPinned(item, state.pins),
      };
    },
    shallowEqual,
  );
  const ref = useRef<HTMLTableRowElement | null>(null),
    unobserve = useRef<() => void>();
  const [near, setNear] = useState(!visibility.deferred);
  // 用回调 ref 跟着行元素登记与撤销：行元素换了（先渲染为空再出现）也跟得上，StrictMode 重放 effect 时不受影响。
  const rowRef = useCallback(
    (row: HTMLTableRowElement | null) => {
      ref.current = row;
      unobserve.current?.();
      unobserve.current = row ? visibility.observe(row, setNear) : undefined;
    },
    [visibility],
  );
  const details = geometry.columns.map((column) =>
    item && column.kind === "detail"
      ? formatWatchlistValue(
          item[column.detail.key],
          column.detail.format,
          false,
          watchlistPriceDigits(item.symbol, item.type),
          watchlistLotSize(item.symbol),
        )
      : "",
  );
  // 挂载时，以及详情列的文字宽度可能变了（位数、符号、单位变化，如 9.99 → 10.00；换语言）时才量这一行；
  // 列宽只增不减，量变了的那一行就够加宽，不在每批报价后整表重量。表头由 View 自己量。
  const shapeKey = details.map(widthShape).join("\u0000");
  useLayoutEffect(() => {
    if (ref.current && !geometry.gesture) measureCells(ref.current, layout);
  }, [shapeKey, geometry.gesture, layout]);
  if (!item) return null;
  const name = formatWatchlistName(item.name);
  return (
    <tr
      ref={rowRef}
      data-symbol={item.symbol}
      aria-selected={active}
      className={cn("border-b border-border/30 last:border-0", active && "is-active")}
      onDoubleClick={() => {
        if (!selecting) ui.open(item.symbol, item.name);
      }}
      onClick={() => {
        // 选择态下点行只切勾选，不切右侧详情；删除中的行与删除进行时不能改。
        if (!selecting) runtime.select(item.symbol);
        else if (!batchDeleting && !pending) onToggleSelected(item.symbol);
        onFocusList();
      }}
    >
      {selecting && (
        <td
          className="watchlist-column-cell is-fixed left-0 px-[5px] py-1"
        >
          <SelectBox
            checked={checked}
            disabled={batchDeleting || pending}
            label={t("deletion.batch.selectRow", { name })}
            onChange={() => onToggleSelected(item.symbol)}
          />
        </td>
      )}
      {ordinal !== undefined && <td className="watchlist-column-cell is-fixed px-1 tabular-nums text-muted-foreground" style={{ left: geometry.ordinalLeft }}>{ordinal}</td>}
      {geometry.columns.map((column, index) => {
        const value =
          column.kind === "detail"
            ? parseWatchlistNumber(item[column.detail.key])
            : item.change_rate;
        const heatTier =
          column.id === "change_rate" ||
          (column.kind === "detail" && column.detail.heat)
            ? getWatchlistHeatTier(value)
            : undefined;
        const cell =
          column.kind === "chart" ? charts?.[column.chart.key] : undefined;
        return (
          <td
            key={column.id}
            data-column-id={column.id}
            data-heat-tier={heatTier}
            style={geometry.style[column.id]}
            className={cn("watchlist-column-cell px-[5px] tabular-nums", column.kind === "chart" ? "py-px" : "py-1", geometry.className[column.id])}
          >
            {column.kind === "base" &&
            (column.key === "symbol" || column.key === "name") ? (
              <button
                type="button"
                className={cn("focus-ring block w-full min-w-0 truncate rounded-md text-left text-foreground", column.key === "name" && "font-medium")}
              >
                {column.key === "name" && pinned && <IconPin aria-label={t("rowActions.pin")} className="mr-0.5 inline size-3" />}
                {column.key === "symbol"
                  ? formatWatchlistSymbol(item.symbol)
                  : name}
              </button>
            ) : column.kind === "base" ? (
              <span
                className={cn(
                  "block max-w-full truncate",
                  column.key === "close" ? getPriceClass(item.close, item.change_rate) : getChangeRateClass(item.change_rate),
                )}
              >
                {column.key === "close"
                  ? formatClose(item.close, watchlistPriceDigits(item.symbol, item.type))
                  : formatChangeRate(item.change_rate)}
              </span>
            ) : column.kind === "detail" ? (
              <span
                data-measure-column={column.id}
                className={`block max-w-full truncate ${getDetailValueClass(column.detail.colorRule, value, parseWatchlistNumber(item.prev_close), item.change_rate)}`}
              >
                {details[index]}
              </span>
            ) : !cell || cell.status === "loading" ? (
              <Skeleton
                role="status"
                aria-label={t("chart.loading")}
                className="h-6 w-full"
              />
            ) : cell.status === "ready" ? (
              near ? (
                <StockChart
                  series={cell.series}
                  pricePrecision={watchlistPriceDigits(item?.symbol, item?.type)}
                  compact
                  twoDay={column.chart.key === "twoDay"}
                  description={t(column.chart.ariaKey, { name })}
                />
              ) : (
                // 离可视区远的行先不建图表实例，只占同样的高度；读屏仍能读到图表说明。
                <div
                  role="img"
                  aria-label={t(column.chart.ariaKey, { name })}
                  className="h-6 w-full"
                />
              )
            ) : cell.status === "empty" ? (
              <span
                className="block max-w-full truncate text-center text-muted-foreground"
                aria-label={t("chart.empty")}
              >
                {t("chart.empty")}
              </span>
            ) : (
              <div
                role="alert"
                className="flex min-w-0 max-w-full items-center justify-center gap-1 overflow-hidden text-xs text-destructive"
              >
                <span className="min-w-0 truncate">{t("chart.error")}</span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t("chart.retry")}
                  title={t("chart.retry")}
                  onClick={(event) => {
                    event.stopPropagation();
                    void runtime.retryChart(item.symbol, column.chart.key);
                  }}
                >
                  <IconRefresh className="size-3" />
                </Button>
              </div>
            )}
          </td>
        );
      })}
    </tr>
  );
});
