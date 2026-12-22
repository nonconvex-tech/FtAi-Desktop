import type {
  StockChartCandleRange,
  StockChartZoomRange,
  StockChartIntradayPane,
  StockChartPane,
} from "@ftai/plugin-sdk/app";
import type { StockInterval } from "@ftai/market-data";
import { track } from "@ftai/plugin-sdk-internal/app";
import type { OptionBarOrder } from "../lib/watchlist-option-bar.ts";
import type { WatchlistDetailCandleOverlay } from "../lib/chart-selection.ts";
import { isMarketPageId, type MarketPageId } from "../lib/market-overview.ts";
import { parsePanelSizes, validPanelSize, type PanelKey } from "../lib/panel-sizes.ts";
import type { WatchlistPreferences } from "../services/watchlist-preferences.ts";

export const PRESETS = [
  { id: "list", labelKey: "presets.list", iconPath: "M1 9h26" },
  {
    id: "multi-column",
    labelKey: "presets.multiColumn",
    iconPath: "M1 9h26M14 9v12",
  },
  {
    id: "primary-split",
    labelKey: "presets.primary",
    iconPath: "M10 3v18M18 3v18M10 12h17",
  },
  {
    id: "six-grid",
    labelKey: "presets.sixGrid",
    iconPath: "M10 3v18M18 3v18M1 9h26M1 15h26",
  },
  {
    id: "market-split",
    labelKey: "presets.marketSplit",
    iconPath: "M10 3v18M18 3v9M10 12h17",
  },
] as const;
export type Preset = (typeof PRESETS)[number]["id"];
const presetPanels = PRESETS.map(({ id }) => id).filter((id) => id !== "six-grid");

export type Tab =
  | { id: "home"; kind: "home" }
  | { id: "market"; kind: "market" }
  | { id: string; kind: "detail"; symbol: string; name: string | null };
/** 多日分时的天数：1 为当日分时，2–10 为多日。 */
export const INTRADAY_DAYS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] as const;
export type WatchlistIntradayDays = (typeof INTRADAY_DAYS)[number];
export interface DetailChartState {
  interval: StockInterval;
  days: WatchlistIntradayDays;
  intradayPanes: StockChartIntradayPane[];
  overlay: WatchlistDetailCandleOverlay | null;
  candlePanes: StockChartPane[];
  orders: Partial<
    Record<"overlay" | "candlePane" | "intradayPane", OptionBarOrder>
  >;
  ranges: Partial<Record<StockInterval, StockChartCandleRange>>;
  zooms: Partial<Record<StockInterval, StockChartZoomRange>>;
}
const HOME_TAB_ID = "home";
const MARKET_TAB_ID = "market";
/**
 * 常驻标签：「我的自选」与「市场」固定排在最前，不可关闭、不可拖动；后续标的详情等标签追加在它们之后。
 * 常驻标签的 id 同时是报给应用历史的位置，后退能回到市场页。
 */
const PINNED_TABS: readonly Tab[] = [
  { id: HOME_TAB_ID, kind: "home" },
  { id: MARKET_TAB_ID, kind: "market" },
];
const PINNED_TAB_IDS: readonly string[] = PINNED_TABS.map((tab) => tab.id);
export const isPinnedTab = (id: string) => PINNED_TAB_IDS.includes(id);
/** 未设置过的标的共用这一份只读默认值，引用稳定。 */
const DEFAULT_DETAIL: DetailChartState = {
  interval: "intraday",
  days: 1,
  intradayPanes: [],
  overlay: null,
  candlePanes: ["VOL"],
  orders: {},
  ranges: {},
  zooms: {},
};
/** 是否列表模块标签（自选 / 市场），切到它们时同步「最近所在模块」。 */
const isListModule = (id: string): id is "home" | "market" =>
  id === HOME_TAB_ID || id === MARKET_TAB_ID;
