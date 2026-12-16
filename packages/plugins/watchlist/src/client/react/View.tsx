import {
  EnvironmentContext,
  findWatchlistItem,
  isSignedInAccount,
  useAccountSync,
  useRuntimeSelector,
  useUI,
  type Environment,
} from "./context.tsx";
import { arrayEqual, shallowEqual } from "./store-selector.ts";
import { ListRow, measureCells, type ListGeometry } from "./ListRow.tsx";
import { createRowVisibility } from "../lib/row-visibility.ts";
import { PRESETS } from "./ui-state.ts";
import {
  Grid,
  MultiColumn,
  BottomPanel,
  type LayoutCharts,
} from "./Layouts.tsx";
import { QuadDetail, MarketDetail, Detail, INTERVALS } from "./Detail.tsx";
import { Split } from "./Split.tsx";
import { MarketView } from "./Market.tsx";
import { DeleteMenu } from "./DeleteMenu.tsx";
import { ColumnPicker } from "./ColumnPicker.tsx";
import { WatchButton } from "./WatchButton.tsx";
import { BatchGroupMenu, WatchGroupMenu } from "./GroupPicker.tsx";
import { GroupBar } from "./GroupBar.tsx";
import { SelectBox } from "./SelectBox.tsx";
import { SortHeader, sortCellClick } from "./SortHeader.tsx";
import {
  CandleAdjustMenu,
  ChartEngineMenu,
  IndicatorPanel,
} from "./Controls.tsx";
import { ChartOverlayMenu } from "./Overlays.tsx";
import { CANDLE_ADJUST_SELECTABLE, type WatchlistRuntime } from "./runtime.ts";
import { Spinner } from "./status.tsx";
import { useChartSelection } from "./use-chart-selection.ts";
import { OPEN_SPLIT_PANES, type SplitPanes } from "../lib/split-panes.ts";
import type { StockChartCandleRange } from "@ftai/plugin-sdk/app";
import { track } from "@ftai/plugin-sdk-internal/app";
import type { StockInterval } from "@ftai/market-data";
import "./view.css";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type PointerEvent,
  type KeyboardEvent,
} from "react";
import {
  Button,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  Popover,
  PopoverAnchor,
  PopoverContent,
  ScrollArea,
  SearchInput,
  SplitButton,
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  useMessages,
  useShellNotice,
} from '@ftai/plugin-sdk/app'
import type { MessageScope } from "@ftai/plugin-sdk/features";
import {
  IconSearch,
  IconChevronDown,
  IconAlertCircle,
  IconListCheck,
  IconPictureInPicture,
} from "@tabler/icons-react";
import {
  WATCHLIST_PRIMARY_SPLIT_DEFAULT_LEFT_WIDTH,
  WATCHLIST_PRIMARY_SPLIT_LEFT_MIN_WIDTH,
  WATCHLIST_QUAD_MIN_WIDTH,
  WATCHLIST_RIGHT_MIN_WIDTH,
} from "../components/watchlist-layout.ts";
import { createWatchlistColumns } from "../lib/watchlist-columns.ts";
import {
  defaultListColumnConfig,
  listColumns,
  setListColumnHidden,
  updateListColumnLayout,
  visibleListColumns,
  type ListColumn,
} from "../lib/list-columns.ts";
import {
  formatWatchlistName,
  formatWatchlistSymbol,
} from "../lib/watchlist-symbol.ts";
import {
  watchlistAriaSort,
  type WatchlistSortKey,
} from "../lib/watchlist-sort.ts";
import {
  WatchlistError,
  type SecuritySearchItem,
  type WatchlistItem,
} from "../services/watchlist-api.ts";

const DEFAULT_SPLIT_RATIO = 0.5;
const DEFAULT_DETAIL_SPLIT_RATIO = 0.4;
const HEAT_COLUMN_IDS: ReadonlySet<string> = new Set([
  "change_rate",
  ...listColumns
    .filter((column) => column.kind === "detail" && column.detail.heat)
    .map((column) => column.id),
]);

function createWatchlistVisitId() {
  return (
    globalThis.crypto?.randomUUID?.() ??
    `${Date.now()}-${Math.random().toString(36).slice(2)}`
  );
}

/** 现价、涨跌幅、全部 detail 列以及代码/名称都可点表头排序；小图列不排序。 */
function columnSortKey(column: ListColumn): WatchlistSortKey | null {
  if (column.kind === "detail") return column.detail.key;
  return column.kind === "base" &&
    (column.key === "symbol" ||
      column.key === "name" ||
      column.key === "close" ||
      column.key === "change_rate")
    ? column.key
    : null;
}
/**
 * 批量管理的勾选列宽：首列另有 `--watchlist-list-inset` 与 5px 的左内距（12 + 5），再放 16px 的框和 5px 右内距，取整为 40。
 */
const SELECT_COLUMN_WIDTH = 40;
/** 列表行只需要代码与名称：顺序或名称变了才重渲染整张表，报价变化由各行自己订阅。 */
type ListEntry = Pick<WatchlistItem, "symbol" | "name">;
const sameEntries = arrayEqual<ListEntry>(
  (a, b) => a.symbol === b.symbol && a.name === b.name,
);
const selectEntries = (items: readonly WatchlistItem[]): ListEntry[] =>
  items.map(({ symbol, name }) => ({ symbol, name }));


