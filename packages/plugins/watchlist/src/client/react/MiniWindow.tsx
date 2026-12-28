/**
 * 小窗盯盘：自选列表的名称、现价、涨跌幅，底部几只大盘指数，开在一个可拖到主窗口外、默认置顶的系统小窗里。
 *
 * 小窗与自选页共用同一份运行时（列表、轮询与唯一一条行情流），只是多登记一个使用者（runtime.acquire）：
 * 自选页关了小窗照样更新，小窗关了也不停自选页的数据。
 * 顶部两个标签：「我的自选」与「市场行情」。「我的自选」的分组由小窗自己选（只在组件本地，每次打开从「全部」开始），
 * 排序跟随主窗口；小窗里不改主窗口的选中、排序与分组。
 * 双击（或聚焦后按 Enter）任一行、任一格，在主窗口打开该标的的分时详情，并把主窗口拉到前台。
 * 「我的自选」顶部是可收起的大图与一行标的信息（见 MiniChart.tsx）：单击（或上下键选中）一行把它们换成那只标的。
 * 键盘：Tab 在两个标签页与顶栏控件间循环（见 lib/mini-keys.ts），页内用方向键。
 * 挂在功能的 overlay 上而不是自选页里：主窗口切到别的页面时小窗内容不能跟着卸载。
 */
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  IconChevronDown,
  IconPinned,
  IconPinnedFilled,
  IconX,
} from "@tabler/icons-react";
import {
  Button,
  Input,
  ScrollArea,
  Tooltip,
  TooltipContent,
  TooltipTrigger,
  useFeatureActions,
} from "@ftai/plugin-sdk/app";
import {
  AuxWindow,
  focusAuxWindow,
  showMainWindow,
  track,
} from "@ftai/plugin-sdk-internal/app";
import { HOME_MARKET } from "@ftai/market-data";
import {
  EnvironmentContext,
  useEnvironment,
  useMessages,
  useAccountSync,
  useRuntimeSelector,
  type Environment,
} from "./context.tsx";
import { shallowEqual } from "./store-selector.ts";
import { useMarketQuotes, type MarketQuotes } from "./use-market-quotes.ts";
import { MiniChartPanel, type MiniChartKind } from "./MiniChart.tsx";
import {
  gridMove,
  listMove,
  MINI_STOPS,
  nextMiniStop,
  type MiniStop,
} from "../lib/mini-keys.ts";
import {
  marketBlockStatus,
  topByChangeRate,
  type MarketBlockStatus,
} from "../lib/market-overview.ts";
import {
  resolveMiniIndices,
  type ResolvedMarketCatalog,
} from "../lib/market-catalog.ts";
import {
  createWatchlistFormat,
  getChangeRateClass,
  getPriceClass,
  watchlistPriceDigits,
} from "../lib/watchlist-format.ts";
import {
  resolveWatchlistGroup,
  watchlistGroupItems,
} from "../lib/watchlist-groups.ts";
import { SortHeader, sortCellClick } from "./SortHeader.tsx";
import { sortWatchlistItems } from "../lib/watchlist-sort.ts";
import {
  replaceMiniIndex,
  searchMiniIndices,
} from "../lib/mini-index-bar.ts";
import { useMarketCatalog } from "./use-market-catalog.ts";
import { Skeleton } from "./status.tsx";

const ROW =
  "grid grid-cols-[minmax(0,1fr)_5rem_4.5rem] items-center gap-2 px-3";
const MINI_TABS = ["watchlist", "market"] as const;
/** 小窗在应用里的标识：打开、叫到最前与「在主窗口打开」都按它找。 */
const FEATURE_ID = "watchlist";
const WINDOW_NAME = "mini";
type MiniTab = (typeof MINI_TABS)[number];
/** 分组下拉里「全部」的取值；分组 id 由 runtime 生成，不会是空串。 */
const ALL_GROUPS = "";
/** 自选列表与市场格子的按键说明，经 aria-describedby 引用。id 只在小窗自己的文档里。 */
const LIST_HINT_ID = "watchlist-mini-list-hint";
const MARKET_HINT_ID = "watchlist-mini-market-hint";
/** 选中换了之后图表等这么久再跟上：按住方向键连续移动时不每一行都请求分时与日 K。 */
const CHART_FOLLOW_MS = 120;
const OPENABLE =
  "focus-ring cursor-default rounded-md hover:bg-accent";

/**
 * 在主窗口打开标的详情：切到（或新开）该标的的详情标签并设为分时，主窗口切到自选页，再拉到前台聚焦。
 * 只动详情标签，不改主窗口列表的选中、排序与分组。行与格的双击、Enter 都调它。
 */
