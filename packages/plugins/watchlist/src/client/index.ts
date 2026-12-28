/** F4.8：自选五种布局与详情；宿主命名空间和服务协议不变。 */
// 以下空导入只为引入 remote 与 features 的类型扩展（ctx.remote、ctx.ftaiFeatures）。
import type {} from '@ftai/plugin-watchlist/remote'
import type {} from '@ftai/plugin-sdk/remote'
import type {} from "@ftai/plugin-sdk/features";
import { createWatchlistUI } from "./react/ui-state.ts";
import { watchlistPreferences } from "./services/watchlist-preferences.ts";
import { createTabs } from "./react/Controls.tsx";
import type { Context } from "cordis";
import {
  HOME_MARKET,
  createMarketData,
  supportsInterval,
  type MarketId,
  type SecurityProfile,
  type SecurityInfo,
  type StockSeries,
} from "@ftai/market-data";
import { createLogger, preferences } from '@ftai/plugin-sdk/app'
import { IconGraph, IconGraphFilled } from "@tabler/icons-react";
import { createWatchlistService } from "./services/watchlist-api.ts";
import { createLocalWatchlist } from "./services/local-watchlist.ts";
import { createQuoteSubscription, createRealtimeExchanges } from "./services/quote-subscription.ts";
import { createRemoteBinding } from "./lib/remote-binding.ts";
import { isSignedInAccount } from "./react/context.tsx";
import { createDrawingStore } from "./lib/drawing-store.ts";
import { createMarketCatalogCache } from "./lib/market-catalog.ts";
import { createWatchlist } from "./react/runtime.ts";
import { createView } from "./react/View.tsx";
import enUS from "./i18n/en-US.ts";
import zhCN from "./i18n/zh-CN.ts";
import enMeta from "../../locale/en.json";
import zhMeta from "../../locale/zh-CN.json";
import { createMiniWindowOverlay, createMiniWindowState } from "./react/MiniWindow.tsx";
import "./watchlist.css";