function parseHistoryLocation(location: string): {
  tabId: string;
  marketPage: MarketPageId | null;
} {
  const prefix = `${MARKET_TAB_ID}:`;
  const page = location.startsWith(prefix) ? location.slice(prefix.length) : "";
  return isMarketPageId(page)
    ? { tabId: MARKET_TAB_ID, marketPage: page }
    : { tabId: location, marketPage: null };
}
/** 预设和手动调整的面板尺寸保存在本机。标签、市场子页、标的图表和六宫格周期只随插件运行。 */
export function createWatchlistUI(
  preferences: WatchlistPreferences,
  invalidate: () => void,
) {
  let state = {
    tabs: [...PINNED_TABS] as Tab[],
    active: HOME_TAB_ID,
    // 最近一次所在的列表模块（自选 / 市场）。关掉最后一个个股标签时回到这里，而不是固定落到「市场」。
    module: HOME_TAB_ID as "home" | "market",
    marketPage: "overview" as MarketPageId,
    preset: normalize(preferences.readPreset()),
    panelSizes: parsePanelSizes(preferences.readPanelSizes()),
    gridInterval: "intraday" as StockInterval,
    details: {} as Record<string, DetailChartState>,
  };
  const listeners = new Set<() => void>();
  let disposed = false;
  function normalize(id: string | null): Preset {
    return PRESETS.find((p) => p.id === id)?.id ?? "primary-split";
  }
  function publish(patch: Partial<typeof state>) {
    if (disposed) return;
    const previousCount = state.tabs.length,
      previousActive = state.active,
      previousPage = state.marketPage;
    state = { ...state, ...patch };
    for (const fn of listeners) fn();
    // view.history 的当前位置（标签与市场子页）由核心读取，标签增减也影响历史能否恢复，变化时显式通知。
    if (
      previousCount !== state.tabs.length ||
      previousActive !== state.active ||
      previousPage !== state.marketPage
    )
      invalidate();
  }
  function savePanelSizes(panelSizes: typeof state.panelSizes) {
    preferences.writePanelSizes(JSON.stringify(panelSizes));
    publish({ panelSizes });
  }
  // 各布局共用存档，重置和撤销只改对应范围，详情页的比例由所有标的共享。
  function resetSizes(keys: readonly PanelKey[]) {
    if (disposed) return;
    const remaining = { ...state.panelSizes };
    const previous: typeof state.panelSizes = {};
    for (const key of keys) {
      const value = remaining[key];
      if (value !== undefined) previous[key] = value;
      delete remaining[key];
    }
    if (!Object.keys(previous).length) return;
    savePanelSizes(remaining);
    return () => {
      // 提示显示期间若又手动调整过，以新尺寸为准。
      if (!disposed) savePanelSizes({ ...previous, ...state.panelSizes });
    };
  }
  function closeExcept(anchor: string, keep: string[]) {
    const ids = new Set([...PINNED_TAB_IDS, ...keep]);
    const tabs = state.tabs.filter((tab) => ids.has(tab.id));
    publish({
      tabs,
      active: ids.has(state.active) ? state.active : anchor,
    });
  }
  const ui = {
    getSnapshot: () => state,
    subscribe(fn: () => void) {
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    resetAccount() {
      publish({
        tabs: [...PINNED_TABS],
        active: HOME_TAB_ID,
        module: HOME_TAB_ID,
        details: {},
      });
    },
    activate(id: string) {
      if (!state.tabs.some((tab) => tab.id === id)) return;
      publish(
        isListModule(id)
          ? { active: id, module: id }
          : { active: id },
      );
    },
    setMarketPage(marketPage: MarketPageId) {
      publish({ marketPage });
    },
    /** 报给应用历史的位置：市场标签带上子页（`market:indices`），后退先在子页之间退，再退到别的标签。 */
    historyLocation() {
      return state.active === MARKET_TAB_ID
        ? `${MARKET_TAB_ID}:${state.marketPage}`
        : state.active;
    },
    isRestorableHistoryLocation(location: string) {
      const { tabId } = parseHistoryLocation(location);
      return state.tabs.some((tab) => tab.id === tabId);
    },
    restoreHistoryLocation(location: string) {
      const { tabId, marketPage } = parseHistoryLocation(location);
      if (!state.tabs.some((tab) => tab.id === tabId)) return;
      publish({
        active: tabId,
        ...(isListModule(tabId)
          ? { module: tabId }
          : {}),
        ...(marketPage ? { marketPage } : {}),
      });
    },
    open(symbol: string, name: string | null = null) {
      if (disposed || !symbol.trim()) return;
      const id = `detail:${symbol}`,
        existing = state.tabs.find((tab) => tab.id === id),
        alreadyActive = state.active === id;
      publish({
        tabs: existing
          ? state.tabs.map((tab) =>
              tab.id === id && tab.kind === "detail"
                ? { ...tab, name: name ?? tab.name }
                : tab,
            )
          : [...state.tabs, { id, kind: "detail", symbol, name }],
        active: id,
      });
      // 与其他埋点同一口径：只在详情真正成为活动标签时上报，重复打开当前标签不计。
      if (!alreadyActive) track("watchlist", "detail.open", { symbol });
    },
    fillDetailName(symbol: string, name: string) {
      const tab = state.tabs.find((entry) => entry.id === `detail:${symbol}`);
      if (tab?.kind !== "detail" || tab.name || !name.trim()) return;
      publish({ tabs: state.tabs.map((entry) => entry === tab ? { ...tab, name } : entry) });
    },
    /** 打开（或切到）标的详情并把周期设为 interval，其余图表设置保留。列表各图双击按所在周期进详情用它。 */
    openInterval(symbol: string, name: string | null, interval: StockInterval) {
      if (!symbol.trim()) return;
      ui.open(symbol, name);
      ui.updateDetail(symbol, (value) => ({ ...value, interval }));
    },
    /** 小窗双击「在主窗口打开」：详情周期设为分时。 */
    openIntraday(symbol: string, name: string | null = null) {
      ui.openInterval(symbol, name, "intraday");
    },
    /**
     * 常驻标签不可关闭；关闭活动标签时落到它左侧的个股标签。
     * 左侧已是常驻标签（即没有更早的个股）时回到最近所在的列表模块，分段控件上的位置因此不跳。
     */
    close(id: string) {
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index < 0 || isPinnedTab(id)) return;
      const left = state.tabs[index - 1]!.id;
      publish({
        tabs: state.tabs.filter((tab) => tab.id !== id),
        active:
          state.active !== id
            ? state.active
            : isPinnedTab(left)
              ? state.module
              : left,
      });
    },
    closeOthers(id: string) {
      if (state.tabs.some((tab) => tab.id === id)) closeExcept(id, [id]);
    },
    closeRight(id: string) {
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index >= 0)
        closeExcept(
          id,
          state.tabs.slice(0, index + 1).map((tab) => tab.id),
        );
    },
    /** 拖拽排序：to 是「先移除自身再插入」的下标；常驻标签固定在最前，其他标签也不能插到它们前面。 */
    move(id: string, to: number) {
      const index = state.tabs.findIndex((tab) => tab.id === id);
      if (index < 0 || isPinnedTab(id)) return;
      const tabs = [...state.tabs],
        [tab] = tabs.splice(index, 1);
      tabs.splice(
        Math.max(PINNED_TAB_IDS.length, Math.min(tabs.length, to)),
        0,
        tab!,
      );
      publish({ tabs });
    },
    preset(id: string) {
      if (disposed) return;
      const preset = normalize(id),
        previous = state.preset;
      // 偏好照写：存储里的非法值被归一成当前预设时，再选一次能把它改正。只有真实切换才发布、上报。
      preferences.writePreset(preset);
      if (preset === previous) return;
      publish({ preset });
      track("watchlist", "layout.change", { from: previous, to: preset });
    },
    setPanelSize(key: PanelKey, value: number) {
      if (disposed || !validPanelSize(key, value) || state.panelSizes[key] === value) return;
      savePanelSizes({ ...state.panelSizes, [key]: value });
    },
    canResetPresetPanels() {
      return presetPanels.some((key) => state.panelSizes[key] !== undefined);
    },
    resetPresetPanels() {
      return resetSizes(presetPanels);
    },
    resetDetailSplit() {
      return resetSizes(["detail"]);
    },
    gridInterval(gridInterval: StockInterval) {
      // 撤销后 publish 不再生效，埋点也不能照发；同值切换不计。
      if (disposed || gridInterval === state.gridInterval) return;
      const previous = state.gridInterval;
      publish({ gridInterval });
      track("watchlist", "grid.interval.change", {
        from: previous,
        to: gridInterval,
      });
    },
    detail(symbol: string) {
      return state.details[symbol] ?? DEFAULT_DETAIL;
    },
    updateDetail(
      symbol: string,
      change: (value: DetailChartState) => DetailChartState,
    ) {
      publish({
        details: {
          ...state.details,
          [symbol]: change(state.details[symbol] ?? DEFAULT_DETAIL),
        },
      });
    },
    dispose() {
      disposed = true;
      listeners.clear();
    },
  };
  return ui;
}
export type WatchlistUI = ReturnType<typeof createWatchlistUI>;
