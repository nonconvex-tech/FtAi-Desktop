// @vitest-environment jsdom
/**
 * 标题栏行情同步时间控件：覆盖状态映射、跨日时间格式化、运行时同步时间与手动刷新、
 * 真实 DOM 交互、窄窗自适应降级，以及行情推送不触发 Tabs 条重渲染的隔离断言。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import {
  formatSyncClock,
  formatSyncDateTime,
  isSameShanghaiDay,
  resolveMarketSyncStatus,
} from "../src/client/lib/market-sync-status.ts";
import { parseRealtimeQuote, type RealtimeQuote } from "../src/client/lib/realtime-quote.ts";
import { createTabs } from "../src/client/react/Controls.tsx";
import { LOCAL_WATCHLIST_ACCOUNT, type Environment } from "../src/client/react/context.tsx";
import { createWatchlist, type WatchlistPorts } from "../src/client/react/runtime.ts";
import { createWatchlistUI } from "../src/client/react/ui-state.ts";
import type { WatchlistItem } from "../src/client/services/watchlist-api.ts";
import zhCN from "../src/client/i18n/zh-CN.ts";

vi.mock("@ftai/plugin-sdk-internal/app", () => ({
  useAccount: () => ({ user: { id: "A", activeCompanyId: "company-1" } }),
  track: vi.fn(),
}));

vi.mock("@ftai/plugin-sdk/app", async () => {
  const { createElement, forwardRef } = await import("react");
  const pass = ({ children }: { children?: unknown }) => children;
  const div = forwardRef<HTMLDivElement>((props, ref) => {
    const { children, ...rest } = props as Record<string, unknown>;
    return createElement("div", { ...rest, ref }, children as never);
  });
  return {
    stockChartOptions: {
      maIndicators: [],
      emaIndicators: [],
      candlePanes: [],
      intradayPanes: [],
      volumeRatioBaseDays: 5,
    },
    useMessages: (scope: unknown) => scope,
    Button: forwardRef<HTMLButtonElement>((props, ref) =>
      createElement("button", { ...props, ref }),
    ),
    Popover: pass,
    PopoverTrigger: pass,
    PopoverContent: div,
    Tooltip: pass,
    TooltipTrigger: pass,
    TooltipContent: () => null,
    DropdownMenu: pass,
    DropdownMenuTrigger: pass,
    DropdownMenuContent: div,
    DropdownMenuItem: div,
    DropdownMenuRadioGroup: div,
    DropdownMenuRadioItem: div,
    ContextMenu: pass,
    ContextMenuTrigger: pass,
    ContextMenuContent: div,
    ContextMenuItem: div,
    ContextMenuSeparator: () => null,
  };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function lookupMessage(root: Record<string, unknown>, key: string): string {
  let cursor: unknown = root;
  for (const part of key.split(".")) {
    if (!cursor || typeof cursor !== "object") return key;
    cursor = (cursor as Record<string, unknown>)[part];
  }
  return typeof cursor === "string" ? cursor : key;
}

function createZhScope(): MessageScope {
  const d: MessageScope["d"] = (value, options) =>
    new Intl.DateTimeFormat("zh-CN", options).format(
      typeof value === "number" ? new Date(value) : value,
    );
  const t: MessageScope["t"] = (key, named) => {
    let text = lookupMessage(zhCN as unknown as Record<string, unknown>, key);
    if (named) {
      for (const [name, value] of Object.entries(named)) {
        text = text.replaceAll(`{${name}}`, String(value));
      }
    }
    return text;
  };
  return {
    t,
    n: String,
    d,
    locale: () => "zh-CN",
    getSnapshot: () => ({ preference: "zh-CN", locale: "zh-CN" }),
    subscribe: () => () => {},
  };
}

const sampleItem = (symbol = "600519.SH", name = "贵州茅台"): WatchlistItem => ({
  symbol,
  name,
  board: null,
  pinned: false,
  close: "1528.60",
  change_rate: 0.0142,
});

const emptySeries = () =>
  ({
    twoDay: { status: "fulfilled", value: null },
    weeklyDailyKline: { status: "fulfilled", value: null },
  }) as const;

const flushMicrotasks = async () => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

let root: Root | undefined;
let container: HTMLDivElement | undefined;
let parentWidth = 640;
let resizeCallbacks: Array<() => void> = [];

beforeEach(() => {
  parentWidth = 640;
  resizeCallbacks = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resizeCallbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (
    this: HTMLElement,
  ) {
    return this.classList.contains("page-toolbar-path") ? parentWidth : 0;
  });
});

afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("market-sync-status 状态映射与时间格式化", () => {
  it("按连接异常 > 交易状态 > 首次同步中映射展示规格", () => {
    const live = resolveMarketSyncStatus({
      connected: true,
      hasError: false,
      syncFailed: false,
      marketStatus: "open",
      signedIn: true,
      hasRealtimeSymbols: true,
    });
    expect(live.kind).toBe("live");
    expect(live.pulse).toBe(true);
    expect(live.shortKey).toBeNull();
    expect(live.channelKey).toBe("syncStatus.channel.realtime");

    const timedSignedOut = resolveMarketSyncStatus({
      connected: true,
      hasError: false,
      syncFailed: false,
      marketStatus: "open",
      signedIn: false,
      hasRealtimeSymbols: true,
    });
    expect(timedSignedOut.kind).toBe("timed");
    expect(timedSignedOut.pulse).toBe(false);
    expect(timedSignedOut.shortKey).toBe("syncStatus.short.timed");
    expect(timedSignedOut.hintKey).toBe("syncStatus.hint.timedSignedOut");

    const timedBjOnly = resolveMarketSyncStatus({
      connected: true,
      hasError: false,
      syncFailed: false,
      marketStatus: "open",
      signedIn: true,
      hasRealtimeSymbols: false,
    });
    expect(timedBjOnly.kind).toBe("timed");
    expect(timedBjOnly.hintKey).toBe("syncStatus.hint.timed");

    const offline = resolveMarketSyncStatus({
      connected: true,
      hasError: false,
      syncFailed: true,
      marketStatus: "open",
      signedIn: true,
      hasRealtimeSymbols: true,
    });
    expect(offline.kind).toBe("offline");
    expect(offline.isError).toBe(true);
    expect(offline.dotClass).toBe("bg-status-error");

    for (const pausedStatus of [
      "lunch_break",
      "closed_post_close",
      "closed_pre_open",
      "closed_all_day",
    ] as const) {
      const paused = resolveMarketSyncStatus({
        connected: true,
        hasError: false,
        syncFailed: false,
        marketStatus: pausedStatus,
        signedIn: true,
        hasRealtimeSymbols: true,
      });
      expect(paused.channelKey).toBeNull();
    }
  });

  it("按北京时间自然日决定展示时分秒还是月日时分", () => {
    const scope = createZhScope();
    // 2026-11-29 14:32:08 UTC+8
    const afternoon = Date.UTC(2026, 10, 29, 6, 32, 8);
    // 同日 14:35:00 UTC+8
    const sameDay = Date.UTC(2026, 10, 29, 6, 35, 0);
    // 次日 09:00:00 UTC+8
    const nextDay = Date.UTC(2026, 10, 30, 1, 0, 0);

    expect(isSameShanghaiDay(afternoon, sameDay)).toBe(true);
    expect(isSameShanghaiDay(afternoon, nextDay)).toBe(false);
    expect(formatSyncClock(afternoon, sameDay, scope.d)).toBe("14:32:08");
    expect(formatSyncClock(afternoon, nextDay, scope.d)).toBe("11/29 14:32");
    expect(formatSyncDateTime(afternoon, scope.d)).toBe("2026/11/29 14:32:08");
  });
});

describe("runtime 客户端同步时间与手动刷新", () => {
  it("首次加载、实时推送、市场页回写与手动刷新均推进客户端最后同步时间，切换主体清空", async () => {
    vi.useFakeTimers();
    const baseTime = Date.UTC(2026, 10, 29, 6, 32, 0);
    vi.setSystemTime(baseTime);

    let pushQuotes: (quotes: RealtimeQuote[]) => void = () => {};
    const list = vi.fn(async () => [sampleItem("600519.SH")]);
    const status = vi.fn(async () => "open" as const);
    const ports: WatchlistPorts = {
      list,
      add: async () => {},
      remove: async () => {},
      search: async () => [],
      series: async () => emptySeries(),
      status,
      quotes: (_symbols, handler) => {
        pushQuotes = handler;
        return () => {};
      },
      hidden: () => false,
      preferences: { get: async (_key, fallback) => fallback, set: () => {} },
    };

    const runtime = createWatchlist(ports);
    runtime.setAccount('["user-1","co-1"]');
    runtime.setConnected(true);
    const release = runtime.show(() => ["600519.SH"]);
    await flushMicrotasks();

    expect(runtime.getSnapshot().lastSyncedAt).toBe(baseTime);
    expect(runtime.getSnapshot().hasRealtimeSymbols).toBe(true);
    expect(runtime.getSnapshot().syncFailed).toBe(false);

    // 实时推送到达：更新客户端最后同步时间。
    vi.setSystemTime(baseTime + 8_000);
    const q = parseRealtimeQuote({
      type: "quote",
      symbol: "600519.XSHG",
      time: baseTime + 7_000,
      lastPrice: 1530,
    })!;
    pushQuotes([q]);
    expect(runtime.getSnapshot().lastSyncedAt).toBe(baseTime + 8_000);

    // 后台刷新失败：标为 syncFailed，保留上次同步时间。
    list.mockRejectedValueOnce(new Error("network down"));
    await runtime.load(true);
    expect(runtime.getSnapshot().syncFailed).toBe(true);
    expect(runtime.getSnapshot().lastSyncedAt).toBe(baseTime + 8_000);

    // 手动刷新恢复：同步重拉状态与列表、推进 pollTick，清除 syncFailed。
    vi.setSystemTime(baseTime + 20_000);
    const pollBefore = runtime.getSnapshot().pollTick;
    const refreshingPromise = runtime.refresh();
    expect(runtime.getSnapshot().refreshing).toBe(true);
    // 刷新进行中再次点击不重复发请求。
    await runtime.refresh();
    await refreshingPromise;
    expect(runtime.getSnapshot().refreshing).toBe(false);
    expect(runtime.getSnapshot().syncFailed).toBe(false);
    expect(runtime.getSnapshot().pollTick).toBe(pollBefore + 1);
    expect(runtime.getSnapshot().lastSyncedAt).toBe(baseTime + 20_000);

    // 市场页独立拉取回写同步时间。
    vi.setSystemTime(baseTime + 35_000);
    runtime.markSynced();
    expect(runtime.getSnapshot().lastSyncedAt).toBe(baseTime + 35_000);

    // 切换主体清空旧主体的同步时间。
    runtime.setAccount(LOCAL_WATCHLIST_ACCOUNT);
    expect(runtime.getSnapshot().lastSyncedAt).toBeNull();

    release();
    runtime.dispose();
  });
});

describe("标题栏 MarketSyncStatus 真实 DOM 交互与渲染隔离", () => {
  async function mountTabs(options: {
    account?: string;
    items?: WatchlistItem[];
    status?: "open" | "lunch_break" | "closed_post_close";
  } = {}) {
    vi.useFakeTimers();
    const baseTime = Date.UTC(2026, 10, 29, 6, 32, 8);
    vi.setSystemTime(baseTime);

    let pushQuotes: (quotes: RealtimeQuote[]) => void = () => {};
    const list = vi.fn(async () => options.items ?? [sampleItem("600519.SH")]);
    const status = vi.fn(async () => options.status ?? ("open" as const));
    const runtime = createWatchlist({
      list,
      add: async () => {},
      remove: async () => {},
      search: async () => [],
      series: async () => emptySeries(),
      status,
      quotes: (_symbols, handler) => {
        pushQuotes = handler;
        return () => {};
      },
      hidden: () => false,
      preferences: { get: async (_key, fallback) => fallback, set: () => {} },
    });
    runtime.setAccount(options.account ?? '["user-1","co-1"]');
    runtime.setConnected(true);
    const release = runtime.show(() => (options.items ?? [sampleItem()]).map((i) => i.symbol));
    await flushMicrotasks();

    const ui = createWatchlistUI({ readPreset: () => "primary-split", writePreset() {} }, () => {});
    const scope = createZhScope();
    const tSpy = vi.spyOn(scope, "t");
    const env = { runtime, ui, messages: scope } as unknown as Environment;
    const Tabs = createTabs(env);

    container = document.createElement("div");
    container.className = "page-toolbar-path";
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root!.render(h(Tabs));
    });
    return { runtime, list, status, baseTime, tSpy, pushQuotes: (q: RealtimeQuote[]) => pushQuotes(q), release };
  }

  it("盘中实时推送展示状态灯与时间、浮层使用非技术文案，且实时推送不触发 Tabs 重渲染", async () => {
    const { runtime, baseTime, tSpy, pushQuotes, release } = await mountTabs();
    const widget = container!.querySelector("[data-watchlist-sync-status]")!;
    expect(widget.getAttribute("data-watchlist-sync-status")).toBe("live");
    expect(widget.className).toContain("window-no-drag");
    expect(widget.className).toContain("ml-auto");

    const trigger = widget.querySelector("button")!;
    expect(trigger.textContent).toBe("14:32:08");
    expect(container!.textContent).toContain("沪深实时推送 · 北交所10s更新");
    expect(container!.textContent).toContain("实时同步中");
    expect(container!.textContent).not.toContain("轮询");

    // 收到实时报价推进时间：仅 MarketSyncStatus 重渲染，Tabs 自身不重算标签栏文案。
    tSpy.mockClear();
    vi.setSystemTime(baseTime + 5_000);
    await act(async () => {
      pushQuotes([
        parseRealtimeQuote({
          type: "quote",
          symbol: "600519.XSHG",
          time: baseTime + 4_000,
          lastPrice: 1532,
        })!,
      ]);
    });
    expect(trigger.textContent).toBe("14:32:13");
    expect(tSpy).not.toHaveBeenCalledWith("tabs.mine");

    // 点击浮层里的「立即刷新」：刷新时间推进到当前本地时刻。
    vi.setSystemTime(baseTime + 12_000);
    const refreshBtn = [...container!.querySelectorAll("button")].find(
      (btn) => btn.textContent?.includes("立即刷新"),
    )!;
    await act(async () => {
      refreshBtn.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      await flushMicrotasks();
    });
    expect(trigger.textContent).toBe("14:32:20");
    expect(container!.textContent).toContain("2026/11/29 14:32:20");

    release();
    runtime.dispose();
  });

  it("未登录显示定时更新，窄窗按阈值降级为仅时间与仅圆点", async () => {
    const { runtime, release } = await mountTabs({ account: LOCAL_WATCHLIST_ACCOUNT });
    const widget = container!.querySelector("[data-watchlist-sync-status]")!;
    const trigger = widget.querySelector("button")!;

    expect(widget.getAttribute("data-watchlist-sync-status")).toBe("timed");
    expect(trigger.textContent).toBe("定时更新 14:32:08");
    expect(container!.textContent).toContain("每 10 秒定时更新");
    expect(container!.textContent).toContain("登录后开启沪深实时推送");

    // 窄窗（360px）：只留时间，隐藏「定时更新」。
    parentWidth = 360;
    await act(async () => {
      for (const cb of resizeCallbacks) cb();
    });
    expect(trigger.textContent).toBe("14:32:08");

    // 极窄窗（220px）：只留状态灯圆点，无可见文字但保留完整 aria-label。
    parentWidth = 220;
    await act(async () => {
      for (const cb of resizeCallbacks) cb();
    });
    expect(trigger.textContent).toBe("");
    expect(trigger.getAttribute("aria-label")).toContain("2026/11/29 14:32:08");

    release();
    runtime.dispose();
  });

  it("午间休市与已收盘状态下浮层不展示数据通道行", async () => {
    for (const status of ["lunch_break", "closed_post_close"] as const) {
      const { runtime, release } = await mountTabs({ status });
      expect(container!.textContent).toContain("最后同步");
      expect(container!.textContent).toContain("时区口径");
      expect(container!.textContent).not.toContain("数据通道");
      release();
      runtime.dispose();
      await act(async () => root?.unmount());
      root = undefined;
      container?.remove();
      container = undefined;
    }
  });
});
