import { describe, expect, it } from "vitest";
import { moveOverlay, placeOverlay, resolveOverlays, updateOverlay, type OverlayState } from "../src/client/lib/chart-overlays.ts";

const empty = (): OverlayState => ({ intraday: { all: [], stocks: {} }, kline: { all: [], stocks: {} } });
const item = (symbol: string) => ({ symbol, name: symbol });

describe("chart overlays", () => {
  it("caps each list at three, moves between lists and resolves all-stocks first", () => {
    let state = empty();
    for (const symbol of ["A", "B", "C", "D"]) state = placeOverlay(state, "kline", "M", "all", item(symbol));
    expect(state.kline.all.map((entry) => entry.symbol)).toEqual(["B", "C", "D"]);

    state = updateOverlay(state, "kline", "M", "all", "C", (entry) => ({ ...entry, hidden: true }));
    state = moveOverlay(state, "kline", "M", "all", item("C"));
    state = placeOverlay(state, "kline", "M", "stock", item("M"));
    expect(state.kline.all.map((entry) => entry.symbol)).toEqual(["B", "D"]);
    expect(state.kline.stocks.M).toEqual([{ symbol: "C", name: "C", hidden: true }, { symbol: "M", name: "M" }]);
    expect(state.intraday.all).toEqual([]);

    expect(resolveOverlays(state, "kline", "M").map((entry) => [entry.symbol, entry.scope])).toEqual([
      ["B", "all"],
      ["D", "all"],
      ["C", "stock"],
    ]);
    // 另一只主股只看到全局那套；主股自己不叠加。
    expect(resolveOverlays(state, "kline", "B").map((entry) => entry.symbol)).toEqual(["D"]);

    // 在本股里再加一个全局已有的品种：全局那套不动，画图时只画一条。
    state = placeOverlay(state, "kline", "M", "stock", item("B"));
    expect(state.kline.all.map((entry) => entry.symbol)).toEqual(["B", "D"]);
    expect(resolveOverlays(state, "kline", "M").map((entry) => entry.symbol)).toEqual(["B", "D", "C"]);
    state = updateOverlay(state, "kline", "M", "stock", "B", () => null);

    state = updateOverlay(state, "kline", "M", "stock", "C", () => null);
    state = updateOverlay(state, "kline", "M", "stock", "M", () => null);
    expect(state.kline.stocks).toEqual({});
  });
});
