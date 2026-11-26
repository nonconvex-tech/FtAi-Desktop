import { createWatchlistUI } from "../src/client/react/ui-state.ts";
import type { Environment } from "../src/client/react/context.tsx";
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { act, createElement as h, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createView } from "../src/client/react/View.tsx";
import { createMiniWindowState } from "../src/client/react/MiniWindow.tsx";
import { createWatchlist, type WatchlistPorts } from "../src/client/react/runtime.ts";
import { createWatchlistColumns } from "../src/client/lib/watchlist-columns.ts";
import type { MessageScope } from "@ftai/plugin-sdk/features";
import { track } from "@ftai/plugin-sdk-internal/app";

const account = vi.hoisted(() => ({
  user: { id: "A", activeCompanyId: "company-1" },
}));
vi.mock("@ftai/plugin-sdk-internal/app", () => ({
  useAccount: () => account,
  focusAuxWindow: () => false,
  track: vi.fn(),
}));
vi.mock("@ftai/plugin-sdk/app", async () => {
  const { createElement, forwardRef } = await import("react");
  const pass = ({ children }: { children?: unknown }) => children;
  const div = forwardRef<HTMLDivElement>((props, ref) =>
    createElement(
      "div",
      { ref },
      (props as { children?: unknown }).children as never,
    ),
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
      // 列表的视口经 viewportRef 交给 View（可视行、焦点交还），替身保留根与视口两层。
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
      ContextMenuItem: ({ children, onSelect }: { children?: unknown; onSelect?(event: unknown): void }) =>
        createElement("button", { onClick: (event: unknown) => onSelect?.(event) }, children as never),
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
      DropdownMenuItem: ({ children, onSelect, role, ...rest }: { children?: unknown; role?: string; onSelect?(event: unknown): void }) =>
        createElement("button", { role, "aria-checked": (rest as Record<string, unknown>)["aria-checked"], onClick: () => onSelect?.({ preventDefault() {} }) }, children as never),
      DropdownMenuSeparator: () => null,
      useWindowFocus: () => true,
      StockChart: () => null,
      Tooltip: pass,
      TooltipTrigger: pass,
      TooltipContent: div,
    };
});
let root: Root | undefined;
let container: HTMLDivElement;
(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
afterEach(async () => {
  if (root) await act(async () => root?.unmount());
  root = undefined;
  container?.remove();
  account.user.activeCompanyId = "company-1";
  vi.mocked(track).mockClear();
});

it("小窗只在真实打开和关闭时上报", () => {
  const miniWindow = createMiniWindowState();
  miniWindow.open();
  miniWindow.open();
  miniWindow.close();

  expect(vi.mocked(track).mock.calls).toEqual([
    ["watchlist", "mini_window.open"],
    ["watchlist", "mini_window.close"],
  ]);
});

it("StrictMode 重放与主体切换后仍可订阅列表，卸载释放最后一条行情订阅", async () => {
  // 控件交互由真实桌面走查覆盖；这里只把应用端口替为稳定边界，验证实际 View 的订阅与清理。
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ width: 0 }),
  });
  const requests: AbortSignal[] = [];
  let active = 0;
  const runtime = createWatchlist({
    list: async (signal) => {
      requests.push(signal);
      return ["600000.SH", "000001.SZ"].map((symbol) => ({
        symbol,
        name: symbol,
        board: null,
        pinned: false,
        close: null,
        change_rate: null,
      }));
    },
    add: async () => {},
    remove: async () => {},
    search: async () => [],
    series: async () => ({
      twoDay: { status: "fulfilled", value: null },
      weeklyDailyKline: { status: "fulfilled", value: null },
    }),
    status: async () => "closed",
    hidden: () => false,
    quotes: () => {
      active++;
      return () => {
        active--;
      };
    },
    preferences: { get: async (_key, fallback) => fallback, set() {} },
  });
  runtime.setConnected(true);
  const scope = {
    t: (key: string) => key,
    n: String,
    locale: () => "zh-CN",
  } as unknown as MessageScope;
  const ui = createWatchlistUI(
    {
      readPreset: () => "multi-column",
      writePreset() {},
    },
    () => {},
  );
  // 基础列表的断言不挂行情底栏，单独把复杂布局设为不渲染的主分栏右区。
  ui.preset("primary-split");
  const data = {
    loadSecurityInfo: async () => null,
    loadStockDetail: async () => null, loadStockDescription: async () => null,
    loadStockSeries: async () => null,
    loadIntradayVolumeBase: async () => [],
    loadIntradayIndicatorCandles: async () => [],
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const environment = {
    runtime,
    ui,
    messages: scope,
    data,
    api: {},
    miniWindow: createMiniWindowState(),
    auxDocuments: new Set(),
    logger: { warn() {} },
  } as unknown as Environment;
  const View = createView(runtime, scope, environment);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(h(StrictMode, null, h(View))));
  expect(requests.length).toBe(2);
  expect(requests[0]?.aborted).toBe(true);
  expect(active).toBe(1);
  expect(container.querySelectorAll("tr[data-symbol]")).toHaveLength(2);
  await act(async () => runtime.select("000001.SZ"));
  expect(
    container.querySelector("tr.is-active")?.getAttribute("data-symbol"),
  ).toBe("000001.SZ");
  const handle = () =>
    container.querySelector<HTMLElement>(
      "th[data-column-id=name] [role=separator]",
    )!;
  await act(async () => {
    handle().dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  expect(handle().getAttribute("aria-valuenow")).toBe("94");
  account.user.activeCompanyId = "company-2";
  await act(async () => root!.render(h(StrictMode, null, h(View))));
  await act(async () => runtime.select("000001.SZ"));
  expect(
    container.querySelector("tr.is-active")?.getAttribute("data-symbol"),
  ).toBe("000001.SZ");
  expect(active).toBe(1);
  await act(async () => {
    handle().dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    );
  });
  expect(handle().getAttribute("aria-valuenow")).toBe("98");
  // 六宫格焦点与列表详情选择分离；输入法组合中的方向键不应翻格，Ctrl 滚轮不触发整页缩放。
  await act(async () => ui.preset("six-grid"));
  const grid = container.querySelector<HTMLElement>(".watchlist-grid")!;
  const cells = () => [
    ...grid.querySelectorAll<HTMLElement>(".watchlist-grid-cell"),
  ];
  await act(async () =>
    cells()[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true })),
  );
  expect(runtime.getSnapshot().activeSymbol).toBe("000001.SZ");
  const focused = () =>
    cells().findIndex((cell) => cell.classList.contains("is-focused"));
  expect(focused()).toBe(0);
  await act(async () =>
    grid.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "ArrowRight",
        isComposing: true,
        bubbles: true,
      }),
    ),
  );
  expect(focused()).toBe(0);
  const pinch = new WheelEvent("wheel", {
    ctrlKey: true,
    deltaY: 120,
    cancelable: true,
    bubbles: true,
  });
  await act(async () => grid.dispatchEvent(pinch));
  expect(pinch.defaultPrevented).toBe(true);
  expect(focused()).toBe(0);
  await act(async () =>
    grid.dispatchEvent(
      new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }),
    ),
  );
  expect(focused()).toBe(1);
  await act(async () => root!.unmount());
  root = undefined;
  expect(active).toBe(0);
  const snapshot = runtime.getSnapshot();
  runtime.dispose();
  expect(snapshot.charts).toEqual({});
});

