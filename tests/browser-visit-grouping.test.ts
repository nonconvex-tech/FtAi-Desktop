import { describe, expect, it } from "vitest";
import { groupVisitsByDay, type VisitListItem } from "@shared/browser/browser-visit";

/** 用本地时间构造，与分组口径一致——用 UTC 构造会让断言随运行机器的时区漂移 */
const at = (y: number, m: number, d: number, hh = 12, mm = 0): number =>
  new Date(y, m - 1, d, hh, mm).getTime();

const item = (visitMs: number, url = "https://a.com/"): VisitListItem => ({
  url,
  title: "",
  visitMs,
  transition: "link",
});

describe("groupVisitsByDay", () => {
  it("同一天的归到一组", () => {
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 9), "https://a.com/"),
      item(at(2026, 8, 28, 17), "https://b.com/"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(2);
    expect(groups[0].dayKey).toBe("2026-08-28");
  });

  it("不同天分开，最近的一天在前", () => {
    const groups = groupVisitsByDay([
      item(at(2026, 8, 26)),
      item(at(2026, 8, 28)),
      item(at(2026, 8, 27)),
    ]);
    expect(groups.map((g) => g.dayKey)).toEqual(["2026-08-28", "2026-08-27", "2026-08-26"]);
  });

  it("组内也按时间倒序", () => {
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 9), "https://a.com/"),
      item(at(2026, 8, 28, 20), "https://b.com/"),
      item(at(2026, 8, 28, 14), "https://c.com/"),
    ]);
    expect(groups[0].items.map((i) => new Date(i.visitMs).getHours())).toEqual([20, 14, 9]);
  });

  it("按本地时区切分——深夜的记录不该被推到第二天", () => {
    // 用 UTC 切分的话，东八区晚上 8 点之后就跨天了
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 23, 59), "https://a.com/"),
      item(at(2026, 8, 28, 0, 1), "https://b.com/"),
    ]);
    expect(groups).toHaveLength(1);
    expect(groups[0].dayKey).toBe("2026-08-28");
  });

  it("跨月与跨年边界的 dayKey 补零正确", () => {
    const groups = groupVisitsByDay([item(at(2026, 1, 1)), item(at(2025, 12, 31))]);
    expect(groups.map((g) => g.dayKey)).toEqual(["2026-01-01", "2025-12-31"]);
  });

  it("dayStartMs 指向当天零点，供组件格式化日期标题", () => {
    const groups = groupVisitsByDay([item(at(2026, 8, 28, 15, 30))]);
    const start = new Date(groups[0].dayStartMs);
    expect([start.getHours(), start.getMinutes(), start.getSeconds()]).toEqual([0, 0, 0]);
    expect(start.getDate()).toBe(28);
  });

  it("不改动传入的数组", () => {
    const input = [item(at(2026, 8, 26)), item(at(2026, 8, 28))];
    const snapshot = [...input];
    groupVisitsByDay(input);
    expect(input).toEqual(snapshot);
  });

  it("空输入得到空分组", () => {
    expect(groupVisitsByDay([])).toEqual([]);
  });
});

describe("同一天的重复访问折叠成一条", () => {
  it("反复刷同一个页面只留最近那次", () => {
    // 实测 Codex 的数据：同一天访问 baidu.com 二十一次，列表里只出现一条
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 16, 6), "https://www.baidu.com/"),
      item(at(2026, 8, 28, 16, 11), "https://www.baidu.com/"),
      item(at(2026, 8, 28, 16, 12), "https://www.baidu.com/"),
    ]);
    expect(groups[0].items).toHaveLength(1);
    expect(new Date(groups[0].items[0].visitMs).getMinutes()).toBe(12);
  });

  it("按完整地址而不是域名去重——同站不同页是两件事", () => {
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 15, 9), "https://github.com/openai/codex/pulls?q=browser"),
      item(at(2026, 8, 28, 15, 9), "https://github.com/openai/codex/pulls?q=in-app"),
    ]);
    expect(groups[0].items).toHaveLength(2);
  });

  it("跨天的同一地址各留一条，不会被前一天的吃掉", () => {
    const groups = groupVisitsByDay([
      item(at(2026, 8, 28, 10), "https://a.com/"),
      item(at(2026, 8, 27, 10), "https://a.com/"),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].items).toHaveLength(1);
    expect(groups[1].items).toHaveLength(1);
  });
});
