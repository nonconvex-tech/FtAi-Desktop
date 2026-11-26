import { describe, expect, it } from "vitest";
import { BROWSER_SEARCH_ENGINE_CONFIG, buildSearchEngineUrl } from "@shared/browser/browser-search-engines";
import { browserSearchUrl, extractSearchQuery } from "@shared/browser/browser-navigation";

describe("引擎配置", () => {
  it("搜索地址按配置拼出，与历史里的既有写法一致", () => {
    expect(browserSearchUrl("vue.js", "google")).toBe("https://www.google.com/search?q=vue.js");
    expect(browserSearchUrl("中文", "baidu")).toBe(`https://www.baidu.com/s?wd=${encodeURIComponent("中文")}`);
    expect(browserSearchUrl("hello world", "bing")).toBe("https://www.bing.com/search?q=hello%20world");
  });

  it("联想地址带上各引擎自己的固定参数与语言参数", () => {
    const google = new URL(buildSearchEngineUrl(BROWSER_SEARCH_ENGINE_CONFIG.google.suggestions, { searchTerm: "vue", locale: "zh-CN" }));
    expect(google.origin + google.pathname).toBe("https://suggestqueries.google.com/complete/search");
    expect(google.searchParams.get("q")).toBe("vue");
    expect(google.searchParams.get("hl")).toBe("zh-CN");
    expect(google.searchParams.get("client")).toBe("firefox");

    const bing = new URL(buildSearchEngineUrl(BROWSER_SEARCH_ENGINE_CONFIG.bing.suggestions, { searchTerm: "vue", locale: "en-US" }));
    expect(bing.searchParams.get("query")).toBe("vue");
    expect(bing.searchParams.get("market")).toBe("en-US");
    expect(bing.searchParams.get("language")).toBe("en-US");

    const baidu = new URL(buildSearchEngineUrl(BROWSER_SEARCH_ENGINE_CONFIG.baidu.suggestions, { searchTerm: "vue", locale: "zh-CN" }));
    expect(baidu.searchParams.get("wd")).toBe("vue");
    expect(baidu.searchParams.get("action")).toBe("opensearch");
    expect(baidu.searchParams.get("oe")).toBe("utf-8");
  });

  it("反解搜索词与拼地址互为逆运算", () => {
    for (const engine of ["baidu", "google", "bing"] as const) {
      expect(extractSearchQuery(browserSearchUrl("行情 数据", engine))).toBe("行情 数据");
    }
  });
});