const row = (symbol: string, close: string) => ({
  symbol,
  name: symbol,
  board: null,
  pinned: false,
  close,
  change_rate: null,
});
async function mountHome(overrides: Partial<WatchlistPorts> = {}) {
  Element.prototype.scrollIntoView = () => {};
  Object.defineProperty(Range.prototype, "getBoundingClientRect", {
    configurable: true,
    value: () => ({ width: 0 }),
  });
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const runtime = createWatchlist({
    list: async () => [row("A", "10"), row("B", "30"), row("C", "20")],
    add: async () => {},
    remove: async () => {},
    search: async () => [{ name: "new", symbol: "S.SH", symbol_id: "S" }],
    series: async () => ({
      twoDay: { status: "fulfilled", value: null },
      weeklyDailyKline: { status: "fulfilled", value: null },
    }),
    status: async () => "closed",
    hidden: () => false,
    quotes: () => () => {},
    preferences: { get: async (_key, fallback) => fallback, set() {} },
    ...overrides,
  });
  runtime.setConnected(true);
  const scope = {
    t: (key: string) => key,
    n: String,
    locale: () => "zh-CN",
  } as unknown as MessageScope;
  const ui = createWatchlistUI(
    {
      readPreset: () => "list",
      writePreset() {},
    },
    () => {},
  );
  ui.preset("primary-split");
  const environment = {
    runtime,
    ui,
    messages: scope,
    data: {
      loadSecurityInfo: async () => null,
      loadStockDetail: async () => null, loadStockDescription: async () => null,
      loadStockSeries: async () => null,
      loadIntradayVolumeBase: async () => [],
      loadIntradayIndicatorCandles: async () => [],
    },
    api: {},
    miniWindow: createMiniWindowState(),
    auxDocuments: new Set(),
    logger: { warn() {} },
  } as unknown as Environment;
  const View = createView(runtime, scope, environment);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => root!.render(h(View)));
  const rows = () =>
    [...container.querySelectorAll("tr[data-symbol]")].map((el) =>
      el.getAttribute("data-symbol"),
    );
  const click = (el: Element) =>
    act(async () => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  const type = (input: HTMLInputElement, value: string) =>
    act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const button = (label: string) =>
    [...container.querySelectorAll("button")].find((el) => el.textContent === label)!;
  return { runtime, ui, rows, click, type, button };
}

