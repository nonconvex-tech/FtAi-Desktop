import { afterEach, describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import { track } from "@ftai/plugin-sdk-internal/app";
import type { MarketTradingStatus } from "@ftai/market-data";
import {
  createWatchlist,
  listMarketStatus,
  marketStatusOf,
  type WatchlistPorts,
} from "../src/client/react/runtime.ts";
import { createRemoteBinding } from "../src/client/lib/remote-binding.ts";
import {
  WatchlistError,
  type WatchlistItem,
} from "../src/client/services/watchlist-api.ts";
import {
  defaultListColumnConfig,
  setListColumnHidden,
} from "../src/client/lib/list-columns.ts";
import {
  parseRealtimeQuote,
  type RealtimeQuote,
} from "../src/client/lib/realtime-quote.ts";

const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
};
const item = (symbol = "600000.SH", close = "10"): WatchlistItem => ({
  symbol,
  close,
  name: symbol,
  board: null,
  change_rate: 0,
  pinned: false,
});
const empty = () =>
  ({
    twoDay: { status: "fulfilled", value: null },
    weeklyDailyKline: { status: "fulfilled", value: null },
  }) as const;
const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};
function setup(overrides: Partial<WatchlistPorts> = {}) {
  vi.useFakeTimers();
  const subscriptions: {
    symbols: string[];
    handler(quotes: RealtimeQuote[]): void;
    stop: ReturnType<typeof vi.fn>;
  }[] = [];
  const ports = {
    list: vi.fn(async () => [item()]),
    add: vi.fn(async () => {}),
    remove: vi.fn(async () => {}),
    search: vi.fn(async () => [
      { name: "proof", symbol: "000001.SZ", symbol_id: "000001" },
    ]),
    series: vi.fn(async () => empty()),
    status: vi.fn(async () => "open" as const),
    quotes: vi.fn((symbols, handler) => {
      const stop = vi.fn();
      subscriptions.push({ symbols, handler, stop });
      return stop;
    }),
    realtimeExchanges: vi.fn(async () => ["SH", "SZ"]),
    hidden: vi.fn(() => false),
    preferences: { get: async (_key: string, fallback: unknown) => fallback, set: vi.fn() },
    ...overrides,
  } satisfies WatchlistPorts;
  const runtime = createWatchlist(ports);
  runtime.setAccount("A");
  runtime.setConnected(true);
  const hide = runtime.show(() =>
    runtime.getSnapshot().items.map((value) => value.symbol),
  );
  return { runtime, ports, subscriptions, hide };
}
afterEach(() => {
  vi.useRealTimers();
});

