// @vitest-environment jsdom
/** 未登录态本机自选服务与账号主体判定测试。 */
import { describe, expect, it, vi } from "vitest";
import Decimal from "decimal.js";
import type { SecurityInfo } from "@ftai/market-data";
import {
  createLocalWatchlist,
  DEFAULT_LOCAL_WATCHLIST_SYMBOLS,
  LOCAL_SYMBOLS_PREFERENCE,
  normalizeLocalSymbols,
  securityInfoToWatchlistItem,
} from "../src/client/services/local-watchlist.ts";
import {
  isSignedInAccount,
  LOCAL_WATCHLIST_ACCOUNT,
} from "../src/client/react/context.tsx";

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

    const seeded = await first.list(['cn'], controller.signal);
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
    expect(await reopened.list(['cn'], controller.signal)).toEqual([]);
    expect(loadSecurityInfo).not.toHaveBeenCalled();
  });

  it("没开放的市场不列也不请求，开放后仍在", async () => {
    const loadSecurityInfo = vi.fn(async (symbol: string) => sampleSecurityInfo(symbol));
    const local = createLocalWatchlist({
      loadSecurityInfo,
      preferences: { get: async () => ["600000.SH", "AAPL.US"], set: vi.fn() },
      logger: { warn: vi.fn() },
    });
    const { signal } = new AbortController();
    expect((await local.list(["cn"], signal)).map((entry) => entry.symbol)).toEqual(["600000.SH"]);
    expect(loadSecurityInfo).toHaveBeenCalledTimes(1);
    expect((await local.list(["cn", "us"], signal)).map((entry) => entry.symbol)).toEqual(["600000.SH", "AAPL.US"]);
  });
});

describe("未登录态界面与账号切换", () => {
  it("主体判定正确区分未初始化、本机模式与已登录账号", () => {
    expect(isSignedInAccount(null)).toBe(false);
    expect(isSignedInAccount(LOCAL_WATCHLIST_ACCOUNT)).toBe(false);
    expect(isSignedInAccount(JSON.stringify(["u1", null]))).toBe(true);
  });
});
