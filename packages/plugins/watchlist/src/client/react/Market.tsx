import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent,
} from "react";
import {
  cn,
  Skeleton as BlockSkeleton,
  Button,
  Notice,
  ScrollArea,
  SegmentedControl,
  SplitButton,
  useColResize,
  type StockChartCandleRange,
} from '@ftai/plugin-sdk/app'
import { HOME_MARKET, type SecurityInfo, type StockInterval } from "@ftai/market-data";
import {
  IconArrowDown,
  IconArrowUp,
  IconRefresh,
} from "@tabler/icons-react";
import {
  MARKET_COLUMNS,
  MARKET_PERIOD_COLUMN,
  marketColumnValue,
  nextMarketSort,
  sortMarketSymbols,
  type MarketColumnId,
  type MarketSort,
} from "../components/market-columns.ts";
import {
  resolveWatchlistSplitLayout,
  WATCHLIST_DETAIL_LEFT_MIN_WIDTH,
  WATCHLIST_RIGHT_MIN_WIDTH,
  WATCHLIST_SPLIT_GUTTER_WIDTH,
} from "../components/watchlist-layout.ts";
import type { WatchlistGridItem } from "../components/watchlist-grid.ts";
import { createDefaultChartSelection } from "../lib/chart-selection.ts";
import {
  defaultCatalogPageSymbol,
  isCatalogPageSymbol,
  labelOrId,
  resolveExchangeFilter,
  visibleExchanges,
  visibleKeyIndexGroups,
  visibleSectorSeries,
} from "../lib/market-catalog.ts";
import {
  MARKET_CHANGE_PERIODS,
  MARKET_PAGE_IDS,
  sortByChangeRate,
  type MarketChangePeriod,
  type MarketPageId,
} from "../lib/market-overview.ts";
import {
  createWatchlistFormat,
  getChangeRateClass,
  getDetailValueClass,
  getWatchlistHeatTier,
  MARKET_PERIOD_HEAT_TIERS,
  watchlistLotSize,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";
import {
  sortRelatedSecurities,
  type RelatedSort,
} from "../lib/watchlist-sort.ts";
import { WatchlistError } from "../services/watchlist-api.ts";
import { WatchGroupMenu } from "./GroupPicker.tsx";
import { RelatedSortHeaderCells } from "./SortHeader.tsx";
import { WatchButton } from "./WatchButton.tsx";
import {
  useBlock,
  useEnvironment,
  useMessages,
  useRuntimeSelector,
  useSize,
  useUI,
} from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { MarketDetail } from "./Detail.tsx";
import { Grid } from "./Layouts.tsx";
import { SplitGutter, useSplitPanes } from "./Split.tsx";
import { usePanelSize } from "./use-panel-size.ts";
import { Skeleton } from "./status.tsx";
import { useChartSelection } from "./use-chart-selection.ts";
import { useMarketCatalog } from "./use-market-catalog.ts";
import { useMarketQuotes, type MarketQuotes } from "./use-market-quotes.ts";

type SubPageProps = {
  selected: string | null;
  onSelect(symbol: string, name: string | null): void;
  onOpen(symbol: string, name: string | null): void;
};

// 各列的基准宽（rem）：区域比列宽之和宽时表格撑满、数值列平分多出的宽度；比它窄时表格保持列宽之和、横向滚动，不截断数字。
// 数值列放得下「15,236.89」「4643.81亿」。
const COLUMN_WIDTHS: Partial<Record<MarketColumnId, number>> = {
  symbol: 5,
  name: 7,
  series: 6.5,
};
const NUMERIC_COLUMN_WIDTH = 5.75;
// 代码与名称列横向滚动时钉在左侧（与主分栏列表的固定列一致），left 取前面固定列的宽度之和。
const FIXED_COLUMNS: ReadonlySet<MarketColumnId> = new Set(["symbol", "name"]);
// 涨跌幅类列悬停时整列铺热力底色，与自选列表一致；档位用市场页色块那套指数阈值，区间越长阈值越宽（年初沿用 20 日）。
const HEAT_TIERS: Partial<Record<MarketColumnId, readonly [number, number]>> = {
  changeRate: MARKET_PERIOD_HEAT_TIERS.day,
  day5: MARKET_PERIOD_HEAT_TIERS.day5,
  day20: MARKET_PERIOD_HEAT_TIERS.day20,
  ytd: MARKET_PERIOD_HEAT_TIERS.day20,
};

function resolveColumnDefs(columns: readonly MarketColumnId[], offset: number) {
  let left = offset,
    fixedLeft = offset;
  return columns.map((id) => {
    const width = COLUMN_WIDTHS[id] ?? NUMERIC_COLUMN_WIDTH,
      fixed = FIXED_COLUMNS.has(id) && fixedLeft === left,
      def = { ...MARKET_COLUMNS[id], width, fixedLeft: fixed ? left : null };
    left += width;
    if (fixed) fixedLeft = left;
    return def;
  });
}
type ColumnDef = ReturnType<typeof resolveColumnDefs>[number];

type RowText = Pick<ReturnType<typeof useMessages>, "t"> &
  Pick<ReturnType<typeof createWatchlistFormat>, "formatWatchlistValue"> & {
    seriesOf: (symbol: string) => string | null;
  };

// 长列表视口虚拟滚动阈值与参数：超过 60 行（如 ~500 只指数表）按视口上下缓冲渲染；jsdom clientHeight 为 0 时自动降级全量渲染。
const VIRTUAL_ROW_THRESHOLD = 60;
const VIRTUAL_ROW_HEIGHT = 29;
const VIRTUAL_OVERSCAN = 10;
const VIRTUAL_INITIAL_ROWS = 40;
const EMPTY_GRID_ITEMS: readonly WatchlistGridItem[] = [];

/** 计算元素在滚动祖先内容坐标里的静态纵向偏移（不依赖 scrollTop，在浏览器与 jsdom 下均稳定）。 */
function relativeOffsetTop(el: HTMLElement, ancestor: HTMLElement): number {
  let top = 0;
  let node: HTMLElement | null = el;
  while (node && node !== ancestor) {
    top += node.offsetTop;
    const parent = node.offsetParent as HTMLElement | null;
    if (!parent) break;
    if (parent === ancestor.offsetParent) {
      top -= ancestor.offsetTop;
      return Math.max(0, top);
    }
    node = parent;
  }
  return node === ancestor ? Math.max(0, top) : 0;
}

/** 约 500 行的表：实时报价只替换变了的行，其余行靠 memo 跳过重绘。 */
const MarketRow = memo(function MarketRow({
  ordinal,
  symbol,
  info,
  defs,
  selected,
  text,
  onSelect,
  onOpen,
}: {
  symbol: string;
  ordinal: number | undefined;
  info: SecurityInfo | null | undefined;
  defs: readonly ColumnDef[];
  selected: boolean;
  text: RowText;
  onSelect(symbol: string): void;
  onOpen(symbol: string): void;
}) {
  const { t, formatWatchlistValue, seriesOf } = text,
    name = formatWatchlistName(info?.symbol_name ?? null);
  function cellClass(column: ColumnDef): string {
    if (!("key" in column) || !("colorRule" in column)) return "";
    return getDetailValueClass(
      column.colorRule,
      marketColumnValue(column, info),
      info?.prev_close?.toNumber() ?? null,
      info?.change_rate?.toNumber() ?? null,
    );
  }
  function heatTier(column: ColumnDef) {
    const tiers = HEAT_TIERS[column.id];
    if (!tiers) return undefined;
    return getWatchlistHeatTier(marketColumnValue(column, info), tiers);
  }
  function cellText(column: ColumnDef): string {
    if (column.id === "symbol") return formatWatchlistSymbol(symbol);
    if (column.id === "name") return name;
    if (column.id === "series") {
      const series = seriesOf(symbol);
      return series ? labelOrId(t, "market.series.", series) : t("detail.placeholder");
    }
    return "key" in column
      ? formatWatchlistValue(
          marketColumnValue(column, info),
          column.format,
          "signed" in column,
          watchlistPriceDigits(info?.symbol, info?.type),
          watchlistLotSize(symbol),
        )
      : "";
  }
  return (
    <tr
      data-symbol={symbol}
      className={cn(
        "border-b border-border-subtle last:border-0",
        selected && "is-active",
      )}
      onClick={() => onSelect(symbol)}
      onDoubleClick={() => onOpen(symbol)}
    >
      {ordinal !== undefined && <td className="watchlist-column-cell is-fixed left-0 px-1 tabular-nums text-muted-foreground">{ordinal}</td>}
      {defs.map((column) => (
        <td
          key={column.id}
          data-column-id={column.id}
          data-heat-tier={heatTier(column)}
          className={cn(
            "watchlist-column-cell truncate px-[5px] py-1 tabular-nums",
            "key" in column ? "text-right" : "text-left",
            cellClass(column),
            column.fixedLeft !== null && "is-fixed",
            HEAT_TIERS[column.id] !== undefined && "is-heat-column",
          )}
          style={
            column.fixedLeft === null
              ? undefined
              : { left: `${column.fixedLeft}rem` }
          }
        >
          {column.id === "name" ? (
            <button
              type="button"
              className="focus-ring block w-full min-w-0 truncate rounded-md text-left font-medium"
              aria-label={t("detail.open", {
                name,
                symbol: formatWatchlistSymbol(symbol),
              })}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                event.preventDefault();
                onOpen(symbol);
              }}
            >
              {cellText(column)}
            </button>
          ) : "key" in column && info === undefined ? (
            <BlockSkeleton
              aria-hidden="true"
              className="ml-auto block h-4 w-12 motion-reduce:animate-none"
            />
          ) : (
            <span className={column.id === "symbol" ? "font-mono text-muted-foreground" : undefined}>
              {cellText(column)}
            </span>
          )}
        </td>
      ))}
    </tr>
  );
});

