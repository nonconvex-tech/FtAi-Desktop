import { expect, it } from "vitest";
import { overlayLabelAt } from "@/components/shared/stock-chart/overlay-hover";

const line = {
  name: "A", color: "blue",
  points: [{ x: 0, y: 10 }, { x: 20, y: 50 }, null, { x: 60, y: 50 }, null],
};

it("命中斜线后只返回最近品种的末个有效坐标，不跨缺口", () => {
  const other = { ...line, name: "B", points: [{ x: 10, y: 33 }] };
  expect(overlayLabelAt([line, other], 10, 30)).toEqual({ name: "A", color: "blue", x: 60, y: 50 });
  expect(overlayLabelAt([line, other], 10, 33)?.name).toBe("B");
  expect(overlayLabelAt([line], 40, 50)).toBeNull();
  expect(overlayLabelAt([line], 60, 56)).toBeNull();
});

it("单色 K 线命中影线后对齐末根收盘价，根间不连线", () => {
  const bars = [{ ...line, points: [
    { x: 10, y: 25, high: 10, low: 40 },
    { x: 40, y: 45, high: 30, low: 50 },
  ] }];
  expect(overlayLabelAt(bars, 11, 12)).toMatchObject({ x: 40, y: 45 });
  expect(overlayLabelAt(bars, 25, 35)).toBeNull();
});
