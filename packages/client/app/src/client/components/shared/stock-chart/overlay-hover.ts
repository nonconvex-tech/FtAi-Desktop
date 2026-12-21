export type OverlayLabel = { name: string; color: string; x: number; y: number };
type Point = { x: number; y: number; low?: number; high?: number };
type Path = { name: string; color: string; points: (Point | null)[] };

// 以 CSS 像素算到线段的最短距离，陡峭折线在两个采样点中间也能命中。
function distance(x: number, y: number, a: Point, b: Point) {
  const dx = b.x - a.x, dy = b.y - a.y;
  const t = Math.max(0, Math.min(1,
    ((x - a.x) * dx + (y - a.y) * dy) / (dx * dx + dy * dy || 1),
  ));
  return Math.hypot(x - a.x - t * dx, y - a.y - t * dy);
}

export function overlayLabelAt(paths: Path[], x: number, y: number): OverlayLabel | null {
  let nearest = 5;
  let result: OverlayLabel | null = null;
  for (const { name, color, points } of paths) {
    let i = points.length - 1;
    while (i >= 0 && !points[i]) i--;
    const tail = points[i];
    if (!tail) continue;
    let prev: Point | null = null;
    for (const point of points) {
      // 缺报处断开，单色 K 线只命中独立的高低区间，不连接相邻收盘价。
      if (point && point.x >= x - nearest && (!prev || prev.x <= x + nearest)) {
        const d = point.high !== undefined && point.low !== undefined
          ? Math.hypot(x - point.x, Math.max(0, point.high - y, y - point.low))
          : distance(x, y, prev ?? point, point);
        if (d <= nearest) {
          nearest = d;
          result = { name, color, x: tail.x, y: tail.y };
        }
      }
      prev = point;
    }
  }
  return result;
}
