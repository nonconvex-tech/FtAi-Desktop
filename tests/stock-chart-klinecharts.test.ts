import { describe, expect, it } from "vitest";
import type { KLineData } from "klinecharts";
import { tailUpdateStart } from "@/components/shared/stock-chart/klinecharts/controller";

const bar = (timestamp: number, close = 10): KLineData => ({
  timestamp,
  open: 10,
  high: 11,
  low: 9,
  close,
  volume: 100,
  turnover: 1000,
});

// KLineChart 的增量推送只认不早于最后一根的时间戳，更早的改动会被它静默丢掉；
// 这里判定哪些变化可以走推送，其余必须整体重载。
describe("tailUpdateStart", () => {
  const previous = [bar(1), bar(2), bar(3)];

  it("没有变化时不推送", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2), bar(3)])).toBe(3);
  });

  it("改写最后一根时从最后一根推送", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2), bar(3, 12)])).toBe(2);
  });

  it("末尾追加时只推送新的几根", () => {
    expect(
      tailUpdateStart(previous, [bar(1), bar(2), bar(3), bar(4), bar(5)]),
    ).toBe(3);
  });

  it("改写最后一根并追加时从最后一根推送", () => {
    expect(
      tailUpdateStart(previous, [bar(1), bar(2), bar(3, 12), bar(4)]),
    ).toBe(2);
  });

  it("轮询修正了已收盘的 K 线时整体重载", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2, 8), bar(3)])).toBeNull();
  });

  it("往前补页时整体重载", () => {
    expect(
      tailUpdateStart(previous, [bar(0), bar(1), bar(2), bar(3)]),
    ).toBeNull();
  });

  it("最后一根被替换成别的时间戳时整体重载", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2), bar(4)])).toBeNull();
  });

  it("数据变少或首次加载时整体重载", () => {
    expect(tailUpdateStart(previous, [bar(1), bar(2)])).toBeNull();
    expect(tailUpdateStart([], [bar(1)])).toBeNull();
  });
});
