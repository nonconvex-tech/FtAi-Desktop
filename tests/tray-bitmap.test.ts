/**
 * 托盘图标的像素合成（`apps/electron/main/tray-bitmap.ts`）与插件块图标的上限（`@shared/tray-menu`）：纯函数，按像素与返回值断言。
 * 位图每像素 4 字节、按行紧排、预乘 alpha；第 4 个字节是 alpha。
 */
import { describe, expect, it } from "vitest";
import { rowOfSquares, withCornerBadgeDot, withIndicatorDot } from "../apps/electron/main/tray-bitmap";
import { pickTraySectionIcons, TRAY_SECTION_ICON_LIMIT, TRAY_SECTION_ICON_MAX_CHARS } from "@shared/tray-menu";

/** 每个字节取不同的值，搬错一个像素都看得出来。 */
const distinct = (length: number, start: number) => Buffer.from(Array.from({ length }, (_, index) => (start + index) % 256));
const pixel = (data: Buffer, width: number, column: number, row: number) => [...data.subarray((row * width + column) * 4, (row * width + column) * 4 + 4)];

describe("rowOfSquares：几张正方形位图横排成一行", () => {
  it("从左到右排，相邻隔 gap 像素透明，每一行原样搬过去", () => {
    const a = distinct(2 * 2 * 4, 1);
    const b = distinct(2 * 2 * 4, 101);
    const row = rowOfSquares([a, b], 2, 1)!;
    expect({ width: row.width, height: row.height }).toEqual({ width: 5, height: 2 });
    for (const y of [0, 1]) {
      expect([...row.data.subarray(y * 5 * 4, y * 5 * 4 + 8)], `第 ${y} 行左边是 a`).toEqual([...a.subarray(y * 8, y * 8 + 8)]);
      expect(pixel(row.data, 5, 2, y), `第 ${y} 行中间的间隔透明`).toEqual([0, 0, 0, 0]);
      expect([...row.data.subarray((y * 5 + 3) * 4, (y * 5 + 5) * 4)], `第 ${y} 行右边是 b`).toEqual([...b.subarray(y * 8, y * 8 + 8)]);
    }
  });

  it("只有一张时原样返回它的像素；没有时返回 null", () => {
    const a = distinct(3 * 3 * 4, 7);
    expect(rowOfSquares([a], 3, 2)).toEqual({ data: a, width: 3, height: 3 });
    expect(rowOfSquares([], 3, 2)).toBeNull();
  });
});

describe("withIndicatorDot：菜单栏图标右边加进行中的圆点", () => {
  // 图标 2×8 点，右边隔 1 点画直径 8 点的圆：1 倍时整张 11×8 像素，圆点占第 3～10 列，圆心在 (7, 4)
  const size = { width: 2, height: 8 };
  const dot = { gap: 1, diameter: 8 };
  const icon = distinct(2 * 8 * 4, 1);
  const dotted = withIndicatorDot(icon, size, dot)!;
  const alpha = (column: number, row: number) => pixel(dotted.data, dotted.width, column, row)[3]!;

  it("宽度是图标 + 间隔 + 圆点，高度不变；图标的像素逐行原样搬过来，间隔透明", () => {
    expect({ width: dotted.width, height: dotted.height, scale: dotted.scale }).toEqual({ width: 11, height: 8, scale: 1 });
    for (let row = 0; row < 8; row++) {
      expect([...dotted.data.subarray(row * 11 * 4, row * 11 * 4 + 8)], `第 ${row} 行的图标`).toEqual([...icon.subarray(row * 8, row * 8 + 8)]);
      expect(pixel(dotted.data, 11, 2, row), `第 ${row} 行的间隔`).toEqual([0, 0, 0, 0]);
    }
  });

  it("圆点是只有 alpha 的黑色（模板图的画法）：中心不透明，四角透明，边缘抗锯齿，上下左右对称", () => {
    for (let row = 0; row < 8; row++) {
      for (let column = 3; column < 11; column++) {
        expect(pixel(dotted.data, 11, column, row).slice(0, 3), `(${column}, ${row}) 的颜色通道`).toEqual([0, 0, 0]);
        expect(alpha(column, row), `(${column}, ${row}) 左右对称`).toBe(alpha(13 - column, row));
        expect(alpha(column, row), `(${column}, ${row}) 上下对称`).toBe(alpha(column, 7 - row));
      }
    }
    for (const [column, row] of [[6, 3], [7, 3], [6, 4], [7, 4]] as const) expect(alpha(column, row), "中心").toBe(255);
    for (const [column, row] of [[3, 0], [10, 0], [3, 7], [10, 7]] as const) expect(alpha(column, row), "四角").toBe(0);
    const edge = alpha(3, 1);
    expect(edge > 0 && edge < 255, `边缘的像素半透明：${edge}`).toBe(true);
    // 覆盖率加起来约等于圆的面积 π r²
    let covered = 0;
    for (let row = 0; row < 8; row++) for (let column = 3; column < 11; column++) covered += alpha(column, row) / 255;
    expect(covered).toBeCloseTo(Math.PI * 16, 0);
  });

  it("图标的位图是 2 倍时按 2 倍画：间隔与圆点跟着放大", () => {
    const double = withIndicatorDot(distinct(4 * 16 * 4, 1), size, dot)!;
    expect({ width: double.width, height: double.height, scale: double.scale }).toEqual({ width: 22, height: 16, scale: 2 });
    expect(pixel(double.data, 22, 5, 8), "间隔透明").toEqual([0, 0, 0, 0]);
    expect(pixel(double.data, 22, 14, 8), "圆心不透明").toEqual([0, 0, 0, 255]);
  });

  it("位图的像素数对不上整数倍、或尺寸为 0：返回 null，不画错位的图", () => {
    expect(withIndicatorDot(distinct(3 * 8 * 4, 1), size, dot), "宽 3 像素不是 2 点的整数倍").toBeNull();
    expect(withIndicatorDot(Buffer.alloc(0), size, dot)).toBeNull();
    expect(withIndicatorDot(icon, { width: 0, height: 8 }, dot)).toBeNull();
  });
});