/**
 * 市场页的指数表：表头排序（降序 → 升序 → 原顺序）、单击选中、双击或回车进详情标签，与自选列表一致。
 * 缺键为首次加载中（骨架），null 为没取到行情（占位符）。
 */
function MarketTable({
  label,
  symbols,
  infos,
  columns,
  selected,
  sort,
  presorted = false,
  seriesBySymbol,
  onSort,
  onSelect,
  onOpen,
}: {
  label: string;
  symbols: readonly string[];
  infos: MarketQuotes;
  columns: readonly MarketColumnId[];
  selected: string | null;
  sort: MarketSort | null;
  /** 调用方已按当前 sort 排好序（如 MarketIndices），表内不再重复排序。 */
  presorted?: boolean;
  /** 行业与主题指数所属系列的目录映射；只有带系列列的表需要。 */
  seriesBySymbol?: ReadonlyMap<string, string>;
  onSort(sort: MarketSort | null): void;
  onSelect(symbol: string): void;
  onOpen(symbol: string): void;
}) {
  const messages = useMessages(),
    { t } = messages,
    locale = messages.locale();
  // 行上的回调与文案保持稳定引用，memo 才跳得过；语言切换时换一份，全表重绘。
  const handlers = useRef({ onSelect, onOpen });
  useLayoutEffect(() => {
    handlers.current = { onSelect, onOpen };
  }, [onSelect, onOpen]);
  const select = useCallback((symbol: string) => handlers.current.onSelect(symbol), []),
    open = useCallback((symbol: string) => handlers.current.onOpen(symbol), []);
  const text = useMemo<RowText>(
    () => ({
      t,
      ...createWatchlistFormat(messages),
      seriesOf: (symbol) => seriesBySymbol?.get(symbol) ?? null,
    }),
    [messages, locale, seriesBySymbol],
  );
  const numbered = columns === INDEX_COLUMNS;
  const ordinalWidth = numbered ? 2.5 : 0;
  const defs = useMemo(() => resolveColumnDefs(columns, ordinalWidth), [columns, ordinalWidth]);
  const rows = useMemo(
    () =>
      presorted
        ? symbols
        : sortMarketSymbols(symbols, sort, (symbol) => infos[symbol], locale),
    [presorted, symbols, sort, infos, locale],
  );
  const tableWidth = `${defs.reduce((sum, column) => sum + column.width, ordinalWidth)}rem`;
  const tableRef = useRef<HTMLTableElement>(null);
  function setHeatColumn(id: MarketColumnId | null) {
    const el = tableRef.current;
    if (!el) return;
    if (id) el.dataset.heatColumn = id;
    else delete el.dataset.heatColumn;
  }
  function handlePointerOver(event: PointerEvent<HTMLTableElement>) {
    const id = (event.target as Element).closest<HTMLElement>("[data-column-id]")
      ?.dataset.columnId as MarketColumnId | undefined;
    setHeatColumn(id !== undefined && HEAT_TIERS[id] ? id : null);
  }
  const shouldVirtualize = rows.length > VIRTUAL_ROW_THRESHOLD;
  const [windowRange, setWindowRange] = useState<{
    start: number;
    end: number;
    rowHeight: number;
  } | null>(() =>
    shouldVirtualize
      ? { start: 0, end: VIRTUAL_INITIAL_ROWS, rowHeight: VIRTUAL_ROW_HEIGHT }
      : null,
  );
  useLayoutEffect(() => {
    if (!shouldVirtualize) {
      setWindowRange((prev) => (prev === null ? prev : null));
      return;
    }
    const table = tableRef.current;
    const viewport = table?.closest<HTMLElement>("[data-scroll-area-viewport]");
    if (!table || !viewport) {
      setWindowRange((prev) => (prev === null ? prev : null));
      return;
    }
    let rowHeight = VIRTUAL_ROW_HEIGHT;
    let bodyOffset = 0;
    const measureLayout = () => {
      const tbody = table.tBodies[0];
      const firstRow = tbody?.querySelector<HTMLTableRowElement>("tr[data-symbol]");
      const measured = firstRow
        ? firstRow.offsetHeight || firstRow.getBoundingClientRect().height
        : 0;
      if (measured >= 16 && measured <= 120) rowHeight = measured;
      bodyOffset = tbody ? relativeOffsetTop(tbody, viewport) : 0;
    };
    const update = () => {
      const viewportHeight = viewport.clientHeight;
      if (viewportHeight <= 0) {
        setWindowRange((prev) => (prev === null ? prev : null));
        return;
      }
      const relativeScroll = Math.max(0, viewport.scrollTop - bodyOffset);
      const firstVisible = Math.floor(relativeScroll / rowHeight);
      const visibleCount = Math.ceil(viewportHeight / rowHeight);
      const start = Math.max(0, firstVisible - VIRTUAL_OVERSCAN);
      const end = Math.min(
        rows.length,
        firstVisible + visibleCount + VIRTUAL_OVERSCAN,
      );
      setWindowRange((prev) =>
        prev &&
        prev.start === start &&
        prev.end === end &&
        prev.rowHeight === rowHeight
          ? prev
          : { start, end, rowHeight },
      );
    };
    measureLayout();
    update();
    const onScroll = () => update();
    const onResize = () => {
      measureLayout();
      update();
    };
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const observer = new ResizeObserver(onResize);
    observer.observe(viewport);
    return () => {
      viewport.removeEventListener("scroll", onScroll);
      observer.disconnect();
    };
  }, [shouldVirtualize, rows.length]);
  const start =
    shouldVirtualize && windowRange
      ? Math.min(windowRange.start, rows.length)
      : 0;
  const end =
    shouldVirtualize && windowRange
      ? Math.min(windowRange.end, rows.length)
      : rows.length;
  const rowHeight = windowRange?.rowHeight ?? VIRTUAL_ROW_HEIGHT;
  const topSpacer = start * rowHeight;
  const bottomSpacer = Math.max(0, rows.length - end) * rowHeight;
  const renderedRows =
    start === 0 && end === rows.length ? rows : rows.slice(start, end);
  return (
    <table
      ref={tableRef}
      className="watchlist-market-table w-full table-fixed border-collapse text-sm"
      aria-label={label}
      style={{ minWidth: tableWidth }}
      onPointerOver={handlePointerOver}
      onPointerLeave={() => setHeatColumn(null)}
    >
      <colgroup>
        {numbered && <col style={{ width: `${ordinalWidth}rem` }} />}
        {defs.map((column) => (
          <col key={column.id} style={{ width: `${column.width}rem` }} />
        ))}
      </colgroup>
      <thead className="watchlist-sticky-head text-xs text-muted-foreground">
        <tr>
          {numbered && <th scope="col" className="watchlist-column-cell is-fixed left-0 px-1 text-left font-medium">{t("columns.index")}</th>}
          {defs.map((column) => {
            const active = sort?.column === column.id;
            return (
              <th
                key={column.id}
                scope="col"
                data-column-id={column.id}
                className={cn(
                  "watchlist-column-cell px-[5px] py-1 font-medium",
                  "key" in column ? "text-right" : "text-left",
                  column.fixedLeft !== null && "is-fixed",
                )}
                style={
                  column.fixedLeft === null
                    ? undefined
                    : { left: `${column.fixedLeft}rem` }
                }
                aria-sort={
                  active
                    ? sort.direction === "desc"
                      ? "descending"
                      : "ascending"
                    : undefined
                }
              >
                {"key" in column || column.id === "symbol" || column.id === "name" ? (
                  <button
                    type="button"
                    className={cn(
                      "focus-ring inline-flex max-w-full items-center gap-0.5 rounded-sm align-middle font-medium hover:text-foreground",
                      active && "text-foreground",
                    )}
                    aria-label={t("sort.toggle", { name: t(column.labelKey) })}
                    onClick={() => onSort(nextMarketSort(sort, column.id))}
                  >
                    <span className="min-w-0 truncate">{t(column.labelKey)}</span>
                    {active &&
                      (sort.direction === "desc" ? (
                        <IconArrowDown className="size-3 shrink-0" aria-hidden="true" />
                      ) : (
                        <IconArrowUp className="size-3 shrink-0" aria-hidden="true" />
                      ))}
                  </button>
                ) : (
                  <span className="block truncate">{t(column.labelKey)}</span>
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {topSpacer > 0 && (
          <tr aria-hidden="true" data-virtual-spacer="top">
            <td colSpan={defs.length + Number(numbered)} style={{ height: topSpacer, padding: 0, border: 0 }} />
          </tr>
        )}
        {renderedRows.map((symbol, index) => (
          <MarketRow
            key={symbol}
            ordinal={numbered ? start + index + 1 : undefined}
            symbol={symbol}
            info={infos[symbol]}
            defs={defs}
            selected={selected === symbol}
            text={text}
            onSelect={select}
            onOpen={open}
          />
        ))}
        {bottomSpacer > 0 && (
          <tr aria-hidden="true" data-virtual-spacer="bottom">
            <td colSpan={defs.length + Number(numbered)} style={{ height: bottomSpacer, padding: 0, border: 0 }} />
          </tr>
        )}
      </tbody>
    </table>
  );
}

const EMPTY_MARKET_SYMBOLS: readonly string[] = [];
const KEY_COLUMNS: readonly MarketColumnId[] = ["symbol", "name", "close", "change", "changeRate", "turnover", "day5", "ytd"];
const SECTOR_COLUMNS: readonly MarketColumnId[] = ["name", "series", "close", "changeRate", "turnover", "day5", "day20", "ytd"];

// 行业表首屏大致的行数：重点指数表下面一屏露出的部分，首次加载时与当前分组一起先拉。
const SECTOR_FIRST_SCREEN_ROWS = 15;

/**
 * 综合子页：上为重点指数（按目录分组切换），下为行业与主题指数（标明系列）。
 * 目录来自后端 `/markets/cn/catalog`，报价一次批量取回后写入共享缓存。
 * 行业表默认按目录原顺序、不排序：报价陆续到达时按涨跌幅排会让行来回跳；用户点区间按钮或表头再排。
 */
function MarketOverview({ selected, onSelect, onOpen }: SubPageProps) {
  const catalog = useMarketCatalog();
  const [group, setGroup] = useState<string>("broad"),
    [keySort, setKeySort] = useState<MarketSort | null>(null),
    [sectorSort, setSectorSort] = useState<MarketSort | null>(null);
  const symbols = useMemo(
    () => (catalog ? [...catalog.keyIndexSymbols, ...catalog.sectorSymbols] : EMPTY_MARKET_SYMBOLS),
    [catalog],
  );
  // hook 在取下一项时才读优先项，读的是最新分组：切到还没拉到的分组，它的指数立即插到队首。
  const visible = useRef<readonly string[]>([]);
  const { t } = useMessages(),
    { infos, missing } = useMarketQuotes(symbols, {
      market: HOME_MARKET.id,
      priority: () => visible.current,
    });
  const groups = useMemo(
    () => (catalog ? visibleKeyIndexGroups(catalog, missing) : []),
    [catalog, missing],
  );
  const activeGroup = groups.find((entry) => entry.id === group) ?? groups[0] ?? null;
  const sectorSymbols = useMemo(
    () => (catalog ? catalog.sectorSymbols.filter((symbol) => !missing.has(symbol)) : EMPTY_MARKET_SYMBOLS),
    [catalog, missing],
  );
  // 后端目录没有当前分组，或该组指数全被过滤掉时，回到第一个有内容的分组。
  useEffect(() => {
    if (activeGroup && activeGroup.id !== group) setGroup(activeGroup.id);
  }, [activeGroup, group]);
  useLayoutEffect(() => {
    visible.current = [
      ...(activeGroup?.symbols ?? []),
      ...sectorSymbols.slice(0, SECTOR_FIRST_SCREEN_ROWS),
    ];
  }, [activeGroup, sectorSymbols]);
  // 「当日 / 5 日 / 20 日」就是对应列的降序排序，与表头排序是同一份状态。
  const sectorPeriod =
    MARKET_CHANGE_PERIODS.find(
      (period) =>
        sectorSort?.direction === "desc" &&
        sectorSort.column === MARKET_PERIOD_COLUMN[period],
    ) ?? null;
  const nameOf = (symbol: string) => infos[symbol]?.symbol_name ?? null;
  const rowHandlers = {
    onSelect: (symbol: string) => onSelect(symbol, nameOf(symbol)),
    onOpen: (symbol: string) => onOpen(symbol, nameOf(symbol)),
  };
  if (!catalog) {
    return (
      <ScrollArea className="watchlist-market-overview h-full w-full min-h-0" scrollbars="both">
        <Skeleton rows={8} className="px-[var(--watchlist-list-inset)] py-2" />
      </ScrollArea>
    );
  }
  // 表格定宽，比区域宽时横向滚动：视口只有挂了横向滚动条才放开 overflow-x；
  // 外层建立 inline-size 容器上下文，让区块标题与按钮组按可视视口宽钉在左侧、不随表格横向滚动。
  return (
    <ScrollArea className="watchlist-market-overview h-full w-full min-h-0" scrollbars="both">
      <section className="py-2" aria-label={t("market.keyIndices.title")}>
        <div className="watchlist-market-section-header flex min-w-0 flex-wrap items-center justify-between gap-2 px-[var(--watchlist-list-inset)] pb-1">
          <h2 className="text-sm font-semibold">{t("market.keyIndices.title")}</h2>
          {groups.length > 0 && (
            <SegmentedControl
              size="sm"
              label={t("market.keyIndices.groupLabel")}
              value={activeGroup?.id ?? group}
              onValueChange={setGroup}
              options={groups.map((entry) => ({
                value: entry.id,
                label: labelOrId(t, "market.keyIndices.groups.", entry.id),
              }))}
            />
          )}
        </div>
        <MarketTable
          label={t("market.keyIndices.title")}
          symbols={activeGroup?.symbols ?? EMPTY_MARKET_SYMBOLS}
          infos={infos}
          columns={KEY_COLUMNS}
          selected={selected}
          sort={keySort}
          onSort={setKeySort}
          {...rowHandlers}
        />
      </section>
      <section className="py-2" aria-label={t("market.sectors.title")}>
        <div className="watchlist-market-section-header flex min-w-0 flex-wrap items-center justify-between gap-2 px-[var(--watchlist-list-inset)] pb-1">
          <h2 className="text-sm font-semibold">{t("market.sectors.title")}</h2>
          {/* 周期就是对应列的降序排序；按别的列排序时三个都不选中，所以是一组切换按钮而不是分段控件。 */}
          <div className="flex items-center gap-1" role="group" aria-label={t("market.periods.label")}>
            {MARKET_CHANGE_PERIODS.map((period) => (
              <Button
                key={period}
                size="sm"
                variant={sectorPeriod === period ? "secondary" : "ghost"}
                aria-pressed={sectorPeriod === period}
                onClick={() =>
                  setSectorSort({
                    column: MARKET_PERIOD_COLUMN[period],
                    direction: "desc",
                  })
                }
              >
                {t(`market.periods.${period}`)}
              </Button>
            ))}
          </div>
        </div>
        <MarketTable
          label={t("market.sectors.title")}
          symbols={sectorSymbols}
          infos={infos}
          columns={SECTOR_COLUMNS}
          selected={selected}
          sort={sectorSort}
          onSort={setSectorSort}
          seriesBySymbol={catalog.sectorSeriesBySymbol}
          {...rowHandlers}
        />
      </section>
    </ScrollArea>
  );
}

const INDEX_COLUMNS: readonly MarketColumnId[] = ["symbol", "name", "close", "change", "changeRate", "open", "high", "low", "prevClose", "turnover", "amplitude", "day5", "day20", "ytd"];
// 每轮重拉与实时订阅的「前排」行数：大致是一屏多一点。
const FRONT_ROWS = 40;
const EMPTY_RANGES: Partial<Record<StockInterval, StockChartCandleRange>> = {};

/**
 * 指数子页：全部可取到的指数（后端目录，约 500 只）的排序表，按目录里的交易所筛选；可切「多图」，复用六宫格看当前顺序下的分时。
 * 报价经批量指数接口一次取回（旧后端回退逐只请求），之后每轮只重拉排在前面的一段与轮转的一段，
 * 实时推送也只订排在前面的那段（见 useMarketQuotes 的 refresh 与 realtime）。
 */
function MarketIndices({
  selected,
  onSelect,
  onOpen,
  mode,
  onMode,
}: SubPageProps & {
  mode: "list" | "grid";
  onMode(mode: "list" | "grid"): void;
}) {
  const catalog = useMarketCatalog();
  const messages = useMessages();
  const { t } = messages;
  const locale = messages.locale();
  const [exchange, setExchange] = useState<string>("all"),
    [sort, setSort] = useState<MarketSort | null>(null),
    [chartSelection] = useState(createDefaultChartSelection);
  const catalogSymbols = useMemo(
    () => catalog?.indexSymbols ?? EMPTY_MARKET_SYMBOLS,
    [catalog],
  );
  // 前排依赖排序后的顺序，顺序又依赖报价：hook 只在 effect 里读这份，届时已是本次提交算出的值。
  const front = useRef<readonly string[]>([]);
  const { infos, missing } = useMarketQuotes(catalogSymbols, {
    market: HOME_MARKET.id,
    refresh: () => front.current,
    realtime: () => front.current,
  });
  const exchanges = useMemo(
    () => (catalog ? visibleExchanges(catalog, missing) : EMPTY_MARKET_SYMBOLS),
    [catalog, missing],
  );
  const activeExchange = catalog
    ? resolveExchangeFilter(catalog, exchange, exchanges)
    : "all";
  // 选中的交易所不在可见目录（如北交所被隐藏或其指数全部缺失）时回到「全部」。
  useEffect(() => {
    if (catalog && activeExchange !== exchange) setExchange(activeExchange);
  }, [catalog, activeExchange, exchange]);
  // 目录与后端可见性一致（后端过滤掉的如北交所不会出现）：上游答复没有的指数（已下线）不留空行；请求失败的照旧显示占位符。
  const symbols = useMemo(
    () =>
      catalogSymbols.filter(
        (symbol) =>
          !missing.has(symbol) &&
          (activeExchange === "all" || symbol.endsWith(`.${activeExchange}`)),
      ),
    [catalogSymbols, activeExchange, missing],
  );
  const ordered = useMemo(
    () => sortMarketSymbols(symbols, sort, (symbol) => infos[symbol], locale),
    [symbols, sort, infos, locale],
  );
  useLayoutEffect(() => {
    front.current = ordered.slice(0, FRONT_ROWS);
  }, [ordered]);
  const gridItems = useMemo<readonly WatchlistGridItem[]>(() => {
    if (mode !== "grid") return EMPTY_GRID_ITEMS;
    return ordered.map((symbol) => {
      const info = infos[symbol];
      return {
        symbol,
        name: info?.symbol_name ?? null,
        type: info?.type ?? "index",
        close: info?.close?.toString() ?? null,
        change: info?.change?.toString() ?? null,
        prev_close: info?.prev_close?.toString() ?? null,
      };
    });
  }, [mode, ordered, infos]);
  const nameOf = (symbol: string) => infos[symbol]?.symbol_name ?? null;
  if (!catalog) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <Skeleton rows={8} className="px-[var(--watchlist-list-inset)] py-2" />
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2 px-[var(--watchlist-list-inset)] py-1.5">
        <SegmentedControl
          size="sm"
          label={t("market.indices.exchangeLabel")}
          value={activeExchange}
          onValueChange={setExchange}
          options={["all", ...exchanges].map((id) => ({
            value: id,
            label: labelOrId(t, "market.indices.exchanges.", id),
          }))}
        />
        <SegmentedControl
          size="sm"
          label={t("market.indices.modeLabel")}
          value={mode}
          onValueChange={onMode}
          options={(["list", "grid"] as const).map((id) => ({
            value: id,
            label: t(`market.indices.modes.${id}`),
          }))}
        />
      </div>
      {mode === "list" ? (
        // 表格定宽，比区域宽时横向滚动：视口只有挂了横向滚动条才放开 overflow-x。
        <ScrollArea className="min-h-0 flex-1" scrollbars="both">
          <MarketTable
            label={t("market.pages.indices")}
            symbols={ordered}
            presorted
            infos={infos}
            columns={INDEX_COLUMNS}
            selected={selected}
            sort={sort}
            onSort={setSort}
            onSelect={(symbol) => onSelect(symbol, nameOf(symbol))}
            onOpen={(symbol) => onOpen(symbol, nameOf(symbol))}
          />
        </ScrollArea>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col">
          <Grid
            items={gridItems}
            interval="intraday"
            selection={chartSelection}
            ranges={EMPTY_RANGES}
          />
        </div>
      )}
    </div>
  );
}

/**
 * 行业与主题指数子页：按系列分组的等大色块，组内按所选区间（当日 / 5 日 / 20 日）的涨跌幅从高到低排，
 * 红涨绿跌、档位越深幅度越大；单击在右区看走势与成分股，双击或回车进详情标签。
 */
function MarketSectors({ selected, onSelect, onOpen }: SubPageProps) {
  const catalog = useMarketCatalog();
  const messages = useMessages(),
    { t } = messages,
    { formatWatchlistValue } = createWatchlistFormat(messages);
  const symbols = useMemo(
    () => catalog?.sectorSymbols ?? EMPTY_MARKET_SYMBOLS,
    [catalog],
  );
  const { infos, missing } = useMarketQuotes(symbols, { market: HOME_MARKET.id });
  const [period, setPeriod] = useState<MarketChangePeriod>("day"),
    column = MARKET_COLUMNS[MARKET_PERIOD_COLUMN[period]];
  const valueOf = (symbol: string) => marketColumnValue(column, infos[symbol]),
    nameOf = (symbol: string) => infos[symbol]?.symbol_name ?? null;
  // 过滤掉不可用的指数与空系列；实时报价逐个替换 infos，组内顺序随之重算，没取到行情的排在组末。
  const groups = useMemo(
    () =>
      (catalog ? visibleSectorSeries(catalog, missing) : []).map((entry) => ({
        id: entry.id,
        symbols: sortByChangeRate(entry.symbols, valueOf),
      })),
    [catalog, missing, infos, period],
  );
  if (!catalog) {
    return (
      <ScrollArea className="h-full min-h-0">
        <Skeleton rows={8} className="px-[var(--watchlist-list-inset)] py-2" />
      </ScrollArea>
    );
  }
  return (
    <ScrollArea className="h-full min-h-0">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-[var(--watchlist-list-inset)] py-1.5">
        <h2 className="text-sm font-semibold">{t("market.sectors.title")}</h2>
        <SegmentedControl
          size="sm"
          label={t("market.periods.label")}
          value={period}
          onValueChange={setPeriod}
          options={MARKET_CHANGE_PERIODS.map((id) => ({
            value: id,
            label: t(`market.periods.${id}`),
          }))}
        />
      </div>
      {groups.map((group) => {
        const seriesLabel = labelOrId(t, "market.series.", group.id);
        return (
          <section
            key={group.id}
            className="px-[var(--watchlist-list-inset)] pb-3"
            aria-label={seriesLabel}
          >
            <h3 className="mb-1.5 text-xs font-medium text-muted-foreground">
              {seriesLabel}
            </h3>
            <div className="grid grid-cols-[repeat(auto-fill,minmax(7.5rem,1fr))] gap-1.5">
              {group.symbols.map((symbol) => (
                <button
                  key={symbol}
                  type="button"
                  className={cn(
                    "watchlist-market-block focus-ring flex min-w-0 flex-col gap-0.5 bg-muted px-3 py-2.5 text-left tabular-nums",
                    selected === symbol && "is-selected",
                  )}
                  data-heat-tier={getWatchlistHeatTier(
                    valueOf(symbol),
                    MARKET_PERIOD_HEAT_TIERS[period],
                  )}
                  aria-pressed={selected === symbol}
                  aria-label={t("detail.open", {
                    name: formatWatchlistName(nameOf(symbol)),
                    symbol: formatWatchlistSymbol(symbol),
                  })}
                  onClick={() => onSelect(symbol, nameOf(symbol))}
                  onDoubleClick={() => onOpen(symbol, nameOf(symbol))}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    onOpen(symbol, nameOf(symbol));
                  }}
                >
                  <span className="truncate text-xs font-medium">
                    {formatWatchlistName(nameOf(symbol))}
                  </span>
                  {infos[symbol] === undefined ? (
                    <span
                      aria-hidden="true"
                      className="h-4 w-12 animate-pulse rounded-sm bg-background/60 motion-reduce:animate-none"
                    />
                  ) : (
                    <span className="text-xs font-semibold">
                      {formatWatchlistValue(valueOf(symbol), "percent", true)}
                    </span>
                  )}
                </button>
              ))}
            </div>
          </section>
        );
      })}
    </ScrollArea>
  );
}

const RELATED_LIMIT = 20;

/**
 * 选中指数的成分股。上游的 related 接口对指数返回的就是成分股，但最多 20 只、不能翻页、按代码排序，
 * 标题注明只是前 20 只，不当作权重前 20。单击切换右区标的，双击或回车进该股详情标签。
 */
function MarketConstituents({
  symbol,
  className,
  onSelect,
}: {
  symbol: string;
  className: string;
  onSelect(symbol: string, name: string | null): void;
}) {
  const messages = useMessages(),
    { t } = messages,
    { data, ui, runtime } = useEnvironment(),
    state = useRuntimeSelector(
      (value) => ({
        loaded: value.loaded,
        pending: value.pending,
        watched: value.watched,
      }),
      shallowEqual,
    ),
    { formatChangeRate, formatClose } = createWatchlistFormat(messages);
  const [mutationMessage, setMutationMessage] = useState<string | null>(null);
  const selectionRevision = useRef(0);
  useLayoutEffect(() => {
    selectionRevision.current += 1;
    setMutationMessage(null);
  }, [symbol]);
  const toggle = async (item: { symbol: string }, groupIds?: string[]) => {
    if (!state.loaded || state.pending.has(item.symbol)) return;
    const owner = runtime.getSnapshot(),
      requestRevision = selectionRevision.current;
    const adding = groupIds !== undefined || !state.watched.has(item.symbol);
    setMutationMessage(null);
    try {
      await runtime.mutate(item.symbol, adding, groupIds);
    } catch (error) {
      const current = runtime.getSnapshot();
      // 账号、代际或当前选中项已变化时，旧请求不能把错误写到新成分股列表。
      if (
        current.account !== owner.account ||
        current.generation !== owner.generation ||
        selectionRevision.current !== requestRevision
      )
        return;
      setMutationMessage(
        error instanceof WatchlistError && error.kind === "unauthorized"
          ? t("search.loginRequired")
          : t("detail.aside.relatedActions.failed"),
      );
    }
  };
  // 交易时段随轮询后台重拉，现价与涨跌幅才会跟着变；失败时保留已显示的数据。
  const { block, retry } = useBlock(
    `constituents:${symbol}`,
    (signal) => data.loadRelatedSecurities(symbol, signal),
    { empty: (items) => !items.length, poll: true },
  );
  // 排序只在本表内、换指数时回到上游顺序。
  const [sort, setSort] = useState<RelatedSort | null>(null);
  useLayoutEffect(() => setSort(null), [symbol]);
  const locale = messages.locale();
  const rows = useMemo(() => sortRelatedSecurities(block.data ?? [], sort, locale), [block.data, sort, locale]);
  return (
    <section
      className={cn("flex min-h-0 flex-col", className)}
      aria-label={t("detail.aside.constituents")}
    >
      <h3 className="flex h-7 shrink-0 items-center gap-1 px-2 text-xs font-medium">
        {t("detail.aside.constituents")}
        <span className="text-xs font-normal text-muted-foreground">
          {t("detail.aside.constituentsLimit", { count: RELATED_LIMIT })}
        </span>
      </h3>
      {block.status === "loading" ? (
        <Skeleton rows={4} className="px-2" />
      ) : block.status === "error" ? (
        <Notice
          tone="danger"
          title={t("detail.error")}
          action={
            <Button variant="outline" size="sm" onClick={retry}>
              <IconRefresh />
              {t("detail.retry")}
            </Button>
          }
        />
      ) : block.status === "empty" ? (
        <div className="py-4 text-center text-xs text-muted-foreground">
          {t("detail.empty")}
        </div>
      ) : (
        <ScrollArea className="min-h-0 flex-1" viewportClassName="px-2">
          <table className="watchlist-aside-table text-xs tabular-nums">
            <thead>
              <tr>
                <RelatedSortHeaderCells sortableName sort={sort} onSort={setSort} />
                <th scope="col" className="w-px">
                  <span className="sr-only">{t("detail.aside.relatedActions.toggle")}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr
                  key={item.symbol}
                  onClick={() => onSelect(item.symbol, item.name)}
                  onDoubleClick={() => ui.open(item.symbol, item.name)}
                >
                  <td className="watchlist-aside-fill">
                    <button
                      type="button"
                      className="focus-ring flex min-w-0 max-w-full items-baseline gap-1 rounded-sm text-left"
                      aria-label={t("detail.open", {
                        name: formatWatchlistName(item.name),
                        symbol: formatWatchlistSymbol(item.symbol),
                      })}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter") return;
                        event.preventDefault();
                        ui.open(item.symbol, item.name);
                      }}
                    >
                      <span className="truncate">
                        {formatWatchlistName(item.name)}
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">
                        {item.symbol_id}
                      </span>
                    </button>
                  </td>
                  <td className={cn("text-right", getChangeRateClass(item.change_rate))}>
                    {/* 相关股票、成分股接口不带品种，这些都是个股，按默认两位。 */}
                    {formatClose(item.close)}
                  </td>
                  <td className={cn("text-right", getChangeRateClass(item.change_rate))}>
                    {formatChangeRate(item.change_rate)}
                  </td>
                  <td className="w-px whitespace-nowrap text-right" onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}>
                    <SplitButton>
                      <WatchButton
                        symbol={item.symbol}
                        name={formatWatchlistName(item.name)}
                        onToggle={() => void toggle(item)}
                        iconOnly
                      />
                      <WatchGroupMenu
                        symbol={item.symbol}
                        name={formatWatchlistName(item.name)}
                        onAdd={(groupIds) => void toggle(item, groupIds)}
                      />
                    </SplitButton>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {mutationMessage ? (
            <Notice tone="danger" title={mutationMessage} className="mt-2" />
          ) : null}
        </ScrollArea>
      )}
    </section>
  );
}