function useOpenInMain() {
  const { ui, logger } = useEnvironment();
  const actions = useFeatureActions(FEATURE_ID);
  return (symbol: string, name: string | null) => {
    ui.openIntraday(symbol, name);
    actions.openView();
    showMainWindow().catch((error: unknown) =>
      logger.warn("show main window failed", { error }),
    );
  };
}

/**
 * 把焦点放到某个站点：页面站点落在它记住的那一行或那一格（带 data-mini-active），没有时落在容器上。
 * 站点元素都带 data-mini-stop；在 scope（小窗根节点）里找，小窗与主窗口不是同一个文档。
 */
function focusStop(scope: HTMLElement, stop: MiniStop) {
  const box = scope.querySelector<HTMLElement>(`[data-mini-stop="${stop}"]`);
  (box?.querySelector<HTMLElement>("[data-mini-active]") ?? box)?.focus();
}

/** 焦点所在的站点。不用 instanceof HTMLElement：小窗的节点属于小窗的 window，主窗口的构造函数认不出。 */
function stopOf(target: EventTarget | null): MiniStop | null {
  const element = target as { closest?: (selector: string) => Element | null } | null;
  const stop = element?.closest?.("[data-mini-stop]")?.getAttribute("data-mini-stop");
  return (MINI_STOPS as readonly string[]).includes(stop ?? "") ? (stop as MiniStop) : null;
}

/**
 * 小窗开没开：只存在于这一代插件，重启或插件热替换后不自动重开。
 * open 在小窗已开时只把它叫到最前，不开第二个。
 */
export function createMiniWindowState() {
  let open = false;
  const listeners = new Set<() => void>();
  const set = (next: boolean) => {
    if (open === next) return;
    open = next;
    track("watchlist", next ? "mini_window.open" : "mini_window.close");
    for (const listener of listeners) listener();
  };
  return {
    getSnapshot: () => open,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    open() {
      // 已开（且没在关）时交给主进程提到最前；没开时才挂载 AuxWindow 打开
      if (!focusAuxWindow(FEATURE_ID, WINDOW_NAME)) set(true);
    },
    close: () => set(false),
  };
}
export type MiniWindowState = ReturnType<typeof createMiniWindowState>;

/** 功能的 overlay：小窗打开时渲染 AuxWindow。overlay 不在自选页的上下文里，这里自己提供 Environment。 */
export function createMiniWindowOverlay(env: Environment) {
  return function WatchlistMiniWindowOverlay() {
    const open = useSyncExternalStore(
      env.miniWindow.subscribe,
      env.miniWindow.getSnapshot,
    );
    if (!open) return null;
    return (
      <EnvironmentContext.Provider value={env}>
        <MiniWindowFrame />
      </EnvironmentContext.Provider>
    );
  };
}

/** 小窗本体。置顶开关只在这一次打开里有效：每次打开重新挂载，回到置顶，不记住上次的选择。 */
function MiniWindowFrame() {
  const { miniWindow } = useEnvironment();
  const { t } = useMessages();
  const [pinned, setPinned] = useState(true);
  return (
    <AuxWindow
      featureId={FEATURE_ID}
      name={WINDOW_NAME}
      title={t("miniWindow.title")}
      size={{ width: 320, height: 480, minWidth: 260, minHeight: 420, maxWidth: 450 }}
      alwaysOnTop={pinned}
      onClose={miniWindow.close}
    >
      <MiniQuotes pinned={pinned} onPinnedChange={setPinned} />
    </AuxWindow>
  );
}

