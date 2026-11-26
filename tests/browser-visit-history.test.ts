import { describe, expect, it } from "vitest";
import {
  MAX_VISIT_RECORDS,
  VISIT_RETENTION_DAYS,
  annotateUrl,
  emptyVisitHistory,
  isRecordableVisitUrl,
  isVisitTransition,
  pruneVisitHistory,
  recordVisit,
  type BrowserVisitHistoryData,
} from "../apps/electron/main/browser/browser-visit-history";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

const seed = (): BrowserVisitHistoryData => emptyVisitHistory();

describe("recordVisit", () => {
  it("首次访问建立地址记录，计数为 1", () => {
    const data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    expect(data.urls["https://a.com/"]).toEqual({
      title: "",
      visitCount: 1,
      lastVisitMs: NOW,
    });
    expect(data.visits).toEqual([{ url: "https://a.com/", visitMs: NOW, transition: "typed" }]);
  });

  it("再访同一地址累加计数并推进最后访问时间，但访问逐次留痕", () => {
    // 两表分离的意义就在这：列表能按地址去重，也保得住「同一页今天来过两次」
    let data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    data = recordVisit(data, { url: "https://a.com/", visitMs: NOW + 1000, transition: "reload" });
    expect(data.urls["https://a.com/"].visitCount).toBe(2);
    expect(data.urls["https://a.com/"].lastVisitMs).toBe(NOW + 1000);
    expect(data.visits).toHaveLength(2);
    expect(data.visits[1].transition).toBe("reload");
  });

  it("重复访问不丢已有的标题与图标", () => {
    // did-navigate 时标题还没出来，若每次访问都重置，回填过的标题会被下一次访问抹掉
    let data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    data = annotateUrl(data, "https://a.com/", { title: "首页", faviconUrl: "https://a.com/f.ico" });
    data = recordVisit(data, { url: "https://a.com/", visitMs: NOW + 5, transition: "link" });
    expect(data.urls["https://a.com/"].title).toBe("首页");
    expect(data.urls["https://a.com/"].faviconUrl).toBe("https://a.com/f.ico");
  });

  it("不改动传入的对象，避免调用方持有的快照被就地篡改", () => {
    const before = seed();
    const after = recordVisit(before, { url: "https://a.com/", visitMs: NOW, transition: "link" });
    expect(before.visits).toHaveLength(0);
    expect(after).not.toBe(before);
  });
});

