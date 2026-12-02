import { describe, expect, it } from "vitest";
import { browserSearchUrl, extractSearchQuery } from "@shared/browser/browser-navigation";

describe("引擎配置", () => {
  it("搜索地址按配置拼出，与历史里的既有写法一致", () => {
    expect(browserSearchUrl("vue.js", "google")).toBe("https://www.google.com/search?q=vue.js");
    expect(browserSearchUrl("中文", "baidu")).toBe(`https://www.baidu.com/s?wd=${encodeURIComponent("中文")}`);
    expect(browserSearchUrl("hello world", "bing")).toBe("https://www.bing.com/search?q=hello%20world");
  });

  it("反解搜索词与拼地址互为逆运算", () => {
    for (const engine of ["baidu", "google", "bing"] as const) {
      expect(extractSearchQuery(browserSearchUrl("行情 数据", engine))).toBe("行情 数据");
    }
  });
});
