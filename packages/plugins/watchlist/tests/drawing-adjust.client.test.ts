import { describe, expect, it } from "vitest";
import { anchorDrawing, drawingForChart, drawingNeedsCandles, needsAnchor, type StoredDrawing } from "../src/client/lib/drawing-adjust.ts";

const line = (points: StoredDrawing["points"], adjust?: StoredDrawing["adjust"]): StoredDrawing => ({
  id: "a",
  tool: "segment",
  locked: false,
  points,
  ...(adjust ? { adjust } : {}),
});

describe("drawing adjust conversion", () => {
  it("anchors legacy forward drawings and converts them by the anchor close", () => {
    const forward = new Map([[1, 10], [2, 20]]);
    const legacy = line([{ timeMillis: 1, price: 11 }, { timeMillis: 2, price: 18 }]);
    expect(needsAnchor(legacy, "Forward", forward)).toBe(true);
    // 迁移前别的口径下不显示。
    expect(drawingForChart(legacy, "None", new Map([[1, 12], [2, 22]]))).toBeNull();

    const anchored = anchorDrawing(legacy, "Forward", forward);
    expect(needsAnchor(anchored, "Forward", forward)).toBe(false);
    expect(drawingForChart(anchored, "Forward", new Map())?.points).toEqual(legacy.points);
    const none = drawingForChart(anchored, "None", new Map([[1, 12], [2, 22]]))!;
    expect(none.points[0]!.price).toBeCloseTo(13.2);
    expect(none.points[1]!.price).toBeCloseTo(19.8);
    expect(none.points[0]).not.toHaveProperty("ratio");

    // 那根没加载或收盘价 ≤ 0 时不显示。
    expect(drawingForChart(anchored, "Backward", new Map([[1, 12]]))).toBeNull();
    expect(drawingForChart(anchored, "Backward", new Map([[1, -1], [2, 5]]))).toBeNull();
  });

  it("pages for horizontal lines only when they need converting or anchoring", () => {
    const horizontal = (adjust?: StoredDrawing["adjust"], ratio?: number): StoredDrawing => ({
      ...line([{ timeMillis: 1, price: 10, ...(ratio === undefined ? {} : { ratio }) }], adjust),
      tool: "horizontalLine",
    });
    expect(drawingNeedsCandles(horizontal("Forward", 1), "Forward")).toBe(false);
    expect(drawingNeedsCandles(horizontal("Forward", 1), "Backward")).toBe(true);
    // 旧画线还没补比例：要把那根加载出来补上，别的口径才能显示。
    expect(drawingNeedsCandles(horizontal(), "Forward")).toBe(true);
    expect(drawingNeedsCandles(line([{ timeMillis: 1, price: 10, ratio: 1 }], "Forward"), "Forward")).toBe(true);
  });
});