it("一次连续挂载用 visit_id 关联进入和离开，并记录时长", async () => {
  const { runtime } = await mountHome();
  const enter = vi
    .mocked(track)
    .mock.calls.find(([, name]) => name === "view.enter");
  expect(enter).toBeDefined();

  await act(async () => root?.unmount());
  root = undefined;

  const leave = vi
    .mocked(track)
    .mock.calls.find(([, name]) => name === "view.leave");
  expect(leave?.[2]).toMatchObject({
    visit_id: enter?.[2]?.visit_id,
    duration_ms: expect.any(Number),
  });
  runtime.dispose();
});

it("表头点击循环降序、升序、原顺序，只有可排序列有按钮，aria-sort 只标当前列", async () => {
  const { runtime, rows, click } = await mountHome();
  const th = (id: string) => container.querySelector(`th[data-column-id=${id}]`)!;
  expect(th("symbol").querySelector("button")).not.toBeNull();
  expect(th("name").querySelector("button")).not.toBeNull();
  expect(rows()).toEqual(["A", "B", "C"]);
  const sort = th("close").querySelector("button")!;
  expect(sort.getAttribute("data-measure-column")).toBe("close");
  await click(sort);
  expect(th("close").getAttribute("aria-sort")).toBe("descending");
  expect(th("change_rate").hasAttribute("aria-sort")).toBe(false);
  expect(rows()).toEqual(["B", "C", "A"]);
  await click(th("close").querySelector("button")!);
  expect(th("close").getAttribute("aria-sort")).toBe("ascending");
  expect(rows()).toEqual(["A", "C", "B"]);
  await click(th("close").querySelector("button")!);
  expect(th("close").hasAttribute("aria-sort")).toBe(false);
  expect(rows()).toEqual(["A", "B", "C"]);
  runtime.dispose();
});

