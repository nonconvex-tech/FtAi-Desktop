import { afterEach, test, expect, vi } from "vitest";
import Decimal from "decimal.js";
import { logger } from "@/lib/logger.ts";
import { StockMarketError, type StockInterval, type StockQuote, type StockSeries } from "@ftai/market-data";
import {
  createStockCardSnapshot,
  loadStockQuote,
  loadStockSeries,
  parseStockCardSnapshot,
  parseStockCardParams,
  stockQuoteFromSnapshot,
  stockSeriesFromSnapshot,
} from "@/services/stock-quote.service.ts";

/**
 * 聊天里行情卡片的参数与快照，以及应用绑定的行情加载（经宿主的行情插件、失败日志带前缀）。
 * 行情接口的解析本身在 @ftai/market-data，见它的测试；路径与参数校验在宿主插件 @ftai/plugin-market。
 * 这里桩掉宿主插件的 remote：
 * 用例用 `respond` 给出作答，调用记在 `calls` 里（方法名与参数，最后一个参数是取消信号）。
 */
const market = vi.hoisted(() => {
  const state = {
    calls: [] as Array<{ method: string; args: unknown[] }>,
    answer: (_method: string, _args: unknown[]): unknown => ({ ok: true, value: null }),
  };
  // 不答 then：remote 由 async 函数交出，带 then 的对象会被 await 当成 Promise
  const remote = new Proxy({}, {
    get: (_target, method) => method === "then" ? undefined : async (...args: unknown[]) => {
      state.calls.push({ method: String(method), args });
      return state.answer(String(method), args);
    },
  });
  return { state, remote };
});
vi.mock("@/services/rust/market.rust", () => ({ ftaiMarket: async () => market.remote }));

afterEach(() => {
  vi.restoreAllMocks();
  market.state.calls = [];
});

const ok = (value: unknown) => ({ ok: true, value });
const fail = (code: string, details: Record<string, unknown> = {}) => ({ ok: false, error: { code, message: code, details } });
/** 宿主转来的非 2xx。 */
const rejected = (status: number) => fail("ftai-market/rejected", { status });
function respond(answer: (method: string, args: unknown[]) => unknown): void {
  market.state.answer = answer;
}
function respondWith(value: unknown): void {
  respond(() => ok(value));
}
const calls = () => market.state.calls;
const lastCall = () => market.state.calls.at(-1)!;

function quoteFixture(overrides: Record<string, unknown> = {}) {
  return {
    type: "stock",
    ts_nanos: "1785389247000000000",
    symbol: "600519.SH",
    symbol_name: "贵州茅台",
    close: "1438.20",
    change: "12.40",
    change_rate: 0.0087,
    prev_close: "1425.80",
    open: "1426.00",
    high: "1445.00",
    low: "1420.00",
    volume: 230000000,
    turnover: "330000000000.12",
    ...overrides,
  };
}

test("Symbol 信息使用原始市场后缀并归一化 Decimal", async () => {
  respondWith(quoteFixture({ change_rate: 0.28 }));
  const controller = new AbortController();

  const quote = await loadStockQuote(
    { instrumentType: "stock", symbol: "600519.SH", interval: "1d" },
    controller.signal,
  );

  expect(lastCall()).toEqual({ method: "security", args: ["600519.SH", controller.signal] });
  expect(quote?.price?.toString()).toBe("1438.2");
  expect(quote?.change.toString()).toBe("12.4");
  expect(quote?.changePercent.toString()).toBe("28");
  expect(quote?.turnover.toString()).toBe("330000000000.12");
  expect(quote?.updatedAtMillis).toBe(1785389247000);
});

test("序列 404 映射为空图表，其他错误继续抛出", async () => {
  const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
  respond(() => rejected(404));
  const empty = await loadStockSeries("600519.SH", "1mo");
  expect(empty).toStrictEqual({ kind: "candlesticks", candles: [] });
  expect(debug).toHaveBeenCalledWith(
    "[stock-market] request failed",
    expect.objectContaining({ request: "candlesticks 600519.SH", status: 404 }),
  );

  vi.spyOn(logger, "warn").mockImplementation(() => {});
  respond(() => rejected(400));
  await expect(loadStockSeries("600519.SH", "1mo")).rejects.toSatisfy((error) => error instanceof StockMarketError && error.status === 400);
});