describe("withCornerBadgeDot：Windows 托盘图标右下角叠加状态圆点", () => {
  it("保持正方形尺寸与倍数不变，左上角原像素不受影响，右下角圆心为不透明状态色", () => {
    const size = { width: 32, height: 32 };
    const icon = Buffer.alloc(32 * 32 * 4);
    // 填一个固定的蓝色底，便于验证左上角原像素没被改写
    for (let i = 0; i < 32 * 32; i++) {
      icon[i * 4] = 200;
      icon[i * 4 + 1] = 100;
      icon[i * 4 + 2] = 50;
      icon[i * 4 + 3] = 255;
    }
    const badge = withCornerBadgeDot(icon, size, {
      fillBgra: [0x10, 0x20, 0x30, 0xff],
      ringBgra: [0x00, 0x00, 0x00, 0xff],
    })!;
    expect({ width: badge.width, height: badge.height, scale: badge.scale }).toEqual({ width: 32, height: 32, scale: 1 });
    // 原缓冲不能被原地改写
    expect(pixel(icon, 32, 24, 24)).toEqual([200, 100, 50, 255]);
    // 左上角保持原样
    expect(pixel(badge.data, 32, 0, 0)).toEqual([200, 100, 50, 255]);
    expect(pixel(badge.data, 32, 8, 8)).toEqual([200, 100, 50, 255]);
    // 右下角圆心附近应为不透明状态色
    expect(pixel(badge.data, 32, 24, 24)).toEqual([0x10, 0x20, 0x30, 0xff]);
  });

  it("支持 2 倍高分位图并拒绝非法尺寸或不匹配字节数", () => {
    const double = withCornerBadgeDot(Buffer.alloc(32 * 32 * 4), { width: 16, height: 16 })!;
    expect({ width: double.width, height: double.height, scale: double.scale }).toEqual({ width: 32, height: 32, scale: 2 });
    expect(withCornerBadgeDot(Buffer.alloc(0), { width: 16, height: 16 })).toBeNull();
    expect(withCornerBadgeDot(Buffer.alloc(16 * 16 * 4), { width: 0, height: 16 })).toBeNull();
    expect(withCornerBadgeDot(Buffer.alloc(10), { width: 16, height: 16 })).toBeNull();
  });
});

describe("pickTraySectionIcons：插件块图标的上限", () => {
  const icon = (n: number) => `data:image/png;base64,${n}`;

  it(`只收 data:image/ 地址，取前 ${TRAY_SECTION_ICON_LIMIT} 个；不合要求的先去掉、不占名额`, () => {
    const tooLong = `data:image/png;base64,${"A".repeat(TRAY_SECTION_ICON_MAX_CHARS)}`;
    expect(pickTraySectionIcons([1, "https://example.com/a.png", "data:,x", tooLong, icon(1), null, icon(2), icon(3), icon(4)])).toEqual([icon(1), icon(2), icon(3)]);
  });

  it("长度正好到上限的收下，多一个字符的不收", () => {
    const prefix = "data:image/png;base64,";
    const atLimit = prefix + "A".repeat(TRAY_SECTION_ICON_MAX_CHARS - prefix.length);
    expect(pickTraySectionIcons([atLimit, `${atLimit}A`])).toEqual([atLimit]);
  });

  it("不是数组时为空", () => {
    expect(pickTraySectionIcons(undefined)).toEqual([]);
    expect(pickTraySectionIcons("data:image/png;base64,AAAA")).toEqual([]);
  });
});
