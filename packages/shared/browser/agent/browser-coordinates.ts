/**
 * 坐标换算与校验（两个控制器共用的纯函数）。
 *
 * 坐标是这个标签最近一次视口截图上的像素位置；控制器按标签记下那张图的
 * `{ imageWidth, imageHeight, cssWidth, cssHeight }`，执行坐标动作或区域截图时交给这里换算成 CSS 像素。
 *
 * 判断顺序是固定的：先看有没有参照，再看视口变没变，最后看是否越界——没有图就谈不上范围，
 * 视口变了旧图上的位置也就对不上页面，这两种都要模型先重截一张视口图（screenshot_required），
 * 只有参照仍然有效时越界才有意义（coordinate_out_of_range）。
 */

/** 最近一次视口截图：图片像素宽高与截图时的 CSS 视口宽高。 */
export interface ScreenshotReference {
  imageWidth: number;
  imageHeight: number;
  cssWidth: number;
  cssHeight: number;
}

export type CoordinateErrorCode = "screenshot_required" | "coordinate_out_of_range";

export type CssPointResult =
  | { ok: true; x: number; y: number }
  | { ok: false; code: CoordinateErrorCode };

export type CssRegionResult =
  | { ok: true; x: number; y: number; width: number; height: number }
  | { ok: false; code: CoordinateErrorCode };

/**
 * 视口「没变」的容差（CSS 像素，宽高各自比较）。
 *
 * 取 1：视口尺寸来自页面布局，Retina 下右栏宽度可能落在半像素上，两次读数会有不到 1 像素的取整差，
 * 这不是用户改了视口，不该逼模型重截；而真正的改变（拖窄右栏、拉高窗口）至少是几个、通常几十个像素。
 * 1 远小于测试与实际里会出现的变化量（宽 400 → 320、高 600 → 760、Chrome 1000 → 800）。
 */
export const VIEWPORT_TOLERANCE_PX = 1;

/**
 * 两个 CSS 尺寸在容差内是否算同一个（宽高各自比较）。
 * 控制器等视口到位（armed 落点、整页撑大后复原）也用它，与坐标换算的「视口变没变」同一口径。
 */
export function sameViewportSize(
  a: { width: number; height: number },
  b: { width: number; height: number },
): boolean {
  return Math.abs(a.width - b.width) <= VIEWPORT_TOLERANCE_PX && Math.abs(a.height - b.height) <= VIEWPORT_TOLERANCE_PX;
}

function viewportChanged(reference: ScreenshotReference, viewport: { width: number; height: number }): boolean {
  return !sameViewportSize(viewport, { width: reference.cssWidth, height: reference.cssHeight });
}

/** 参照截图是否还能用：没有参照、或参照里的尺寸不是正数（坏数据）都当作没有。 */
function usableReference(reference: ScreenshotReference | null | undefined): reference is ScreenshotReference {
  return !!reference
    && reference.imageWidth > 0 && reference.imageHeight > 0
    && reference.cssWidth > 0 && reference.cssHeight > 0;
}

/**
 * 截图像素上的一点 → CSS 像素。没有参照、或当前 CSS 视口与参照截图时不一致时报 screenshot_required，
 * 点不在 `0 ≤ x < imageWidth`、`0 ≤ y < imageHeight` 内时报 coordinate_out_of_range（负数同样越界）。
 * 宽、高的比例分开算：最长边缩小后两个方向的比例可能因取整略有不同。
 */
export function toCssPoint(
  reference: ScreenshotReference | null | undefined,
  point: { x: number; y: number },
  viewport: { width: number; height: number },
): CssPointResult {
  if (!usableReference(reference)) return { ok: false, code: "screenshot_required" };
  if (viewportChanged(reference, viewport)) return { ok: false, code: "screenshot_required" };
  if (!inHalfOpenRange(point.x, reference.imageWidth) || !inHalfOpenRange(point.y, reference.imageHeight)) {
    return { ok: false, code: "coordinate_out_of_range" };
  }
  return {
    ok: true,
    x: point.x * reference.cssWidth / reference.imageWidth,
    y: point.y * reference.cssHeight / reference.imageHeight,
  };
}

/**
 * 截图像素上的一块区域 → CSS 像素；规则同 toCssPoint。区域按半开区间算：
 * 起点要在图内，终点（x + width、y + height）不能超过图的宽高——正好贴到右边缘、下边缘不算越界，
 * 部分超出或起点为负都报 coordinate_out_of_range。宽高不大于 0 由参数校验在更早的环节挡掉。
 */
export function toCssRegion(
  reference: ScreenshotReference | null | undefined,
  region: { x: number; y: number; width: number; height: number },
  viewport: { width: number; height: number },
): CssRegionResult {
  if (!usableReference(reference)) return { ok: false, code: "screenshot_required" };
  if (viewportChanged(reference, viewport)) return { ok: false, code: "screenshot_required" };
  const fits = inHalfOpenRange(region.x, reference.imageWidth)
    && inHalfOpenRange(region.y, reference.imageHeight)
    && region.width > 0 && region.height > 0
    && region.x + region.width <= reference.imageWidth
    && region.y + region.height <= reference.imageHeight;
  if (!fits) return { ok: false, code: "coordinate_out_of_range" };
  const scaleX = reference.cssWidth / reference.imageWidth;
  const scaleY = reference.cssHeight / reference.imageHeight;
  return {
    ok: true,
    x: region.x * scaleX,
    y: region.y * scaleY,
    width: region.width * scaleX,
    height: region.height * scaleY,
  };
}

function inHalfOpenRange(value: number, limit: number): boolean {
  return Number.isFinite(value) && value >= 0 && value < limit;
}
