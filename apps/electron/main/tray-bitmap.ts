/**
 * 托盘图标的像素合成：Buffer 进、Buffer 出，不碰 Electron。
 *
 * 位图是 `NativeImage.toBitmap` 与 `nativeImage.createFromBitmap` 用的格式：每像素 4 字节、按行紧排、预乘 alpha
 * （通道顺序随平台，macOS 上是 BGRA）。这里只整块搬运像素、只写 alpha，不依赖通道顺序。
 */
export interface Bitmap {
  data: Buffer;
  width: number;
  height: number;
}

/** 把几张边长 `side` 像素的正方形位图从左到右排成一行，相邻隔 `gap` 像素透明。没有位图时返回 null。 */
export function rowOfSquares(squares: readonly Buffer[], side: number, gap: number): Bitmap | null {
  if (squares.length === 0) return null;
  const width = squares.length * side + (squares.length - 1) * gap;
  const data = Buffer.alloc(width * side * 4);
  squares.forEach((square, index) => {
    const left = index * (side + gap);
    for (let row = 0; row < side; row++) {
      square.copy(data, (row * width + left) * 4, row * side * 4, (row + 1) * side * 4);
    }
  });
  return { data, width, height: side };
}

/**
 * 菜单栏图标右边加进行中的圆点：图标原样搬过来，右边隔 `gap` 点、画一个直径 `diameter` 点的实心圆，竖直居中。
 * 圆点是黑色加覆盖率，与模板图标同一种画法：合成的图仍交给系统当模板图着色，菜单栏深浅、壁纸着色都由系统处理。
 *
 * `icon` 是图标在 `size`（点）下的位图，可能是 1 倍或 2 倍（看图标有没有 2 倍表示），按像素数反推倍数；
 * 对不上整数倍时返回 null，不画错位的图。
 */
export function withIndicatorDot(
  icon: Buffer,
  size: { width: number; height: number },
  dot: { gap: number; diameter: number },
): (Bitmap & { scale: number }) | null {
  if (size.width <= 0 || size.height <= 0 || icon.length === 0) return null;
  const scale = Math.round(Math.sqrt(icon.length / 4 / (size.width * size.height)));
  const iconWidth = size.width * scale;
  const height = size.height * scale;
  if (scale < 1 || iconWidth * height * 4 !== icon.length) return null;

  const gap = dot.gap * scale;
  const diameter = dot.diameter * scale;
  const width = iconWidth + gap + diameter;
  const data = Buffer.alloc(width * height * 4);
  for (let row = 0; row < height; row++) {
    icon.copy(data, row * width * 4, row * iconWidth * 4, (row + 1) * iconWidth * 4);
  }
  const radius = diameter / 2;
  const centerX = iconWidth + gap + radius;
  const centerY = height / 2;
  for (let row = 0; row < height; row++) {
    for (let column = iconWidth + gap; column < width; column++) {
      // 按像素中心到圆心的距离给覆盖率，边缘一个像素做抗锯齿；颜色通道留 0（预乘下的黑色）
      const distance = Math.hypot(column + 0.5 - centerX, row + 0.5 - centerY);
      const coverage = Math.max(0, Math.min(1, radius - distance + 0.5));
      data[(row * width + column) * 4 + 3] = Math.round(255 * coverage);
    }
  }
  return { data, width, height, scale };
}

export interface CornerBadgeOptions {
  /** 外圆直径占图标短边的比例，默认 0.44（16px 图标约 7px，32px 图标约 14px，清晰可辨）。 */
  diameterRatio?: number;
  /** 外圈对比描边宽度占短边的比例，确保在浅色与深色 Windows 任务栏上都能看清。 */
  borderRatio?: number;
  /** 实心圆点颜色（BGRA，非预乘，alpha=255）；默认翠绿 #22C55E。 */
  fillBgra?: readonly [number, number, number, number];
  /** 对比描边颜色（BGRA，非预乘）；默认深炭灰 #18181B。 */
  ringBgra?: readonly [number, number, number, number];
}

