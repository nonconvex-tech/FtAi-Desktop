import { describe, expect, it, vi } from "vitest";
import { createBlock } from "../src/client/react/resources.ts";
import { createWatchlistUI } from "../src/client/react/ui-state.ts";
import { track } from "@ftai/plugin-sdk-internal/app";
const deferred = <T>() => {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
};
function setup(preset: string | null = null) {
  const prefs = {
      readPreset: () => preset,
      writePreset: vi.fn(),
    },
    invalidate = vi.fn();
  return { ui: createWatchlistUI(prefs, invalidate), prefs, invalidate };
}
describe("F4.8 块级异步所有权", () => {
  it("替换请求立即取消旧 signal，远端忽略取消也不能覆盖当前周期", async () => {
    const block = createBlock<number>(),
      old = deferred<number>(),
      next = deferred<number>();
    let oldSignal!: AbortSignal;
    const a = block.load((signal) => {
        oldSignal = signal;
        return old.promise;
      }),
      b = block.load(() => next.promise);
    expect(oldSignal.aborted).toBe(true);
    next.resolve(2);
    await b;
    old.resolve(1);
    await a;
    expect(block.getSnapshot()).toEqual({ status: "ready", data: 2 });
  });
  it("换主体/离页后的旧成功与旧错误都不能写回", async () => {
    const block = createBlock<number>(),
      old = deferred<number>();
    const run = block.load(() => old.promise);
    block.reset();
    old.resolve(4);
    await run;
    expect(block.getSnapshot()).toEqual({ status: "loading" });
    const failure = deferred<number>();
    const read = block.load(() => failure.promise);
    block.stop();
    failure.reject(new Error("old"));
    await read;
    expect(block.getSnapshot()).toEqual({ status: "loading" });
  });
  it("后台失败保留已经显示的资料，前台失败可独立重试", async () => {
    const block = createBlock<number>();
    await block.load(async () => 3);
    await block.load(async () => {
      throw Error();
    }, true);
    expect(block.getSnapshot()).toEqual({ status: "ready", data: 3 });
    await block.load(async () => {
      throw Error();
    });
    expect(block.getSnapshot().status).toBe("error");
    await block.load(async () => 5);
    expect(block.getSnapshot().data).toBe(5);
  });
  it("后台轮询不取消首次加载或手动重试", async () => {
    const block = createBlock<number>(),
      pending = deferred<number>(),
      background = vi.fn(async () => 9);
    const first = block.load(() => pending.promise);
    await block.load(background, true);
    expect(background).not.toHaveBeenCalled();
    pending.resolve(2);
    await first;
    expect(block.getSnapshot().data).toBe(2);
  });
  it("空资料与空数组独立显示，其他块先到达即可显示", async () => {
    const a = createBlock<number[]>((value) => !value.length),
      b = createBlock<number>();
    await Promise.all([a.load(async () => []), b.load(async () => 7)]);
    expect(a.getSnapshot()).toEqual({ status: "empty", data: [] });
    expect(b.getSnapshot()).toEqual({ status: "ready", data: 7 });
    await b.load(async () => null);
    expect(b.getSnapshot()).toEqual({ status: "empty" });
  });
  it("快照引用稳定，停止请求后不通知订阅者", async () => {
    const block = createBlock<number>(),
      fn = vi.fn(),
      unsubscribe = block.subscribe(fn);
    expect(block.getSnapshot()).toBe(block.getSnapshot());
    const old = deferred<number>(),
      run = block.load(() => old.promise);
    block.stop();
    unsubscribe();
    fn.mockClear();
    old.resolve(5);
    await run;
    expect(fn).not.toHaveBeenCalled();
  });
});
describe("F4.8 标签与运行期详情状态", () => {
  it("未知预设回退主分栏，只在用户切换时写原偏好端口", () => {
    const { ui, prefs } = setup("bad");
    expect(ui.getSnapshot().preset).toBe("primary-split");
    expect(prefs.writePreset).not.toHaveBeenCalled();
    ui.preset("six-grid");
    expect(prefs.writePreset).toHaveBeenCalledWith("six-grid");
  });
  it("同标的详情去重且保留名称，两个常驻标签不可关闭和移走", () => {
    const { ui } = setup();
    expect(ui.getSnapshot().tabs.map((t) => t.id)).toEqual(["home", "market"]);
    ui.open("A", "old");
    ui.open("A", "new");
    ui.close("home");
    ui.close("market");
    ui.move("home", 2);
    ui.move("market", 0);
    expect(ui.getSnapshot().tabs).toEqual([
      { id: "home", kind: "home" },
      { id: "market", kind: "market" },
      { id: "detail:A", kind: "detail", symbol: "A", name: "new" },
    ]);
    ui.activate("market");
    expect(ui.getSnapshot().active).toBe("market");
  });
  it("报给应用历史的位置带市场子页，恢复时一并切回", () => {
    const { ui, invalidate } = setup();
    expect(ui.historyLocation()).toBe("home");
    ui.activate("market");
    expect(ui.historyLocation()).toBe("market:overview");
    invalidate.mockClear();
    ui.setMarketPage("sectors");
    expect(ui.historyLocation()).toBe("market:sectors");
    // 子页也是历史位置，变化要通知核心记录。
    expect(invalidate).toHaveBeenCalledTimes(1);

    ui.restoreHistoryLocation("home");
    expect(ui.getSnapshot().active).toBe("home");
    invalidate.mockClear();
    ui.restoreHistoryLocation("market:indices");
    expect(ui.getSnapshot().active).toBe("market");
    expect(ui.getSnapshot().marketPage).toBe("indices");
    // 标签与子页一次写入：不把中间状态记进历史。
    expect(invalidate).toHaveBeenCalledTimes(1);

    expect(ui.isRestorableHistoryLocation("market:overview")).toBe(true);
    expect(ui.isRestorableHistoryLocation("detail:600000")).toBe(false);
    ui.restoreHistoryLocation("detail:600000");
    expect(ui.getSnapshot().active).toBe("market");
  });
  it("标签排序、关闭邻居、关闭右侧和其他标签保持活动项有效", () => {
    const { ui } = setup();
    for (const symbol of ["A", "B", "C"]) ui.open(symbol);
    ui.move("detail:C", 0);
    expect(ui.getSnapshot().tabs.map((t) => t.id)).toEqual([
      "home",
      "market",
      "detail:C",
      "detail:A",
      "detail:B",
    ]);
    // 左侧已是常驻标签时回到最近所在的列表模块（这里从未进过市场，回到自选）。
    ui.close("detail:C");
    expect(ui.getSnapshot().active).toBe("home");
    ui.activate("market");
    ui.open("D");
    ui.move("detail:D", 0);
    ui.close("detail:D");
    expect(ui.getSnapshot().active).toBe("market");
    ui.activate("detail:B");
    ui.closeRight("detail:A");
    expect(ui.getSnapshot().active).toBe("detail:A");
    ui.closeOthers("detail:A");
    expect(ui.getSnapshot().tabs.map((t) => t.id)).toEqual([
      "home",
      "market",
      "detail:A",
    ]);
    ui.closeOthers("home");
    expect(ui.getSnapshot().tabs.map((t) => t.id)).toEqual(["home", "market"]);
    expect(ui.getSnapshot().active).toBe("home");
  });
  it("加自选成功后关闭当前详情并回到最近所在模块", () => {
    const { ui } = setup();
    ui.open("A");
    expect(ui.getSnapshot().active).toBe("detail:A");
    ui.closeActiveDetail("detail:A", ui.detailInstance("detail:A"));
    expect(ui.getSnapshot().active).toBe("home");
    expect(ui.getSnapshot().tabs.map((tab) => tab.id)).toEqual(["home", "market"]);

    ui.activate("market");
    ui.open("B");
    ui.closeActiveDetail("detail:B", ui.detailInstance("detail:B"));
    expect(ui.getSnapshot().active).toBe("market");
  });
  it("迟到的加自选结果不会关闭后来切换到的详情", () => {
    const { ui } = setup();
    ui.open("A");
    ui.open("B");
    ui.closeActiveDetail("detail:A", ui.detailInstance("detail:A"));
    expect(ui.getSnapshot().active).toBe("detail:B");
    expect(ui.getSnapshot().tabs.map((tab) => tab.id)).toEqual([
      "home",
      "market",
      "detail:A",
      "detail:B",
    ]);
  });
  it("迟到的加自选结果不会关闭同一标的后来重开的详情", () => {
    const { ui } = setup();
    ui.open("A");
    const oldInstance = ui.detailInstance("detail:A");
    ui.close("detail:A");
    ui.open("A");
    const newInstance = ui.detailInstance("detail:A");

    expect(newInstance).not.toBe(oldInstance);
    ui.closeActiveDetail("detail:A", oldInstance);
    expect(ui.getSnapshot().active).toBe("detail:A");

    ui.closeActiveDetail("detail:A", newInstance);
    expect(ui.getSnapshot().active).toBe("home");
  });
  it("详情周期、范围、缩放和按钮顺序按标的隔离，关闭重开与离页不清空", () => {
    const { ui } = setup();
    ui.open("A");
    ui.updateDetail("A", (value) => ({
      ...value,
      interval: "1w",
      ranges: { "1w": "all" },
      zooms: { "1w": { start: 10, end: 80 } },
      orders: { candlePane: ["VOL", "RSI"] },
    }));
    ui.close("detail:A");
    ui.open("B");
    expect(ui.detail("B").interval).toBe("intraday");
    ui.open("A");
    expect(ui.detail("A").interval).toBe("1w");
    expect(ui.detail("A").ranges["1w"]).toBe("all");
    expect(ui.detail("A").zooms["1w"]).toEqual({ start: 10, end: 80 });
    expect(ui.detail("A").orders.candlePane).toEqual(["VOL", "RSI"]);
  });
  it("切预设保留六宫格周期与详情；切账号清标签和详情，不写布局偏好", () => {
    const { ui, prefs } = setup();
    ui.open("A");
    ui.updateDetail("A", (v) => ({ ...v, interval: "1mo" }));
    ui.gridInterval("1w");
    ui.preset("list");
    expect(ui.detail("A").interval).toBe("1mo");
    expect(ui.getSnapshot().gridInterval).toBe("1w");
    ui.resetAccount();
    expect(ui.getSnapshot().tabs.map((t) => t.id)).toEqual(["home", "market"]);
    expect(ui.getSnapshot().details).toEqual({});
    expect(ui.getSnapshot().preset).toBe("list");
    expect(prefs.writePreset).toHaveBeenCalledTimes(1);
  });
  it("工具栏形状或当前标签变化时 invalidate（应用历史据此记位置），销毁后旧回调不通知注册表", () => {
    const { ui, invalidate } = setup();
    ui.open("A");
    expect(invalidate).toHaveBeenCalledTimes(1);
    ui.activate("home");
    expect(invalidate).toHaveBeenCalledTimes(2);
    ui.activate("home");
    ui.updateDetail("A", (v) => ({ ...v, days: 2 }));
    expect(invalidate).toHaveBeenCalledTimes(2);
    ui.close("detail:A");
    expect(invalidate).toHaveBeenCalledTimes(3);
    ui.dispose();
    ui.open("B");
    expect(invalidate).toHaveBeenCalledTimes(3);
  });
});

it("detail.open 只在详情成为活动标签时上报，撤销后不再上报", () => {
  const { ui } = setup();
  vi.mocked(track).mockClear();
  ui.open("A");
  ui.open("A");
  ui.dispose();
  ui.open("B");
  expect(
    vi.mocked(track).mock.calls.filter(([, name]) => name === "detail.open"),
  ).toEqual([["watchlist", "detail.open", { symbol: "A" }]]);
});

it("预设同值时仍写偏好以改正存储里的非法值，但不发布也不上报", () => {
  const { ui, prefs, invalidate } = setup("bogus");
  vi.mocked(track).mockClear();
  ui.preset("primary-split");
  expect(prefs.writePreset).toHaveBeenCalledWith("primary-split");
  expect(invalidate).not.toHaveBeenCalled();
  expect(vi.mocked(track)).not.toHaveBeenCalled();
});
