import { describe, expect, it } from "vitest";
import { screenshotTargetWidth } from "../apps/electron/main/browser/screenshot-bitmap";

describe("screenshotTargetWidth", () => {
  const MAX_EDGE = 1568;

  // Retina 下 capturePage 给的是两倍设备像素。以前会缩回 CSS 宽度，等于把细节砍掉一半，
  // 中文细笔画被抗锯齿冲淡成灰、蓝链接褪成紫；长边没超上限时就不该缩。
  it("长边没超上限时原样保留设备像素", () => {
    expect(screenshotTargetWidth(1000, 1400, MAX_EDGE)).toBe(1000);
    expect(screenshotTargetWidth(1200, 800, MAX_EDGE)).toBe(1200);
  });

  it("竖长页按长边缩到上限", () => {
    // 1000×3000 缩成 523×1568，高度正好压在上限上
    const width = screenshotTargetWidth(1000, 3000, MAX_EDGE);
    expect(width).toBe(523);
    expect(Math.round(3000 * (width / 1000))).toBeLessThanOrEqual(MAX_EDGE + 1);
  });

  it("横长页按宽度缩到上限", () => {
    expect(screenshotTargetWidth(2400, 1000, MAX_EDGE)).toBe(MAX_EDGE);
  });

  it("小图不放大", () => {
    expect(screenshotTargetWidth(400, 300, MAX_EDGE)).toBe(400);
  });

  it("极端尺寸至少留 1 像素", () => {
    expect(screenshotTargetWidth(1, 100000, MAX_EDGE)).toBe(1);
  });
});