function MiniQuotes({
  pinned,
  onPinnedChange,
}: {
  pinned: boolean;
  onPinnedChange(pinned: boolean): void;
}) {
  const { runtime, miniWindow, auxDocuments } = useEnvironment();
  const messages = useMessages(),
    { t } = messages;
  const locale = messages.locale();
  useEffect(() => {
    runtime.setLocale(locale);
  }, [locale, runtime]);
  const { formatClose, formatChangeRate } = createWatchlistFormat(messages);
  // 只取小窗列表用到的几项：报价表、小图、轮询节拍与主窗口的搜索都不让小窗重渲染。
  const state = useRuntimeSelector(
    (value) => ({
      account: value.account,
      items: value.items,
      groups: value.groups,
      miniSort: value.miniSort,
      pins: value.pins,
      loading: value.loading,
      loaded: value.loaded,
      error: value.error,
    }),
    shallowEqual,
  );
  const root = useRef<HTMLDivElement>(null);
  // 自选页没开时由小窗跟随主体切换
  const accountKey = useAccountSync(useEnvironment());
  useEffect(() => runtime.acquire(), [runtime]);
  // 登记小窗的文档：主窗口隐藏而小窗可见时，轮询不能因主窗口不可见而暂停（见 index.ts 的 hidden）
  useEffect(() => {
    const doc = root.current?.ownerDocument;
    if (!doc) return;
    auxDocuments.add(doc);
    return () => {
      auxDocuments.delete(doc);
    };
  }, []);
  const [tab, setTab] = useState<MiniTab>("watchlist");
  // 小窗自己的分组选择：不写 runtime 的 activeGroupId，也不写偏好，每次打开从「全部」开始。
  const [groupId, setGroupId] = useState<string | null>(null);
  const group = resolveWatchlistGroup(state.groups, groupId);
  const items = useMemo(
    () =>
      sortWatchlistItems(
        group ? watchlistGroupItems(state.items, group) : state.items,
        state.miniSort, locale, state.pins,
      ),
    [state.items, group, state.miniSort, locale, state.pins],
  );
  const ready = !!accountKey && state.account === accountKey;
  const openInMain = useOpenInMain();
  // 顶部图表：选中的标的只在小窗本地，默认（或选中的被移出当前分组时）取列表第一行；
  // 开合与图种也只在本地，切标的、切标签都保持，关窗后下次从「展开 + 分时」开始。
  const [selected, setSelected] = useState<string | null>(null);
  const [chartOpen, setChartOpen] = useState(true);
  const [chartKind, setChartKind] = useState<MiniChartKind>("intraday");
  const toggleChartKind = () =>
    setChartKind((value) => (value === "intraday" ? "kline" : "intraday"));
  const showList = ready && !(state.loading && !state.loaded) && !(state.error && !state.loaded);
  const rows = showList ? items : [];
  const current = ready
    ? (items.find((item) => item.symbol === selected) ?? items[0] ?? null)
    : null;
  // 图表晚一拍跟上选中（见 CHART_FOLLOW_MS）；跟的那只已不在列表里（换了分组）时直接用当前选中。
  const [chartSymbol, setChartSymbol] = useState<string | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setChartSymbol(current?.symbol ?? null), CHART_FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [current?.symbol]);
  const chartItem = items.find((item) => item.symbol === chartSymbol) ?? current;
  // 「市场行情」记住的格子：切走再切回来，焦点回到原处。
  const [marketIndex, setMarketIndex] = useState(0);
  // 读屏播报：Tab 切到的标签页、左右键切到的分组。
  const [announcement, setAnnouncement] = useState("");

  // 焦点请求：切标签页要等新页面渲染出来才能聚焦，所以记下要去的站点，提交后再 focus。每次都是新对象，重复去同一站点也会执行。
  const [focusRequest, setFocusRequest] = useState<{ stop: MiniStop }>({ stop: "watchlist" });
  useEffect(() => {
    if (root.current) focusStop(root.current, focusRequest.stop);
  }, [focusRequest]);
  // 打开小窗时列表可能还在加载，焦点先落在列表容器上；行出来后挪到选中行（焦点已被挪走时不抢）。
  const hasRows = rows.length > 0;
  useEffect(() => {
    const box = root.current?.querySelector<HTMLElement>('[data-mini-stop="watchlist"]');
    if (hasRows && box && box.ownerDocument.activeElement === box) focusStop(root.current!, "watchlist");
  }, [hasRows]);
  const goTo = (stop: MiniStop) => {
    if (stop === "market") setTab("market");
    else if (stop === "watchlist" || stop === "group") setTab("watchlist");
    if (stop === "watchlist" || stop === "market") setAnnouncement(t(`miniWindow.${stop}`));
    setFocusRequest({ stop });
  };
  // Tab 在站点间循环、焦点不离开小窗；⌃Tab 与 ⌘1/⌘2（Windows 上 Ctrl+1/2）直接切标签页。
  // 挂在小窗文档上而不是根节点的 onKeyDown：焦点所在的行被移走（换分组、删自选）时落到 body，Tab 仍要能把它找回来。
  const onWindowKey = useRef<(event: globalThis.KeyboardEvent) => void>(() => {});
  onWindowKey.current = (event) => {
    if (event.key === "Tab" && !event.altKey && !event.metaKey) {
      event.preventDefault();
      if (event.ctrlKey) goTo(tab === "watchlist" ? "market" : "watchlist");
      else goTo(nextMiniStop(stopOf(event.target) ?? tab, event.shiftKey));
    } else if ((event.metaKey || event.ctrlKey) && (event.key === "1" || event.key === "2")) {
      event.preventDefault();
      goTo(event.key === "1" ? "watchlist" : "market");
    }
  };
  useEffect(() => {
    const doc = root.current?.ownerDocument;
    if (!doc) return;
    const listener = (event: globalThis.KeyboardEvent) => onWindowKey.current(event);
    doc.addEventListener("keydown", listener);
    return () => doc.removeEventListener("keydown", listener);
  }, []);

  const listViewport = useRef<HTMLDivElement>(null);
  // 自选列表：上下键直接选中（图表跟着换），空格切图种，回车在主窗口打开，左右键切分组。
  const onListKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === " ") {
      event.preventDefault();
      toggleChartKind();
    } else if (event.key === "Enter") {
      if (!current || !rows.length) return;
      event.preventDefault();
      openInMain(current.symbol, current.name);
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const ids = [null, ...state.groups.map((entry) => entry.id)];
      const at = ids.indexOf(group?.id ?? null);
      const next = ids[(at + (event.key === "ArrowRight" ? 1 : -1) + ids.length) % ids.length]!;
      setGroupId(next);
      setAnnouncement(
        t("miniWindow.groupAnnounce", {
          name: state.groups.find((entry) => entry.id === next)?.name ?? t("groups.all"),
        }),
      );
      // 原先聚焦的行可能不在新分组里，提交后重新落到新分组的选中行
      setFocusRequest({ stop: "watchlist" });
    } else {
      const options = event.currentTarget.querySelectorAll<HTMLElement>('[role="option"]');
      // PageUp/PageDown 按实际行高算一屏几行；行高读自 DOM，不另立常量与 h-7 对齐。
      const rowHeight = options[0]?.offsetHeight || 1;
      const page = Math.max(1, Math.floor((listViewport.current?.clientHeight ?? 0) / rowHeight) - 1);
      const from = current ? rows.indexOf(current) : -1;
      const next = listMove(event.key, Math.max(from, 0), rows.length, page);
      if (next === null) return;
      event.preventDefault();
      setSelected(rows[next]!.symbol);
      // 行已经在 DOM 里，直接聚焦（顺带滚进视野）；选中样式随下一次渲染跟上
      options[next]?.focus();
    }
  };
  return (
    <div
      ref={root}
      className="flex h-full select-none flex-col bg-background text-xs text-foreground"
    >
      <span id={LIST_HINT_ID} className="sr-only">
        {t("miniWindow.listHint")}
      </span>
      <span id={MARKET_HINT_ID} className="sr-only">
        {t("miniWindow.marketHint")}
      </span>
      <span aria-live="polite" className="sr-only">
        {announcement}
      </span>
      <div className="window-drag-region flex h-8 shrink-0 items-center gap-0.5 border-b border-border-subtle pl-2 pr-1">
        {/* 标签平铺、不加外框：选中的前景色加粗，其余次级色 */}
        <div
          role="tablist"
          aria-label={t("miniWindow.tabs")}
          className="window-no-drag flex shrink-0 items-center"
        >
          {MINI_TABS.map((id) => (
            <Button
              key={id}
              size="xs"
              variant={tab === id ? "secondary" : "ghost"}
              role="tab"
              aria-selected={tab === id}
              tabIndex={-1}
              onClick={() => setTab(id)}
            >
              {t(`miniWindow.${id}`)}
            </Button>
          ))}
        </div>
        {tab === "watchlist" && (
          // 原生 select 而不是 Radix 菜单：小窗由主窗口的 React 树渲染，Radix 的键盘与焦点逻辑读的是主窗口的
          // document，在小窗里方向键和首项聚焦都不对；原生控件的弹出与键盘由系统处理，也不受顶栏拖动区影响。
          <span className="window-no-drag relative flex min-w-0 items-center">
            <select
              data-mini-stop="group"
              value={group?.id ?? ALL_GROUPS}
              aria-label={t("groups.label")}
              onChange={(event) =>
                setGroupId(
                  event.target.value === ALL_GROUPS ? null : event.target.value,
                )
              }
              className="focus-ring h-6 min-w-0 cursor-default appearance-none truncate rounded-full bg-transparent pl-1.5 pr-4 text-xs font-normal text-foreground hover:bg-accent hover:text-accent-foreground"
            >
              <option value={ALL_GROUPS}>{t("groups.all")}</option>
              {state.groups.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.name}
                </option>
              ))}
            </select>
            <IconChevronDown
              className="pointer-events-none absolute right-1 size-3"
              aria-hidden="true"
            />
          </span>
        )}
        <span className="min-w-0 flex-1" />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              size="icon-xs"
              variant="ghost"
              className="window-no-drag"
              data-mini-stop="pin"
              aria-label={t("miniWindow.pin")}
              aria-pressed={pinned}
              onClick={() => onPinnedChange(!pinned)}
            >
              {pinned ? (
                <IconPinnedFilled className="size-3.5" aria-hidden="true" />
              ) : (
                <IconPinned className="size-3.5" aria-hidden="true" />
              )}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="bottom">
            {t(pinned ? "miniWindow.unpin" : "miniWindow.pin")}
          </TooltipContent>
        </Tooltip>
        <Button
          size="icon-xs"
          variant="ghost"
          className="window-no-drag"
          data-mini-stop="close"
          aria-label={t("miniWindow.close")}
          onClick={miniWindow.close}
        >
          <IconX className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      {tab === "watchlist" ? (
        <div
          role="tabpanel"
          aria-label={t("miniWindow.watchlist")}
          className="flex min-h-0 flex-1 flex-col"
        >
          {chartItem && (
            <MiniChartPanel
              item={chartItem}
              open={chartOpen}
              kind={chartKind}
              onToggleOpen={() => setChartOpen((value) => !value)}
              onToggleKind={toggleChartKind}
            />
          )}
          <div className={`${ROW} h-7 shrink-0 text-muted-foreground`}>
            <span>{t("columns.name")}</span>
            {/* 现价、涨跌幅可点排序；用小窗自己的 state.miniSort，与主窗口互不影响。 */}
            <span className="text-right" onClick={sortCellClick(() => runtime.toggleMiniSort("close"))}>
              <SortHeader mini sortKey="close" label={t("columns.close")} />
            </span>
            <span className="text-right" onClick={sortCellClick(() => runtime.toggleMiniSort("change_rate"))}>
              <SortHeader mini sortKey="change_rate" label={t("columns.change")} />
            </span>
          </div>
          <ScrollArea className="min-h-0 flex-1" viewportRef={listViewport}>
            <div
              data-mini-stop="watchlist"
              tabIndex={-1}
              role={showList && items.length ? "listbox" : undefined}
              aria-label={t("miniWindow.watchlist")}
              aria-describedby={LIST_HINT_ID}
              className="outline-none"
              onKeyDown={onListKey}
            >
            {!ready || (state.loading && !state.loaded) ? (
              <p className="px-3 py-6 text-center text-muted-foreground">
                {t("loading")}
              </p>
            ) : state.error && !state.loaded ? (
              <p className="px-3 py-6 text-center text-muted-foreground">
                {t("errorTitle")}
              </p>
            ) : !items.length ? (
              <p className="px-3 py-6 text-center text-muted-foreground">
                {t("empty")}
              </p>
            ) : (
              <>
                {items.map((item) => (
                  <div
                    key={item.symbol}
                    role="option"
                    tabIndex={-1}
                    aria-selected={item.symbol === current?.symbol}
                    aria-describedby={LIST_HINT_ID}
                    data-mini-active={item.symbol === current?.symbol ? "" : undefined}
                    onClick={() => setSelected(item.symbol)}
                    onDoubleClick={() => openInMain(item.symbol, item.name)}
                    className={`${ROW} ${OPENABLE} h-7 tabular-nums ${item.symbol === current?.symbol ? "watchlist-mini-row-selected" : ""}`}
                  >
                    <span className="truncate">{item.name ?? item.symbol}</span>
                    <span
                      className={`truncate text-right ${getPriceClass(item.close, item.change_rate)}`}
                    >
                      {formatClose(item.close, watchlistPriceDigits(item.symbol, item.type))}
                    </span>
                    <span
                      className={`truncate text-right ${getChangeRateClass(item.change_rate)}`}
                    >
                      {formatChangeRate(item.change_rate)}
                    </span>
                  </div>
                ))}
              </>
            )}
            </div>
          </ScrollArea>
          <IndexBar />
        </div>
      ) : (
        <MiniMarket active={marketIndex} onActiveChange={setMarketIndex} />
      )}
    </div>
  );
}