describe("annotateUrl", () => {
  it("回填标题——did-navigate 那一刻标题是空的，得等 page-title-updated", () => {
    let data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    data = annotateUrl(data, "https://a.com/", { title: "标题到了" });
    expect(data.urls["https://a.com/"].title).toBe("标题到了");
  });

  it("只更新给出的字段，未给出的保持原样", () => {
    let data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    data = annotateUrl(data, "https://a.com/", { title: "标题", faviconUrl: "https://a.com/f.ico" });
    data = annotateUrl(data, "https://a.com/", { title: "新标题" });
    expect(data.urls["https://a.com/"].faviconUrl).toBe("https://a.com/f.ico");
  });

  it("faviconUrl 传 null 表示清除", () => {
    let data = recordVisit(seed(), { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    data = annotateUrl(data, "https://a.com/", { faviconUrl: "https://a.com/f.ico" });
    data = annotateUrl(data, "https://a.com/", { faviconUrl: null });
    expect(data.urls["https://a.com/"].faviconUrl).toBeUndefined();
  });

  it("地址不在历史里时是空操作，不凭空建出一条没有访问记录的地址", () => {
    const data = annotateUrl(seed(), "https://never-visited.com/", { title: "X" });
    expect(data.urls).toEqual({});
  });
});

describe("pruneVisitHistory", () => {
  it("丢弃超过保留期的访问", () => {
    let data = seed();
    data = recordVisit(data, {
      url: "https://old.com/",
      visitMs: NOW - (VISIT_RETENTION_DAYS + 1) * DAY_MS,
      transition: "typed",
    });
    data = recordVisit(data, { url: "https://new.com/", visitMs: NOW, transition: "typed" });
    const pruned = pruneVisitHistory(data, NOW);
    expect(pruned.visits.map((v) => v.url)).toEqual(["https://new.com/"]);
  });

  it("保留期边界上的访问留下——刚好 90 天不该被砍", () => {
    let data = seed();
    data = recordVisit(data, {
      url: "https://edge.com/",
      visitMs: NOW - VISIT_RETENTION_DAYS * DAY_MS,
      transition: "typed",
    });
    expect(pruneVisitHistory(data, NOW).visits).toHaveLength(1);
  });

  it("超出条数上限时砍掉最旧的，保留最近的", () => {
    // 直接构造而不是循环调 recordVisit：后者每次全量展开 urls，
    // 一万次叠起来是 O(n²)，测的是构造过程而非 prune 本身
    const total = MAX_VISIT_RECORDS + 50;
    const data: BrowserVisitHistoryData = { urls: {}, visits: [] };
    for (let i = 0; i < total; i++) {
      const url = `https://a.com/${i}`;
      data.urls[url] = { title: "", visitCount: 1, lastVisitMs: NOW - (total - i) * 1000 };
      data.visits.push({ url, visitMs: NOW - (total - i) * 1000, transition: "link" });
    }

    const pruned = pruneVisitHistory(data, NOW);
    expect(pruned.visits).toHaveLength(MAX_VISIT_RECORDS);
    // 留下的应是最近的那批
    expect(pruned.visits[pruned.visits.length - 1].url).toBe(`https://a.com/${total - 1}`);
    expect(pruned.visits[0].url).toBe(`https://a.com/${total - MAX_VISIT_RECORDS}`);
  });

  it("清掉没有任何访问指向的孤儿地址，否则 urls 只涨不减", () => {
    let data = seed();
    data = recordVisit(data, {
      url: "https://old.com/",
      visitMs: NOW - (VISIT_RETENTION_DAYS + 1) * DAY_MS,
      transition: "typed",
    });
    data = recordVisit(data, { url: "https://new.com/", visitMs: NOW, transition: "typed" });
    const pruned = pruneVisitHistory(data, NOW);
    expect(Object.keys(pruned.urls)).toEqual(["https://new.com/"]);
  });

  it("地址仍有访问留存时，其计数按留下的访问重算", () => {
    // 不重算的话，砍掉旧访问后计数仍是历史总数，和列表里能看到的对不上
    let data = seed();
    data = recordVisit(data, {
      url: "https://a.com/",
      visitMs: NOW - (VISIT_RETENTION_DAYS + 1) * DAY_MS,
      transition: "typed",
    });
    data = recordVisit(data, { url: "https://a.com/", visitMs: NOW, transition: "reload" });
    const pruned = pruneVisitHistory(data, NOW);
    expect(pruned.urls["https://a.com/"].visitCount).toBe(1);
  });

  it("无需裁剪时原样返回", () => {
    let data = seed();
    data = recordVisit(data, { url: "https://a.com/", visitMs: NOW, transition: "typed" });
    expect(pruneVisitHistory(data, NOW)).toEqual(data);
  });
});

describe("可入库的地址", () => {
  it("接受 http(s) 与 file://", () => {
    expect(isRecordableVisitUrl("https://a.com/")).toBe(true);
    expect(isRecordableVisitUrl("http://127.0.0.1:3000/")).toBe(true);
    // 本地产物预览是既有功能，用户会想在历史里找回它
    expect(isRecordableVisitUrl("file:///Users/me/dist/index.html")).toBe(true);
  });

  it("拒绝空白页——新标签页不是「访问过的页面」", () => {
    expect(isRecordableVisitUrl("about:blank")).toBe(false);
  });

  it("拒绝危险协议与畸形输入", () => {
    expect(isRecordableVisitUrl("javascript:alert(1)")).toBe(false);
    expect(isRecordableVisitUrl("data:text/html,<b>x</b>")).toBe(false);
    expect(isRecordableVisitUrl("")).toBe(false);
    expect(isRecordableVisitUrl(undefined)).toBe(false);
    expect(isRecordableVisitUrl(123)).toBe(false);
  });

  it("只认三种访问来源", () => {
    expect(isVisitTransition("typed")).toBe(true);
    expect(isVisitTransition("link")).toBe(true);
    expect(isVisitTransition("reload")).toBe(true);
    expect(isVisitTransition("auto_subframe")).toBe(false);
    expect(isVisitTransition(undefined)).toBe(false);
  });
});
