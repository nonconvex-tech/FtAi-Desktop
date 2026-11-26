import { describe, expect, it } from "vitest";
import { toCssPoint, toCssRegion, type ScreenshotReference } from "@shared/browser/agent/browser-coordinates";

/**
 * 坐标换算纯函数。
 *
 * 坐标是这个标签最近一次视口截图上的像素位置：CSS 坐标 = (x × cssWidth / imageWidth, y × cssHeight / imageHeight)，
 * 合法范围 0 ≤ x < imageWidth、0 ≤ y < imageHeight。没有参照、或执行时的 CSS 视口与参照截图时不一样，报 screenshot_required；
 * 超出参照截图的范围报 coordinate_out_of_range。
 *
 * 视口变化的容差由实现定，所以「视口没变」只用完全相等的尺寸，「变了」只用明显的变化（拖窄右栏几十像素）。
 */

/** 内置 Retina：设备像素是 CSS 的 2 倍（capturePage 保留设备像素）。 */
const RETINA: ScreenshotReference = { imageWidth: 800, imageHeight: 1200, cssWidth: 400, cssHeight: 600 };
/** 缩放比例 1：图片像素等于 CSS 像素。 */
const SCALE_1: ScreenshotReference = { imageWidth: 1000, imageHeight: 673, cssWidth: 1000, cssHeight: 673 };
/** Chrome DPR=2 的 1000×673 视口按最长边 1568 缩小后（实测 1568×1055，scale 0.784 乘在 DPR 上）。 */
const DOWNSCALED: ScreenshotReference = { imageWidth: 1568, imageHeight: 1055, cssWidth: 1000, cssHeight: 673 };

const viewportOf = (reference: ScreenshotReference) => ({ width: reference.cssWidth, height: reference.cssHeight });

describe("截图像素 → CSS 像素", () => {
  it("缩放比例为 1：坐标原样", () => {
    expect(toCssPoint(SCALE_1, { x: 140, y: 220 }, viewportOf(SCALE_1))).toEqual({ ok: true, x: 140, y: 220 });
  });

  it("缩放比例为 2（内置 Retina）：坐标减半", () => {
    expect(toCssPoint(RETINA, { x: 300, y: 501 }, viewportOf(RETINA))).toEqual({ ok: true, x: 150, y: 250.5 });
  });

  it("最长边 1568 缩小后的比例：按那张图的宽高比换算", () => {
    const result = toCssPoint(DOWNSCALED, { x: 784, y: 527.5 }, viewportOf(DOWNSCALED));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.x).toBeCloseTo(500, 6);
    expect(result.y).toBeCloseTo(527.5 * 673 / 1055, 6);
  });

  it("横纵两个方向分别按各自的比例换算（宽高比例不同也不串）", () => {
    const reference: ScreenshotReference = { imageWidth: 600, imageHeight: 300, cssWidth: 300, cssHeight: 300 };
    expect(toCssPoint(reference, { x: 200, y: 200 }, { width: 300, height: 300 })).toEqual({ ok: true, x: 100, y: 200 });
  });
});