test("stock-card 参数支持股票和指数并兼容旧消息", () => {
  expect(parseStockCardParams({ instrumentType: "index", symbol: " 000001.SH ", interval: "1d" })).toStrictEqual({ instrumentType: "index", symbol: "000001.SH", interval: "1d" });
  expect(parseStockCardParams({ symbol: "600519.SH", interval: "intraday" })).toStrictEqual({ instrumentType: "stock", symbol: "600519.SH", interval: "intraday" });
  expect(parseStockCardParams({ instrumentType: "fund", symbol: "510300.SH", interval: "1d" })).toBe(null);
  expect(parseStockCardParams({ instrumentType: "index", symbol: "", interval: "1d" })).toBe(null);
});

test("完整四周期快照使用字符串 Decimal 并可严格恢复", () => {
  const quote: StockQuote = {
    instrumentType: "stock",
    updatedAtMillis: 1785389247000,
    symbol: "600519.SH",
    name: "贵州茅台",
    price: new Decimal("1438.20"),
    change: new Decimal("12.40"),
    changePercent: new Decimal("0.87"),
    previousClose: new Decimal("1425.80"),
    open: new Decimal("1426"),
    high: new Decimal("1445"),
    low: new Decimal("1420"),
    volume: new Decimal("230000000"),
    turnover: new Decimal("330000000000.12"),
  };
  const intraday: StockSeries = {
    kind: "intraday",
    points: [{
      timeMillis: 1785389247000,
      price: new Decimal("1438.2"),
      turnover: new Decimal("100.25"),
      volume: new Decimal("10"),
    }],
  };
  const candle: StockSeries = {
    kind: "candlesticks",
    candles: [{
      openTimeMillis: 1785300000000,
      closeTimeMillis: 1785389247000,
      open: new Decimal("1426"),
      high: new Decimal("1445"),
      low: new Decimal("1420"),
      close: new Decimal("1438.2"),
      turnover: new Decimal("330000000000.12"),
      volume: new Decimal("230000000"),
    }],
  };
  const series = new Map<StockInterval, StockSeries>([
    ["intraday", intraday],
    ["1d", candle],
    ["1w", candle],
    ["1mo", candle],
  ]);
  const snapshot = createStockCardSnapshot(
    "turn-1",
    "turn-1:item-1:0",
    0,
    { instrumentType: "stock", symbol: "600519.SH", interval: "1d" },
    quote,
    series,
    1785389250000,
  );

  expect(snapshot).toBeTruthy();
  expect(typeof snapshot.quote.price).toBe("string");
  expect(snapshot?.series.intraday.points[0]?.volume).toBe("1000");
  const restored = parseStockCardSnapshot(JSON.parse(JSON.stringify(snapshot)));
  expect(restored).toBeTruthy();
  expect(stockQuoteFromSnapshot(restored).turnover.toString()).toBe("330000000000.12");
  const restoredIntraday = stockSeriesFromSnapshot(restored, "intraday");
  expect(restoredIntraday.kind === "intraday" ? restoredIntraday.points[0]?.volume.toString() : null).toBe("10");
  const restoredWeek = stockSeriesFromSnapshot(restored, "1w");
  expect(restoredWeek.kind).toBe("candlesticks");
  if (restoredWeek.kind === "candlesticks") {
    expect(restoredWeek.candles[0]?.close.toString()).toBe("1438.2");
  }

  const corrupted = JSON.parse(JSON.stringify(snapshot));
  corrupted.quote.price = 1438.2;
  expect(parseStockCardSnapshot(corrupted)).toBe(null);

  const invalidIndex = JSON.parse(JSON.stringify(snapshot));
  invalidIndex.cardIndex = 1025;
  expect(parseStockCardSnapshot(invalidIndex)).toBe(null);
});