export function createView(
  runtime: WatchlistRuntime,
  scope: MessageScope,
  env: Environment,
) {
  function SecuritySearch({ collapsed = false }: { collapsed?: boolean }) {
    const messages = useMessages(scope),
      { t } = messages;
    const state = useRuntimeSelector(
      (value) => ({
        account: value.account,
        query: value.query,
        results: value.results,
        searching: value.searching,
        searchFailed: value.searchFailed,
        watched: value.watched,
        activeGroupId: value.activeGroupId,
        error: value.error,
        loaded: value.loaded,
      }),
      shallowEqual,
    );
    const [open, setOpen] = useState(false),
      [active, setActive] = useState(0),
      [mutationMessage, setMutationMessage] = useState<string | null>(null);
    const id = useId(),
      input = useRef<HTMLInputElement>(null),
      root = useRef<HTMLDivElement>(null);
    useEffect(() => {
      setOpen(false);
      setActive(0);
      setMutationMessage(null);
    }, [state.account]);
    // 宽窄切换只换输入的位置，同时收起浮层，不在新形态下沿用旧的展开状态。
    useEffect(() => setOpen(false), [collapsed]);
    // 浮层开着时保留查询词，便于在同一批结果里连加几只；这一轮加过自选的话，浮层收起时清空输入框，
    // 下次直接输入新代码，不必先删掉上一只。只看过结果、没加自选时照旧保留。
    const added = useRef(false);
    useEffect(() => {
      if (open || !added.current) return;
      added.current = false;
      runtime.search("");
    }, [open]);
    // groupIds 只由分组下拉给出：总是加自选并放进勾选的分组；主按钮不给，在分组视图里加自选时放进当前分组。
    const toggle = async (symbol: string, groupIds?: string[]) => {
      const owner = runtime.getSnapshot();
      const adding = groupIds !== undefined || !state.watched.has(symbol);
      setMutationMessage(null);
      // 点下就记「这一轮加过」，不等写入返回：写入期间收起浮层也要清空，
      // 且迟到的写入结果不能把标记留到下一轮（那一轮没加也会被清空）。
      if (adding) added.current = true;
      try {
        await runtime.mutate(
          symbol,
          adding,
          groupIds ?? (state.activeGroupId ? [state.activeGroupId] : []),
        );
      } catch (error) {
        // 账号、连接或页面已换代时，旧操作的失败提示也不能落到新界面。
        const current = runtime.getSnapshot();
        if (
          current.account !== owner.account ||
          current.generation !== owner.generation
        )
          return;
        // 失败提示写在结果浮层顶部，与触发它的结果行在一处。
        setMutationMessage(
          t(
            error instanceof WatchlistError && error.kind === "unauthorized"
              ? "search.loginRequired"
              : "search.failed",
          ),
        );
      }
    };
    // 选中结果只打开详情，查询词与结果保留，再次点输入框仍能展开（这一轮加过自选时随浮层收起清空，见上）。
    const openDetail = (item: SecuritySearchItem) => {
      env.ui.open(item.symbol, item.name);
      setOpen(false);
    };
    const popup = open && (collapsed || !!state.query.trim());
    useEffect(() => {
      root.current
        ?.querySelector<HTMLElement>(`[data-result-index="${active}"]`)
        ?.scrollIntoView({ block: "nearest" });
    }, [active]);
    const searchInput = (
      <SearchInput
        ref={input}
        variant="pill"
        size="sm"
        containerClassName="watchlist-search-field"
        className="watchlist-search-input py-1"
        role="combobox"
        autoComplete="off"
        aria-label={t("search.label")}
        placeholder={t("search.placeholder")}
        aria-expanded={popup}
        aria-controls={id}
        aria-activedescendant={
          popup && state.results[active] ? `${id}-${active}` : undefined
        }
        value={state.query}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onChange={(event) => {
          runtime.search(event.target.value);
          setActive(0);
          setOpen(true);
          setMutationMessage(null);
        }}
        onKeyDown={(event) => {
          if (event.key === "Escape") {
            setOpen(false);
            return;
          }
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            setOpen(true);
            setActive((value) =>
              Math.max(
                0,
                Math.min(
                  state.results.length - 1,
                  value + (event.key === "ArrowDown" ? 1 : -1),
                ),
              ),
            );
          }
          if (event.key === "Enter" && popup && state.results[active]) {
            event.preventDefault();
            openDetail(state.results[active]!);
          }
        }}
      />
    );
    return (
      <Popover open={popup} onOpenChange={setOpen}>
        <PopoverAnchor asChild>
          <div
            className={
              "watchlist-toolbar-search " + (collapsed ? "is-collapsed" : "")
            }
          >
            {collapsed ? (
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={t("search.label")}
                    onClick={() => setOpen((value) => !value)}
                  >
                    <IconSearch />
                  </Button>
                </TooltipTrigger>
                <TooltipContent>{t("search.label")}</TooltipContent>
              </Tooltip>
            ) : (
              searchInput
            )}
          </div>
        </PopoverAnchor>
        {/* 窄宽度下浮层同时承载输入框与结果；宽时只放结果，宽度跟随输入框。 */}
        {/* 间距与碰撞留白：收起时的浮层 4 / 16；展开时结果列表是 Combobox 浮层，留白 0。 */}
        <PopoverContent
          ref={root}
          align="start"
          sideOffset={4}
          collisionPadding={collapsed ? 16 : 0}
          aria-label={collapsed ? t("search.label") : undefined}
          // 不抬高层级：结果行里的分组下拉与「新建分组」弹窗都是 z-50，靠后打开的门户按 DOM 顺序盖在上面。
          className={
            collapsed
              ? "watchlist-search-popover rounded-xl !border bg-popover p-2 text-popover-foreground !shadow-md"
              : "w-[var(--radix-popover-trigger-width)] min-w-[150px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl p-0"
          }
          onOpenAutoFocus={(event) => {
            if (!collapsed) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onInteractOutside={(event) => {
            // 输入框是定位锚点而非 toggle trigger；点回它应展开/保留结果，不能被外部交互随后收起。
            if (event.target === input.current) event.preventDefault();
          }}
        >
          {collapsed && searchInput}
          {state.error === "unauthorized" && !state.loaded && (
            <p
              role="status"
              aria-live="polite"
              className="mt-1 text-xs text-muted-foreground"
            >
              {t("search.loginRequired")}
            </p>
          )}
          {mutationMessage && (
            <p
              role="status"
              aria-live="polite"
              className="mt-1 text-xs text-destructive"
            >
              {mutationMessage}
            </p>
          )}
          <div
            id={id}
            role="listbox"
            aria-label={t("search.label")}
            className="max-h-72 overflow-y-auto p-1"
          >
            {state.searching ? (
              <Spinner
                label={t("search.loading")}
                className="px-3 py-3 text-xs"
              />
            ) : state.searchFailed ? (
              <p role="status" className="px-3 py-3 text-xs text-destructive">
                {t("search.failed")}
              </p>
            ) : !state.results.length ? (
              <p
                role="status"
                className="px-3 py-3 text-xs text-muted-foreground"
              >
                {t("search.empty")}
              </p>
            ) : (
              state.results.map((item, index) => {
                return (
                  <div
                    key={item.symbol}
                    id={`${id}-${index}`}
                    data-result-index={index}
                    role="option"
                    aria-selected={active === index}
                    onPointerMove={() => setActive(index)}
                    onClick={() => openDetail(item)}
                    className={`soft-ring relative flex min-h-10 cursor-default select-none items-center gap-3 rounded-lg px-2 py-1.5 text-sm outline-none ${active === index ? "bg-accent text-accent-foreground soft-ring-active" : ""}`}
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">
                        <span className="sr-only">
                          {t("search.columns.name")}:{" "}
                        </span>
                        {item.name}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">
                        <span className="sr-only">
                          {t("search.columns.symbol")}:{" "}
                        </span>
                        {item.symbol}
                      </p>
                    </div>
                    {/* 按钮只增删自选，不冒泡到结果行打开详情；禁用时点到外层也一样。 */}
                    <SplitButton onClick={(event) => event.stopPropagation()}>
                      <WatchButton
                        symbol={item.symbol}
                        name={item.name}
                        onToggle={() => void toggle(item.symbol)}
                      />
                      <WatchGroupMenu
                        symbol={item.symbol}
                        name={item.name}
                        onAdd={(groupIds) => void toggle(item.symbol, groupIds)}
                      />
                    </SplitButton>
                  </div>
                );
              })
            )}
          </div>
        </PopoverContent>
      </Popover>
    );
  }
  function WatchlistView() {
    const view = useUI(),
      { ui } = env;
    const activeTab =
      view.tabs.find((tab) => tab.id === view.active) ?? view.tabs[0]!;
    // effect 只依赖 visitId：切预设、切标签不算新的 visit；离开时从 latestView 读当时所在的预设与标签。
    // 开发版 StrictMode 会多发一对 enter/leave（约 0ms，同一 visit_id），线上没有。
    const [visitId] = useState(createWatchlistVisitId),
      latestView = useRef({ preset: view.preset, tab: activeTab.kind });
    latestView.current = { preset: view.preset, tab: activeTab.kind };
    useEffect(() => {
      const startedAt = Date.now();
      track("watchlist", "view.enter", {
        visit_id: visitId,
        preset: view.preset,
        tab: activeTab.kind,
      });
      return () => {
        // 一个 visit 对应一次连续挂载；离开时补报时长，查询侧可按 visit_id 聚合会话使用。
        track("watchlist", "view.leave", {
          visit_id: visitId,
          duration_ms: Math.max(0, Date.now() - startedAt),
          ...latestView.current,
        });
      };
    }, [visitId]);
    const isHome = activeTab.kind === "home";
    const splitList =
      view.preset !== "six-grid" && view.preset !== "multi-column";
    const miniWindowOpen = useSyncExternalStore(
      env.miniWindow.subscribe,
      env.miniWindow.getSnapshot,
    );
    const toolbarRef = useRef<HTMLDivElement>(null),
      presetsRef = useRef<HTMLDivElement>(null),
      intervalsRef = useRef<HTMLDivElement>(null),
      indicatorsRef = useRef<HTMLDivElement>(null),
      adjustRef = useRef<HTMLDivElement>(null),
      engineRef = useRef<HTMLDivElement>(null),
      overlayRef = useRef<HTMLDivElement>(null);
    const [collapseSearch, setCollapseSearch] = useState(false),
      [collapseIntervals, setCollapseIntervals] = useState(false);
    // 拖拽出来的面板尺寸只存在本组件里，按预设各记一份（主分栏、行情分栏的右栏比例，列表、多栏的底部面板高度），
    // 详情标签的左右分栏全部标签共用一份。自选页内切预设、切详情标签、切分组都保留；
    // 离开自选页时本组件卸载，下次进来全部回到默认。不要挪进 ui-state 或偏好，否则会跨页面留存。
    const [splitRatios, setSplitRatios] = useState<Partial<Record<string, number>>>({}),
      [detailSplitRatio, setDetailSplitRatio] = useState(
        DEFAULT_DETAIL_SPLIT_RATIO,
      ),
      [panelHeights, setPanelHeights] = useState<Partial<Record<string, number>>>({});
    const [mainPanes, setMainPanes] = useState<SplitPanes>(OPEN_SPLIT_PANES);
    const [selection, selectOption] = useChartSelection({
      preset: view.preset,
      tab: activeTab.kind,
      symbol: activeTab.kind === "detail" ? activeTab.symbol : null,
    });
    const [ranges, setRanges] = useState<
      Partial<
        Record<string, Partial<Record<StockInterval, StockChartCandleRange>>>
      >
    >({});
    const [panelOpen, setPanelOpen] = useState(true);
    const panelHeight = panelHeights[view.preset] ?? null,
      setPanelHeight = (height: number) =>
        setPanelHeights((previous) => ({ ...previous, [view.preset]: height }));
    // 复权与图表基座都全局一份、只管 K 线：主分栏右侧的几张 K 线与六宫格各格的选择器放在这里的周期 / 指标旁。
    // 六宫格选分时时不给；主分栏只在右侧露出（有指标入口）时给。复权另受是否开放限制。
    const showEngine =
      view.preset === "six-grid"
        ? view.gridInterval !== "intraday"
        : view.preset === "primary-split" && mainPanes.right;
    const showAdjust = CANDLE_ADJUST_SELECTABLE && showEngine;
    // 叠加入口同放这一行：六宫格各格是不同的股票，只管「全部股票」；主分栏右侧是当前选中那只，K 线三张图读 K 线那套。
    const showOverlay =
      view.preset === "six-grid" ||
      (view.preset === "primary-split" && mainPanes.right);
    const chartProps: LayoutCharts = {
      selection,
      ranges: ranges[view.preset] ?? {},
      onRange: (interval, range) =>
        setRanges((previous) => ({
          ...previous,
          [view.preset]: { ...previous[view.preset], [interval]: range },
        })),
      onSelect: selectOption,
    };
    useEffect(() => {
      // 小图只随预设开关：切到详情标签时保留已加载的小图，切回主页直接显示，不重新占位重拉。
      runtime.setSmallCharts(splitList);
      runtime.setDetailSymbol(
        activeTab.kind === "detail" ? activeTab.symbol : null,
      );
    }, [isHome, splitList, activeTab]);
    useEffect(() => {
      layout.cancel();
    }, [view.preset, view.active]);
    const messages = useMessages(scope),
      { t } = messages;
    const locale = messages.locale();
    useLayoutEffect(() => {
      runtime.setLocale(locale);
    }, [locale, runtime]);
    const accountKey = useAccountSync(env);
    const detailSymbol = activeTab.kind === "detail" ? activeTab.symbol : null;
    // 整页只取不随报价变化的字段：一批报价不让整页重渲染，行与详情各自订阅自己用到的那一只。
    const state = useRuntimeSelector(
      (value) => ({
        account: value.account,
        loading: value.loading,
        loaded: value.loaded,
        error: value.error,
        sort: value.sort,
        activeSymbol: value.activeSymbol,
        activeGroupId: value.activeGroupId,
        activeGroup: value.activeGroup,
        columnConfig: value.columnConfig,
        empty: !value.visibleItems.length,
        activeName:
          findWatchlistItem(value.items, value.activeSymbol)?.name ?? null,
        detailName: findWatchlistItem(value.items, detailSymbol)?.name,
      }),
      shallowEqual,
    );
    const sortedItems = useRuntimeSelector(
      (value) => selectEntries(value.sortedItems),
      sameEntries,
    );
    const viewport = useRef<HTMLDivElement | null>(null),
      table = useRef<HTMLTableElement>(null);
    // 一张列表共用一个可视区观察器：离可视区远的行先不建小图（见 createRowVisibility）。
    // 视口卸下时 connect(null) 断开观察器，各行卸下时自己撤销登记，不另设释放。
    const [visibility] = useState(createRowVisibility);
    // 列表可视区宽度只给空态提示定宽；可视区随预设与账号切换挂卸，用回调 ref 跟着元素观察。
    const [viewportWidth, setViewportWidth] = useState(0),
      viewportObserver = useRef<ResizeObserver>();
    const viewportRef = useCallback((el: HTMLDivElement | null) => {
      viewport.current = el;
      visibility.connect(el);
      viewportObserver.current?.disconnect();
      viewportObserver.current = undefined;
      if (!el) return;
      const observer = new ResizeObserver(() => setViewportWidth(el.clientWidth));
      observer.observe(el);
      viewportObserver.current = observer;
    }, []);
    const columnConfig = useMemo(
      () => state.columnConfig ?? defaultListColumnConfig(),
      [state.columnConfig],
    );
    const columnDefinitions = useMemo(
      () => visibleListColumns(columnConfig),
      [columnConfig],
    );
    const manualColumnIds = useMemo(
      () => Object.keys(columnConfig.widths),
      [columnConfig.widths],
    );
    const persistColumnLayout = useCallback(
      (next: { order: string[]; widths: Record<string, number> }) => {
        runtime.setColumnConfig(
          updateListColumnLayout(columnConfig, next.order, next.widths),
        );
      },
      [columnConfig, runtime],
    );
    const layout = useMemo(
      () =>
        createWatchlistColumns(
          columnDefinitions,
          () => table.current,
          persistColumnLayout,
          manualColumnIds,
        ),
      [columnDefinitions, manualColumnIds, persistColumnLayout],
    );
    useEffect(() => () => layout.dispose(), [layout]);
    const layoutVersion = useSyncExternalStore(layout.subscribe, layout.getSnapshot);
    const setHeatColumn = useCallback((id: string | null) => {
      const el = table.current;
      if (!el) return;
      if (id) el.dataset.heatColumn = id;
      else delete el.dataset.heatColumn;
    }, []);
    const [target, setTarget] = useState<Pick<
      WatchlistItem,
      "symbol" | "name"
    > | null>(null);
    const deleteTrigger = useRef<HTMLElement | null>(null);
    // 批量管理的选择态只属于这次列表界面，不进 runtime：切账号、分组、布局或离开主页即退出。
    // 只在列表类布局（列表、主分栏、行情分栏）里可用；多栏与六宫格没有勾选列。
    const [selecting, setSelecting] = useState(false),
      [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set()),
      [batchOpen, setBatchOpen] = useState(false),
      [batchListEnd, setBatchListEnd] = useState(false),
      [batchDeleting, setBatchDeleting] = useState(false);
    const batchAvailable = isHome && splitList;
    useLayoutEffect(() => {
      setSelecting(false);
      setSelected(new Set());
      setBatchOpen(false);
    }, [accountKey, state.activeGroupId, view.preset, isHome]);
    const { showNotice } = useShellNotice();
    useLayoutEffect(() => setTarget(null), [accountKey]);
    useEffect(() => {
      const stop = runtime.show(() => {
        const rect = viewport.current?.getBoundingClientRect();
        if (!rect) return [];
        return [
          ...(table.current?.querySelectorAll<HTMLElement>("tr[data-symbol]") ??
            []),
        ]
          .filter((row) => {
            const box = row.getBoundingClientRect();
            return box.bottom > rect.top && box.top < rect.bottom;
          })
          .map((row) => row.dataset.symbol!);
      });
      return () => {
        stop();
        layout.cancel();
      };
    }, [accountKey]);
    useEffect(() => () => layout.dispose(), []);
    const gesture = layout.active() !== null;
    // 表头在加载完成、换语言、换排序（多出方向箭头）与手势结束时量一次。表体各行自己量（见 ListRow）：
    // 挂载时、文字形状变了（报价带来的位数变化、换语言）与手势结束时，不在每批报价后整表重量。
    useLayoutEffect(() => {
      const head = table.current?.tHead;
      if (state.loading || gesture || !head) return;
      measureCells(head, layout);
    }, [columnConfig, state.loading, messages.locale(), state.sort, gesture]);
    useLayoutEffect(() => {
      const measure = () => {
        const el = toolbarRef.current;
        if (!el || !presetsRef.current) return;
        const style = getComputedStyle(el),
          gap = parseFloat(style.columnGap) || 0;
        // 周期组与指标入口同在右侧操作区：六宫格的周期组宽度要连同操作区内的间距一起扣掉。
        const actions =
          intervalsRef.current?.parentElement ??
          indicatorsRef.current?.parentElement ??
          adjustRef.current?.parentElement ??
          engineRef.current?.parentElement ??
          overlayRef.current?.parentElement;
        const actionGap = actions
          ? parseFloat(getComputedStyle(actions).columnGap) || 0
          : 0;
        const intervalWidth =
          view.preset === "six-grid"
            ? (intervalsRef.current?.getBoundingClientRect().width ?? 0) +
              actionGap
            : 0;
        const available =
          el.clientWidth -
          parseFloat(style.paddingLeft) -
          parseFloat(style.paddingRight) -
          presetsRef.current.getBoundingClientRect().width -
          (indicatorsRef.current?.getBoundingClientRect().width ?? 0) -
          (adjustRef.current
            ? adjustRef.current.getBoundingClientRect().width + actionGap
            : 0) -
          (engineRef.current
            ? engineRef.current.getBoundingClientRect().width + actionGap
            : 0) -
          (overlayRef.current
            ? overlayRef.current.getBoundingClientRect().width + actionGap
            : 0) -
          intervalWidth -
          gap * 2;
        setCollapseSearch(
          available <
            parseFloat(
              style.getPropertyValue("--watchlist-toolbar-search-min-width"),
            ),
        );
        setCollapseIntervals(
          view.preset === "six-grid" &&
            available <
              parseFloat(
                style.getPropertyValue("--watchlist-toolbar-search-icon-width"),
              ),
        );
      };
      const observer = new ResizeObserver(measure);
      for (const el of [
        toolbarRef.current,
        presetsRef.current,
        intervalsRef.current,
        indicatorsRef.current,
        adjustRef.current,
        engineRef.current,
        overlayRef.current,
      ])
        if (el) observer.observe(el);
      measure();
      return () => observer.disconnect();
    }, [
      isHome,
      view.preset,
      mainPanes.right,
      showAdjust,
      showEngine,
      showOverlay,
      messages.locale(),
    ]);
    const selectExtra = selecting ? SELECT_COLUMN_WIDTH : 0;
    // 列几何只随列布局版本与勾选列变：表头与各行共用一份，行的 memo 才不被每次渲染的新对象打破。
    const geometry = useMemo<ListGeometry>(() => {
      const columns = layout.columns(),
        active = layout.active();
      const style = (column: ListColumn) => {
        const value = layout.style(column);
        // 勾选列钉在最左，原有固定列的 sticky 偏移整体右移一个勾选列宽。
        return selectExtra && column.fixed && value["left"]
          ? { ...value, left: `${parseFloat(value["left"]) + selectExtra}px` }
          : value;
      };
      const className = (column: ListColumn) =>
        [
          column.fixed ? "is-fixed" : "is-movable",
          active?.kind === "reorder" && active.id === column.id
            ? "is-dragging"
            : "",
          column.id === "change_rate" ||
          (column.kind === "detail" && column.detail.heat)
            ? "is-heat-column"
            : "",
          column.kind === "chart"
            ? "text-center"
            : column.id === "symbol" || column.id === "name"
              ? "text-left"
              : "text-right",
        ].join(" ");
      return {
        columns,
        style: Object.fromEntries(columns.map((column) => [column.id, style(column)])),
        className: Object.fromEntries(
          columns.map((column) => [column.id, className(column)]),
        ),
        gesture: active !== null,
      };
    }, [layout, layoutVersion, selectExtra]);
    // 行的回调引用保持稳定（只用 setState 与 ref），否则每次整页渲染都会让全部行重渲染。
    const toggleSelected = useCallback(
      (symbol: string) =>
        setSelected((previous) => {
          const next = new Set(previous);
          if (!next.delete(symbol)) next.add(symbol);
          return next;
        }),
      [],
    );
    const focusList = useCallback(
      () => viewport.current?.focus({ preventScroll: true }),
      [],
    );
    // 主体变更的首帧不展示上个主体的列表；不依赖 effect 的时间才遮住旧数据。
    if (state.account !== accountKey) return null;
    const { columns } = geometry,
      active = layout.active();
    // 已选只认当前显示的行：轮询或其它入口删掉的行自然不再算在内。
    const chosen = selecting
      ? sortedItems.filter((item) => selected.has(item.symbol))
      : [];
    const allChosen =
      sortedItems.length > 0 && chosen.length === sortedItems.length;
    const toggleAll = () =>
      setSelected(
        allChosen ? new Set() : new Set(sortedItems.map((item) => item.symbol)),
      );
    const exitSelecting = () => {
      setSelecting(false);
      setSelected(new Set());
    };
    const cellStyle = (column: ListColumn) => geometry.style[column.id];
    const columnClass = (column: ListColumn) => geometry.className[column.id];
    const start = (
      event: PointerEvent<HTMLElement>,
      column: ListColumn,
      kind: "resize" | "reorder",
    ) => {
      setHeatColumn(null);
      // React synthetic currentTarget 不传入异步过程；共用控制器只保留真实捕获元素。
      layout.start(
        {
          button: event.button,
          clientX: event.clientX,
          pointerId: event.pointerId,
          currentTarget: event.currentTarget,
          preventDefault: () => event.preventDefault(),
          stopPropagation: () => event.stopPropagation(),
        } as unknown as globalThis.PointerEvent,
        column,
        kind,
      );
    };
    function listKey(event: KeyboardEvent) {
      if (
        !["ArrowDown", "ArrowUp"].includes(event.key) ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        event.target instanceof HTMLInputElement
      )
        return;
      // 选择态下点行只切勾选、不切详情，上下键同样不切。
      if (selecting) return;
      event.preventDefault();
      runtime.selectAdjacent(event.key === "ArrowDown" ? 1 : -1);
      requestAnimationFrame(() =>
        table.current
          ?.querySelector<HTMLElement>("tr.is-active")
          ?.scrollIntoView({ block: "nearest" }),
      );
    }
    const confirmBatch = async () => {
      const owner = runtime.getSnapshot(),
        symbols = chosen.map((item) => item.symbol);
      setBatchOpen(false);
      if (!symbols.length) return;
      setBatchDeleting(true);
      try {
        const { removed, failed, unauthorized } = await runtime.removeMany(symbols);
        // 账号、连接或页面已换代时，旧操作的结果提示不能落到新界面。
        const current = runtime.getSnapshot();
        if (
          current.account !== owner.account ||
          current.generation !== owner.generation
        )
          return;
        if (!failed.length) {
          exitSelecting();
          // 按实际删掉的计数：正在单只删除或已不在自选的代码被跳过，不算进来；全被跳过时不提示。
          if (removed)
            showNotice(
              "success",
              t("deletion.batch.done", { count: messages.n(removed) }, removed),
              { page: true },
            );
          return;
        }
        // 成功的已移出列表；失败的留在选择态里保持勾选，再点「删除已选」即重试。
        setSelected(new Set(failed));
        showNotice(
          "error",
          unauthorized
            ? t("deletion.loginRequired")
            : t("deletion.batch.partial", { count: messages.n(failed.length) }, failed.length),
          { page: true },
        );
      } finally {
        setBatchDeleting(false);
      }
    };
    const confirmDelete = async () => {
      const owner = runtime.getSnapshot();
      const item = target;
      setTarget(null);
      if (!item) return;
      try {
        await runtime.mutate(item.symbol, false);
      } catch (error) {
        // 账号、连接或页面已换代时，旧操作的失败提示也不能落到新界面。
        const current = runtime.getSnapshot();
        if (
          current.account !== owner.account ||
          current.generation !== owner.generation
        )
          return;
        showNotice(
          "error",
          t(
            error instanceof WatchlistError && error.kind === "unauthorized"
              ? "deletion.loginRequired"
              : "deletion.failed",
          ),
          // 删除失败的提示用 page 模式。
          { page: true },
        );
      }
    };
    // 用覆盖式滚动条，表格比可视区宽时另有横向条；视口自带 tabIndex=0，是列表的键盘焦点容器，
    // 按键挂在根上，视口、表格与行内按钮的按键都冒泡到这里。列拖动的自动横滚按 data-scroll-area-viewport 找视口。
    const listTable = (
      <ScrollArea
        scrollbars="both"
        viewportRef={viewportRef}
        className="min-h-0 flex-1"
        viewportClassName="outline-none focus-visible:soft-ring-active"
        onKeyDown={listKey}
      >
        <div className="w-full min-w-0 pb-4">
          <table
            ref={table}
            onClickCapture={(event) => layout.click(event.nativeEvent)}
            onPointerOver={(event) => {
              if (active) return;
              const id = (event.target as HTMLElement).closest<HTMLElement>(
                "[data-column-id]",
              )?.dataset.columnId;
              setHeatColumn(id && HEAT_COLUMN_IDS.has(id) ? id : null);
            }}
            onPointerLeave={() => setHeatColumn(null)}
            className="watchlist-list-table table-fixed border-collapse text-sm"
            style={{
              width: layout.totalWidth() + selectExtra,
              minWidth: layout.totalWidth() + selectExtra,
            }}
          >
            <colgroup>
              {selecting && <col style={{ width: SELECT_COLUMN_WIDTH }} />}
              {columns.map((column) => (
                <col
                  key={column.id}
                  style={{ width: layout.width(column.id) }}
                />
              ))}
            </colgroup>
            <thead className="watchlist-sticky-head text-xs text-muted-foreground">
              <tr>
                {selecting && (
                  <th
                    scope="col"
                    className="watchlist-column-cell is-fixed px-[5px] py-1"
                    style={{ left: 0 }}
                  >
                    <SelectBox
                      checked={allChosen}
                      disabled={!sortedItems.length || batchDeleting}
                      label={t(allChosen ? "deletion.batch.clearAll" : "deletion.batch.selectAll")}
                      onChange={toggleAll}
                    />
                  </th>
                )}
                {columns.map((column) => (
                  <th
                    key={column.id}
                    scope="col"
                    className={`watchlist-column-cell watchlist-column-header px-[5px] py-1 font-medium ${columnClass(column)}`}
                    style={cellStyle(column)}
                    data-column-id={column.id}
                    aria-sort={watchlistAriaSort(state.sort, columnSortKey(column))}
                    // 选择态下不拖列：拖动的边界与自动横滚按固定列总宽算，不含勾选列。
                    onPointerDown={(event) => {
                      if (!selecting) start(event, column, "reorder");
                    }}
                    onClick={
                      columnSortKey(column)
                        ? sortCellClick(() => runtime.toggleSort(columnSortKey(column)!))
                        : undefined
                    }
                  >
                    {/* 拖动换序后的尾随点击由表格上的 layout.click 捕获拦下，不会误触排序。 */}
                    {columnSortKey(column) ? (
                      <SortHeader
                        sortKey={columnSortKey(column)!}
                        label={t(column.labelKey)}
                        measureColumn={column.id}
                      />
                    ) : (
                      <span
                        className="block truncate"
                        data-measure-column={column.id}
                      >
                        {t(column.labelKey)}
                      </span>
                    )}
                    <span
                      className="watchlist-column-resizer"
                      role="separator"
                      tabIndex={0}
                      aria-orientation="vertical"
                      aria-label={t("columnInteraction.resize", {
                        name: t(column.labelKey),
                      })}
                      aria-valuemin={column.min}
                      aria-valuemax={column.max}
                      aria-valuenow={layout.width(column.id)}
                      onPointerDown={(event) => {
                        if (!selecting) start(event, column, "resize");
                      }}
                      onKeyDown={(event) =>
                        layout.resizeKey(event.nativeEvent, column)
                      }
                    />
                  </th>
                ))}
              </tr>
            </thead>
            <DeleteMenu onDelete={(item) => {
              deleteTrigger.current = viewport.current;
              setTarget({ symbol: item.symbol, name: formatWatchlistName(item.name, item.symbol) });
            }} onBatchSelect={batchDeleting ? undefined : (item) => {
              // 删除中不给这一项（不能改选）。
              setSelecting(true);
              setSelected((previous) => new Set(previous).add(item.symbol));
            }} onCloseAutoFocus={(event) => { if (target) event.preventDefault(); }}>
            <tbody>
              {state.loading ? (
                Array.from({ length: 5 }, (_, index) => (
                  <tr
                    key={index}
                    className="border-b border-border/40 last:border-0"
                  >
                    {selecting && (
                      <td
                        className="watchlist-column-cell is-fixed px-[5px] py-1"
                        style={{ left: 0 }}
                      />
                    )}
                    {columns.map((col) => (
                      <td
                        key={col.id}
                        className={`watchlist-column-cell px-[5px] py-1 ${columnClass(col)}`}
                        style={cellStyle(col)}
                      >
                        <div
                          className={`max-w-full animate-pulse rounded-md bg-muted ${col.kind === "chart" ? "h-6 w-full" : "h-4 w-16"}`}
                        />
                      </td>
                    ))}
                  </tr>
                ))
              ) : state.error ? (
                <tr>
                  <td
                    colSpan={columns.length + (selecting ? 1 : 0)}
                    className="overflow-hidden px-[5px] py-12 text-center"
                  >
                    <IconAlertCircle className="mx-auto size-8 text-destructive" />
                    <h2 className="mt-3 text-sm font-semibold">
                      {t("errorTitle")}
                    </h2>
                    <p className="mt-1 text-xs text-muted-foreground">
                      {t("errorMessage")}
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-4"
                      onClick={() => void runtime.load()}
                    >
                      {t("retry")}
                    </Button>
                  </td>
                </tr>
              ) : state.empty ? (
                <tr>
                  <td
                    colSpan={columns.length + (selecting ? 1 : 0)}
                    className="py-12 text-sm text-muted-foreground"
                  >
                    {/* 表格比可视区宽：提示钉在可视区左缘、按可视区宽度居中，否则会居中到滚动区外。 */}
                    <div
                      className="sticky left-0 flex flex-col items-center gap-1 px-4 text-center"
                      style={viewportWidth ? { width: viewportWidth } : undefined}
                    >
                      <p>{state.activeGroup ? t("groups.empty") : t("empty")}</p>
                      {!state.activeGroup && !isSignedInAccount(state.account) && (
                        <p className="text-xs text-muted-foreground">
                          {t("localEmptyHint")}
                        </p>
                      )}
                    </div>
                  </td>
                </tr>
              ) : (
                sortedItems.map((item) => (
                  <ListRow
                    key={item.symbol}
                    symbol={item.symbol}
                    layout={layout}
                    geometry={geometry}
                    selecting={selecting}
                    checked={selected.has(item.symbol)}
                    batchDeleting={batchDeleting}
                    visibility={visibility}
                    onToggleSelected={toggleSelected}
                    onFocusList={focusList}
                  />
                ))
              )}
            </tbody>
            </DeleteMenu>
          </table>
        </div>
      </ScrollArea>
    );
    return (
      <main className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {isHome && (
          <div
            ref={toolbarRef}
            className="watchlist-toolbar text-foreground"
          >
            <SecuritySearch collapsed={collapseSearch} />
            <div
              role="group"
              ref={presetsRef}
              aria-label={t("presets.menu")}
              className="flex shrink-0 items-center gap-1.5"
            >
              <div className="watchlist-preset-group">
              {PRESETS.map((preset) => (
                <Tooltip key={preset.id}>
                  <TooltipTrigger asChild>
                    <Button
                      size="icon-2xs"
                      variant={
                        view.preset === preset.id ? "secondary" : "ghost"
                      }
                      aria-label={t(preset.labelKey)}
                      aria-pressed={view.preset === preset.id}
                      onClick={() => ui.preset(preset.id)}
                    >
                      <svg
                        viewBox="0 0 28 24"
                        fill="none"
                        stroke="currentColor"
                        strokeWidth="2"
                        aria-hidden="true"
                        focusable="false"
                      >
                        <rect x="1" y="3" width="26" height="18" />
                        <path d={preset.iconPath} />
                      </svg>
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="bottom">
                    {t(preset.labelKey)}
                  </TooltipContent>
                </Tooltip>
              ))}
              </div>
              <span aria-hidden="true" className="watchlist-toolbar-divider" />
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    size="icon-xs"
                    variant={miniWindowOpen ? "secondary" : "ghost"}
                    aria-label={t("miniWindow.open")}
                    aria-pressed={miniWindowOpen}
                    // 小窗已开时叫到最前，不开第二个（见 createMiniWindowState）
                    onClick={env.miniWindow.open}
                  >
                    <IconPictureInPicture aria-hidden="true" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="bottom">
                  {t("miniWindow.open")}
                </TooltipContent>
              </Tooltip>
              {view.preset !== "six-grid" && view.preset !== "multi-column" && (
                <ColumnPicker
                  columns={listColumns}
                  hidden={new Set(columnConfig.hidden)}
                  onToggle={(id, visible) =>
                    runtime.setColumnConfig(
                      setListColumnHidden(columnConfig, id, !visible),
                    )
                  }
                />
              )}
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {view.preset === "six-grid" && (
                <div
                  ref={intervalsRef}
                  role="group"
                  aria-label={t("grid.intervalLabel")}
                  className={
                    "watchlist-toolbar-intervals flex items-center gap-1 " +
                    (collapseIntervals ? "is-collapsed" : "")
                  }
                  aria-hidden={collapseIntervals || undefined}
                >
                  {INTERVALS.map((interval) => (
                    <Button
                      key={interval}
                      size="2xs"
                      variant={
                        view.gridInterval === interval ? "secondary" : "ghost"
                      }
                      aria-pressed={view.gridInterval === interval}
                      onClick={() => ui.gridInterval(interval)}
                    >
                      {t("grid.intervals." + interval)}
                    </Button>
                  ))}
                </div>
              )}
              {view.preset === "six-grid" && collapseIntervals && (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="2xs"
                      aria-label={t("grid.intervalLabel")}
                    >
                      {t("grid.intervals." + view.gridInterval)}
                      <IconChevronDown className="size-3" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuRadioGroup
                      value={view.gridInterval}
                      onValueChange={(value) => {
                        if (INTERVALS.includes(value as never))
                          ui.gridInterval(value as typeof view.gridInterval);
                      }}
                    >
                      {INTERVALS.map((interval) => (
                        <DropdownMenuRadioItem key={interval} value={interval}>
                          {t("grid.intervals." + interval)}
                        </DropdownMenuRadioItem>
                      ))}
                    </DropdownMenuRadioGroup>
                  </DropdownMenuContent>
                </DropdownMenu>
              )}
              {showOverlay && (
                <div ref={overlayRef} className="flex shrink-0">
                  <ChartOverlayMenu
                    symbol={view.preset === "six-grid" ? undefined : state.activeSymbol ?? undefined}
                    interval={view.preset === "six-grid" ? view.gridInterval : "1d"}
                  />
                </div>
              )}
              {showAdjust && (
                <div ref={adjustRef} className="flex shrink-0">
                  <CandleAdjustMenu />
                </div>
              )}
              {showEngine && (
                <div ref={engineRef} className="flex shrink-0">
                  <ChartEngineMenu />
                </div>
              )}
              {(view.preset === "six-grid" ||
                (view.preset === "primary-split" && mainPanes.right)) && (
                <>
                  {(showAdjust || showEngine || showOverlay) && (
                    <span aria-hidden="true" className="watchlist-toolbar-divider" />
                  )}
                  <div ref={indicatorsRef} className="flex shrink-0">
                    <IndicatorPanel
                      selection={selection}
                      scope={
                        view.preset === "six-grid"
                          ? view.gridInterval === "intraday"
                            ? "intraday"
                            : "kline"
                          : "all"
                      }
                      maSettings={false}
                      onSelect={selectOption}
                    />
                  </div>
                </>
              )}
            </div>
            {state.loading && (
              <span className="sr-only" role="status">
                {t("loading")}
              </span>
            )}
          </div>
        )}
        {isHome &&
          (selecting ? (
            <div
              className="watchlist-group-bar scrollbar-none"
              role="toolbar"
              aria-label={t("deletion.batch.manage")}
            >
              <span
                role="status"
                className="shrink-0 px-1 text-xs font-medium tabular-nums text-primary"
              >
                {t("deletion.batch.selected", { count: messages.n(chosen.length) }, chosen.length)}
              </span>
              <Button
                size="2xs"
                variant="ghost"
                className="shrink-0"
                disabled={!sortedItems.length || batchDeleting}
                onClick={toggleAll}
              >
                {t(allChosen ? "deletion.batch.clearAll" : "deletion.batch.selectAll")}
              </Button>
              <div className="ml-auto flex shrink-0 items-center gap-1">
                <BatchGroupMenu symbols={chosen.map((item) => item.symbol)} disabled={batchDeleting} />
                <Button
                  size="2xs"
                  variant="ghost"
                  disabled={batchDeleting}
                  onClick={exitSelecting}
                >
                  {/* 加入分组即时生效、不需要撤销，退出批量管理叫「完成」而不是「取消」。 */}
                  {t("deletion.batch.finish")}
                </Button>
                <Button
                  size="2xs"
                  variant="destructive"
                  disabled={!chosen.length || batchDeleting}
                  onClick={() => {
                    setBatchListEnd(false);
                    setBatchOpen(true);
                  }}
                >
                  {t(batchDeleting ? "deletion.batch.deleting" : "deletion.batch.delete")}
                </Button>
              </div>
            </div>
          ) : (
            <GroupBar
              actions={
                view.preset === "multi-column" ? undefined : batchAvailable ? (
                  <Button
                    size="2xs"
                    variant="ghost"
                    disabled={!state.loaded || !sortedItems.length}
                    onClick={() => setSelecting(true)}
                  >
                    <IconListCheck />
                    {t("deletion.batch.manage")}
                  </Button>
                ) : (
                  // 禁用的按钮收不到指针事件，提示挂在外层可聚焦的 span 上。
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <span tabIndex={0} className="inline-flex rounded-md soft-ring focus-visible:soft-ring-active">
                        <Button size="2xs" variant="ghost" disabled>
                          <IconListCheck />
                          {t("deletion.batch.manage")}
                        </Button>
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="bottom">
                      {t("deletion.batch.unavailable")}
                    </TooltipContent>
                  </Tooltip>
                )
              }
            />
          ))}
        {activeTab.kind === "market" ? (
          <MarketView />
        ) : activeTab.kind === "detail" ? (
          <Detail
            symbol={activeTab.symbol}
            name={formatWatchlistName(
              state.detailName ?? activeTab.name,
              activeTab.symbol,
            )}
            splitRatio={detailSplitRatio}
            onSplitRatio={setDetailSplitRatio}
          />
        ) : view.preset === "six-grid" ? (
          <Grid {...chartProps} />
        ) : view.preset === "multi-column" ? (
          <>
            <MultiColumn
              onDelete={(item, focus) => {
                deleteTrigger.current = focus;
                setTarget({
                  symbol: item.symbol,
                  name: formatWatchlistName(item.name, item.symbol),
                });
              }}
              onMenuCloseAutoFocus={(event) => {
                if (target) event.preventDefault();
              }}
            />
            <BottomPanel
              key="multi-column"
              {...chartProps}
              open={panelOpen}
              setOpen={setPanelOpen}
              height={panelHeight}
              setHeight={setPanelHeight}
            />
          </>
        ) : view.preset === "list" ? (
          <>
            <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
              {listTable}
            </div>
            <BottomPanel
              key="list"
              {...chartProps}
              open={panelOpen}
              setOpen={setPanelOpen}
              height={panelHeight}
              setHeight={setPanelHeight}
            />
          </>
        ) : (
          <Split
            left={listTable}
            minimum={
              view.preset === "primary-split"
                ? Math.max(layout.fixedWidth(), WATCHLIST_PRIMARY_SPLIT_LEFT_MIN_WIDTH)
                : layout.fixedWidth()
            }
            rightMinimum={
              view.preset === "primary-split"
                ? WATCHLIST_QUAD_MIN_WIDTH
                : WATCHLIST_RIGHT_MIN_WIDTH
            }
            ratio={
              view.preset === "primary-split"
                ? splitRatios[view.preset]
                : (splitRatios[view.preset] ?? DEFAULT_SPLIT_RATIO)
            }
            defaultLeftWidth={
              view.preset === "primary-split"
                ? WATCHLIST_PRIMARY_SPLIT_DEFAULT_LEFT_WIDTH
                : undefined
            }
            onRatio={(ratio) =>
              setSplitRatios((previous) => ({
                ...previous,
                [view.preset]: ratio,
              }))
            }
            panes={mainPanes}
            onPanesChange={setMainPanes}
            rightClassName="watchlist-detail-region relative isolate bg-background text-sm"
            right={
              state.activeSymbol ? (
                view.preset === "market-split" ? (
                  <MarketDetail
                    symbol={state.activeSymbol}
                    name={state.activeName}
                    {...chartProps}
                  />
                ) : (
                  <QuadDetail
                    symbol={state.activeSymbol}
                    name={formatWatchlistName(
                      state.activeName,
                      state.activeSymbol,
                    )}
                    {...chartProps}
                  />
                )
              ) : (
                <div className="flex h-full items-center justify-center px-6 text-center text-sm text-muted-foreground">
                  {t("detail.noSelection")}
                </div>
              )
            }
          />
        )}
        <Dialog open={batchOpen} onOpenChange={setBatchOpen}>
          <DialogContent className="max-w-[320px]">
            <DialogHeader className="text-center sm:text-center">
              <DialogTitle>
                {t("deletion.batch.title", { count: messages.n(chosen.length) }, chosen.length)}
              </DialogTitle>
              <DialogDescription>{t("deletion.batch.description")}</DialogDescription>
            </DialogHeader>
            {/* 每行固定 20px、行距 4px，最多露出 5 行（5×20+4×4=116px），更多在列表内滚动。
                列表矮，静止时看不出能滚：滚动条常显，未滚到底时底部 16px 渐隐，滚到底去掉。 */}
            <ul
              className={`scrollbar-visible max-h-[116px] space-y-1 overflow-y-auto text-sm${
                chosen.length > 5 && !batchListEnd
                  ? " [mask-image:linear-gradient(to_bottom,black_calc(100%-16px),transparent)]"
                  : ""
              }`}
              onScroll={(event) => {
                const el = event.currentTarget;
                // 留 1px 容差：缩放下 scrollTop 可能是小数，差一点到不了 scrollHeight。
                setBatchListEnd(el.scrollTop + el.clientHeight >= el.scrollHeight - 1);
              }}
            >
              {chosen.map((item) => (
                <li key={item.symbol} className="flex h-5 min-w-0 gap-2">
                  <span className="truncate font-medium">
                    {formatWatchlistName(item.name, item.symbol)}
                  </span>
                  <span className="shrink-0 font-mono text-muted-foreground">
                    {formatWatchlistSymbol(item.symbol)}
                  </span>
                </li>
              ))}
            </ul>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setBatchOpen(false)}>
                {t("cancel")}
              </Button>
              <Button variant="destructive" onClick={() => void confirmBatch()}>
                {t("deletion.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
        <Dialog
          open={!!target}
          onOpenChange={(open) => {
            if (!open) setTarget(null);
          }}
        >
          <DialogContent
            className="max-w-md"
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (deleteTrigger.current?.isConnected)
                deleteTrigger.current.focus({ preventScroll: true });
            }}
          >
            <DialogHeader>
              <DialogTitle>{t("deletion.title")}</DialogTitle>
              <DialogDescription>
                {t("deletion.description", {
                  name: target?.name ?? "",
                  symbol: target ? formatWatchlistSymbol(target.symbol) : "",
                })}
              </DialogDescription>
            </DialogHeader>
            <DialogFooter>
              <Button variant="ghost" onClick={() => setTarget(null)}>
                {t("cancel")}
              </Button>
              <Button
                variant="destructive"
                onClick={() => void confirmDelete()}
              >
                {t("deletion.confirm")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </main>
    );
  }
  return function WatchlistRoot() {
    return (
      <EnvironmentContext.Provider value={env}>
        <WatchlistView />
      </EnvironmentContext.Provider>
    );
  };
}
