import { expect, test } from "vitest";
import { visibleSlice } from "@/components/app/sidebar/list-paging";

test("超出首批两条及以上时只展示首批", () => {
  expect(visibleSlice([1, 2, 3, 4, 5, 6, 7], 5)).toEqual([1, 2, 3, 4, 5]);
});

test("只多出一条时直接全部展示，不为一行单独放「展开显示」", () => {
  expect(visibleSlice([1, 2, 3, 4, 5, 6], 5)).toEqual([1, 2, 3, 4, 5, 6]);
  expect(visibleSlice([1, 2, 3], 5)).toEqual([1, 2, 3]);
});

test("命中强制可见项（当前会话）落在分页之后时附在可见列表末尾；若此后仅剩一条则一并展示", () => {
  expect(visibleSlice([1, 2, 3, 4, 5, 6, 7, 8], 5, (n) => n === 8)).toEqual([1, 2, 3, 4, 5, 8]);
  expect(visibleSlice([1, 2, 3, 4, 5, 6, 7], 5, (n) => n === 7)).toEqual([1, 2, 3, 4, 5, 6, 7]);
});