describe("边界值：0、宽减 1、正好等于宽", () => {
  const viewport = viewportOf(RETINA);

  it("左上角 (0, 0) 合法，换算后还是 (0, 0)", () => {
    expect(toCssPoint(RETINA, { x: 0, y: 0 }, viewport)).toEqual({ ok: true, x: 0, y: 0 });
  });

  it("宽减 1、高减 1 合法", () => {
    expect(toCssPoint(RETINA, { x: 799, y: 1199 }, viewport)).toEqual({ ok: true, x: 399.5, y: 599.5 });
  });

  it("正好等于宽：越界", () => {
    expect(toCssPoint(RETINA, { x: 800, y: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("正好等于高：越界", () => {
    expect(toCssPoint(RETINA, { x: 10, y: 1200 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("小数坐标落在范围内合法", () => {
    expect(toCssPoint(RETINA, { x: 799.5, y: 0.5 }, viewport)).toEqual({ ok: true, x: 399.75, y: 0.25 });
  });
});

describe("越界", () => {
  const viewport = viewportOf(RETINA);

  it.each([
    ["负的 x", { x: -1, y: 10 }],
    ["负的 y", { x: 10, y: -0.5 }],
    ["远超宽度", { x: 5000, y: 10 }],
    ["远超高度", { x: 10, y: 99999 }],
  ])("%s：报 coordinate_out_of_range", (_label, point) => {
    expect(toCssPoint(RETINA, point, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });
});

describe("没有参照、视口变化", () => {
  it("这个标签还没有视口截图（参照为空）：报 screenshot_required", () => {
    expect(toCssPoint(null, { x: 1, y: 1 }, { width: 400, height: 600 })).toEqual({ ok: false, code: "screenshot_required" });
    expect(toCssPoint(undefined, { x: 1, y: 1 }, { width: 400, height: 600 })).toEqual({ ok: false, code: "screenshot_required" });
  });

  it("截图之后用户拖窄了右栏（CSS 视口宽 400 → 320）：报 screenshot_required，不按旧比例硬算", () => {
    expect(toCssPoint(RETINA, { x: 100, y: 100 }, { width: 320, height: 600 })).toEqual({ ok: false, code: "screenshot_required" });
  });

  it("视口高度变了（窗口拉高 600 → 760）同样要求重新截图", () => {
    expect(toCssPoint(RETINA, { x: 100, y: 100 }, { width: 400, height: 760 })).toEqual({ ok: false, code: "screenshot_required" });
  });

  it("视口没变：照常换算", () => {
    expect(toCssPoint(RETINA, { x: 100, y: 100 }, { width: 400, height: 600 })).toEqual({ ok: true, x: 50, y: 50 });
  });

  it("没有参照时，坐标越界也先报 screenshot_required（先要有图，才谈得上范围）", () => {
    expect(toCssPoint(null, { x: -5, y: 99999 }, { width: 400, height: 600 })).toEqual({ ok: false, code: "screenshot_required" });
  });
});

describe("区域", () => {
  const viewport = viewportOf(RETINA);

  it("区域按同一比例换算成 CSS 像素", () => {
    expect(toCssRegion(RETINA, { x: 100, y: 200, width: 300, height: 100 }, viewport))
      .toEqual({ ok: true, x: 50, y: 100, width: 150, height: 50 });
  });

  it("缩放比例为 1：区域原样", () => {
    expect(toCssRegion(SCALE_1, { x: 100, y: 100, width: 360, height: 220 }, viewportOf(SCALE_1)))
      .toEqual({ ok: true, x: 100, y: 100, width: 360, height: 220 });
  });

  it("区域起点就在参照截图之外：报 coordinate_out_of_range", () => {
    expect(toCssRegion(RETINA, { x: 800, y: 0, width: 10, height: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
    expect(toCssRegion(RETINA, { x: 0, y: 1300, width: 10, height: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("没有参照：报 screenshot_required", () => {
    expect(toCssRegion(null, { x: 0, y: 0, width: 10, height: 10 }, viewport)).toEqual({ ok: false, code: "screenshot_required" });
  });

  // 规则只有一条——超出图片范围即越界
  it("区域只有一部分超出参照截图（起点在图里、x + width 超出）：越界", () => {
    expect(toCssRegion(RETINA, { x: 700, y: 0, width: 200, height: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("区域只有一部分超出参照截图（y + height 超出）：越界", () => {
    expect(toCssRegion(RETINA, { x: 0, y: 1100, width: 10, height: 101 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("区域正好贴到图片右下边缘（x + width 等于宽、y + height 等于高）：不越界", () => {
    expect(toCssRegion(RETINA, { x: 600, y: 1000, width: 200, height: 200 }, viewport))
      .toEqual({ ok: true, x: 300, y: 500, width: 100, height: 100 });
  });

  it("区域起点为负数：越界", () => {
    expect(toCssRegion(RETINA, { x: -1, y: 0, width: 10, height: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
    expect(toCssRegion(RETINA, { x: 0, y: -20, width: 10, height: 10 }, viewport)).toEqual({ ok: false, code: "coordinate_out_of_range" });
  });

  it("视口变了：报 screenshot_required", () => {
    expect(toCssRegion(RETINA, { x: 0, y: 0, width: 10, height: 10 }, { width: 300, height: 600 })).toEqual({ ok: false, code: "screenshot_required" });
  });
});