it("分组标签条只在主页显示：新建后切到空分组给分组空态，选全部恢复；重命名、删除走同一菜单", async () => {
  const { runtime, ui, rows, click, type, button } = await mountHome();
  const bar = () => container.querySelector('[role=group][aria-label="groups.label"]');
  expect(bar()).not.toBeNull();
  expect(button("groups.all").getAttribute("aria-pressed")).toBe("true");

  await click(container.querySelector('[aria-label="groups.create"]')!);
  const input = () => container.querySelector<HTMLInputElement>('input[aria-label="groups.namePlaceholder"]')!;
  expect(button("groups.save").disabled).toBe(true);
  await type(input(), "  tech  ");
  expect(input().maxLength).toBe(20);
  await click(button("groups.save"));
  expect(runtime.getSnapshot().groups.map((group) => group.name)).toEqual(["tech"]);
  expect(button("tech").getAttribute("aria-pressed")).toBe("true");
  expect(rows()).toEqual([]);
  expect(container.textContent).toContain("groups.empty");

  await click(button("groups.all"));
  expect(rows()).toEqual(["A", "B", "C"]);
  await click(button("groups.rename"));
  expect(input().value).toBe("tech");
  await type(input(), "bank");
  await act(async () => {
    input().form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
  expect(button("bank")).toBeTruthy();
  const remove = [...container.querySelectorAll('[role=group][aria-label="groups.label"] button')].find((el) => el.textContent === "groups.delete")!;
  await click(remove);
  expect(container.textContent).toContain("groups.deleteDescription");
  const confirm = [...container.querySelectorAll('[role=group][aria-label="groups.label"] button')].filter((el) => el.textContent === "groups.delete").at(-1)!;
  await click(confirm);
  expect(runtime.getSnapshot().groups).toEqual([]);

  // 管理分组：勾选几个一次删掉，先确认；含当前分组时回到「全部」，自选不动。
  const g2 = await act(async () => {
    const ids = ["g1", "g2", "g3"].map((name) => runtime.createGroup(name));
    runtime.setGroupMember(ids[0]!, "A", true);
    return ids[1];
  });
  expect(runtime.getSnapshot().activeGroupId).not.toBeNull();
  await click(button("groups.manage.open"));
  // 文案替身不插值，按分组顺序取勾选框。
  const pick = (index: number) =>
    container.querySelectorAll<HTMLInputElement>('input[aria-label="groups.manage.select"]')[index]!;
  expect(button("groups.manage.delete").disabled).toBe(true);
  await click(pick(0));
  await click(pick(2));
  await click(button("groups.manage.delete"));
  expect(container.textContent).toContain("groups.manage.confirmTitle");
  expect(container.textContent).toContain("groups.manage.confirmDescription");
  const destroy = [...container.querySelectorAll("button")].filter((el) => el.textContent === "groups.delete").at(-1)!;
  await click(destroy);
  expect(runtime.getSnapshot().groups.map((group) => group.id)).toEqual([g2]);
  expect(runtime.getSnapshot().activeGroupId).toBeNull();
  expect(rows()).toEqual(["A", "B", "C"]);

  await act(async () => ui.open("A", "A"));
  expect(bar()).toBeNull();
  runtime.dispose();
});

it("搜索结果点行或回车只打开详情并保留查询词，爱心只增删自选，分组视图里加自选同时入组", async () => {
  let server = ["A"];
  const add = vi.fn(async (symbol: string) => { server = [...server, symbol]; });
  const { runtime, ui, click, type } = await mountHome({
    add,
    remove: async (symbol: string) => { server = server.filter((value) => value !== symbol); },
    list: async () => server.map((symbol) => row(symbol, "10")),
  });
  const search = () => container.querySelector<HTMLInputElement>("input[role=combobox]")!;
  const results = async () => {
    await type(search(), "new");
    await act(async () => {
      await new Promise((done) => setTimeout(done, 320));
    });
    return container.querySelector('[role=option]')!;
  };
  await click((await results()));
  expect(ui.getSnapshot().active).toBe("detail:S.SH");
  expect(add).not.toHaveBeenCalled();
  expect(runtime.getSnapshot().query).toBe("new");

  await act(async () => ui.activate("home"));
  const group = await act(async () => runtime.createGroup("tech"));
  const option = await results();
  await click(option.querySelector("button")!);
  expect(add).toHaveBeenCalledTimes(1);
  expect(ui.getSnapshot().active).toBe("home");
  expect(runtime.isGroupMember(group, "S.SH")).toBe(true);

  // 分组下拉：已自选时勾选即改成员；未自选时点分组即自动加自选并入组。
  const bank = await act(async () => runtime.createGroup("bank", { select: false }));
  const check = (name: string) =>
    [...container.querySelectorAll<HTMLElement>('[role=option] [role=menuitemcheckbox]')].find((el) => el.textContent === name)!;
  await click(check("bank"));
  expect(runtime.isGroupMember(bank, "S.SH")).toBe(true);
  await click(option.querySelector("button")!);
  expect(runtime.getSnapshot().watched.has("S.SH")).toBe(false);
  await click(check("bank"));
  expect(add).toHaveBeenCalledTimes(2);
  expect(runtime.isGroupMember(bank, "S.SH")).toBe(true);
  expect(runtime.isGroupMember(group, "S.SH")).toBe(false);

  await act(async () => {
    search().dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
  });
  await act(async () => {
    search().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(ui.getSnapshot().active).toBe("detail:S.SH");
  runtime.dispose();
});

it("换序越过拖动阈值才捕获指针，单击表头的排序按钮能收到 click；调列宽立即捕获", () => {
  const viewport = document.createElement("div");
  viewport.setAttribute("data-scroll-area-viewport", "");
  Object.defineProperty(viewport, "clientWidth", { value: 1000 });
  const table = document.createElement("table");
  viewport.append(table);
  const th = document.createElement("th");
  const capture = vi.fn();
  Object.assign(th, { setPointerCapture: capture, hasPointerCapture: () => false, releasePointerCapture() {} });
  vi.stubGlobal("requestAnimationFrame", () => 0);
  const column = { id: "a", width: 80, min: 40, max: 200, fixed: false };
  const layout = createWatchlistColumns([column], () => table);
  const start = (kind: "reorder" | "resize") =>
    layout.start(
      { button: 0, clientX: 10, pointerId: 1, currentTarget: th, preventDefault() {}, stopPropagation() {} } as unknown as PointerEvent,
      column,
      kind,
    );
  const pointer = (type: string, clientX: number) =>
    window.dispatchEvent(new PointerEvent(type, { clientX, pointerId: 1 }));
  start("reorder");
  expect(capture).not.toHaveBeenCalled();
  pointer("pointermove", 12);
  expect(capture).not.toHaveBeenCalled();
  pointer("pointermove", 30);
  expect(capture).toHaveBeenCalledWith(1);
  pointer("pointerup", 30);
  capture.mockClear();
  start("resize");
  expect(capture).toHaveBeenCalledWith(1);
  pointer("pointerup", 10);
  layout.dispose();
  vi.unstubAllGlobals();
});

it("批量管理：点行与勾选框选择，部分失败时成功的移除、失败的保持勾选；多栏里入口禁用", async () => {
  let server = ["A", "B", "C"];
  const remove = vi.fn(async (symbol: string) => {
    if (symbol === "C") throw new Error("failed");
    server = server.filter((value) => value !== symbol);
  });
  const { runtime, ui, rows, click, button } = await mountHome({
    list: async () => server.map((symbol) => row(symbol, "10")),
    remove,
  });
  const row$ = (symbol: string) => container.querySelector(`tr[data-symbol="${symbol}"]`)!;
  const box = (symbol: string) => row$(symbol).querySelector<HTMLInputElement>('input[type=checkbox]');
  expect(box("A")).toBeNull();
  const group = await act(async () => runtime.createGroup("g", { select: false }));
  await click(button("deletion.batch.manage"));
  expect(container.querySelector('[role=group][aria-label="groups.label"]')).toBeNull();
  expect(button("deletion.batch.delete").disabled).toBe(true);
  await click(row$("A"));
  await click(box("C")!);
  expect(box("A")!.checked).toBe(true);
  expect(box("B")!.checked).toBe(false);
  expect(box("C")!.checked).toBe(true);
  // 选择态下点行不切换选中行
  expect(runtime.getSnapshot().activeSymbol).not.toBe("C");
  // 「加入分组」一次加入全部已选；全部已在组里时再点就全部移出。
  const groupItem = () => container.querySelector<HTMLElement>('[role=toolbar] [role=menuitemcheckbox]')!;
  await click(groupItem());
  expect(runtime.getSnapshot().groups[0]!.symbols).toEqual(["A", "C"]);
  expect(groupItem().getAttribute("aria-checked")).toBe("true");
  await click(groupItem());
  expect(runtime.isGroupMember(group, "A")).toBe(false);
  await click(button("deletion.batch.delete"));
  expect(container.textContent).toContain("deletion.batch.title");
  await click(button("deletion.confirm"));
  await act(async () => {});
  expect(remove).toHaveBeenCalledTimes(2);
  expect(rows()).toEqual(["B", "C"]);
  expect(box("B")!.checked).toBe(false);
  expect(box("C")!.checked).toBe(true);
  await click(button("cancel"));
  expect(box("B")).toBeNull();
  await act(async () => ui.preset("multi-column"));
  expect(button("deletion.batch.manage")).toBeUndefined();
  runtime.dispose();
});
