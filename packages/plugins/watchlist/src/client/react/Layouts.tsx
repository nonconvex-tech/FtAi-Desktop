import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { type StockChartCandleRange, Button, cn, ScrollArea, Tooltip, TooltipTrigger, TooltipContent } from '@ftai/plugin-sdk/app'
import { resolveInterval, supportsInterval, type SecurityInfo, type StockInterval } from "@ftai/market-data";
import { IconAlertCircle, IconChevronDown, IconChevronLeft, IconChevronRight, IconChevronUp } from "@tabler/icons-react";
import type { WatchlistItem } from "../services/watchlist-api.ts";
import {
  accumulateWheel,
  clampGridIndex,
  gridPageBounds,
  gridPageCount,
  gridPageOf,
  moveGridFocus,
  WATCHLIST_GRID_COLS,
  WATCHLIST_GRID_ROWS,
  type WatchlistGridDirection,
  type WatchlistGridItem,
} from "../components/watchlist-grid.ts";
import {
  resolveWatchlistMultiColumnLayout,
  resolveWatchlistMultiColumnWidths,
  WATCHLIST_MULTI_COLUMN_WIDTHS,
} from "../components/watchlist-layout.ts";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";
import {
  createWatchlistFormat,
  getChangeRateClass,
  getPriceClass,
  getWatchlistHeatTier,
  parseWatchlistNumber,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import {
  watchlistAriaSort,
  type WatchlistSortKey,
} from "../lib/watchlist-sort.ts";
import type {
  WatchlistChartSelection,
  WatchlistChartSelectionGroup,
} from "../lib/chart-selection.ts";
import {
  useEnvironment,
  useMessages,
  findWatchlistItem,
  useRuntimeSelector,
  useSecurity,
  useUI,
} from "./context.tsx";
import type { BottomPanelKey } from "../lib/panel-sizes.ts";
import { usePanelSize } from "./use-panel-size.ts";
import { shallowEqual } from "./store-selector.ts";
import { DeleteMenu } from "./DeleteMenu.tsx";
import { ChartOverlayMenu } from "./Overlays.tsx";
import { SortHeader, sortCellClick } from "./SortHeader.tsx";
import { Chart } from "./Charts.tsx";
import { QuoteHeader, QuotePanel, presetQuoteLayout } from "./Quote.tsx";
import { Spinner } from "./status.tsx";
import {
  CandleAdjustMenu,
  ChartEngineMenu,
  IndicatorPanel,
} from "./Controls.tsx";
import { INTERVALS } from "./Detail.tsx";

/** 多栏表头：收盘价、涨跌额与涨跌幅可点表头排序；序号、代码与名称不排序。heat 标记涨跌幅热力列。 */
const MULTI_COLUMNS: readonly { key: string; sortKey?: WatchlistSortKey; heat?: true }[] = [
  { key: "index" },
  { key: "symbol" },
  { key: "name" },
  { key: "close", sortKey: "close" },
  { key: "changeAmount", sortKey: "change" },
  { key: "change", sortKey: "change_rate", heat: true },
];
export interface LayoutCharts {
  selection: WatchlistChartSelection;
  ranges: Partial<Record<StockInterval, StockChartCandleRange>>;
  onRange(interval: StockInterval, range: StockChartCandleRange): void;
  onSelect(group: WatchlistChartSelectionGroup, value: string): void;
}
/** 加载态留在预设组件内部，刷新不重置六宫格焦点及布局测量状态。 */
function ListStatus() {
  const state = useRuntimeSelector(
      (value) => ({
        loading: value.loading,
        error: value.error,
        activeGroup: value.activeGroup,
      }),
      shallowEqual,
    ),
    { runtime } = useEnvironment(),
    { t } = useMessages();
  if (state.loading)
    return (
      <Spinner
        label={t("loading")}
        className="min-h-0 flex-1 justify-center text-sm"
      />
    );
  if (state.error)
    return (
      <div
        role="alert"
        className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-center"
      >
        <IconAlertCircle className="size-5 text-destructive" />
        <div>
          <p className="text-sm font-medium text-foreground">
            {t("errorTitle")}
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            {t("errorMessage")}
          </p>
        </div>
        <Button variant="outline" size="md" onClick={() => void runtime.load()}>
          {t("retry")}
        </Button>
      </div>
    );
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
      {state.activeGroup ? t("groups.empty") : t("empty")}
    </div>
  );
}
export function Grid({
  selection,
  ranges,
  onRange,
  items: externalItems,
  interval: externalInterval,
}: Pick<LayoutCharts, "selection" | "ranges"> & {
  onRange?: LayoutCharts["onRange"];
  /** 指定标的与周期（市场页的多图）；不传时显示自选列表、周期跟随工具行。 */
  items?: readonly WatchlistGridItem[];
  interval?: StockInterval;
}) {
  // 六宫格各格显示价格，条目变了要跟着画；只取这几项，其余字段（报价表、小图等）变化不重渲染。
  const state = useRuntimeSelector(
      (value) => ({
        visibleItems: value.sortedItems,
        loading: value.loading,
        error: value.error,
      }),
      shallowEqual,
    ),
    view = useUI(),
    { t, n } = useMessages(),
    { ui } = useEnvironment(),
    root = useRef<HTMLDivElement>(null),
    [index, setIndex] = useState(0),
    [focused, setFocused] = useState(false),
    wheel = useRef(0);
  // 自选六宫格跟随当前分组和列表排序。行情刷新重排时焦点保留在原位置，Enter 打开该格当前标的。
  const visible: readonly WatchlistGridItem[] =
    externalItems ?? state.visibleItems;
  const interval = externalInterval ?? view.gridInterval;
  // 外部传入标的时没有列表的加载、出错与分组空态。
  const ownList = externalItems === undefined;
  const unavailable =
    (ownList && (state.loading || !!state.error)) || !visible.length;
  const safe = clampGridIndex(index, visible.length),
    page = gridPageOf(safe),
    totalPages = gridPageCount(visible.length),
    bounds = gridPageBounds(visible.length, page),
    items = visible.slice(bounds.start, bounds.end);
  const pageNumbers = { current: n(page + 1), total: n(totalPages) };
  useEffect(() => {
    setIndex((value) => clampGridIndex(value, visible.length));
  }, [visible.length]);
  const move = (direction: WatchlistGridDirection) =>
    setIndex((value) => moveGridFocus(value, visible.length, direction));
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const handle = (event: WheelEvent) => {
      // 阻止默认滚动与整页缩放；Ctrl+滚轮留给图内缩放，不翻页。
      event.preventDefault();
      if (event.ctrlKey) return;
      const next = accumulateWheel(
        wheel.current,
        event.deltaY,
        event.deltaMode,
      );
      wheel.current = next.acc;
      if (next.step) {
        setFocused(true);
        el.focus({ preventScroll: true });
        move(next.step > 0 ? "down" : "up");
      }
    };
    el.addEventListener("wheel", handle, { passive: false });
    return () => el.removeEventListener("wheel", handle);
  }, [visible.length, unavailable]);
  return (
    <>
      {unavailable ? (
        ownList ? (
          <ListStatus />
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center text-sm text-muted-foreground">
            {t("empty")}
          </div>
        )
      ) : (
        <>
          <div
            ref={root}
            tabIndex={0}
            role="region"
            aria-label={t("grid.label")}
            className="watchlist-grid grid min-h-0 min-w-0 flex-1 focus-ring"
            // 行列数与分页同源，取自 WATCHLIST_GRID_COLS/ROWS。
            style={{
              gridTemplateColumns: `repeat(${WATCHLIST_GRID_COLS}, minmax(0, 1fr))`,
              gridTemplateRows: `repeat(${WATCHLIST_GRID_ROWS}, minmax(0, 1fr))`,
            }}
            onFocus={() => setFocused(true)}
            onBlur={(event) => {
              if (
                !(event.relatedTarget instanceof Node) ||
                !event.currentTarget.contains(event.relatedTarget)
              )
                setFocused(false);
            }}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              // 只处理容器本身的 Enter，格内重试/菜单按钮保持自己的键盘行为。
              if (event.key === "Enter" && event.target === event.currentTarget) {
                const item = visible[safe];
                if (item) ui.open(item.symbol, item.name);
                return;
              }
              const direction = (
                {
                  ArrowLeft: "left",
                  ArrowRight: "right",
                  ArrowUp: "up",
                  ArrowDown: "down",
                } as const
              )[event.key as "ArrowLeft"];
              if (!direction || event.nativeEvent.isComposing) return;
              event.preventDefault();
              move(direction);
            }}
          >
            {items.map((item, offset) => (
              <section
                key={item.symbol}
                className={cn(
                  "watchlist-grid-cell flex min-h-0 min-w-0 flex-col gap-1 p-1",
                  focused && safe === bounds.start + offset && "is-focused",
                )}
                aria-current={
                  focused && safe === bounds.start + offset ? "true" : undefined
                }
                aria-label={t("grid.chartAria", {
                  name: formatWatchlistName(item.name),
                  symbol: formatWatchlistSymbol(item.symbol),
                  interval: t(`grid.intervals.${interval}`),
                })}
                onDoubleClick={() => ui.open(item.symbol, item.name)}
                onClick={() => {
                  setIndex(bounds.start + offset);
                  setFocused(true);
                  root.current?.focus({ preventScroll: true });
                }}
              >
                <Chart
                  grid
                  interactive={focused && safe === bounds.start + offset}
                  symbol={item.symbol}
                  name={formatWatchlistName(item.name)}
                  interval={interval}
                  selection={selection}
                  quote={item}
                  capabilities={item.capabilities}
                  range={ranges[interval]}
                  onRange={(value) => onRange?.(interval, value)}
                />
              </section>
            ))}
          </div>
          {/* 翻页除了滚轮与方向键，页码两侧再给上一页、下一页按钮；翻页后焦点停在新页第一格。 */}
          <div className="flex shrink-0 items-center justify-center gap-1 py-1">
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("grid.previousPage")}
              disabled={page === 0}
              onClick={() => setIndex(gridPageBounds(visible.length, page - 1).start)}
            >
              <IconChevronLeft aria-hidden="true" />
            </Button>
            <p
              className="text-center text-xs text-muted-foreground tabular-nums"
              role="status"
              aria-live="polite"
            >
              <span aria-hidden="true">{pageNumbers.current} / {pageNumbers.total}</span>
              <span className="sr-only">{t("grid.page", pageNumbers)}</span>
            </p>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={t("grid.nextPage")}
              disabled={page >= totalPages - 1}
              onClick={() => setIndex(gridPageBounds(visible.length, page + 1).start)}
            >
              <IconChevronRight aria-hidden="true" />
            </Button>
          </div>
        </>
      )}
    </>
  );
}
export function MultiColumn({
  onDelete,
  onMenuCloseAutoFocus,
}: {
  onDelete(item: WatchlistItem, focus: HTMLElement | null): void;
  onMenuCloseAutoFocus(event: Event): void;
}) {
  // 多栏把全部条目铺开显示价格，条目变了整块重画（测量保持原样）；只取用到的几项。
  const state = useRuntimeSelector(
      (value) => ({
        visibleItems: value.visibleItems,
        sortedItems: value.sortedItems,
        loading: value.loading,
        error: value.error,
        sort: value.sort,
        activeSymbol: value.activeSymbol,
      }),
      shallowEqual,
    ),
    { runtime, ui } = useEnvironment(),
    messages = useMessages(),
    { t } = messages,
    { formatChangeRate, formatClose, formatWatchlistValue } =
      createWatchlistFormat(messages),
    ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0, headerHeight: 25, rowHeight: 29 });
  const measuredSize = useRef(size);
  const previousColumns = useRef<number>();
  const layout = resolveWatchlistMultiColumnLayout({ ...size, itemCount: state.visibleItems.length, previousColumns: previousColumns.current }),
    // 排序后的顺序照样逐栏填满；序号按显示位置编号。
    columns = Array.from({ length: layout.columns }, (_, i) => ({
      start: i * layout.rowsPerColumn,
      items: state.sortedItems.slice(
        i * layout.rowsPerColumn,
        (i + 1) * layout.rowsPerColumn,
      ),
    }));
  const widths = resolveWatchlistMultiColumnWidths(size.width, layout.columns);
  const hasRows = !state.loading && !state.error && state.visibleItems.length > 0;
  const locale = messages.locale();
  function measure() {
    const el = ref.current;
    if (!el) return;
    const { width, height } = el.getBoundingClientRect();
    // 隐藏/卸载时保留最后布局，避免所有条目短暂塞回第一栏。
    if (width <= 0 || height <= 0) return;
    const headerHeight = el.querySelector("thead")?.getBoundingClientRect().height;
    const rowHeight = el.querySelector("tbody tr")?.getBoundingClientRect().height;
    const old = measuredSize.current;
    const next = { width, height, headerHeight: headerHeight || old.headerHeight, rowHeight: rowHeight || old.rowHeight };
    // 在派发前比较；layout effect 内反复派发“返回旧值”的更新仍可能在真实开发树里形成同步更新链。
    if (Object.entries(next).every(([key, value]) => old[key as keyof typeof old] === value)) return;
    measuredSize.current = next;
    setSize(next);
  }
  // 行加载、语言和栏数改变后复量；容器尺寸变化交由 ResizeObserver，避免报价或选中切换触发无谓同步布局读。
  useLayoutEffect(() => {
    previousColumns.current = layout.columns;
    measure();
  }, [hasRows, layout.columns, locale]);
  useLayoutEffect(() => {
    const observer = new ResizeObserver(measure);
    if (ref.current) observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  return (
    <div
      ref={ref}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      {state.loading || state.error || !state.visibleItems.length ? (
        <ListStatus />
      ) : (
        // 覆盖式滚动条；视口自带 tabIndex=0，删除后交还焦点时取到的 [tabindex] 就是它。
        <ScrollArea
          className="h-full min-h-0"
          viewportClassName="focus-ring"
          onKeyDown={(event) => {
            if (
              (event.key === "ArrowDown" || event.key === "ArrowUp") &&
              !event.ctrlKey &&
              !event.metaKey &&
              !event.altKey &&
              !event.shiftKey
            ) {
              event.preventDefault();
              runtime.selectAdjacent(event.key === "ArrowDown" ? 1 : -1);
              requestAnimationFrame(() =>
                ref.current
                  ?.querySelector("tr.is-active")
                  ?.scrollIntoView({ block: "nearest" }),
              );
            }
          }}
        >
          <DeleteMenu onCloseAutoFocus={onMenuCloseAutoFocus}
            onDelete={item => onDelete(item, ref.current?.querySelector<HTMLElement>("[tabindex]") ?? null)}>
          <div
            className={cn("flex min-h-full items-start", layout.overflow && "pb-4", !size.width && "invisible")}
            onPointerOver={(event) => {
              // 涨跌幅列悬停时铺热力底色，与主分栏列表一致；各栏共用外层 dataset 属性，跨列移动零重渲染。
              if ((event.target as Element).closest("[data-heat-column]") !== null) {
                event.currentTarget.dataset.heatActive = "true";
              } else {
                delete event.currentTarget.dataset.heatActive;
              }
            }}
            onPointerLeave={(event) => {
              delete event.currentTarget.dataset.heatActive;
            }}
          >
            {columns.map((column, i) => (
              <table
                key={i}
                className={cn(
                  "w-full min-w-0 flex-1 table-fixed border-collapse text-sm",
                  i > 0 && "border-l border-[var(--watchlist-column-divider)]",
                )}
                aria-label={t("multiColumn.column", { index: i + 1 })}
              >
                <colgroup>
                  {[WATCHLIST_MULTI_COLUMN_WIDTHS.index + widths.extra,
                    WATCHLIST_MULTI_COLUMN_WIDTHS.symbol + widths.extra, widths.name,
                    WATCHLIST_MULTI_COLUMN_WIDTHS.close + widths.extra,
                    WATCHLIST_MULTI_COLUMN_WIDTHS.change + widths.extra, undefined].map((width, j) => (
                    <col key={j} style={{ width }} />
                  ))}
                </colgroup>
                <thead className="watchlist-sticky-head whitespace-nowrap text-xs text-muted-foreground">
                  <tr>
                    {MULTI_COLUMNS.map(({ key, sortKey, heat }, j) => (
                      <th
                        key={key}
                        scope="col"
                        className={cn("px-2.5 py-1 font-medium", j < 3 ? "text-left" : "text-right")}
                        {...(heat ? { "data-heat-column": "" } : {})}
                        aria-sort={watchlistAriaSort(state.sort, sortKey ?? null)}
                        onClick={sortKey ? sortCellClick(() => runtime.toggleSort(sortKey)) : undefined}
                      >
                        {sortKey ? (
                          <SortHeader sortKey={sortKey} label={t("columns." + key)} />
                        ) : (
                          t("columns." + key)
                        )}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {column.items.map((item, j) => (
                    <tr
                      key={item.symbol}
                      data-symbol={item.symbol}
                      className={cn("border-b border-border/30 last:border-0", item.symbol === state.activeSymbol && "is-active")}
                      onClick={(event) => {
                        runtime.select(item.symbol);
                        (
                          event.currentTarget.closest(
                            "[tabindex]",
                          ) as HTMLElement
                        )?.focus({ preventScroll: true });
                      }}
                      onDoubleClick={() => ui.open(item.symbol, item.name)}
                    >
                      <td className="watchlist-column-cell px-2.5 py-1 tabular-nums text-muted-foreground">
                        {column.start + j + 1}
                      </td>
                      <td className="watchlist-column-cell px-2.5 py-1 tabular-nums">
                        <button type="button"
                          className="focus-ring block w-full truncate rounded-md text-left font-mono text-muted-foreground"
                          aria-label={t("detail.open", { name: formatWatchlistName(item.name), symbol: formatWatchlistSymbol(item.symbol) })}>
                          {formatWatchlistSymbol(item.symbol)}
                        </button>
                      </td>
                      <td className="watchlist-column-cell px-2.5 py-1">
                        <span className="block truncate font-medium">
                          {formatWatchlistName(item.name)}
                        </span>
                      </td>
                      <td
                        className={cn("watchlist-column-cell px-2.5 py-1 text-right tabular-nums", getPriceClass(item.close, item.change_rate))}
                      >
                        {formatClose(item.close, watchlistPriceDigits(item.symbol, item.type))}
                      </td>
                      <td
                        className={cn("watchlist-column-cell px-2.5 py-1 text-right tabular-nums", getChangeRateClass(parseWatchlistNumber(item.change)))}
                      >
                        {formatWatchlistValue(item.change, "price", false, watchlistPriceDigits(item.symbol, item.type))}
                      </td>
                      <td
                        data-heat-column=""
                        data-heat-tier={getWatchlistHeatTier(item.change_rate)}
                        className={
                          "watchlist-column-cell is-heat-column px-2.5 py-1 text-right tabular-nums " +
                          getChangeRateClass(item.change_rate)
                        }
                      >
                        {formatChangeRate(item.change_rate)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ))}
          </div>
          </DeleteMenu>
        </ScrollArea>
      )}
    </div>
  );
}
export function BottomPanel({
  selection,
  ranges,
  onRange,
  onSelect,
  open,
  setOpen,
  sizeKey,
}: LayoutCharts & {
  open: boolean;
  setOpen(value: boolean): void;
  sizeKey: BottomPanelKey;
}) {
  const { t } = useMessages(),
    panel = usePanelSize(sizeKey),
    root = useRef<HTMLElement>(null),
    drag = useRef<{
      id: number;
      y: number;
      height: number;
      el: HTMLElement;
    } | null>(null),
    [chosenInterval, setInterval] = useState<(typeof INTERVALS)[number]>("intraday"),
    // 只跟当前选中的那一行：别的行换报价不重渲染底栏。
    item = useRuntimeSelector((value) =>
      findWatchlistItem(value.items, value.activeSymbol),
    );
  // 左图与盘口共享同一份基础/补充行情，换手率等头部字段使用相同股本，不额外请求。
  const security = useSecurity(item?.symbol ?? "");
  // 选过的周期这一行没有时换成有的，换到别的行仍用选过的；一种图都没有时不给工具条，图表区显示「暂无数据」。
  const capabilities = security.info.data?.capabilities,
    resolvedInterval = resolveInterval(capabilities, chosenInterval, INTERVALS),
    interval: StockInterval = resolvedInterval ?? chosenInterval;
  // 父容器只包含表格与底栏，和 CSS 百分比高度共用同一个基准。
  function resize(height: number, save: (ratio: number) => void) {
    const available = root.current?.parentElement?.clientHeight;
    if (!root.current || !available) return;
    const style = getComputedStyle(root.current);
    // 百分比上限的计算样式仍可能是 "75%"，先换成像素再限制拖动和键盘步进。
    const maximum = style.maxHeight.endsWith("%")
      ? available * (parseFloat(style.maxHeight) / 100)
      : parseFloat(style.maxHeight);
    const visible = Math.max(parseFloat(style.minHeight), Math.min(maximum, height));
    if (visible < available) save(visible / available);
  }
  function stop() {
    const own = drag.current;
    if (own?.el.hasPointerCapture(own.id)) own.el.releasePointerCapture(own.id);
    drag.current = null;
    panel.finish();
    document.body.classList.remove("watchlist-list-panel-resizing");
  }
  useEffect(() => () => stop(), []);
  const action = t(open ? "bottomPanel.close" : "bottomPanel.open");
  return (
    <section
      ref={root}
      role="region"
      aria-label={t("bottomPanel.label")}
      className={"watchlist-list-bottom-panel " + (!open ? "is-collapsed" : "")}
      style={
        panel.size === undefined
          ? undefined
          : ({
              "--watchlist-list-panel-height":
                panel.size < 1 ? panel.size * 100 + "%" : panel.size + "px",
            } as CSSProperties)
      }
    >
      <div className="watchlist-list-bottom-gutter">
        {open && (
          <div
            className="watchlist-list-bottom-resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="horizontal"
            aria-valuenow={
              panel.size !== undefined && panel.size < 1 ? Math.round(panel.size * 100) : undefined
            }
            aria-label={t("bottomPanel.resize")}
            onPointerDown={(event) => {
              if (event.button || !root.current) return;
              event.preventDefault();
              drag.current = {
                id: event.pointerId,
                y: event.clientY,
                height: root.current.getBoundingClientRect().height,
                el: event.currentTarget,
              };
              event.currentTarget.setPointerCapture(event.pointerId);
              document.body.classList.add("watchlist-list-panel-resizing");
            }}
            onPointerMove={(event) => {
              const own = drag.current;
              if (own && own.id === event.pointerId)
                resize(own.height - (event.clientY - own.y), panel.resize);
            }}
            onPointerUp={stop}
            onPointerCancel={stop}
            onLostPointerCapture={stop}
            onKeyDown={(event) => {
              if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
              event.preventDefault();
              // 小窗口可能已把上次保存的高度压低，按键从当前可见高度起算。
              const current = root.current!.getBoundingClientRect().height;
              resize(current + (event.key === "ArrowUp" ? 16 : -16), panel.commit);
            }}
          />
        )}
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon-xs"
              className="watchlist-list-bottom-toggle"
              aria-label={action}
              onClick={() => {
                stop();
                setOpen(!open);
              }}
            >
              {open ? <IconChevronDown /> : <IconChevronUp />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="top">{action}</TooltipContent>
        </Tooltip>
      </div>
      {open && (
        <div className="watchlist-list-bottom-content">
          <section className="watchlist-list-bottom-chart">
            {resolvedInterval !== null && <div className="watchlist-list-bottom-chart-toolbar">
              <div
                className="flex min-w-0 items-center gap-1"
                role="group"
                aria-label={t("grid.intervalLabel")}
              >
                {INTERVALS.filter((value) => supportsInterval(capabilities, value)).map((value) => (
                  <Button
                    key={value}
                    size="sm"
                    variant={interval === value ? "secondary" : "ghost"}
                    aria-pressed={interval === value}
                    onClick={() => setInterval(value)}
                  >
                    {t("grid.intervals." + value)}
                  </Button>
                ))}
                {/* 排在周期之后：窄宽度下先被截掉的是它们，不是周期按钮。顺序同详情：叠加 → 复权 → 底座；分时不复权、只用 ECharts，后两个不显示。 */}
                {item && <ChartOverlayMenu symbol={item.symbol} interval={interval} />}
                {interval !== "intraday" && <CandleAdjustMenu />}
                {interval !== "intraday" && <ChartEngineMenu />}
              </div>
              <IndicatorPanel
                selection={selection}
                scope={interval === "intraday" ? "intraday" : "kline"}
                onSelect={onSelect}
              />
            </div>}
            <div className="flex min-h-0 flex-1 p-1">
              {item ? (
                <BottomChart
                  key={item.symbol}
                  item={item}
                  security={security.info.data}
                  interval={interval}
                  selection={selection}
                  ranges={ranges}
                  onRange={onRange}
                />
              ) : (
                <div className="flex min-h-0 flex-1 items-center justify-center text-xs text-muted-foreground">
                  {t("detail.noSelection")}
                </div>
              )}
            </div>
          </section>
          <section
            className="watchlist-list-bottom-market"
            data-quote-layout={presetQuoteLayout(security.info)}
          >
            <div className="watchlist-list-bottom-market-scroll">
              {!item && (
                <div className="flex min-h-full items-center justify-center text-xs text-muted-foreground">
                  {t("detail.noSelection")}
                </div>
              )}
              {item && (
                <>
                  <QuoteHeader
                    symbol={item.symbol}
                    name={formatWatchlistName(item.name)}
                    info={security.info}
                    securityStatus={security.description.data?.status}
                    onRetry={security.retryInfo}
                  />
                  <div className="border-t border-border-subtle">
                    <QuotePanel
                      info={security.info}
                      detail={security.detail}
                      onRetry={security.retryInfo}
                    />
                  </div>
                </>
              )}
            </div>
          </section>
        </div>
      )}
    </section>
  );
}
function BottomChart({
  item,
  security,
  interval,
  selection,
  ranges,
  onRange,
}: Pick<LayoutCharts, "selection" | "ranges" | "onRange"> & {
  item: WatchlistItem;
  security?: SecurityInfo | undefined;
  interval: StockInterval;
}) {
  const { ui } = useEnvironment();
  return (
    <Chart
      onOpen={() => ui.openInterval(item.symbol, item.name, interval)}
      symbol={item.symbol}
      name={formatWatchlistName(item.name)}
      security={security}
      interval={interval}
      selection={selection}
      quote={item}
      range={ranges[interval]}
      onRange={(value) => onRange(interval, value)}
      retryIcon
    />
  );
}