export const name = "@ftai/plugin-watchlist";
export const inject = ["ftaiFeatures", "remote"];
type ChartResult = PromiseSettledResult<StockSeries | null>;
export function hideInactiveTwoDaySeries(
  twoDay: ChartResult,
  description: PromiseSettledResult<SecurityProfile | null>,
): ChartResult {
  const status = description.status === "fulfilled" ? description.value?.status : null;
  return status === "suspended" || status === "delisted"
    ? { status: "fulfilled", value: null }
    : twoDay;
}
export function apply(ctx: Context) {
  const messages = ctx.ftaiFeatures.createMessageScope({
    "zh-CN": { ...zhCN, feature: zhMeta.meta },
    "en-US": { ...enUS, feature: enMeta.meta },
  });
  const logger = createLogger("watchlist");
  const lifetime = new AbortController();
  const connected = () =>
    runtime.setConnected(watchlist.isConnected() && market.isConnected());
  const watchlist = createRemoteBinding("watchlist: React calls", connected);
  const market = createRemoteBinding(
    "watchlist: React market calls",
    connected,
  );
  const api = createWatchlistService({
    watchlist: watchlist.ready,
    market: market.ready,
    logger,
  });
  const data = createMarketData({
    remote: async (signal?: AbortSignal) =>
      (await market.ready(signal ?? lifetime.signal)).remote.ftaiMarket,
    logger,
  });
  const prefs = preferences("watchlist");
  // 小图只用 description 判断停牌、退市（见 hideInactiveTwoDaySeries），盘中后台刷新不必每轮为每行重拉：
  // 首次加载、手动刷新与重试照常重拉并记下，后台刷新沿用记下的结果；只记成功的，失败的下次照常请求。
  const descriptions = new Map<string, SecurityProfile | null>();
  async function loadDescription(
    symbol: string,
    signal: AbortSignal,
    background: boolean,
  ) {
    if (background && descriptions.has(symbol)) return descriptions.get(symbol)!;
    const description = await data.loadSecurityProfile(symbol, signal);
    descriptions.set(symbol, description);
    return description;
  }
  const auxDocuments = new Set<Document>();
  const marketQuoteCache = new Map<string, SecurityInfo>();
  // 市场目录与报价缓存同代；旧后端没有 /catalog（404）时由缓存回退到静态目录。
  const marketCatalog = createMarketCatalogCache((signal) => data.loadMarketCatalog(HOME_MARKET.id, signal));
  const marketBatchUnsupported: { owner: string | null; markets: Set<MarketId> } = {
    owner: null,
    markets: new Set(),
  };
  const runtimePreferences = {
    get: (key: string, fallback: unknown) =>
      prefs.get(key, fallback).catch((error: unknown) => {
        logger.warn("failed to read preference", { key, error });
        return fallback;
      }),
    set: (key: string, value: unknown) => {
      prefs
        .set(key, value)
        .catch((error: unknown) =>
          logger.warn("failed to save preference", { key, error }),
        );
    },
  };
  const localWatchlist = createLocalWatchlist({
    loadSecurityInfo: data.loadSecurityInfo,
    cache: marketQuoteCache,
    preferences: runtimePreferences,
    logger,
  });
  const subscribeQuotes = createQuoteSubscription(market.ready, logger);
  const loadRealtimeExchanges = createRealtimeExchanges(market.ready);
  const signedIn = () => isSignedInAccount(runtime.getSnapshot().account);
  const runtime = createWatchlist({
    // 登录时走账号云端自选，未登录时自动切到本机持久化自选 + 公开行情接口。
    list: (markets, signal) =>
      signedIn()
        ? api.fetchWatchlist(markets, signal)
        : localWatchlist.list(markets, signal),
    add: (symbol, signal) =>
      signedIn()
        ? api.addWatchlist(symbol, signal)
        : localWatchlist.add(symbol, signal),
    remove: (symbol, signal) =>
      signedIn()
        ? api.removeWatchlist(symbol, signal)
        : localWatchlist.remove(symbol, signal),
    search: api.searchSecurities,
    async resolveName(symbol, signal) {
      return (await data.loadSecurityInfo(symbol, signal))?.symbol_name;
    },
    async series(symbol, signal, background, capabilities) {
      // 没有的图不请求，按空的显示；停牌、退市只用来决定两日图画不画，没有两日图或没有资料时也不请求。
      const hasTwoDay = supportsInterval(capabilities, "intraday", 2);
      const [weeklyDailyKline, twoDay, description] = await Promise.allSettled([
        supportsInterval(capabilities, "1d")
          ? data.loadStockSeries(symbol, "1d", signal, { limit: 5 })
          : null,
        hasTwoDay ? data.loadMultiDayIntradaySeries(symbol, 2, signal) : null,
        hasTwoDay && capabilities?.profile !== false
          ? loadDescription(symbol, signal, background)
          : null,
      ]);
      return { weeklyDailyKline, twoDay: hideInactiveTwoDaySeries(twoDay, description) };
    },
    status: data.loadMarketStatus,
    // 实时行情推送源需登录后下发；未登录时不建空流，避免登录后 1 秒宽限期内复用旧的空行情源缓存。
    quotes: (symbols, handler) =>
      signedIn()
        ? subscribeQuotes(symbols, handler)
        : () => {},
    realtimeExchanges: () => (signedIn() ? loadRealtimeExchanges() : Promise.resolve([])),
    // 主窗口与所有开着的小窗都不可见才算隐藏：主窗口收进托盘时，小窗盯盘仍要按时刷新
    hidden: () => document.hidden && [...auxDocuments].every((doc) => doc.hidden),
    preferences: runtimePreferences,
  });
  const ui = createWatchlistUI(watchlistPreferences, () =>
    ctx.ftaiFeatures.invalidate(),
  );
  const drawings = createDrawingStore({
    load: symbol => api.loadDrawings(symbol, lifetime.signal),
    save: (symbol, list) => api.saveDrawings(symbol, list, lifetime.signal),
  });
  const environment = {
    drawings,
    runtime,
    ui,
    messages,
    data,
    api,
    logger,
    marketQuoteCache,
    marketCatalog,
    marketBatchUnsupported,
    miniWindow: createMiniWindowState(),
    auxDocuments,
  };
  const Tabs = createTabs(environment);
  ctx.ftaiFeatures.register({
    id: "watchlist",
    name: () => messages.t("feature.title"),
    description: () => messages.t("feature.description"),
    // 内置功能：常开，「功能与插件」页不列（宿主清单同样标为 always_on）
    alwaysOn: true,
    view: {
      component: createView(environment),
      rail: {
        label: () => messages.t("navLabel"),
        icon: IconGraph,
        activeIcon: IconGraphFilled,
        order: 40,
      },
      // 顶栏是标签条：「我的自选」与「市场」常驻，标的详情等以可关闭标签追加；搜索、布局与指标控件在页面内的工具行。
      toolbar: () => ({ tabs: Tabs }),
      sidePanel: "browser",
      // 只把激活的标签（市场标签带子页）报给应用历史：后退先在标签之间退；图表周期、分时/K 线与缩放不进历史。
      // 已关掉的标签不可恢复，历史跳过它而不是重新打开。
      history: {
        current: () => ui.historyLocation(),
        restore: (location) => ui.restoreHistoryLocation(location),
        isRestorable: (location) => ui.isRestorableHistoryLocation(location),
      },
    },
    // 小窗盯盘挂在全局浮层上：随插件常驻，不随自选页卸载；插件停用或热替换时撤下，小窗随之关闭
    overlay: createMiniWindowOverlay(environment),
  });
  ctx.effect(
    () => () => {
      drawings.dispose();
      runtime.dispose();
      ui.dispose();
      marketCatalog.dispose();
      lifetime.abort();
      watchlist.dispose();
      market.dispose();
    },
    "watchlist: React state",
  );

  ctx.inject(["remote.ftaiWatchlist"], watchlist.connect);
  ctx.inject(["remote.ftaiMarket"], market.connect);
}