/** 市场页右区：选中指数的分时、行情面板与 K 线，复用自选主分栏的右区；指标与 K 线范围只在市场页内保留。 */
function MarketChartPane({
  symbol,
  name,
}: {
  symbol: string;
  name: string | null;
}) {
  const [selection, selectOption] = useChartSelection({
      preset: "market",
      tab: "market",
      symbol,
    }),
    [ranges, setRanges] = useState<
      Partial<Record<StockInterval, StockChartCandleRange>>
    >({});
  return (
    <MarketDetail
      symbol={symbol}
      name={name}
      compactQuote
      selection={selection}
      ranges={ranges}
      onRange={(interval, range) =>
        setRanges((previous) => ({ ...previous, [interval]: range }))
      }
      onSelect={selectOption}
    />
  );
}

/**
 * 「市场」标签：顶部分段切换子页（子页随标签报给应用历史），左区是子页内容，右区是选中指数的分时、行情与 K 线。
 * 单击一行在右区显示，双击或回车进该指数详情标签，与自选主分栏一致。
 * 左右两区之间与主分栏一样有分栏槽：可拖拽调宽、分别收起与展开，窗口放不下两区时自动收起右区。
 */
export function MarketView() {
  const { ui } = useEnvironment(),
    page = useUI().marketPage,
    { t } = useMessages(),
    catalog = useMarketCatalog();
  type Selection = { symbol: string; name: string | null };
  // 各子页各记一个选中项，切子页再回来仍是原来那只；目录到达后默认选该子页第一只可用指数。
  const [selections, setSelections] = useState<Record<MarketPageId, Selection>>({
    overview: { symbol: "", name: null },
    indices: { symbol: "", name: null },
    sectors: { symbol: "", name: null },
  });
  // 目录加载完成后，把不在该子页目录里的旧选中项（如被后端过滤的 899050.BJ）换回第一只可用指数。
  useEffect(() => {
    if (!catalog) return;
    setSelections((previous) => {
      let changed = false;
      const next = { ...previous };
      for (const pageId of MARKET_PAGE_IDS) {
        const entry = previous[pageId];
        if (entry.symbol && isCatalogPageSymbol(catalog, pageId, entry.symbol)) continue;
        const fallback = defaultCatalogPageSymbol(catalog, pageId);
        if (fallback && fallback !== entry.symbol) {
          next[pageId] = { symbol: fallback, name: null };
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [catalog]);
  const storedSelection = selections[page];
  const fallbackSelection = catalog ? defaultCatalogPageSymbol(catalog, page) : null;
  const selection =
    catalog && storedSelection.symbol && isCatalogPageSymbol(catalog, page, storedSelection.symbol)
      ? storedSelection
      : fallbackSelection
        ? {
            symbol: fallbackSelection,
            name: storedSelection.symbol === fallbackSelection ? storedSelection.name : null,
          }
        : { symbol: "", name: null };
  const body = useSize<HTMLDivElement>();
  // 指数子页切到多图时六宫格占满整个区域，不显示右区。
  const [indicesMode, setIndicesMode] = useState<"list" | "grid">("list");
  const isSplit = !(page === "indices" && indicesMode === "grid");
  const contentWidth = Math.max(
      0,
      body.width - (isSplit ? WATCHLIST_SPLIT_GUTTER_WIDTH : 0),
    ),
    canShowBoth =
      contentWidth > 0 &&
      contentWidth >= WATCHLIST_DETAIL_LEFT_MIN_WIDTH + WATCHLIST_RIGHT_MIN_WIDTH;
  const { panes, toggleRight, openLeft } = useSplitPanes({
    contentWidth,
    canShowBoth,
    active: isSplit,
  });
  const leftVisible = panes.left || !isSplit,
    rightVisible = panes.right && isSplit;
  const panel = usePanelSize("market");
  const splitLayout = resolveWatchlistSplitLayout(
    contentWidth,
    panel.size ?? 0.45,
    leftVisible,
    rightVisible,
    WATCHLIST_DETAIL_LEFT_MIN_WIDTH,
  );
  const resize = useColResize({
    width: () => splitLayout.rightWidth,
    min: () => splitLayout.rightMinWidth,
    max: () => splitLayout.rightMaxWidth,
    onResize: (next) => {
      if (contentWidth > 0) panel.resize(next / contentWidth);
    },
    onFinish: panel.finish,
  });
  // 单击成分股只换走势图，不改行业的选中：成分股列表仍按所选行业列出，才能接着双击、回车进详情或换另一只。
  // 换了行业或子页时渲染期直接回落到 selection，并在 effect 中清理旧成分股状态，避免切走再回到原行业时带回旧项。
  const constituentKey = `${page}:${selection.symbol}`;
  const [constituent, setConstituent] = useState<{
    key: string;
    symbol: string;
    name: string | null;
  } | null>(null);
  useEffect(() => {
    setConstituent((previous) =>
      previous && previous.key !== constituentKey ? null : previous,
    );
  }, [constituentKey]);
  // 再点一次已选中的行业时选中项不变、键比对清不掉成分股，所以在点击里直接清，走势回到这个行业。
  const select = (symbol: string, name: string | null) => {
    setConstituent(null);
    setSelections((previous) => ({ ...previous, [page]: { symbol, name } }));
  };
  const chartTarget =
    page === "sectors" && constituent?.key === constituentKey
      ? constituent
      : selection;
  const subPage = {
    selected: selection.symbol,
    onSelect: select,
    onOpen: (symbol: string, name: string | null) => ui.open(symbol, name),
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex h-[var(--watchlist-detail-period-row-height)] shrink-0 items-center border-b border-border-subtle px-[var(--watchlist-list-inset)]">
        <SegmentedControl
          size="sm"
          label={t("market.pages.label")}
          value={page}
          onValueChange={ui.setMarketPage}
          options={MARKET_PAGE_IDS.map((id) => ({
            value: id,
            label: t(`market.pages.${id}`),
          }))}
        />
      </div>
      <div ref={body.ref} className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
        {leftVisible && (
          <section
            className="min-h-0 min-w-0 flex-1 overflow-hidden"
            aria-label={t(`market.pages.${page}`)}
          >
            {page === "overview" ? (
              <MarketOverview {...subPage} />
            ) : page === "indices" ? (
              <MarketIndices
                {...subPage}
                mode={indicesMode}
                onMode={setIndicesMode}
              />
            ) : (
              <MarketSectors {...subPage} />
            )}
          </section>
        )}
        {isSplit && (
          <SplitGutter
            leftOpen={leftVisible}
            rightOpen={rightVisible}
            canResize={splitLayout.canResize}
            resize={resize}
            onToggleRight={toggleRight}
            onOpenLeft={openLeft}
          />
        )}
        {/* 行业与主题指数子页在走势下面另列成分股（前 20 只）。 */}
        {rightVisible && (
          <section
            className="flex min-h-0 min-w-0 shrink-0 flex-col"
            style={{ flex: `0 0 ${splitLayout.rightWidth}px` }}
          >
            {chartTarget.symbol ? (
              <>
                <MarketChartPane symbol={chartTarget.symbol} name={chartTarget.name} />
                {page === "sectors" && (
                  <MarketConstituents
                    symbol={selection.symbol}
                    className="h-[30%] min-h-[9rem] shrink-0 border-t border-border-subtle"
                    onSelect={(symbol, name) =>
                      setConstituent({ key: constituentKey, symbol, name })
                    }
                  />
                )}
              </>
            ) : null}
          </section>
        )}
      </div>
    </div>
  );
}
