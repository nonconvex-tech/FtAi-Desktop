import { track } from "@ftai/plugin-sdk-internal/app";
import { useRef, useState } from "react";
import {
  createDefaultChartSelection,
  toggleChartSelection,
  type WatchlistChartSelectionGroup,
} from "../lib/chart-selection.ts";

/** indicator.change 的上下文：在哪个预设、哪个标签、哪只标的上改的指标。 */
export interface ChartSelectionContext {
  preset: string;
  tab: string;
  symbol: string | null;
}

/**
 * 主分栏、六宫格与市场页右区共用的图表指标选择，只在值真正变化时上报 indicator.change。
 * 前后值在更新函数外同步算出再上报：函数式 setSelection 会被 StrictMode 重放，埋点会重复。
 * selection 只能经返回的 select 修改，ref 才不会与状态脱节。
 */
export function useChartSelection(context: ChartSelectionContext) {
  const [selection, setSelection] = useState(createDefaultChartSelection),
    selectionRef = useRef(selection);
  const select = (group: WatchlistChartSelectionGroup, value: string) => {
    const previous = selectionRef.current,
      next = toggleChartSelection(previous, group, value);
    if (next[group] === previous[group]) return;
    selectionRef.current = next;
    setSelection(next);
    track("watchlist", "indicator.change", {
      group,
      from: previous[group],
      to: next[group],
      ...context,
    });
  };
  return [selection, select] as const;
}
