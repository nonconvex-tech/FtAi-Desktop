import assert from "node:assert/strict";
import { test } from "vitest";
import {
  HISTORY_PAGE_SIZE,
  expandedHistoryCount,
  historyPagerState,
} from "@/components/app/automations/automation-history-pager.ts";

test("分页边界覆盖 0、1–5、6、10、11 条记录", () => {
  assert.equal(HISTORY_PAGE_SIZE, 5);
  const state = (total: number, visible = HISTORY_PAGE_SIZE) => historyPagerState(total, visible);
  assert.deepEqual([0, 1, 5].map((total) => state(total)), [
    { shown: 0, canExpand: false, canCollapse: false },
    { shown: 1, canExpand: false, canCollapse: false },
    { shown: 5, canExpand: false, canCollapse: false },
  ]);
  assert.deepEqual(state(6), { shown: 5, canExpand: true, canCollapse: false });
  assert.deepEqual(state(6, 10), { shown: 6, canExpand: false, canCollapse: true });
  assert.deepEqual(state(10, 10), { shown: 10, canExpand: false, canCollapse: true });
  assert.deepEqual(state(11, 10), { shown: 10, canExpand: true, canCollapse: true });
  assert.deepEqual(state(11, 15), { shown: 11, canExpand: false, canCollapse: true });
});

test("展开按五条递增且不超过记录总数", () => {
  assert.equal(expandedHistoryCount(5, 11), 10);
  assert.equal(expandedHistoryCount(10, 11), 11);
  assert.equal(expandedHistoryCount(5, 6), 6);
  // 记录被删除后可见数可能已超过总数，展开结果仍以总数封顶
  assert.equal(expandedHistoryCount(10, 3), 3);
});
