import { describe, expect, it } from "vitest";
import { extractSearchQuery } from "@shared/browser/browser-navigation";

describe("extractSearchQuery", () => {
  it("认得三个内置搜索引擎", () => {
    expect(extractSearchQuery("https://www.google.com/search?q=ftai")).toBe("ftai");
    expect(extractSearchQuery("https://www.bing.com/search?q=ftai")).toBe("ftai");
    expect(extractSearchQuery("https://www.baidu.com/s?wd=ftai")).toBe("ftai");
  });

  it("解开百分号编码与加号——搜中文和带空格的词最常见", () => {
    expect(extractSearchQuery("https://www.baidu.com/s?wd=%E8%A1%8C%E6%83%85")).toBe("行情");
    expect(extractSearchQuery("https://www.google.com/search?q=hello+world")).toBe("hello world");
  });

  it("参数顺序无所谓，真实搜索地址后面挂一堆跟踪参数", () => {
    expect(
      extractSearchQuery("https://www.baidu.com/s?ie=utf-8&f=8&wd=111&rsv_pq=0x84d"),
    ).toBe("111");
  });

  it("同一站点的非搜索页面不算——路径必须对上", () => {
    expect(extractSearchQuery("https://www.google.com/")).toBeNull();
    expect(extractSearchQuery("https://www.google.com/maps?q=cafe")).toBeNull();
    expect(extractSearchQuery("https://www.baidu.com/other?wd=x")).toBeNull();
  });

  it("别家搜索引擎不认——这张表的范围就是我们自己发出去的搜索", () => {
    expect(extractSearchQuery("https://duckduckgo.com/?q=ftai")).toBeNull();
    expect(extractSearchQuery("https://search.yahoo.com/search?p=ftai")).toBeNull();
  });

  it("空搜索词与畸形输入返回 null", () => {
    expect(extractSearchQuery("https://www.google.com/search?q=")).toBeNull();
    expect(extractSearchQuery("https://www.google.com/search?q=%20%20")).toBeNull();
    expect(extractSearchQuery("https://www.google.com/search")).toBeNull();
    expect(extractSearchQuery("not a url")).toBeNull();
    expect(extractSearchQuery("")).toBeNull();
  });

  it("file:// 与空白页不会误判", () => {
    expect(extractSearchQuery("file:///Users/me/x.html?q=a")).toBeNull();
    expect(extractSearchQuery("about:blank")).toBeNull();
  });
});
