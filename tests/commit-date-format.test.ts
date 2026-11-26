import { test, expect } from "vitest";
import { formatCommitDate } from "@/lib/time.ts";

/**
 * 提交时间的分级展示：一周内走相对时间，更早的换成具体日期。
 *
 * 「3 周前」对定位提交没帮助，翻历史时想知道的是哪一天。
 */

const DAY_SECONDS = 24 * 60 * 60;

/** 取「N 天前」的秒级时间戳，与 git `%at` 同单位。 */
function daysAgo(days: number): number {
  return Math.floor(Date.now() / 1_000) - days * DAY_SECONDS;
}

test("一周内沿用调用方给的相对时间文案", () => {
  expect(formatCommitDate(daysAgo(0), "zh-CN", "刚刚")).toBe("刚刚");
  expect(formatCommitDate(daysAgo(3), "zh-CN", "3 天 前")).toBe("3 天 前");
  // 第 6 天仍在一周内
  expect(formatCommitDate(daysAgo(6), "zh-CN", "6 天 前")).toBe("6 天 前");
});

test("满一周后换成具体日期，不再显示相对时间", () => {
  const formatted = formatCommitDate(daysAgo(8), "zh-CN", "1 周 前");
  expect(formatted).not.toBe("1 周 前");
  // 当年的日期省掉年份，只剩月日两段
  expect(formatted).toMatch(/^\d{2}\/\d{2}$|^\d{2}-\d{2}$/);
});

test("跨年的提交补上年份，避免月日相同时无法区分", () => {
  const threeYears = formatCommitDate(daysAgo(365 * 3), "zh-CN", "3 年 前");
  const year = new Date((daysAgo(365 * 3)) * 1_000).getFullYear();
  expect(threeYears.includes(String(year))).toBeTruthy();
});

test("英文 locale 走各自的日期习惯", () => {
  const formatted = formatCommitDate(daysAgo(30), "en-US", "1 month ago");
  expect(formatted).not.toBe("1 month ago");
  expect(formatted).toMatch(/\d/);
});
