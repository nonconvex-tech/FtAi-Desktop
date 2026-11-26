import { describe, expect, it } from "vitest";
import {
  searchVisitedUrls,
  type BrowserVisitHistoryData,
} from "../apps/electron/main/browser/browser-visit-history";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function build(
  entries: Array<{ url: string; title?: string; visitCount?: number; ageDays?: number }>,
): BrowserVisitHistoryData {
  const data: BrowserVisitHistoryData = { urls: {}, visits: [] };
  for (const entry of entries) {
    const visitCount = entry.visitCount ?? 1;
    const lastVisitMs = NOW - (entry.ageDays ?? 0) * DAY_MS;
    data.urls[entry.url] = { title: entry.title ?? "", visitCount, lastVisitMs };
    // 排序改用 Places 的 frecency，它逐次采样访问记录：fixture 必须像真实落盘数据
    // 一样带上 visits，否则每条记录的得分都是 0，排序测试就失去意义。
    for (let index = 0; index < visitCount; index += 1) {
      data.visits.push({ url: entry.url, visitMs: lastVisitMs, transition: "link" });
    }
  }
  return data;
}

describe("searchVisitedUrls", () => {
  it("匹配 URL 里的片段", () => {
    const data = build([{ url: "https://github.com/openai" }, { url: "https://example.com/" }]);
    expect(searchVisitedUrls(data, "github", NOW).map((s) => s.url))
      .toEqual(["https://github.com/openai"]);
  });

  it("匹配标题里的片段——用户常常只记得标题", () => {
    const data = build([
      { url: "https://a.com/x9f2", title: "百度一下，你就知道" },
      { url: "https://b.com/", title: "别的" },
    ]);
    expect(searchVisitedUrls(data, "百度", NOW).map((s) => s.url)).toEqual(["https://a.com/x9f2"]);
  });

  it("不区分大小写", () => {
    const data = build([{ url: "https://GitHub.com/", title: "GitHub" }]);
    expect(searchVisitedUrls(data, "github", NOW)).toHaveLength(1);
    expect(searchVisitedUrls(data, "GITHUB", NOW)).toHaveLength(1);
  });

  it("每个地址只出一条——建议列表不该把同一页重复列出来", () => {
    // 这也是建议基于 urls 而非 visits 的原因
    const data = build([{ url: "https://a.com/", visitCount: 17 }]);
    expect(searchVisitedUrls(data, "a.com", NOW)).toHaveLength(1);
  });

  it("空输入不给建议——不打扰只是想直接键入的情况", () => {
    const data = build([{ url: "https://a.com/" }]);
    expect(searchVisitedUrls(data, "", NOW)).toEqual([]);
    expect(searchVisitedUrls(data, "   ", NOW)).toEqual([]);
  });

  it("访问次数多的排前面", () => {
    const data = build([
      { url: "https://a.com/rare", visitCount: 1 },
      { url: "https://a.com/often", visitCount: 20 },
    ]);
    expect(searchVisitedUrls(data, "a.com", NOW)[0].url).toBe("https://a.com/often");
  });

  it("次数相同时最近访问的排前面", () => {
    const data = build([
      { url: "https://a.com/stale", visitCount: 5, ageDays: 60 },
      { url: "https://a.com/fresh", visitCount: 5, ageDays: 0 },
    ]);
    expect(searchVisitedUrls(data, "a.com", NOW)[0].url).toBe("https://a.com/fresh");
  });

  it("久未访问的会被次数略少但很新的压过——否则半年前的常用页永远霸榜", () => {
    const data = build([
      { url: "https://a.com/ancient", visitCount: 12, ageDays: 180 },
      { url: "https://a.com/recent", visitCount: 4, ageDays: 0 },
    ]);
    expect(searchVisitedUrls(data, "a.com", NOW)[0].url).toBe("https://a.com/recent");
  });

  it("受条数上限约束", () => {
    const data = build(
      Array.from({ length: 30 }, (_, i) => ({ url: `https://a.com/${i}` })),
    );
    expect(searchVisitedUrls(data, "a.com", NOW, 5)).toHaveLength(5);
  });

  it("同域名下的图标可以互相顶上——Chromium 只在图标变化时才发通知", () => {
    // 同域子页面没有再发图标事件；搜索结果页现已折叠为搜索词，因此这里用普通子页。
    const data: BrowserVisitHistoryData = {
      urls: {
        "https://www.google.com/": {
          title: "Google",
          faviconUrl: "https://www.google.com/favicon.ico",
          visitCount: 1,
          lastVisitMs: NOW,
        },
        "https://www.google.com/maps?q=3": {
          title: "3 - Google 搜索",
          visitCount: 1,
          lastVisitMs: NOW,
        },
      },
      visits: [],
    };
    const hit = searchVisitedUrls(data, "q=3", NOW)[0];
    expect(hit.faviconUrl).toBe("https://www.google.com/favicon.ico");
  });

  it("不同域名的图标不能互相串", () => {
    const data: BrowserVisitHistoryData = {
      urls: {
        "https://a.com/": {
          title: "A",
          faviconUrl: "https://a.com/f.ico",
          visitCount: 1,
          lastVisitMs: NOW,
        },
        "https://b.com/page": { title: "B", visitCount: 1, lastVisitMs: NOW },
      },
      visits: [],
    };
    expect(searchVisitedUrls(data, "b.com", NOW)[0].faviconUrl).toBeUndefined();
  });

  it("自己有图标时不被同域的顶替", () => {
    const data: BrowserVisitHistoryData = {
      urls: {
        "https://a.com/": {
          title: "首页",
          faviconUrl: "https://a.com/home.ico",
          visitCount: 1,
          lastVisitMs: NOW - 1000,
        },
        "https://a.com/sub": {
          title: "子页",
          faviconUrl: "https://a.com/sub.ico",
          visitCount: 1,
          lastVisitMs: NOW,
        },
      },
      visits: [],
    };
    expect(searchVisitedUrls(data, "sub", NOW)[0].faviconUrl).toBe("https://a.com/sub.ico");
  });

  it("file:// 没有域名，不参与图标共享也不报错", () => {
    const data: BrowserVisitHistoryData = {
      urls: {
        "file:///a/x.html": { title: "X", visitCount: 1, lastVisitMs: NOW },
        "file:///b/y.html": {
          title: "Y",
          faviconUrl: "data:image/png;base64,AAA",
          visitCount: 1,
          lastVisitMs: NOW,
        },
      },
      visits: [],
    };
    expect(searchVisitedUrls(data, "x.html", NOW)[0].faviconUrl).toBeUndefined();
  });

  it("返回标题、图标与访问次数，列表要显示它们", () => {
    const data: BrowserVisitHistoryData = {
      urls: {
        "https://a.com/": {
          title: "标题",
          faviconUrl: "https://a.com/f.ico",
          visitCount: 3,
          lastVisitMs: NOW,
        },
      },
      visits: [],
    };
    expect(searchVisitedUrls(data, "a.com", NOW)[0]).toEqual({
      url: "https://a.com/",
      title: "标题",
      faviconUrl: "https://a.com/f.ico",
      visitCount: 3,
      lastVisitMs: NOW,
      // 这条 fixture 没有逐次访问记录，因此 frecency 为 0
      frecency: 0,
    });
  });
});
