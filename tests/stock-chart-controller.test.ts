import { expect, it } from "vitest";
import Decimal from "decimal.js";
import {
  resolveStockChartInput,
  type StockChartInput,
} from "@/components/shared/stock-chart/types";
const d = (n: number) => new Decimal(n);
function input(extra: Partial<StockChartInput> = {}): StockChartInput {
  return {
    description: "sample",
    detail: true,
    fill: true,
    series: {
      kind: "candlesticks",
      candles: Array.from({ length: 80 }, (_, i) => ({
        openTimeMillis: i * 86400000,
        closeTimeMillis: (i + 1) * 86400000,
        open: d(100 + i),
        high: d(102 + i),
        low: d(98 + i),
        close: d(101 + i),
        volume: d(1000),
        turnover: d(10000),
      })),
    },
    indicators: ["MA5", "MACD"],
    ...extra,
  };
}

it("显式 undefined 沿用缺省值，null 指标仍明确禁止本地计算", () => {
  const value = resolveStockChartInput(
    input({
      interactive: undefined,
      intradayDays: undefined,
      indicatorData: null,
    }),
  );
  expect(value.interactive).toBe(true);
  expect(value.intradayDays).toBe(1);
  expect(value.indicatorData).toBeNull();
});
