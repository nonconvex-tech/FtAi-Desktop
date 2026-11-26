// @vitest-environment jsdom
/**
 * 未登录态本机自选、公开行情与资讯登录门禁测试。
 * 覆盖本机自选读写/并发补齐/降级重试，以及未登录状态下 View、Market、NewsFeed 与账号切换边界。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import Decimal from "decimal.js";
import type { SecurityInfo } from "@ftai/market-data";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import {
  createLocalWatchlist,
  DEFAULT_LOCAL_WATCHLIST_SYMBOLS,
  LOCAL_SYMBOLS_PREFERENCE,
  LOCAL_WATCHLIST_CONCURRENCY,
  normalizeLocalSymbols,
  securityInfoToWatchlistItem,
} from "../src/client/services/local-watchlist.ts";
import { WatchlistError } from "../src/client/services/watchlist-api.ts";
import {
  EnvironmentContext,
  isSignedInAccount,
  LOCAL_WATCHLIST_ACCOUNT,
  type Environment,
} from "../src/client/react/context.tsx";
import { NewsFeed } from "../src/client/react/NewsFeed.tsx";
import { createView } from "../src/client/react/View.tsx";
import { createWatchlist } from "../src/client/react/runtime.ts";
import { createWatchlistUI } from "../src/client/react/ui-state.ts";
import { createMiniWindowState } from "../src/client/react/MiniWindow.tsx";

const accountState = vi.hoisted(() => ({
  user: null as { id: string; activeCompanyId: string | null } | null,
  signIn: vi.fn(),
}));

vi.mock("@ftai/plugin-sdk-internal/app", () => ({
  useAccount: () => accountState,
  focusAuxWindow: () => false,
  track: vi.fn(),
}));

vi.mock("@ftai/plugin-sdk/app", async () => {
  const { createElement, forwardRef } = await import("react");
  const pass = ({ children }: { children?: unknown }) => children;
  const div = forwardRef<HTMLDivElement>((props, ref) =>
    createElement("div", { ref }, (props as { children?: unknown }).children as never),
  );
  return {
    stockChartOptions: {
      maIndicators: [],
      emaIndicators: [],
      candlePanes: [],
      intradayPanes: [],
      volumeRatioBaseDays: 5,
    },
    useOpenInApp: () => async () => {},
    useMessages: (scope: unknown) => scope,
    useShellNotice: () => ({ showNotice: vi.fn() }),
    Button: forwardRef<HTMLButtonElement>((props, ref) =>
      createElement("button", { ...props, ref }),
    ),
    Input: forwardRef<HTMLInputElement>((props, ref) =>
      createElement("input", { ...props, ref }),
    ),
    MarkdownView: () => null,
    useColResize: () => ({
      startResize() {},
      resize() {},
      finishResize() {},
    }),
    ColResizeHandle: div,
    PopoverTrigger: pass,
    Popover: pass,
    PopoverAnchor: pass,
    PopoverContent: div,
    ScrollArea: forwardRef<HTMLDivElement>((props, ref) => {
      const { children, viewportRef, viewportClassName: _, scrollbars: __, ...rest } =
        props as Record<string, unknown>;
      return createElement(
        "div",
        { ...rest, ref },
        createElement(
          "div",
          { ref: viewportRef, tabIndex: 0, "data-scroll-area-viewport": "" },
          children as never,
        ),
      );
    }),
    ContextMenu: pass,
    ContextMenuTrigger: pass,
    ContextMenuContent: div,
    ContextMenuItem: div,
    ContextMenuSeparator: () => null,
    ContextMenuSub: pass,
    ContextMenuSubTrigger: div,
    ContextMenuSubContent: div,
    ContextMenuCheckboxItem: div,
    Dialog: ({ open, children }: { open?: boolean; children?: unknown }) =>
      open ? children : null,
    DialogContent: div,
    DialogHeader: div,
    DialogTitle: div,
    DialogDescription: div,
    DialogFooter: div,
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: div,
    DropdownMenuRadioGroup: div,
    DropdownMenuRadioItem: div,
    DropdownMenuItem: div,
    DropdownMenuSeparator: () => null,
    useWindowFocus: () => true,
    StockChart: () => null,
    Tooltip: pass,
    TooltipTrigger: pass,
    TooltipContent: div,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  accountState.user = null;
  accountState.signIn.mockReset();
  vi.restoreAllMocks();
});

function sampleSecurityInfo(symbol: string, overrides: Partial<SecurityInfo> = {}): SecurityInfo {
  return {
    type: "stock",
    symbol,
    symbol_id: symbol.split(".")[0] ?? symbol,
    symbol_name: `股票-${symbol}`,
    board: "主板",
    ts_nanos: "1732500000000000000",
    updatedAtMillis: 1732500000000,
    close: new Decimal("12.34"),
    change: new Decimal("0.34"),
    change_rate: new Decimal("0.0283"),
    prev_close: new Decimal("12.00"),
    open: new Decimal("12.10"),
    high: new Decimal("12.50"),
    low: new Decimal("12.05"),
    limit_up: new Decimal("13.20"),
    limit_down: new Decimal("10.80"),
    avg: new Decimal("12.28"),
    volume: new Decimal("1000000"),
    turnover: new Decimal("12280000"),
    turnover_rate: new Decimal("0.015"),
    amplitude: new Decimal("0.0375"),
    bid_ask_ratio: new Decimal("0.12"),
    change_rate_day5: new Decimal("0.05"),
    change_rate_day10: new Decimal("0.08"),
    change_rate_day20: new Decimal("0.12"),
    change_rate_day60: new Decimal("0.20"),
    change_rate_ytd: new Decimal("0.25"),
    bvps: new Decimal("8.5"),
    eps_ttm: new Decimal("1.2"),
    pe_ttm: new Decimal("10.28"),
    pb: new Decimal("1.45"),
    ps_ttm: new Decimal("2.1"),
    roe_ttm: new Decimal("0.14"),
    market_cap: new Decimal("50000000000"),
    float_a_market_cap: new Decimal("42000000000"),
    shares: new Decimal("4051863857"),
    float_a_shares: new Decimal("3403565640"),
    introduction: null,
    ...overrides,
  };
}

describe("本机自选服务（createLocalWatchlist）", () => {
  it("清洗并去重偏好里的代码列表，非法值与路径点段会被忽略", () => {
    expect(
      normalizeLocalSymbols([
        " 600519.SH ",
        "",
        ".",
        "..",
        "000001.SZ",
        "600519.SH",
        123,
        "x".repeat(40),
      ]),
    ).toEqual(["600519.SH", "000001.SZ"]);
    expect(normalizeLocalSymbols("not-an-array")).toEqual([]);
  });

  it("将 SecurityInfo 完整映射为 WatchlistItem，缺失值安全回退为 null", () => {
    const mapped = securityInfoToWatchlistItem("600519.SH", sampleSecurityInfo("600519.SH"));
    expect(mapped).toMatchObject({
      symbol: "600519.SH",
      name: "股票-600519.SH",
      board: "主板",
      type: "stock",
      pinned: false,
      close: "12.34",
      change_rate: 0.0283,
      pe_ttm: "10.28",
      ts_nanos: "1732500000000000000",
    });
    expect(securityInfoToWatchlistItem("000001.SZ", null)).toEqual({
      symbol: "000001.SZ",
      name: null,
      board: null,
      close: null,
      change_rate: null,
      pinned: false,
    });
  });

  it("首次未初始化时写入默认三大指数；用户主动清空后不再重新回填", async () => {
    const store = new Map<string, unknown>();
    const loadSecurityInfo = vi.fn(async (symbol: string) => sampleSecurityInfo(symbol));
    const preferences = {
      get: async (key: string, fallback: unknown) =>
        store.has(key) ? store.get(key) : fallback,
      set: (key: string, value: unknown) => {
        store.set(key, value);
      },
    };
    const first = createLocalWatchlist({
      loadSecurityInfo,
      preferences,
      logger: { warn: vi.fn() },
    });
    const controller = new AbortController();

    const seeded = await first.list(controller.signal);
    expect(seeded.map((entry) => entry.symbol)).toEqual(DEFAULT_LOCAL_WATCHLIST_SYMBOLS);
    expect(store.get(LOCAL_SYMBOLS_PREFERENCE)).toEqual(DEFAULT_LOCAL_WATCHLIST_SYMBOLS);

    // 全部删除后持久化为空数组，重新创建实例不再回填三大指数也不发行情请求
    for (const symbol of DEFAULT_LOCAL_WATCHLIST_SYMBOLS) {
      await first.remove(symbol, controller.signal);
    }
    expect(store.get(LOCAL_SYMBOLS_PREFERENCE)).toEqual([]);

    loadSecurityInfo.mockClear();
    const reopened = createLocalWatchlist({
      loadSecurityInfo,
      preferences,
      logger: { warn: vi.fn() },
    });
    expect(await reopened.list(controller.signal)).toEqual([]);
    expect(loadSecurityInfo).not.toHaveBeenCalled();
  });

  it("空列表不发行情请求；增删与并发删除正确持久化，补齐行情遵循并发上限", async () => {
    const store = new Map<string, unknown>([[LOCAL_SYMBOLS_PREFERENCE, []]]);
    let inflight = 0;
    let maxInflight = 0;
    const loadSecurityInfo = vi.fn(async (symbol: string) => {
      inflight += 1;
      maxInflight = Math.max(maxInflight, inflight);
      await new Promise((resolve) => setTimeout(resolve, 10));
      inflight -= 1;
      return sampleSecurityInfo(symbol);
    });
    const local = createLocalWatchlist({
      loadSecurityInfo,
      preferences: {
        get: async (key, fallback) => (store.has(key) ? store.get(key) : fallback),
        set: (key, value) => {
          store.set(key, value);
        },
      },
      logger: { warn: vi.fn() },
    });

    const controller = new AbortController();
    expect(await local.list(controller.signal)).toEqual([]);
    expect(loadSecurityInfo).not.toHaveBeenCalled();

    const symbols = Array.from({ length: 10 }, (_, i) => `60000${i}.SH`);
    for (const symbol of symbols) await local.add(symbol, controller.signal);
    // 重复添加不产生重复项
    await local.add("600000.SH", controller.signal);
    expect(store.get(LOCAL_SYMBOLS_PREFERENCE)).toEqual(symbols);

    const items = await local.list(controller.signal);
    expect(items.map((entry) => entry.symbol)).toEqual(symbols);
    expect(maxInflight).toBeLessThanOrEqual(LOCAL_WATCHLIST_CONCURRENCY);

    // 模拟批量删除的并发 remove 调用不会互相覆盖
    await Promise.all([
      local.remove("600001.SH", controller.signal),
      local.remove("600003.SH", controller.signal),
      local.remove("600005.SH", controller.signal),
    ]);
    expect(store.get(LOCAL_SYMBOLS_PREFERENCE)).toEqual(
      symbols.filter((s) => !["600001.SH", "600003.SH", "600005.SH"].includes(s)),
    );
  });

  it("部分标的拉取失败时优先回退缓存或占位行；全部失败时抛出 unavailable", async () => {
    const cache = new Map<string, SecurityInfo>([
      ["600519.SH", sampleSecurityInfo("600519.SH", { close: new Decimal("1500") })],
    ]);
    const warn = vi.fn();
    const loadSecurityInfo = vi.fn(async (symbol: string) => {
      if (symbol === "000001.SZ") return sampleSecurityInfo(symbol);
      throw new Error("network down");
    });
    const local = createLocalWatchlist({
      loadSecurityInfo,
      cache,
      preferences: {
        get: async () => ["600519.SH", "000001.SZ", "300750.SZ"],
        set: vi.fn(),
      },
      logger: { warn },
    });

    const partial = await local.list(new AbortController().signal);
    expect(partial.map((entry) => [entry.symbol, entry.close])).toEqual([
      ["600519.SH", "1500"],
      ["000001.SZ", "12.34"],
      ["300750.SZ", null],
    ]);
    expect(warn).toHaveBeenCalledTimes(2);

    loadSecurityInfo.mockRejectedValue(new Error("offline"));
    await expect(local.list(new AbortController().signal)).rejects.toMatchObject({
      name: WatchlistError.name,
      kind: "unavailable",
    });
  });
});

describe("未登录态界面与账号切换", () => {
  it("主体判定正确区分未初始化、本机模式与已登录账号", () => {
    expect(isSignedInAccount(null)).toBe(false);
    expect(isSignedInAccount(LOCAL_WATCHLIST_ACCOUNT)).toBe(false);
    expect(isSignedInAccount(JSON.stringify(["u1", null]))).toBe(true);
  });

  it("未登录时自选页与市场页均可正常渲染，登录后自动切换至账号云端自选", async () => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    Object.defineProperty(Range.prototype, "getBoundingClientRect", {
      configurable: true,
      value: () => ({ width: 0 }),
    });

    const cloudItems = [
      {
        symbol: "600519.SH",
        name: "贵州茅台",
        board: null,
        close: "1500",
        change_rate: 0.01,
        pinned: false,
      },
    ];
    const localStore = new Map<string, unknown>();
    const local = createLocalWatchlist({
      loadSecurityInfo: async (symbol) => sampleSecurityInfo(symbol),
      preferences: {
        get: async (key, fallback) =>
          localStore.has(key) ? localStore.get(key) : fallback,
        set: (key, value) => {
          localStore.set(key, value);
        },
      },
      logger: { warn: vi.fn() },
    });
    const runtime = createWatchlist({
      list: (signal) =>
        isSignedInAccount(runtime.getSnapshot().account)
          ? Promise.resolve(cloudItems)
          : local.list(signal),
      add: (symbol, signal) =>
        isSignedInAccount(runtime.getSnapshot().account)
          ? Promise.resolve()
          : local.add(symbol, signal),
      remove: (symbol, signal) =>
        isSignedInAccount(runtime.getSnapshot().account)
          ? Promise.resolve()
          : local.remove(symbol, signal),
      search: async () => [],
      series: async () => ({
        twoDay: { status: "fulfilled", value: null },
        weeklyDailyKline: { status: "fulfilled", value: null },
      }),
      status: async () => "closed",
      quotes: () => () => {},
      hidden: () => false,
      preferences: { get: async (_key, fallback) => fallback, set: vi.fn() },
    });
    runtime.setConnected(true);
    const ui = createWatchlistUI(
      { readPreset: () => "list", writePreset() {} },
      () => {},
    );
    const scope = {
      t: (key: string) => key,
      n: String,
      d: String,
      locale: () => "zh-CN",
    } as unknown as MessageScope;
    const data = {
      loadSecurityInfo: vi.fn(async (symbol: string) => sampleSecurityInfo(symbol)),
      loadStockDetail: vi.fn(async () => null),
      loadStockDescription: vi.fn(async () => null),
      loadStockSeries: vi.fn(async () => null),
      loadRelatedSecurities: vi.fn(async () => []),
      loadIntradayVolumeBase: vi.fn(async () => []),
      loadIntradayIndicatorCandles: vi.fn(async () => []),
    };
    const env = {
      runtime,
      ui,
      messages: scope,
      data,
      api: {},
      logger: { warn: vi.fn() },
      marketQuoteCache: new Map(),
      miniWindow: createMiniWindowState(),
      auxDocuments: new Set(),
    } as unknown as Environment;
    const View = createView(runtime, scope, env);

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(h(View)));

    // 未登录不再显示整页登录拦截，而是自动写入并展示默认三大指数
    expect(container.querySelector("[data-watchlist-signed-out]")).toBeNull();
    expect(runtime.getSnapshot().account).toBe(LOCAL_WATCHLIST_ACCOUNT);
    expect(
      [...container.querySelectorAll("tr[data-symbol]")].map((r) =>
        r.getAttribute("data-symbol"),
      ),
    ).toEqual(DEFAULT_LOCAL_WATCHLIST_SYMBOLS);

    // 本机模式下可直接追加自选并渲染新行
    await act(async () => {
      await runtime.mutate("000001.SZ", true);
    });
    expect(
      [...container.querySelectorAll("tr[data-symbol]")].map((r) =>
        r.getAttribute("data-symbol"),
      ),
    ).toEqual([...DEFAULT_LOCAL_WATCHLIST_SYMBOLS, "000001.SZ"]);

    // 切换至「市场」标签可正常渲染市场页并拉取公开行情
    await act(async () => ui.activate("market"));
    expect(container.querySelector('table[aria-label="market.keyIndices.title"]')).not.toBeNull();

    // 登录账号后自动重置并切换至云端自选
    accountState.user = { id: "user-1", activeCompanyId: null };
    await act(async () => root!.render(h(View)));
    expect(ui.getSnapshot().active).toBe("home");
    expect(
      [...container.querySelectorAll("tr[data-symbol]")].map((r) =>
        r.getAttribute("data-symbol"),
      ),
    ).toEqual(["600519.SH"]);

    runtime.dispose();
  });

  it("个股资讯在未登录本机模式下不卡骨架屏，直接展示登录提示与登录按钮", async () => {
    const fetchStockNewsFeed = vi.fn();
    const state = {
      account: LOCAL_WATCHLIST_ACCOUNT,
      generation: 1,
      connected: true,
    };
    const env = {
      api: { fetchStockNewsFeed },
      logger: { warn: vi.fn() },
      messages: { t: (key: string) => key, d: String, n: String, locale: () => "zh-CN" },
      runtime: {
        getSnapshot: () => state,
        subscribe: () => () => {},
      },
    } as unknown as Environment;

    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        h(
          EnvironmentContext.Provider,
          { value: env },
          h(NewsFeed, { symbol: "600519.SH", name: "贵州茅台" }),
        ),
      ),
    );

    expect(fetchStockNewsFeed).not.toHaveBeenCalled();
    expect(container.textContent).toContain("detail.news.loginRequired");
    const button = container.querySelector("button");
    expect(button?.textContent).toBe("detail.news.signIn");
    await act(async () => {
      button!.click();
    });
    expect(accountState.signIn).toHaveBeenCalledTimes(1);
  });
});
