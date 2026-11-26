import { describe, expect, it } from "vitest";
import {
  MAX_QUERY_SUGGESTIONS,
  searchVisitedQueries,
  type BrowserVisitHistoryData,
} from "../apps/electron/main/browser/browser-visit-history";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function build(
  entries: Array<{ url: string; visitCount?: number; ageDays?: number }>,
): BrowserVisitHistoryData {
  const data: BrowserVisitHistoryData = { urls: {}, visits: [] };
  for (const entry of entries) {
    const visitCount = entry.visitCount ?? 1;
    const lastVisitMs = NOW - (entry.ageDays ?? 0) * DAY_MS;
    data.urls[entry.url] = { title: "", visitCount, lastVisitMs };
    // 搜索词的排序与地址候选共用 frecency，因此同样需要逐次访问记录
    for (let index = 0; index < visitCount; index += 1) {
      data.visits.push({ url: entry.url, visitMs: lastVisitMs, transition: "link" });
    }
  }
  return data;
}

describe("searchVisitedQueries", () => {
  it("从历史里的搜索地址翻出搜过的词", () => {
    const data = build([{ url: "https://www.google.com/search?q=ftai" }]);
    expect(searchVisitedQueries(data, "ft", NOW)).toEqual(["ftai"]);
  });

  it("跨引擎搜过同一个词时合并，不重复出现", () => {
    const data = build([
      { url: "https://www.google.com/search?q=ftai" },
      { url: "https://www.bing.com/search?q=ftai" },
      { url: "https://www.baidu.com/s?wd=ftai" },
    ]);
    expect(searchVisitedQueries(data, "ft", NOW)).toEqual(["ftai"]);
  });

  it("跳过与输入完全相同的词——首行「搜索网页」已经是它了", () => {
    const data = build([{ url: "https://www.google.com/search?q=ftai" }]);
    expect(searchVisitedQueries(data, "ftai", NOW)).toEqual([]);
    expect(searchVisitedQueries(data, "FTAI", NOW)).toEqual([]);
  });

  it("非搜索页面不产出词", () => {
    const data = build([
      { url: "https://ftai.chat/" },
      { url: "https://www.google.com/maps?q=ftai" },
    ]);
    expect(searchVisitedQueries(data, "ft", NOW)).toEqual([]);
  });

  it("常搜的排前面，久未搜的往后退", () => {
    const data = build([
      { url: "https://www.google.com/search?q=aaold", visitCount: 10, ageDays: 200 },
      { url: "https://www.google.com/search?q=aanew", visitCount: 4, ageDays: 0 },
    ]);
    expect(searchVisitedQueries(data, "aa", NOW)[0]).toBe("aanew");
  });

  it("受条数上限约束", () => {
    const data = build(
      Array.from({ length: 10 }, (_, i) => ({ url: `https://www.google.com/search?q=zz${i}` })),
    );
    expect(searchVisitedQueries(data, "zz", NOW)).toHaveLength(MAX_QUERY_SUGGESTIONS);
  });

  it("空输入不给建议", () => {
    const data = build([{ url: "https://www.google.com/search?q=ftai" }]);
    expect(searchVisitedQueries(data, "", NOW)).toEqual([]);
    expect(searchVisitedQueries(data, "   ", NOW)).toEqual([]);
  });
});
