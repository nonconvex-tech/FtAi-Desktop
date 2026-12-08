import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  stockChartDrawingLimits,
  stockChartDrawingPointCounts,
  type StockChartDrawing,
} from "@ftai/plugin-sdk/stock-chart";
import { DRAWING_LIMITS, DRAWING_POINT_COUNTS, isDrawings } from "../lib/drawings.js";

const valid: StockChartDrawing = {
  id: "line", tool: "horizontalLine", locked: false,
  points: [{ timeMillis: 100, price: 20 }],
};

describe("画线存储校验", () => {
  it("宿主校验常量与 SDK 保持一致，且编译产物不在运行时导入 SDK", () => {
    expect(DRAWING_LIMITS).toEqual(stockChartDrawingLimits);
    expect(DRAWING_POINT_COUNTS).toEqual(stockChartDrawingPointCounts);
    const compiled = readFileSync(new URL("../lib/drawings.js", import.meta.url), "utf8");
    expect(compiled).not.toMatch(/\b(?:from|import)\s*[\s(]['"]@ftai\/plugin-sdk\/stock-chart['"]/);
  });
  it("接受已知工具、颜色和中英文文字", () => {
    expect(isDrawings([valid, { ...valid, id: "text", tool: "text", text: "价位 📌", style: { color: "#AABB00" } }])).toBe(true);
  });
  it("拒绝过量、重复和格式错误", () => {
    expect(isDrawings(Array.from({ length: 201 }, (_, i) => ({ ...valid, id: String(i) })))).toBe(false);
    for (const bad of [
      [valid, valid],
      [{ ...valid, tool: "constructor" }],
      [{ ...valid, locked: "false" }],
      [{ ...valid, tool: "rect" }],
      [{ ...valid, points: [{ timeMillis: Infinity, price: 20 }] }],
      [{ ...valid, points: [{ timeMillis: 100, price: "20" }] }],
      [{ ...valid, tool: "text", text: "字".repeat(201) }],
      [{ ...valid, style: { color: "#abc" } }],
    ]) expect(isDrawings(bad)).toBe(false);
  });
});
