// @vitest-environment jsdom
/**
 * 渲染范围：一批报价只让换了报价的那一行与用到它的详情重渲染；离开再回到自选页沿用缓存，不重拉小图。
 * 挂真实的 View 与运行时，只把应用的公开组件换成替身；应用的 StockChart 替身记下每次渲染，按图表说明分辨是哪一行、
 * 还是右侧详情（列表行的小图是 compact）。
 */
import { afterEach, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import { act, createElement as h, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { StockSeries } from "@ftai/market-data";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import type { Environment } from "../src/client/react/context.tsx";
import { createView } from "../src/client/react/View.tsx";
import { createMiniWindowState } from "../src/client/react/MiniWindow.tsx";
import { createWatchlistUI } from "../src/client/react/ui-state.ts";
import { createWatchlist, type WatchlistPorts } from "../src/client/react/runtime.ts";
import { parseRealtimeQuote, type RealtimeQuote } from "../src/client/lib/realtime-quote.ts";

const charts = vi.hoisted(() => ({
  renders: [] as Array<{ description: string; compact: boolean }>,
}));
vi.mock("@ftai/plugin-sdk-internal/app", () => ({
  useAccount: () => ({ user: { id: "A", activeCompanyId: "company-1" } }),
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
    Button: forwardRef<HTMLButtonElement>((props, ref) => createElement("button", { ...props, ref })),
    Input: forwardRef<HTMLInputElement>((props, ref) => createElement("input", { ...props, ref })),
    useColResize: () => ({ startResize() {}, resize() {}, finishResize() {} }),
    ColResizeHandle: div,
    useWindowFocus: () => true,
    PopoverTrigger: pass,
    Popover: pass,
    PopoverAnchor: pass,
    PopoverContent: div,
    ScrollArea: forwardRef<HTMLDivElement>((props, ref) => {
      const { children, viewportRef, viewportClassName: _, scrollbars: __, ...rest } = props as Record<string, unknown>;
      return createElement(
        "div",
        { ...rest, ref },
        createElement("div", { ref: viewportRef, tabIndex: 0, "data-scroll-area-viewport": "" }, children as never),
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
    Dialog: ({ open, children }: { open?: boolean; children?: unknown }) => (open ? children : null),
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
    Tooltip: pass,
    TooltipTrigger: pass,
    TooltipContent: div,
    StockChart: (props: { description: string; compact?: boolean }) => {
      charts.renders.push({ description: props.description, compact: !!props.compact });
      return createElement("div", { role: "img", "aria-label": props.description });
    },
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
  charts.renders.length = 0;
  vi.unstubAllGlobals();
});

// 上海时间 2026-11-20 10:00 起的几分钟：报价与序列落在同一交易日，报价能叠进图里。
const OPEN = Date.UTC(2026, 10, 20, 2, 0);
const intraday = (): StockSeries => ({
  kind: "intraday",
  points: [{ timeMillis: OPEN, price: new Decimal(10), turnover: new Decimal(1e5), volume: new Decimal(100) }],
});
const daily = (): StockSeries => ({
  kind: "candlesticks",
  candles: [{
    openTimeMillis: OPEN - 3_600_000,
    closeTimeMillis: OPEN + 5 * 3_600_000,
    open: new Decimal(10),
    high: new Decimal(10),
    low: new Decimal(10),
    close: new Decimal(10),
    turnover: new Decimal(1e5),
    volume: new Decimal(100),
  }],
});
const row = (symbol: string) => ({
  symbol,
  name: symbol,
  board: null,
  pinned: false,
  close: "10",
  high: "9.99",
  change_rate: 0,
});
const flush = () =>
  act(async () => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  });

async function mount() {
  Element.prototype.scrollIntoView = () => {};
  // 表体文字宽度按字数算（每字 20px），列宽自适应才有可比的结果；表头标签（替身里是文案键）不计宽度。
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value(this: Range) {
      const head = (this.startContainer as Element).closest?.("thead");
      return { width: head ? 0 : this.toString().length * 20 };
    },
  });
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  let push: (quotes: RealtimeQuote[]) => void = () => {};
  const ports = {
    list: vi.fn(async () => [row("600000.SH"), row("600001.SH")]),
    add: async () => {},
    remove: async () => {},
    search: async () => [],
    series: vi.fn(async () => ({
      twoDay: { status: "fulfilled", value: intraday() },
      weeklyDailyKline: { status: "fulfilled", value: daily() },
    }) as const),
    status: async () => "closed_post_close" as const,
    hidden: () => false,
    quotes: (_symbols: string[], handler: (quotes: RealtimeQuote[]) => void) => {
      push = handler;
      return () => {};
    },
    preferences: { get: async (_key: string, fallback: unknown) => fallback, set() {} },
  } satisfies WatchlistPorts;
  const runtime = createWatchlist(ports);
  runtime.setConnected(true);
  const scope = {
    t: (key: string, named?: Record<string, unknown>) => (named ? `${key}|${JSON.stringify(named)}` : key),
    n: String,
    d: String,
    locale: () => "zh-CN",
  } as unknown as MessageScope;
  const ui = createWatchlistUI({ readPreset: () => "primary-split", writePreset() {} }, () => {});
  const environment = {
    runtime,
    ui,
    messages: scope,
    data: {
      loadSecurityInfo: async () => null,
      loadStockDetail: async () => null,
      loadStockDescription: async () => null,
      loadStockSeries: async (_symbol: string, interval: string) =>
        interval === "intraday" ? intraday() : daily(),
      loadCandlestickPage: async () => null,
      loadMultiDayIntradaySeries: async () => intraday(),
      loadIntradayVolumeBase: async () => [],
      loadIntradayIndicatorCandles: async () => [],
    },
    api: {},
    miniWindow: createMiniWindowState(),
    auxDocuments: new Set(),
    logger: { warn() {} },
    marketQuoteCache: new Map(),
  } as unknown as Environment;
  const View = createView(runtime, scope, environment);
  const commits = vi.fn();
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const show = () =>
    act(async () =>
      root!.render(h(Profiler, { id: "watchlist-view", onRender: commits }, h(View))),
    );
  const hide = () => act(async () => root!.render(null));
  await show();
  await flush();
  const quote = (symbol: string, price: number, minute: number, extra: Record<string, number> = {}) =>
    parseRealtimeQuote({
      type: "quote",
      symbol: symbol.replace(".SH", ".XSHG"),
      time: OPEN + minute * 60_000,
      lastPrice: price,
      ...extra,
    })!;
  return {
    runtime,
    ui,
    ports,
    commits,
    show,
    hide,
    send: (...quotes: RealtimeQuote[]) => act(async () => push(quotes)),
    quote,
  };
}

/** 这一行两张小图的渲染次数（compact 小图的说明里带名称，名称就是代码）。 */
const rowRenders = (symbol: string) =>
  charts.renders.filter((entry) => entry.compact && entry.description.includes(`"${symbol}"`)).length;
/** 右侧详情（四周期图）的渲染次数。 */
const detailRenders = () => charts.renders.filter((entry) => !entry.compact).length;
const price = (symbol: string) =>
  container!.querySelector(`tr[data-symbol="${symbol}"] td[data-column-id="close"]`)?.textContent;

it("一批只改一只的报价：只有那一行与用到它的详情重渲染", async () => {
  const { runtime, send, quote } = await mount();
  await act(async () => runtime.select("600000.SH"));
  await flush();
  expect(rowRenders("600000.SH")).toBeGreaterThan(0);
  expect(rowRenders("600001.SH")).toBeGreaterThan(0);
  expect(detailRenders()).toBeGreaterThan(0);

  // 改的是没选中的那一只：它这一行重画，选中的行与右侧详情都不动。
  let [a, b, detail] = [rowRenders("600000.SH"), rowRenders("600001.SH"), detailRenders()];
  await send(quote("600001.SH", 11, 1));
  expect(price("600001.SH")).toBe("11");
  expect(price("600000.SH")).toBe("10");
  expect(rowRenders("600001.SH")).toBeGreaterThan(b);
  expect(rowRenders("600000.SH")).toBe(a);
  expect(detailRenders()).toBe(detail);

  // 改的是选中的那一只：这一行与详情重画，另一行不动。
  [a, b, detail] = [rowRenders("600000.SH"), rowRenders("600001.SH"), detailRenders()];
  await send(quote("600000.SH", 12, 2));
  expect(price("600000.SH")).toBe("12");
  expect(rowRenders("600000.SH")).toBeGreaterThan(a);
  expect(detailRenders()).toBeGreaterThan(detail);
  expect(rowRenders("600001.SH")).toBe(b);

  // 全是旧批次（时间早于已收的报价）：不发布，谁都不重画。
  const snapshot = runtime.getSnapshot();
  [a, b, detail] = [rowRenders("600000.SH"), rowRenders("600001.SH"), detailRenders()];
  await send(quote("600000.SH", 9, 0), quote("600001.SH", 9, 0));
  expect(runtime.getSnapshot()).toBe(snapshot);
  expect([rowRenders("600000.SH"), rowRenders("600001.SH"), detailRenders()]).toEqual([a, b, detail]);
  runtime.dispose();
});

it("离开再回到自选页：先显示缓存的列表、报价与小图，不重拉小图", async () => {
  const { runtime, ports, show, hide, send, quote } = await mount();
  await send(quote("600000.SH", 12, 1));
  expect(ports.series).toHaveBeenCalledTimes(2);
  expect(ports.list).toHaveBeenCalledTimes(1);

  await hide();
  await show();
  // 回来的首帧就是上次的行与报价，不切成骨架屏。
  expect(container!.querySelectorAll("tr[data-symbol]")).toHaveLength(2);
  expect(price("600000.SH")).toBe("12");
  expect(container!.querySelectorAll('[role="img"][aria-label*="chart.aria"]')).toHaveLength(4);
  await flush();
  // 列表在后台刷新了一次；小图沿用缓存，没有新的请求。
  expect(ports.list).toHaveBeenCalledTimes(2);
  expect(ports.series).toHaveBeenCalledTimes(2);
  expect(price("600000.SH")).toBe("12");
  runtime.dispose();
});

it("报价让详情列的位数变多时，那一行自己量出新宽度，列跟着加宽", async () => {
  const { runtime, send, quote } = await mount();
  const width = () =>
    container!
      .querySelector('th[data-column-id="high"] [role="separator"]')
      ?.getAttribute("aria-valuenow");
  // "9.99" 四个字：4 × 20 + 10。
  expect(width()).toBe("90");
  // 同样位数的新价格不触发测量，宽度不变。
  await send(quote("600000.SH", 10, 1, { highPrice: 9.98 }));
  expect(width()).toBe("90");
  // 9.99 → 10.01 多了一位：5 × 20 + 10。
  await send(quote("600001.SH", 10, 1, { highPrice: 10.01 }));
  expect(width()).toBe("110");
  runtime.dispose();
});

it("指针在自选表与多栏视图各列间移动切换热力高亮，ListRow 与视图零 React 重渲染", async () => {
  const { runtime, ui, commits } = await mount();
  const table = container!.querySelector<HTMLTableElement>("table.watchlist-list-table")!;
  const rateCell = table.querySelector<HTMLElement>(
    'tr[data-symbol="600000.SH"] td[data-column-id="change_rate"]',
  )!;
  const day5Head = table.querySelector<HTMLElement>('th[data-column-id="change_rate_day5"]')!;
  const closeCell = table.querySelector<HTMLElement>(
    'tr[data-symbol="600000.SH"] td[data-column-id="close"]',
  )!;
  expect(rateCell.dataset.heatTier).toBe("flat");
  expect(table.dataset.heatColumn).toBeUndefined();

  const before = [rowRenders("600000.SH"), rowRenders("600001.SH")];
  commits.mockClear();
  await act(async () => {
    rateCell.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  expect(table.dataset.heatColumn).toBe("change_rate");
  await act(async () => {
    day5Head.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  expect(table.dataset.heatColumn).toBe("change_rate_day5");
  await act(async () => {
    closeCell.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  expect(table.dataset.heatColumn).toBeUndefined();
  await act(async () => {
    rateCell.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
    table.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }));
  });
  expect(table.dataset.heatColumn).toBeUndefined();
  expect([rowRenders("600000.SH"), rowRenders("600001.SH")]).toEqual(before);
  expect(commits).not.toHaveBeenCalled();

  // 多栏视图同样改写容器 dataset.heatActive，跨列悬停零重渲染。
  await act(async () => ui.preset("multi-column"));
  const multiCell = container!.querySelector<HTMLElement>("td[data-heat-column]")!;
  const multiWrapper = multiCell.closest("table")!.parentElement!;
  expect(multiCell.dataset.heatTier).toBe("flat");
  expect(multiWrapper.dataset.heatActive).toBeUndefined();
  commits.mockClear();
  await act(async () => {
    multiCell.dispatchEvent(new MouseEvent("pointerover", { bubbles: true }));
  });
  expect(multiWrapper.dataset.heatActive).toBe("true");
  await act(async () => {
    multiWrapper.dispatchEvent(
      new MouseEvent("pointerout", { bubbles: true, relatedTarget: document.body }),
    );
  });
  expect(multiWrapper.dataset.heatActive).toBeUndefined();
  expect(commits).not.toHaveBeenCalled();
  runtime.dispose();
});