const EMPTY_INDEX_SYMBOLS: readonly string[] = [];

/**
 * 底部的大盘指数条，只在「我的自选」标签下挂载（切走时不再登记这几只的行情）。
 * 3 只指数由用户选（runtime 的 miniIndices，存偏好）：单击一格在上方展开 {@link IndexPicker} 换掉这一格。
 * 偏好里若存了已不在后端目录的指数（如被过滤的北交所），显示时整份换成目录默认值，不显示失效格。
 * 格子不进 Tab 循环，只用鼠标打开；面板里的键盘自己处理。
 */
function IndexBar() {
  const messages = useMessages(),
    { t } = messages;
  const { runtime } = useEnvironment();
  const catalog = useMarketCatalog();
  const openInMain = useOpenInMain();
  const stored = useRuntimeSelector((state) => state.miniIndices);
  const symbols = useMemo(
    () => (catalog ? resolveMiniIndices(stored, catalog) : EMPTY_INDEX_SYMBOLS),
    [catalog, stored],
  );
  const { formatClose, formatChangeRate } = createWatchlistFormat(messages);
  const { infos } = useMarketQuotes(symbols, { market: HOME_MARKET.id });
  const [picking, setPicking] = useState<number | null>(null);
  // 面板里选中、恢复默认或 Esc 关闭后，焦点回到打开它的那一格，不掉到 body。
  // 点面板外与 Tab 关闭不还焦点：前者焦点该去用户点的地方，后者由小窗的 Tab 循环接管。
  // 等提交后再聚焦：选中后这一格的 key 换成新代码，按钮是新挂载的。
  const bar = useRef<HTMLDivElement>(null);
  const refocusSlot = useRef<number | null>(null);
  const finish = (refocus = true) => {
    if (refocus) refocusSlot.current = picking;
    setPicking(null);
  };
  useEffect(() => {
    const slot = refocusSlot.current;
    refocusSlot.current = null;
    if (picking === null && slot !== null)
      bar.current?.querySelector<HTMLElement>(`[data-mini-index-slot="${slot}"]`)?.focus();
  }, [picking]);
  if (!catalog) {
    return (
      <div className="border-t border-border-subtle px-2 py-1.5" aria-busy="true">
        <Skeleton rows={2} />
      </div>
    );
  }
  return (
    <div className="relative shrink-0">
      {picking !== null && (
        <IndexPicker
          // 面板开着时点另一格：按格子重新挂载，输入框重新取得焦点，上一格的查询词与高亮不带过来。
          key={picking}
          catalog={catalog}
          current={symbols[picking]!}
          onPick={(symbol) => {
            // 用清洗后的格子写回，旧偏好里的失效指数（如北交所）不会被带回来。
            runtime.setMiniIndices(replaceMiniIndex(symbols, picking, symbol));
            finish();
          }}
          onReset={() => {
            runtime.setMiniIndices(catalog.miniDefaults);
            finish();
          }}
          onClose={finish}
        />
      )}
      <div ref={bar} className="grid grid-cols-3 gap-1 border-t border-border-subtle px-2 py-1.5 tabular-nums">
        {symbols.map((symbol, slot) => {
          const info = infos[symbol];
          const rate = info?.change_rate?.toNumber() ?? null;
          const name = info?.symbol_name ?? catalog.indexNames.get(symbol) ?? symbol;
          return (
            <button
              key={symbol}
              type="button"
              tabIndex={-1}
              aria-label={t("miniWindow.indexBar.change", { name })}
              aria-expanded={picking === slot}
              data-mini-index-slot={slot}
              onClick={() => setPicking((value) => (value === slot ? null : slot))}
              onDoubleClick={() => {
                finish(false);
                openInMain(symbol, name);
              }}
              className={`${OPENABLE} min-w-0 text-center ${picking === slot ? "bg-accent" : ""}`}
            >
              <div className="truncate text-muted-foreground">{name}</div>
              <div className={`truncate ${getChangeRateClass(rate)}`}>
                {info?.close
                  ? formatClose(info.close.toString(), watchlistPriceDigits(info.symbol, info.type))
                  : t("detail.placeholder")}
              </div>
              <div className={`truncate ${getChangeRateClass(rate)}`}>
                {formatChangeRate(rate)}
              </div>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/**
 * 指数条上方的搜索面板：按代码或名称在静态名称表里即时过滤（见 lib/mini-index-bar.ts）。
 * 不用 Radix 浮层：它的键盘与焦点读主窗口的 document，在小窗里不可用；面板画在小窗自己的树里，
 * 点面板外（含指数格以外的地方）关闭——点格子由格子自己切换，这里放过 data-mini-index-slot。
 */
function IndexPicker({
  catalog,
  current,
  onPick,
  onReset,
  onClose,
}: {
  catalog: ResolvedMarketCatalog;
  current: string;
  onPick(symbol: string): void;
  onReset(): void;
  /** refocus 为 false 时不把焦点还给格子（点面板外、Tab 离开）。 */
  onClose(refocus?: boolean): void;
}) {
  const { t } = useMessages();
  const id = useId();
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const options = useMemo(() => searchMiniIndices(query, catalog), [query, catalog]);
  const panel = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    input.current?.focus();
    const doc = panel.current?.ownerDocument;
    if (!doc) return;
    const listener = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (panel.current?.contains(target) || target?.closest?.("[data-mini-index-slot]")) return;
      close.current(false);
    };
    doc.addEventListener("pointerdown", listener);
    return () => doc.removeEventListener("pointerdown", listener);
  }, []);
  useEffect(() => {
    list.current
      ?.querySelector<HTMLElement>(`[data-index-option="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 输入法组字中的回车、方向键属于输入法（上屏、选候选词），不当作选中或移动高亮。
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Tab") {
      // 不拦截：小窗文档上的 Tab 循环照常移走焦点，面板随之关闭，不留一个没有焦点的面板。
      onClose(false);
    } else if (event.key === "Escape") {
      event.preventDefault();
      onClose();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      setActive((value) => Math.max(0, Math.min(options.length - 1, value + step)));
    } else if (event.key === "Enter" && options[active]) {
      event.preventDefault();
      onPick(options[active].symbol);
    }
  };
  return (
    <div
      ref={panel}
      className="absolute inset-x-1 bottom-full z-50 mb-1 flex max-h-[60vh] flex-col overflow-hidden rounded-xl border border-border bg-popover text-popover-foreground shadow-[var(--popover-shadow)]"
    >
      <div className="shrink-0 p-1">
        <Input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls={id}
          aria-autocomplete="list"
          aria-activedescendant={options[active] ? `${id}-${active}` : undefined}
          aria-label={t("miniWindow.indexBar.search")}
          placeholder={t("miniWindow.indexBar.search")}
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setActive(0);
          }}
          onKeyDown={onKeyDown}
        />
      </div>
      <div
        ref={list}
        id={id}
        role="listbox"
        aria-label={t("miniWindow.indexBar.label")}
        className="min-h-0 flex-1 overflow-y-auto px-1"
      >
        {options.length ? (
          options.map((option, index) => (
            <div
              key={option.symbol}
              id={`${id}-${index}`}
              role="option"
              aria-selected={index === active}
              data-index-option={index}
              onPointerMove={() => setActive(index)}
              onClick={() => onPick(option.symbol)}
              className={`flex h-7 cursor-default items-center justify-between gap-2 rounded-md px-2 ${index === active ? "bg-accent text-accent-foreground" : ""}`}
            >
              <span className={`truncate ${option.symbol === current ? "font-semibold" : ""}`}>
                {option.name}
              </span>
              <span className="shrink-0 text-muted-foreground tabular-nums">
                {option.symbol}
              </span>
            </div>
          ))
        ) : (
          <p aria-live="polite" className="px-2 py-4 text-center text-muted-foreground">
            {t("miniWindow.indexBar.empty")}
          </p>
        )}
      </div>
      <Button
        variant="ghost"
        size="xs"
        className="m-1 shrink-0 justify-center"
        onClick={onReset}
      >
        {t("miniWindow.indexBar.reset")}
      </Button>
    </div>
  );
}

const EMPTY_MINI_MARKET_SYMBOLS: readonly string[] = [];
const CELL =
  "flex min-w-0 flex-col items-center gap-0.5 rounded-md px-1 py-1.5 text-center tabular-nums";

/**
 * 「市场行情」标签：沪深大盘、行业板块、主题指数三块，每块三列两行（参考 Wind 盯盘小窗，配色用自己的 token）。
 * 代码与名称都从后端目录取（旧后端回退静态目录）；行情复用 useMarketQuotes（与市场页、底部指数条共用一路行情流）。
 * 不显示板块的领涨股：上游成分股接口最多给 20 只、不能翻页，挑不出整个板块真正的领涨股。
 */
function MiniMarket({
  active,
  onActiveChange,
}: {
  active: number;
  onActiveChange(index: number): void;
}) {
  const { t } = useMessages();
  const openInMain = useOpenInMain();
  const catalog = useMarketCatalog();
  const symbols = useMemo(
    () =>
      catalog
        ? [...catalog.miniFeatured, ...catalog.miniIndustrySymbols, ...catalog.miniThemeSymbols]
        : EMPTY_MINI_MARKET_SYMBOLS,
    [catalog],
  );
  const { infos } = useMarketQuotes(symbols, { market: HOME_MARKET.id });
  if (!catalog) {
    return (
      <div role="tabpanel" aria-label={t("miniWindow.market")} className="flex min-h-0 flex-1 flex-col">
        <p className="px-3 py-6 text-center text-muted-foreground">
          {t("miniWindow.marketLoading")}
        </p>
      </div>
    );
  }
  const featured = catalog.miniFeatured;
  const indices = marketBlockStatus(featured, infos);
  const industry = topByChangeRate(catalog.miniIndustrySymbols, infos);
  const theme = topByChangeRate(catalog.miniThemeSymbols, infos);
  // 三块的格子连成一张网格（见 gridMove）：没就绪的块不出格子，也不占位。
  const blocks = [
    indices === "ready" ? [...featured] : [],
    industry.status === "ready" ? industry.symbols : [],
    theme.status === "ready" ? theme.symbols : [],
  ];
  const cells = blocks.flat();
  const activeIndex = Math.min(active, Math.max(cells.length - 1, 0));
  const nameOf = (symbol: string) => infos[symbol]?.symbol_name ?? null;
  const cellProps = (index: number, symbol: string) => ({
    "data-mini-cell": index,
    "data-mini-active": index === activeIndex ? "" : undefined,
    role: "button",
    tabIndex: -1,
    "aria-describedby": MARKET_HINT_ID,
    onFocus: () => onActiveChange(index),
    onDoubleClick: () => openInMain(symbol, nameOf(symbol)),
  });
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const symbol = cells[activeIndex];
    if (event.key === "Enter" || event.key === " ") {
      if (!symbol) return;
      event.preventDefault();
      openInMain(symbol, nameOf(symbol));
      return;
    }
    const next = gridMove(event.key, activeIndex, blocks.map((block) => block.length));
    if (next === null) return;
    event.preventDefault();
    onActiveChange(next);
    event.currentTarget.querySelector<HTMLElement>(`[data-mini-cell="${next}"]`)?.focus();
  };
  let offset = 0;
  const startOf = (block: readonly string[]) => {
    const start = offset;
    offset += block.length;
    return start;
  };
  const [indexStart, industryStart, themeStart] = blocks.map(startOf);
  return (
    <div
      role="tabpanel"
      aria-label={t("miniWindow.market")}
      className="flex min-h-0 flex-1 flex-col"
    >
      <ScrollArea className="min-h-0 flex-1">
        <div
          data-mini-stop="market"
          tabIndex={-1}
          aria-describedby={MARKET_HINT_ID}
          className="outline-none"
          onKeyDown={onKeyDown}
        >
        <MiniSection
          title={t("miniWindow.sections.indices")}
          status={indices}
        >
          {blocks[0]!.map((symbol, index) => (
            <IndexCell key={symbol} symbol={symbol} infos={infos} cell={cellProps(indexStart! + index, symbol)} />
          ))}
        </MiniSection>
        <MiniSection
          title={t("miniWindow.sections.industry")}
          status={industry.status}
        >
          {blocks[1]!.map((symbol, index) => (
            <SectorCell key={symbol} symbol={symbol} infos={infos} cell={cellProps(industryStart! + index, symbol)} />
          ))}
        </MiniSection>
        <MiniSection
          title={t("miniWindow.sections.theme")}
          status={theme.status}
        >
          {blocks[2]!.map((symbol, index) => (
            <SectorCell key={symbol} symbol={symbol} infos={infos} cell={cellProps(themeStart! + index, symbol)} />
          ))}
        </MiniSection>
        </div>
      </ScrollArea>
    </div>
  );
}

function MiniSection({
  title,
  status,
  children,
}: {
  title: string;
  status: MarketBlockStatus;
  children: ReactNode;
}) {
  const { t } = useMessages();
  return (
    <section
      aria-label={title}
      className="border-b border-border-subtle last:border-b-0"
    >
      <h3 className="px-3 pb-1 pt-2 text-xs font-medium">{title}</h3>
      {status === "ready" ? (
        <div className="grid grid-cols-3 gap-x-1 px-1 pb-1">{children}</div>
      ) : (
        <p className="px-3 py-4 text-center text-muted-foreground">
          {status === "loading"
            ? t("miniWindow.marketLoading")
            : status === "error"
              ? t("miniWindow.marketError")
              : t("miniWindow.marketEmpty")}
        </p>
      )}
    </section>
  );
}

/** 市场格子的通用属性：位置、焦点与双击打开，由 MiniMarket 按格子在网格里的下标给出。 */
type CellProps = Record<string, unknown>;

function IndexCell({ symbol, infos, cell }: { symbol: string; infos: MarketQuotes; cell: CellProps }) {
  const messages = useMessages();
  const { formatClose, formatWatchlistValue } = createWatchlistFormat(messages);
  const info = infos[symbol];
  const rate = info?.change_rate?.toNumber() ?? null;
  return (
    <div
      {...cell}
      className={`${CELL} ${OPENABLE}`}
    >
      <span className="w-full truncate">{info?.symbol_name ?? symbol}</span>
      <span className={`w-full truncate ${getChangeRateClass(rate)}`}>
        {formatClose(info?.close?.toString() ?? null, watchlistPriceDigits(info?.symbol, info?.type))}
      </span>
      <span
        className={`flex w-full justify-center gap-1.5 truncate text-xs ${getChangeRateClass(rate)}`}
      >
        <span>
          {formatWatchlistValue(
            info?.change?.toString() ?? null,
            "price",
            true,
            watchlistPriceDigits(info?.symbol, info?.type),
          )}
        </span>
        <span>{formatWatchlistValue(rate, "percent", true)}</span>
      </span>
    </div>
  );
}

function SectorCell({
  symbol,
  infos,
  cell,
}: {
  symbol: string;
  infos: MarketQuotes;
  cell: CellProps;
}) {
  const messages = useMessages();
  const { formatWatchlistValue } = createWatchlistFormat(messages);
  const info = infos[symbol];
  const rate = info?.change_rate?.toNumber() ?? null;
  return (
    <div className="flex min-w-0 flex-col items-center py-1 text-center tabular-nums">
      <div
        {...cell}
        className={`flex w-full min-w-0 flex-col items-center gap-0.5 px-1 py-0.5 ${OPENABLE}`}
      >
        <span className="w-full truncate">{info?.symbol_name ?? symbol}</span>
        <span className={`w-full truncate ${getChangeRateClass(rate)}`}>
          {formatWatchlistValue(rate, "percent", true)}
        </span>
      </div>
    </div>
  );
}
