/**
 * 小窗盯盘的键盘模型（纯计算，不依赖界面）。
 *
 * Tab 不在控件间逐个走，而是在几个「站点」间循环：两个标签页本身就是站点，走到哪页就切到哪页；
 * 顶栏的图钉、关闭与分组下拉也在循环里。分组下拉排在「我的自选」之前：它只在自选页出现，
 * 走到它时先切回自选页，再按一下 Tab 就进到它控制的列表。页内用方向键移动。
 * @module @ftai/plugin-watchlist/client/lib/mini-keys
 */

export const MINI_STOPS = ["watchlist", "market", "pin", "close", "group"] as const;
export type MiniStop = (typeof MINI_STOPS)[number];

/** Tab（backwards 为 ⇧Tab）的下一个站点，首尾相接，焦点不离开小窗。 */
export function nextMiniStop(stop: MiniStop, backwards: boolean): MiniStop {
  const index = MINI_STOPS.indexOf(stop);
  const step = backwards ? -1 : 1;
  return MINI_STOPS[(index + step + MINI_STOPS.length) % MINI_STOPS.length]!;
}

/**
 * 列表里按键后的下标：上下一行、Home/End 到首尾、PageUp/PageDown 翻 page 行；到头不回绕（同 listbox）。
 * 不认的键与空列表返回 null，调用方不拦这个键。
 */
export function listMove(key: string, index: number, count: number, page: number): number | null {
  if (count <= 0) return null;
  const clamp = (value: number) => Math.min(Math.max(value, 0), count - 1);
  switch (key) {
    case "ArrowUp":
      return clamp(index - 1);
    case "ArrowDown":
      return clamp(index + 1);
    case "PageUp":
      return clamp(index - page);
    case "PageDown":
      return clamp(index + page);
    case "Home":
      return 0;
    case "End":
      return count - 1;
    default:
      return null;
  }
}

/**
 * 「市场行情」各块的格子连成一张网格：每块按 columns 列折行，块与块上下相接。
 * sections 是各块的格子数（没就绪的块为 0），index 是全部格子里的下标。
 * ↑↓ 到上一行或下一行的同一列（那一行短时取最后一格），跨块连贯；←→ 按阅读顺序前后一格；到头不回绕。
 */
export function gridMove(
  key: string,
  index: number,
  sections: readonly number[],
  columns = 3,
): number | null {
  // 把每块折成若干行，记下每行的起始下标与格数
  const rows: { start: number; length: number }[] = [];
  let start = 0;
  for (const size of sections) {
    for (let offset = 0; offset < size; offset += columns)
      rows.push({ start: start + offset, length: Math.min(columns, size - offset) });
    start += size;
  }
  const total = start;
  if (total === 0) return null;
  const current = Math.min(Math.max(index, 0), total - 1);
  const row = rows.findIndex((entry) => current < entry.start + entry.length);
  const column = current - rows[row]!.start;
  const at = (target: number) => {
    const entry = rows[target];
    return entry ? entry.start + Math.min(column, entry.length - 1) : current;
  };
  switch (key) {
    case "ArrowUp":
      return at(row - 1);
    case "ArrowDown":
      return at(row + 1);
    case "ArrowLeft":
      return Math.max(current - 1, 0);
    case "ArrowRight":
      return Math.min(current + 1, total - 1);
    case "Home":
      return 0;
    case "End":
      return total - 1;
    default:
      return null;
  }
}
