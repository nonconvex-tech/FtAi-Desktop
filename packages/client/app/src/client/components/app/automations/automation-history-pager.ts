/** 运行历史默认只展示一页，按页展开、一次收起。 */
export const HISTORY_PAGE_SIZE = 5;

export interface HistoryPagerState {
  shown: number;
  canExpand: boolean;
  canCollapse: boolean;
}

/**
 * 可见条数以记录总数封顶：记录被删除后 visibleCount 可能大于总数，此时不能再展开；
 * 只要展示超过一页就允许收起。
 */
export function historyPagerState(total: number, visibleCount: number): HistoryPagerState {
  const shown = Math.min(total, visibleCount);
  return {
    shown,
    canExpand: shown < total,
    canCollapse: shown > HISTORY_PAGE_SIZE,
  };
}

/** 展开一页，不超过记录总数。 */
export function expandedHistoryCount(visibleCount: number, total: number): number {
  return Math.min(visibleCount + HISTORY_PAGE_SIZE, total);
}