describe("React 自选实例状态与资源", () => {
  it("手动刷新重取全部小图，后台列表轮询不重建已有小图", async () => {
    const { runtime, ports } = setup();
    await flush();
    expect(ports.series).toHaveBeenCalledTimes(1);
    await runtime.load(true);
    await flush();
    expect(ports.series).toHaveBeenCalledTimes(1);
    await runtime.load();
    await flush();
    expect(ports.series).toHaveBeenCalledTimes(2);
    runtime.dispose();
  });

  it("快照稳定，前台读取重试时忽略旧响应，行选择删除后落相邻项", async () => {
    const first = deferred<WatchlistItem[]>(),
      next = deferred<WatchlistItem[]>();
    const { runtime, ports } = setup({
      list: vi
        .fn()
        .mockReturnValueOnce(first.promise)
        .mockReturnValueOnce(next.promise)
        .mockResolvedValue([item("B"), item("C")]),
    });
    const snapshot = runtime.getSnapshot();
    expect(runtime.getSnapshot()).toBe(snapshot);
    const retry = runtime.load();
    next.resolve([item("A"), item("B"), item("C")]);
    await retry;
    first.resolve([item("OLD")]);
    await flush();
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual([
      "A",
      "B",
      "C",
    ]);
    runtime.select("B");
    await runtime.mutate("B", false);
    expect(ports.remove).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().activeSymbol).toBe("C"); // 删除落到相邻项，随后刷新不抢回已作出的选择。
    runtime.dispose();
  });
  it("切换公司或账号取消所有旧请求，晚返回的列表不能进入新主体", async () => {
    const old = deferred<WatchlistItem[]>();
    const list = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValue([item("B")]);
    const { runtime } = setup({ list });
    const signal = list.mock.calls[0]![1] as AbortSignal;
    runtime.setAccount("A:company-2");
    await flush();
    expect(signal.aborted).toBe(true);
    old.resolve([item("A")]);
    await flush();
    expect(runtime.getSnapshot().items[0]?.symbol).toBe("B");
    runtime.setAccount(null);
    expect(runtime.getSnapshot().items).toEqual([]);
    expect(runtime.getSnapshot().watched.size).toBe(0);
    runtime.dispose();
  });
  it("切回同一账号后只接受本次读取的置顶偏好", async () => {
    const previous = deferred<unknown>();
    const current = deferred<unknown>();
    const reads = [previous, current];
    const { runtime } = setup({
      preferences: {
        get: (key, fallback) =>
          key === "pins:A" ? reads.shift()!.promise : Promise.resolve(fallback),
        set: vi.fn(),
      },
    });
    runtime.setAccount("B");
    runtime.setAccount("A");
    previous.resolve({ "600000.SH": true });
    await previous.promise;
    expect(runtime.getSnapshot().pinsReady).toBe(false);
    current.resolve({ "000001.SZ": true });
    await current.promise;
    expect(runtime.getSnapshot().pins).toEqual({ "000001.SZ": true });
    runtime.dispose();
  });

  it("重复增删只提交一次，已确认添加即使刷新失败也不重新发送", async () => {
    const added = deferred<void>();
    const { runtime, ports } = setup({ add: vi.fn(() => added.promise) });
    await flush();
    const pending = runtime.mutate("000001.SZ", true);
    await runtime.mutate("000001.SZ", true);
    expect(ports.add).toHaveBeenCalledTimes(1);
    vi.mocked(ports.list).mockRejectedValue(new Error("GET failed"));
    added.resolve();
    await pending;
    expect(runtime.getSnapshot().watched.has("000001.SZ")).toBe(true);
    await runtime.mutate("000001.SZ", true);
    expect(ports.add).toHaveBeenCalledTimes(1);
    // 加自选后的刷新在后台：失败不把已有列表换成错误态。
    expect(runtime.getSnapshot().error).toBeNull();
    runtime.dispose();
  });

  it("隐藏当前排序列时清除排序并持久化无排序状态", async () => {
    const { runtime, ports } = setup();
    await flush();

    runtime.toggleSort("close");
    expect(runtime.getSnapshot().sort).toEqual({ key: "close", direction: "desc" });

    runtime.setColumnConfig(
      setListColumnHidden(defaultListColumnConfig(), "close", true),
    );

    expect(runtime.getSnapshot().sort).toBeNull();
    expect(ports.preferences.set).toHaveBeenCalledWith("sort", null);
    runtime.dispose();
  });
  it("小窗底部指数从偏好读回、坏值用默认，更换后写回偏好", async () => {
    const stored = ["000300.SH", "000688.SH", "899050.BJ"];
    const set = vi.fn();
    const { runtime } = setup({
      preferences: { get: async (key: string, fallback: unknown) => (key === "miniIndices" ? stored : fallback), set },
    });
    expect(runtime.getSnapshot().miniIndices).toEqual(["000001.SH", "399001.SZ", "399006.SZ"]);
    await flush();
    expect(runtime.getSnapshot().miniIndices).toEqual(stored);
    runtime.setMiniIndices(["000001.SH", "000688.SH", "899050.BJ"]);
    expect(set).toHaveBeenCalledWith("miniIndices", ["000001.SH", "000688.SH", "899050.BJ"]);
    runtime.dispose();
    const broken = setup({
      preferences: { get: async (key: string, fallback: unknown) => (key === "miniIndices" ? ["600519.SH", "x", 1] : fallback), set: vi.fn() },
    });
    await flush();
    expect(broken.runtime.getSnapshot().miniIndices).toEqual(["000001.SH", "399001.SZ", "399006.SZ"]);
    broken.runtime.dispose();
  });
  it("详情 K 线的图表库默认 ECharts，从偏好读回、坏值忽略，切换后写回偏好", async () => {
    const set = vi.fn();
    const { runtime } = setup({
      preferences: { get: async (key: string, fallback: unknown) => (key === "chartEngine" ? "klinecharts" : fallback), set },
    });
    expect(runtime.getSnapshot().chartEngine).toBe("echarts");
    await flush();
    expect(runtime.getSnapshot().chartEngine).toBe("klinecharts");
    runtime.setChartEngine("echarts");
    expect(runtime.getSnapshot().chartEngine).toBe("echarts");
    expect(set).toHaveBeenCalledWith("chartEngine", "echarts");
    runtime.dispose();
    const broken = setup({
      preferences: { get: async (key: string, fallback: unknown) => (key === "chartEngine" ? "tradingview" : fallback), set: vi.fn() },
    });
    await flush();
    expect(broken.runtime.getSnapshot().chartEngine).toBe("echarts");
    broken.runtime.dispose();
  });
  it("加自选后后台刷新：不进加载态，只给新加的一只拉小图", async () => {
    const { runtime, ports } = setup();
    await flush();
    expect(ports.series).toHaveBeenCalledTimes(1);
    vi.mocked(ports.list).mockResolvedValue([item(), item("000001.SZ")]);
    const loading: boolean[] = [];
    const stop = runtime.subscribe(() => loading.push(runtime.getSnapshot().loading));
    await runtime.mutate("000001.SZ", true);
    await flush();
    stop();
    expect(loading).not.toContain(true);
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual(["600000.SH", "000001.SZ"]);
    expect(vi.mocked(ports.series).mock.calls.map((call) => call[0])).toEqual(["600000.SH", "000001.SZ"]);
    runtime.dispose();
  });
  it("休市时加自选后的后台刷新失败，下一轮轮询补拉，新行出现", async () => {
    const { runtime, ports } = setup({
      status: vi.fn(async () => "closed_all_day" as const),
      list: vi
        .fn()
        .mockResolvedValueOnce([item()])
        .mockRejectedValueOnce(new WatchlistError("unavailable"))
        .mockResolvedValue([item(), item("000001.SZ")]),
    });
    await flush();
    await runtime.mutate("000001.SZ", true);
    await flush();
    expect(runtime.getSnapshot().watched.has("000001.SZ")).toBe(true);
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual(["600000.SH"]);
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual(["600000.SH", "000001.SZ"]);
    // 补拉成功后标记清掉：休市的后续轮询不再读列表。
    await vi.advanceTimersByTimeAsync(20_000);
    expect(ports.list).toHaveBeenCalledTimes(3);
    runtime.dispose();
  });
  it("成功删除先提交本地集合，后台读取失败不回滚；旧 GET 不能恢复删除项", async () => {
    const old = deferred<WatchlistItem[]>();
    const { runtime, ports } = setup({
      list: vi.fn(async () => [item("A"), item("B"), item("C")]),
    });
    await flush();
    runtime.select("B");
    vi.mocked(ports.list)
      .mockImplementationOnce(() => old.promise)
      .mockRejectedValue(new Error("refresh failed"));
    const polling = runtime.load(true);
    await runtime.mutate("B", false);
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual([
      "A",
      "C",
    ]);
    expect(runtime.getSnapshot().activeSymbol).toBe("C");
    expect(runtime.getSnapshot().error).toBe(null);
    old.resolve([item("B")]);
    await polling;
    expect(runtime.getSnapshot().watched.has("B")).toBe(false);
    runtime.dispose();
  });
  it("旧主体增删的 finally 不清除新主体同代码 pending，也不触发重发", async () => {
    const old = deferred<void>(),
      next = deferred<void>();
    const { runtime, ports } = setup({
      remove: vi
        .fn()
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(next.promise),
    });
    await flush();
    const a = runtime.mutate("600000.SH", false);
    runtime.setAccount("B");
    await flush();
    const b = runtime.mutate("600000.SH", false);
    old.resolve();
    await a;
    expect(runtime.getSnapshot().pending.has("600000.SH")).toBe(true);
    expect(ports.remove).toHaveBeenCalledTimes(2);
    next.resolve();
    await b;
    runtime.dispose();
  });
  it("断线作废响应，重连接只读重载，不重试旧写入", async () => {
    const writing = deferred<void>();
    const { runtime, ports } = setup({ remove: vi.fn(() => writing.promise) });
    await flush();
    const task = runtime.mutate("600000.SH", false);
    runtime.setConnected(false);
    expect(runtime.getSnapshot().error).toBe("unavailable");
    expect(runtime.getSnapshot().pending.size).toBe(0);
    runtime.setConnected(true);
    await flush();
    writing.resolve();
    await task;
    expect(ports.remove).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().loaded).toBe(true);
    runtime.dispose();
  });
  it("名称缺失时按需补一次名称", async () => {
    const resolveName = vi.fn(async () => "详情名称");
    const { runtime, ports } = setup({
      list: vi.fn(async () => [{ ...item("000016.SH"), name: null }]),
      resolveName,
    });
    await flush();
    expect(resolveName).toHaveBeenCalledWith("000016.SH", expect.any(AbortSignal));
    expect(runtime.getSnapshot().items[0]?.name).toBe("详情名称");
    expect(ports.remove).not.toHaveBeenCalled();
    runtime.dispose();
  });
  it("补不到名称时保留 null，不自动清理自选", async () => {
    const resolveName = vi.fn(async () => null);
    const { runtime, ports } = setup({
      list: vi.fn(async () => [{ ...item("000016.SH"), name: null }]),
      resolveName,
    });
    await flush();
    expect(resolveName).toHaveBeenCalledWith("000016.SH", expect.any(AbortSignal));
    expect(runtime.getSnapshot().items[0]?.name).toBeNull();
    expect(ports.remove).not.toHaveBeenCalled();
    runtime.dispose();
  });
  it("没有交易状态的市场按间隔刷新，休市的 A 股小图不跟着重拉", async () => {
    const status = vi.fn(async (market: string) => (market === "us" ? "untracked" : "closed_all_day") as MarketTradingStatus);
    const { runtime, ports } = setup({
      status,
      list: vi.fn(async () => [item("600000.SH"), item("AAPL.US")]),
    });
    runtime.setMarkets(["cn", "us"]);
    await flush();
    vi.mocked(ports.series).mockClear();
    vi.mocked(ports.list).mockClear();
    await vi.advanceTimersByTimeAsync(10_000);
    await flush();
    expect(ports.list).toHaveBeenCalledTimes(1);
    expect(vi.mocked(ports.list).mock.calls[0]![0]).toEqual(["cn", "us"]);
    expect(vi.mocked(ports.series).mock.calls.map((call) => call[0])).toEqual(["AAPL.US"]);
    // 界面按代码读时没有状态，标题栏按有状态的 A 股显示。
    expect(marketStatusOf(runtime.getSnapshot(), "AAPL.US")).toBeNull();
    expect(listMarketStatus(runtime.getSnapshot())).toBe("closed_all_day");
    runtime.dispose();
  });
  it("开放的市场变了就重拉列表", async () => {
    const { runtime, ports } = setup();
    await flush();
    vi.mocked(ports.list).mockClear();
    runtime.setMarkets(["cn"]);
    expect(ports.list).not.toHaveBeenCalled();
    runtime.setMarkets(["cn", "us"]);
    await flush();
    expect(vi.mocked(ports.list).mock.calls.map((call) => call[0])).toEqual([["cn", "us"]]);
    runtime.dispose();
  });
  it("报价按时间取最新，未知标的、旧订阅和乱序批次被隔离", async () => {
    const { runtime, subscriptions, hide } = setup();
    await flush();
    const quote = (price: number, time: number) =>
      parseRealtimeQuote({
        type: "quote",
        symbol: "600000.XSHG",
        time,
        lastPrice: price,
      })!;
    const subscription = subscriptions[0]!;
    subscription.handler([quote(12, 3000), quote(11, 2000)]);
    expect(runtime.getSnapshot().items[0]?.close).toBe("12");
    subscription.handler([quote(10, 1000)]);
    expect(runtime.getSnapshot().items[0]?.close).toBe("12");
    expect(runtime.getSnapshot().quotes["600000.SH"]?.price).toEqual(
      new Decimal(12),
    );
    hide();
    subscription.handler([quote(99, 4000)]);
    expect(subscription.stop).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().items[0]?.close).toBe("12");
    runtime.dispose();
  });
  it("图表响应按标的与请求隔离，单列失败可重试，离页丢弃迟到结果", async () => {
    const slow = deferred<ReturnType<typeof empty>>();
    const { runtime, ports, hide } = setup({
      series: vi
        .fn()
        .mockResolvedValueOnce({
          ...empty(),
          twoDay: { status: "rejected", reason: new Error("no chart") },
        })
        .mockReturnValueOnce(slow.promise)
        .mockResolvedValue(empty()),
    });
    await flush();
    expect(runtime.getSnapshot().charts["600000.SH"]?.twoDay.status).toBe(
      "error",
    );
    const retry = runtime.retryChart("600000.SH", "twoDay");
    hide();
    slow.resolve(empty());
    await retry;
    expect(runtime.getSnapshot().charts).toEqual({});
    expect(
      (vi.mocked(ports.series).mock.calls[1]![1] as AbortSignal).aborted,
    ).toBe(true);
    runtime.dispose();
  });
  it("未授权与加载失败可恢复；销毁幂等，旧订阅不再通知", async () => {
    const { runtime, ports } = setup({
      list: vi
        .fn()
        .mockRejectedValueOnce(new WatchlistError("unauthorized"))
        .mockResolvedValue([item()]),
    });
    await flush();
    expect(runtime.getSnapshot().error).toBe("unauthorized");
    await runtime.load();
    expect(runtime.getSnapshot().error).toBe(null);
    const listener = vi.fn();
    runtime.subscribe(listener);
    runtime.dispose();
    listener.mockClear();
    runtime.dispose();
    runtime.setAccount("B");
    await runtime.load();
    runtime.search("a");
    expect(listener).not.toHaveBeenCalled();
    expect(ports.list).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("remote 连接等待", () => {
  it("取消等待及时拒绝，重连不会发出旧等待；旧连接撤销不清新连接", async () => {
    const changed = vi.fn(),
      binding = createRemoteBinding("proof", changed);
    const request = new AbortController(),
      waiting = binding.ready(request.signal);
    request.abort();
    await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
    const cleanups: (() => void)[] = [];
    const context = () =>
      ({
        effect: (effect: () => () => void) => {
          cleanups.push(effect());
        },
      }) as never;
    const a = context(),
      b = context();
    binding.connect(a);
    binding.connect(b);
    cleanups[0]!();
    expect(await binding.ready()).toBe(b);
    binding.dispose();
    expect(binding.isConnected()).toBe(false);
    await expect(binding.ready()).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("表头排序与本机分组", () => {
  const memory = (initial: Record<string, unknown> = {}) => {
    const values = new Map(Object.entries(initial));
    return {
      values,
      get: async (key: string, fallback: unknown) =>
        values.has(key) ? values.get(key) : fallback,
      set: (key: string, value: unknown) => {
        values.set(key, value);
      },
    };
  };
  const symbols = (runtime: { getSnapshot(): { sortedItems: readonly WatchlistItem[] } }) =>
    runtime.getSnapshot().sortedItems.map((value) => value.symbol);
  it("列表重置与撤销同步保存列序、显隐、手动宽度和排序，保留置顶、选中项及小窗排序", async () => {
    const preferences = memory();
    const { runtime } = setup({ preferences, list: vi.fn(async () => [item("A"), item("B")]) });
    await flush();
    expect(runtime.resetListSettings()).toBeUndefined();
    const config = setListColumnHidden(defaultListColumnConfig(), "change", true);
    config.order.splice(2, 2, "close", "twoDay");
    config.widths.close = 120;
    runtime.setColumnConfig(config);
    runtime.toggleSort("close");
    runtime.toggleMiniSort("change_rate");
    runtime.setPinned("B", true);
    runtime.select("A");
    const before = runtime.getSnapshot();
    const undo = runtime.resetListSettings();
    expect(runtime.getSnapshot()).toMatchObject({
      columnConfig: defaultListColumnConfig(), sort: null, activeSymbol: "A",
      pins: { B: true }, miniSort: before.miniSort,
    });
    expect(symbols(runtime)).toEqual(["B", "A"]);
    expect(preferences.values.get("columns")).toEqual(defaultListColumnConfig());
    expect(preferences.values.get("sort")).toBeNull();
    expect(runtime.resetListSettings()).toBeUndefined();
    undo!();
    expect(runtime.getSnapshot()).toMatchObject({ columnConfig: config, sort: before.sort });
    const reopened = setup({ preferences });
    await flush();
    expect(reopened.runtime.getSnapshot()).toMatchObject({ columnConfig: config, sort: before.sort });
    reopened.runtime.dispose();
    runtime.dispose();
  });

  it("手动锁定默认宽度仍可重置，过期撤销不能覆盖新设置或跨账号生效", async () => {
    const { runtime } = setup();
    await flush();
    const defaults = defaultListColumnConfig();
    runtime.setColumnConfig({ ...defaults, widths: { close: 80 } });
    const undo = runtime.resetListSettings();
    runtime.toggleSort("change_rate");
    undo!();
    expect(runtime.getSnapshot().columnConfig).toEqual(defaults);
    expect(runtime.getSnapshot().sort?.key).toBe("change_rate");
    const previousAccountUndo = runtime.resetListSettings();
    runtime.setAccount("B");
    previousAccountUndo!();
    expect(runtime.getSnapshot().sort).toBeNull();
    runtime.dispose();
  });

  it("只改显示顺序，行情刷新按新值重排，上下键按显示顺序走，偏好重开后沿用", async () => {
    const preferences = memory();
    const { runtime, subscriptions } = setup({
      preferences,
      list: vi.fn(async () => [item("600000.SH", "10"), item("000001.SZ", "20")]),
    });
    await flush();
    runtime.toggleSort("close");
    expect(symbols(runtime)).toEqual(["000001.SZ", "600000.SH"]);
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual([
      "600000.SH",
      "000001.SZ",
    ]);
    runtime.select("000001.SZ");
    runtime.selectAdjacent(1);
    expect(runtime.getSnapshot().activeSymbol).toBe("600000.SH");
    subscriptions.at(-1)!.handler([
      parseRealtimeQuote({
        type: "quote",
        symbol: "600000.XSHG",
        time: 1_780_000_000_123,
        lastPrice: 30,
      })!,
    ]);
    expect(symbols(runtime)).toEqual(["600000.SH", "000001.SZ"]);
    expect(preferences.values.get("sort")).toEqual({ key: "close", direction: "desc" });
    // 同一列循环：降序 → 升序 → 原顺序。
    runtime.toggleSort("close");
    expect(runtime.getSnapshot().sort).toEqual({ key: "close", direction: "asc" });
    runtime.toggleSort("close");
    expect(runtime.getSnapshot().sort).toBeNull();
    expect(symbols(runtime)).toEqual(["600000.SH", "000001.SZ"]);
    runtime.toggleSort("close");
    runtime.dispose();
    const reopened = setup({ preferences });
    await flush();
    expect(reopened.runtime.getSnapshot().sort).toEqual({ key: "close", direction: "desc" });
    reopened.runtime.dispose();
  });
  it("小窗排序与主窗口互不影响，单独存偏好，重开后沿用；小窗没有的列不认", async () => {
    const preferences = memory();
    const { runtime } = setup({ preferences });
    await flush();
    runtime.toggleMiniSort("change_rate");
    expect(runtime.getSnapshot().miniSort).toEqual({ key: "change_rate", direction: "desc" });
    expect(runtime.getSnapshot().sort).toBeNull();
    runtime.toggleSort("close");
    expect(runtime.getSnapshot().miniSort).toEqual({ key: "change_rate", direction: "desc" });
    expect(preferences.values.get("miniSort")).toEqual({ key: "change_rate", direction: "desc" });
    runtime.dispose();
    const reopened = setup({ preferences });
    await flush();
    expect(reopened.runtime.getSnapshot().miniSort).toEqual({ key: "change_rate", direction: "desc" });
    reopened.runtime.dispose();
    preferences.values.set("miniSort", { key: "volume", direction: "asc" });
    const unknown = setup({ preferences });
    await flush();
    expect(unknown.runtime.getSnapshot().miniSort).toBeNull();
    unknown.runtime.dispose();
  });
  it("批量删分组一次存偏好，含当前分组时回到「全部」，不动自选", async () => {
    const preferences = memory();
    const { runtime } = setup({ preferences, list: vi.fn(async () => [item("A"), item("B")]) });
    await flush();
    const [a, b, c] = ["a", "b", "c"].map((name) => runtime.createGroup(name, { select: false }));
    runtime.setGroupMember(a!, "A", true);
    runtime.selectGroup(b!);
    const set = vi.spyOn(preferences, "set");
    runtime.deleteGroups([a!, b!, "missing"]);
    expect(set).toHaveBeenCalledTimes(1);
    expect(runtime.getSnapshot().groups.map((group) => group.id)).toEqual([c]);
    expect(runtime.getSnapshot().activeGroupId).toBeNull();
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual(["A", "B"]);
    // 不含当前分组时选中不变。
    runtime.selectGroup(c!);
    runtime.deleteGroups([]);
    expect(runtime.getSnapshot().activeGroupId).toBe(c);
    runtime.dispose();
  });
  it("读回前已点过表头或改过分组时，以用户的为准", async () => {
    const pending = deferred<unknown>();
    const { runtime } = setup({
      preferences: { get: () => pending.promise, set() {} },
    });
    runtime.toggleSort("close");
    runtime.createGroup("mine");
    pending.resolve(null);
    await flush();
    expect(runtime.getSnapshot().sort).toEqual({ key: "close", direction: "desc" });
    expect(runtime.getSnapshot().groups.map((group) => group.name)).toEqual(["mine"]);
    runtime.dispose();
  });
  it("分组按服务端列表过滤、按加入顺序显示，跟随增删自选，存偏好且坏数据丢掉", async () => {
    const preferences = memory();
    const list = vi.fn(async () => [item("A", "10"), item("B", "30"), item("C", "20")]);
    const { runtime, ports } = setup({ preferences, list });
    await flush();
    const tech = runtime.createGroup("tech");
    expect(runtime.getSnapshot().activeGroupId).toBe(tech);
    expect(symbols(runtime)).toEqual([]);
    expect(runtime.getSnapshot().activeSymbol).toBeNull();
    // 按加入顺序；一只股票可在多组。
    runtime.setGroupMember(tech, "C", true);
    runtime.setGroupMember(tech, "A", true);
    expect(runtime.getSnapshot().activeSymbol).toBe("C");
    const bank = runtime.createGroup("bank");
    runtime.setGroupMember(bank, "A", true);
    // 行右键菜单建组：直接带上这一行，留在当前分组。
    const energy = runtime.createGroup("energy", { symbol: "B", select: false });
    expect(runtime.getSnapshot().activeGroupId).toBe(bank);
    expect(runtime.isGroupMember(energy, "B")).toBe(true);
    runtime.deleteGroup(energy);
    runtime.selectGroup(tech);
    expect(symbols(runtime)).toEqual(["C", "A"]);
    expect(runtime.isGroupMember(bank, "A")).toBe(true);
    // 表头排序在分组视图里同样生效。
    runtime.toggleSort("close");
    expect(symbols(runtime)).toEqual(["C", "A"]);
    runtime.toggleSort("close");
    expect(symbols(runtime)).toEqual(["A", "C"]);
    runtime.toggleSort("close");
    // 移出当前选中的成员，选中落到显示顺序里的相邻项。
    runtime.select("C");
    runtime.setGroupMember(tech, "C", false);
    expect(symbols(runtime)).toEqual(["A"]);
    expect(runtime.getSnapshot().activeSymbol).toBe("A");
    runtime.setGroupMember(tech, "C", true);

    // 不在服务端列表里的成员不显示；在分组视图里加自选同时进组。
    list.mockResolvedValue([item("A", "10"), item("B", "30"), item("C", "20"), item("D", "5")]);
    await runtime.mutate("D", true, [tech]);
    expect(symbols(runtime)).toEqual(["A", "C", "D"]);
    // 下拉里勾选几个分组就一起加入；已删掉的分组 id 忽略。
    list.mockResolvedValue([item("A", "10"), item("B", "30"), item("C", "20"), item("D", "5"), item("E", "1")]);
    await runtime.mutate("E", true, [tech, bank, "gone"]);
    expect(runtime.isGroupMember(tech, "E") && runtime.isGroupMember(bank, "E")).toBe(true);
    // 加自选失败时不写分组成员。
    vi.mocked(ports.add).mockRejectedValueOnce(new WatchlistError("unavailable"));
    await expect(runtime.mutate("F", true, [bank])).rejects.toThrow();
    expect(runtime.isGroupMember(bank, "F")).toBe(false);
    // 批量加入、移出一个分组，已在组里的不重复。
    runtime.setGroupMembers(bank, ["B", "A", "E"], true);
    expect(runtime.getSnapshot().groups.find((group) => group.id === bank)!.symbols).toEqual(["A", "E", "B"]);
    runtime.setGroupMembers(bank, ["B", "E"], false);
    expect(runtime.getSnapshot().groups.find((group) => group.id === bank)!.symbols).toEqual(["A"]);
    runtime.setGroupMember(tech, "E", false);
    // 删自选从各组移除。
    list.mockResolvedValue([item("B", "30"), item("C", "20"), item("D", "5")]);
    await runtime.mutate("A", false);
    expect(runtime.isGroupMember(tech, "A")).toBe(false);
    expect(runtime.isGroupMember(bank, "A")).toBe(false);

    runtime.renameGroup(bank, "finance");
    runtime.deleteGroup(tech);
    expect(runtime.getSnapshot().activeGroupId).toBeNull();
    expect(symbols(runtime)).toEqual(["B", "C", "D"]);
    expect(preferences.values.get("groups")).toEqual([
      { id: bank, name: "finance", symbols: [] },
    ]);

    // 选中不存在的分组回到「全部」；换主体保留分组、回到「全部」。
    runtime.selectGroup("missing");
    expect(runtime.getSnapshot().activeGroupId).toBeNull();
    runtime.selectGroup(bank);
    runtime.setAccount("B");
    expect(runtime.getSnapshot().activeGroupId).toBeNull();
    expect(runtime.getSnapshot().groups).toHaveLength(1);
    runtime.dispose();

    // 重开后分组从偏好读回；坏数据丢掉。
    preferences.values.set("groups", [
      { id: bank, name: "finance", symbols: [] },
      { id: 1 },
      { id: "x", name: "x", symbols: ["B", "B", 3] },
    ]);
    const reopened = setup({ preferences });
    await flush();
    expect(reopened.runtime.getSnapshot().groups).toEqual([
      { id: bank, name: "finance", symbols: [] },
      { id: "x", name: "x", symbols: ["B"] },
    ]);
    reopened.runtime.dispose();
  });
  it("删除后选中显示顺序里的相邻项，而不是服务端顺序里的", async () => {
    const list = vi.fn(async () => [item("A", "10"), item("B", "30"), item("C", "20")]);
    const { runtime } = setup({ list });
    await flush();
    runtime.toggleSort("close");
    expect(symbols(runtime)).toEqual(["B", "C", "A"]);
    runtime.select("C");
    list.mockResolvedValue([item("A", "10"), item("B", "30")]);
    await runtime.mutate("C", false);
    expect(runtime.getSnapshot().activeSymbol).toBe("A");
    runtime.dispose();
  });
  it("批量删除全部失败时不刷新，未登录单独报出", async () => {
    const { runtime, ports } = setup({
      list: vi.fn(async () => [item("A"), item("B")]),
      remove: vi.fn(async () => {
        throw new WatchlistError("unauthorized");
      }),
    });
    await flush();
    vi.mocked(ports.list).mockClear();
    expect(await runtime.removeMany(["A", "B"])).toEqual({
      removed: 0,
      failed: ["A", "B"],
      unauthorized: true,
    });
    expect(ports.list).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().items).toHaveLength(2);
    runtime.dispose();
  });
  it("批量删除跳过正在单只删除的代码，不计入删掉的只数", async () => {
    const single = deferred<void>();
    const { runtime, ports } = setup({
      list: vi.fn(async () => [item("A"), item("B")]),
      remove: vi.fn((symbol: string) => (symbol === "A" ? single.promise : Promise.resolve())),
    });
    await flush();
    const pending = runtime.mutate("A", false);
    await flush();
    expect(await runtime.removeMany(["A", "B"])).toEqual({
      removed: 1,
      failed: [],
      unauthorized: false,
    });
    expect(ports.remove).toHaveBeenCalledTimes(2);
    single.resolve();
    await pending;
    runtime.dispose();
  });
});
it("F4.8 非自选详情合入唯一报价流，切走后旧订阅结果失效", async () => {
  const { runtime, subscriptions } = setup();
  await flush();
  runtime.setDetailSymbol("000001.SZ");
  const detail = subscriptions.at(-1)!;
  expect(detail.symbols).toEqual(["000001.SZ", "600000.SH"]);
  expect(subscriptions[0]!.stop).toHaveBeenCalledOnce();
  runtime.setDetailSymbol(null);
  expect(detail.stop).toHaveBeenCalledOnce();
  detail.handler([{ symbol: "000001.SZ", timeMillis: 5 } as RealtimeQuote]);
  expect(runtime.getSnapshot().quotes["000001.SZ"]).toBeUndefined();
  // 集合回到最初的 A 也不能收第一次订阅的回调，新订阅的较早时间仍应正常进入。
  subscriptions[0]!.handler([
    parseRealtimeQuote({
      type: "quote",
      symbol: "600000.XSHG",
      time: 4000,
      lastPrice: 99,
    })!,
  ]);
  expect(runtime.getSnapshot().items[0]?.close).toBe("10");
  subscriptions
    .at(-1)!
    .handler([
      parseRealtimeQuote({
        type: "quote",
        symbol: "600000.XSHG",
        time: 3000,
        lastPrice: 11,
      })!,
    ]);
  expect(runtime.getSnapshot().items[0]?.close).toBe("11");

  runtime.dispose();
});
it("F4.8 六宫格和独立详情不加载隐藏列表小图，回列表只恢复一批", async () => {
  const { runtime, ports } = setup();
  await flush();
  runtime.setSmallCharts(false);
  expect(runtime.getSnapshot().charts).toEqual({});
  const count = ports.series.mock.calls.length;
  await runtime.load();
  await flush();
  expect(ports.series).toHaveBeenCalledTimes(count);
  runtime.setSmallCharts(true);
  await flush();
  expect(ports.series).toHaveBeenCalledTimes(count + 1);
  runtime.dispose();
});
it("市场页的代码并进同一条报价流，只接它报上来的代码；清空后退订", async () => {
  const { runtime, subscriptions } = setup();
  await flush();
  expect(subscriptions.at(-1)!.symbols).toEqual(["600000.SH"]);
  const count = subscriptions.length, owner = {};
  runtime.setMarketSymbols(["000001.SH", "899050.BJ", "00700.HK"], owner);
  // 已登记市场的代码都交给宿主，由宿主按行情源覆盖的交易所决定订不订（北证没有源覆盖）；未登记市场的代码不交。
  expect(subscriptions.at(-1)!.symbols).toEqual(["000001.SH", "600000.SH", "899050.BJ"]);
  expect(subscriptions).toHaveLength(count + 1);
  runtime.setMarketSymbols(["000001.SH", "899050.BJ"], owner);
  expect(subscriptions).toHaveLength(count + 1);
  const quote = (symbol: string) =>
    parseRealtimeQuote({ type: "quote", symbol, time: 1000, lastPrice: 12 })!;
  subscriptions.at(-1)!.handler([quote("000001.XSHG"), quote("000002.XSHG")]);
  expect(Object.keys(runtime.getSnapshot().quotes)).toEqual(["000001.SH"]);
  runtime.setMarketSymbols([], owner);
  expect(subscriptions.at(-1)!.symbols).toEqual(["600000.SH"]);
  runtime.dispose();
});
describe("小窗盯盘与自选页共用一份数据", () => {
  it("按使用者计数：任一方离开都不停掉另一方的数据，最后一方离开才停", async () => {
    const { runtime, subscriptions, hide } = setup();
    await flush();
    const release = runtime.acquire();
    const stream = subscriptions.at(-1)!;
    hide();
    expect(stream.stop).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().items.map((value) => value.symbol)).toEqual(["600000.SH"]);
    release();
    release();
    expect(stream.stop).toHaveBeenCalledTimes(1);
    const again = runtime.acquire();
    await flush();
    expect(runtime.getSnapshot().items).toHaveLength(1);
    again();
    runtime.dispose();
  });
  it("各使用者的实时代码分开登记，一方撤掉不影响另一方", async () => {
    const { runtime, subscriptions } = setup();
    await flush();
    const market = {}, mini = {};
    runtime.setMarketSymbols(["000001.SH"], market);
    runtime.setMarketSymbols(["399001.SZ"], mini);
    expect(subscriptions.at(-1)!.symbols).toEqual(["000001.SH", "399001.SZ", "600000.SH"]);
    runtime.setMarketSymbols([], market);
    expect(subscriptions.at(-1)!.symbols).toEqual(["399001.SZ", "600000.SH"]);
    runtime.dispose();
  });
});

describe("埋点", () => {
  const events = (name: string) =>
    vi.mocked(track).mock.calls.filter(([, event]) => event === name);

  it("批量删除对每个删成功的代码各报一次 item.remove，失败的不报", async () => {
    const { runtime } = setup({
      list: vi.fn(async () => [item("A"), item("B"), item("C")]),
      remove: vi.fn(async (symbol: string) => {
        if (symbol === "C") throw new WatchlistError("unavailable");
      }),
    });
    await flush();
    vi.mocked(track).mockClear();
    await runtime.removeMany(["A", "B", "C"]);
    expect(events("item.remove").map(([, , props]) => props)).toEqual([
      { symbol: "A", in_group: false },
      { symbol: "B", in_group: false },
    ]);
    runtime.dispose();
  });

  it("撤销后选标的、选分组不再上报", async () => {
    const { runtime } = setup({
      list: vi.fn(async () => [item("A"), item("B")]),
    });
    await flush();
    runtime.select("B");
    runtime.dispose();
    vi.mocked(track).mockClear();
    runtime.select("A");
    runtime.selectGroup(null);
    expect(vi.mocked(track)).not.toHaveBeenCalled();
    expect(runtime.getSnapshot().activeSymbol).toBe("B");
  });
});
