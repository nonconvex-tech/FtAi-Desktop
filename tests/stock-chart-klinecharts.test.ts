import { describe, expect, it } from "vitest";
import type { KLineData } from "klinecharts";
import { axisTopGap, legendHeight, tailUpdateStart } from "@/components/shared/stock-chart/klinecharts/controller";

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

// 副图图例逐项排布、放不下换行；顶部留白按行数算，量柱与均线才不会画到图例底下。
describe("legendHeight", () => {
  it("一行放得下时只占一行", () => {
    expect(legendHeight([60, 60], 400)).toBe(legendHeight([], 400));
  });

  it("窗格变窄、图例换行时高度随行数增加", () => {
    const items = [70, 80, 80, 80];
    const wide = legendHeight(items, 600);
    const narrow = legendHeight(items, 200);
    expect(narrow).toBeGreaterThan(wide);
    expect(legendHeight(items, 100)).toBeGreaterThan(narrow);
  });

  it("窗格宽度未知时按一行算", () => {
    expect(legendHeight([70, 80, 80, 80], 0)).toBe(legendHeight([], 0));
  });
});

// KLineChart 把 gap.top 加在数据跨度上，实际空出的高度是 t / (1 + t + 0.1)；反解后应正好空出要的像素。
describe("axisTopGap", () => {
  const blank = (gap: number, height: number) => {
    const t = gap / height;
    return (t / (1 + t + 0.1)) * height;
  };

  it("空出的顶部高度等于要留的像素", () => {
    expect(blank(axisTopGap(42, 140), 140)).toBeCloseTo(42, 6);
    expect(blank(axisTopGap(24, 300), 300)).toBeCloseTo(24, 6);
  });

  it("窗格太矮时封顶，柱线仍留出一部分高度", () => {
    expect(blank(axisTopGap(200, 100), 100)).toBeLessThan(100);
  });

  it("高度未知时按像素原样给，且不小于 1", () => {
    expect(axisTopGap(42, 0)).toBe(42);
    expect(axisTopGap(0, 0)).toBe(1);
  });
});
