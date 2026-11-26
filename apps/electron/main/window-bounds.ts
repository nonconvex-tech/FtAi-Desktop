/**
 * 窗口撑宽的几何计算。
 *
 * 单独成模块是为了能直接被测试引用——同目录的 ipc 注册文件顶层 import electron，
 * 拉进测试环境只为验一段算术不值当。
 */

export interface WindowSpan { x: number; width: number }

/**
 * 算出把窗口撑到 target 宽之后应有的横向位置与宽度。
 *
 * `grow` 决定往哪一侧长：侧栏从哪边出现，窗口就往哪边长，用户视线里那条边才是不动的。
 * 左栏展开时若仍按默认往右长，左栏会把整个内容区往右推一段，看起来像是内容跑了。
 *
 * 一律钳到工作区内：撑宽不该把窗口推出屏幕，分屏或小屏上宁可少撑一点。
 * 返回 null 表示无需调整（已经够宽，或工作区根本给不出更大的宽度）。
 */
export function resolveEnsuredWindowSpan(
  current: WindowSpan,
  target: number,
  workArea: WindowSpan,
  grow: "left" | "right",
): WindowSpan | null {
  if (!Number.isFinite(target) || target <= 0) return null;
  if (!Number.isFinite(current.width) || current.width <= 0) return null;
  if (current.width >= target) return null;

  const width = Math.min(Math.round(target), workArea.width);
  if (width <= current.width) return null;

  // 往左长：保持右边缘不动，即左边缘向左退让出增量
  const desiredX = grow === "left" ? current.x - (width - current.width) : current.x;
  // 两端都不许越出工作区；工作区放不下时以左边界为准，右侧溢出交由上面的宽度钳制兜住
  const maxX = workArea.x + workArea.width - width;
  const x = Math.min(Math.max(desiredX, workArea.x), Math.max(workArea.x, maxX));
  return { x: Math.round(x), width };
}
