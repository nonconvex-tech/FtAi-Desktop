import { describe, expect, it } from "vitest";
import { checkDateRange, resolveDateRange, toCustomDateRange, type DateRange } from "@/lib/date-range";

/** 北京时间 2026-12-26（周六）10:30。 */
const NOW = Date.parse("2026-12-26T10:30:00+08:00");
const resolve = (range: DateRange, now = NOW) => {
  const { start, end } = resolveDateRange(range, now);
  return [new Date(start).toISOString(), new Date(end).toISOString()];
};
const beijing = (text: string) => new Date(`${text}+08:00`).toISOString();

describe("时间范围", () => {
  it.each([
    ["today", "2026-12-26T00:00"],
    ["last7Days", "2026-12-20T00:00"],
    ["thisWeek", "2026-12-21T00:00"],
    ["last30Days", "2026-11-27T00:00"],
    ["thisMonth", "2026-12-01T00:00"],
  ] as const)("%s 从北京时间零点起，到此刻为止", (preset, start) => {
    expect(resolve(preset)).toEqual([beijing(start), beijing("2026-12-26T10:30")]);
  });

  it("周一当天的「本周」只有当天，周日仍算上一个周一起的那周", () => {
    expect(resolve("thisWeek", Date.parse("2026-12-21T00:00:00+08:00"))[0]).toBe(beijing("2026-12-21T00:00"));
    expect(resolve("thisWeek", Date.parse("2026-12-27T23:59:59+08:00"))[0]).toBe(beijing("2026-12-21T00:00"));
  });

  it("自定义起止两端都含，终点不晚于此刻", () => {
    expect(resolve({ start: "2026-12-01", end: "2026-12-02" })).toEqual([beijing("2026-12-01T00:00"), beijing("2026-12-03T00:00")]);
    expect(resolve({ start: "2026-12-01T08:00", end: "2026-12-01T09:00:30" })).toEqual([
      beijing("2026-12-01T08:00"),
      beijing("2026-12-01T09:00:31"),
    ]);
    expect(resolve({ start: "2026-12-26", end: "2026-12-31" })[1]).toBe(beijing("2026-12-26T10:30"));
  });

  it("没填全、起止颠倒、超过 366 天的不能用", () => {
    expect(checkDateRange({ start: "", end: "2026-12-26" })).toBe("incomplete");
    expect(checkDateRange({ start: "2026-12-27", end: "2026-12-26" })).toBe("reversed");
    expect(checkDateRange({ start: "2025-12-26", end: "2026-12-26" })).toBeNull();
    expect(checkDateRange({ start: "2025-12-25", end: "2026-12-26" })).toBe("tooLong");
  });

  it("从快捷档位接着改时，填入的起止就是这一档", () => {
    expect(toCustomDateRange("last7Days", "day", NOW)).toEqual({ start: "2026-12-20", end: "2026-12-26" });
    expect(toCustomDateRange("today", "second", NOW)).toEqual({ start: "2026-12-26T00:00:00", end: "2026-12-26T10:30:00" });
    const custom = { start: "2026-12-01", end: "2026-12-02" };
    expect(toCustomDateRange(custom, "day", NOW)).toBe(custom);
  });
});