const DEFAULT_BADGE_FILL_BGRA: readonly [number, number, number, number] = [0x5e, 0xc5, 0x22, 0xff];
const DEFAULT_BADGE_RING_BGRA: readonly [number, number, number, number] = [0x18, 0x18, 0x1b, 0xff];

/** 把非预乘 BGRA 像素按覆盖率做标准 Porter-Duff src-over 叠到预乘 BGRA 目标缓冲上。 */
function blendSrcOver(
  data: Buffer,
  offset: number,
  bgra: readonly [number, number, number, number],
  coverage: number,
): void {
  if (coverage <= 0) return;
  const srcA = (bgra[3] / 255) * coverage;
  const invA = 1 - srcA;
  // 源颜色先转为预乘再与预乘目标叠加
  data[offset] = Math.min(255, Math.round(bgra[0] * srcA + data[offset]! * invA));
  data[offset + 1] = Math.min(255, Math.round(bgra[1] * srcA + data[offset + 1]! * invA));
  data[offset + 2] = Math.min(255, Math.round(bgra[2] * srcA + data[offset + 2]! * invA));
  data[offset + 3] = Math.min(255, Math.round(255 * srcA + data[offset + 3]! * invA));
}

/**
 * Windows 托盘图标右下角叠加「进行中」状态圆点：
 * Windows 通知区域固定按正方形槽位渲染图标，不能像 macOS 菜单栏那样横向加宽（会被压扁），
 * 因此保持原图标宽高与倍数不变，在右下角叠一颗带深色对比描边的抗锯齿彩色圆点。
 */
export function withCornerBadgeDot(
  icon: Buffer,
  size: { width: number; height: number },
  options: CornerBadgeOptions = {},
): (Bitmap & { scale: number }) | null {
  if (size.width <= 0 || size.height <= 0 || icon.length === 0) return null;
  const scale = Math.round(Math.sqrt(icon.length / 4 / (size.width * size.height)));
  const width = size.width * scale;
  const height = size.height * scale;
  if (scale < 1 || width * height * 4 !== icon.length) return null;

  const diameterRatio = options.diameterRatio ?? 0.44;
  const borderRatio = options.borderRatio ?? 0.08;
  const fillBgra = options.fillBgra ?? DEFAULT_BADGE_FILL_BGRA;
  const ringBgra = options.ringBgra ?? DEFAULT_BADGE_RING_BGRA;

  const minDim = Math.min(width, height);
  const outerRadius = Math.max(2, (minDim * diameterRatio) / 2);
  const ringWidth = Math.max(1, Math.round(minDim * borderRatio));
  const innerRadius = Math.max(1, outerRadius - ringWidth);
  // 圆心贴近右下角但保留 0.5px 抗锯齿余量，避免边缘被画布裁平
  const centerX = Math.max(outerRadius, width - outerRadius - 0.5);
  const centerY = Math.max(outerRadius, height - outerRadius - 0.5);

  const data = Buffer.from(icon);
  const minCol = Math.max(0, Math.floor(centerX - outerRadius - 1));
  const maxCol = Math.min(width - 1, Math.ceil(centerX + outerRadius + 1));
  const minRow = Math.max(0, Math.floor(centerY - outerRadius - 1));
  const maxRow = Math.min(height - 1, Math.ceil(centerY + outerRadius + 1));

  for (let row = minRow; row <= maxRow; row++) {
    for (let col = minCol; col <= maxCol; col++) {
      const distance = Math.hypot(col + 0.5 - centerX, row + 0.5 - centerY);
      const outerCov = Math.max(0, Math.min(1, outerRadius - distance + 0.5));
      if (outerCov <= 0) continue;
      const offset = (row * width + col) * 4;
      blendSrcOver(data, offset, ringBgra, outerCov);
      const innerCov = Math.max(0, Math.min(1, innerRadius - distance + 0.5));
      if (innerCov > 0) {
        blendSrcOver(data, offset, fillBgra, innerCov);
      }
    }
  }
  return { data, width, height, scale };
}
