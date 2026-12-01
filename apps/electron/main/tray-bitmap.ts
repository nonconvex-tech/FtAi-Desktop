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
