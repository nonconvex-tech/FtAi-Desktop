import { describe, expect, it } from "vitest";
import {
  autocompleteMatch,
  findInString,
  isOnBoundary,
  matchBehavior,
  matchesQuery,
  searchBehavior,
  stripUrlPrefix,
} from "@shared/browser/browser-match";

const query = (searchString: string, url: string, title = "", behavior = matchBehavior.Boundary) =>
  matchesQuery({ searchString, url, title, behavior });

describe("词边界判定", () => {
  it("开头与标点后算边界，单词中间不算", () => {
    expect(isOnBoundary("ftai.chat", 0)).toBe(true);
    expect(isOnBoundary("ftai.chat", 5)).toBe(true);
    // `soft` 里的 ft 夹在两个小写字母之间，不是边界
    expect(isOnBoundary("soft", 1)).toBe(false);
  });

  it("CamelCase 算边界——上游把「词内」定义为两个小写字母之间", () => {
    expect(isOnBoundary("FooBar", 3)).toBe(true);
  });
});

describe("匹配档位", () => {
  it("Boundary 要求词首，Anywhere 放宽到任意位置", () => {
    expect(query("ft", "https://other.com/", "soft 键盘", matchBehavior.Boundary)).toBe(false);
    expect(query("ft", "https://other.com/", "soft 键盘", matchBehavior.Anywhere)).toBe(true);
  });

  it("Beginning 要求从开头匹配，供行内补全使用", () => {
    expect(query("ftai", "https://ftai.chat/", "", matchBehavior.Beginning)).toBe(true);
    expect(query("chat", "https://ftai.chat/", "", matchBehavior.Beginning)).toBe(false);
  });

  it("忽略大小写", () => {
    expect(query("GITHUB", "https://github.com/", "")).toBe(true);
    expect(query("github", "https://GitHub.com/", "")).toBe(true);
  });

  it("多个词必须全部命中", () => {
    expect(query("ftai chat", "https://ftai.chat/", "")).toBe(true);
    expect(query("ftai missing", "https://ftai.chat/", "")).toBe(false);
  });

  it("空输入不命中", () => {
    expect(query("", "https://ftai.chat/", "")).toBe(false);
    expect(query("   ", "https://ftai.chat/", "")).toBe(false);
  });
});

describe("匹配前的地址规范化", () => {
  it("匹配时剥掉协议前缀，因为用户不会把它敲进地址栏", () => {
    // 输入带协议时先由 stripUrlPrefix 剥掉，地址侧同样剥掉，两边才对得上
    expect(query(stripUrlPrefix("https://ftai.chat"), "https://ftai.chat/", "")).toBe(true);
  });

  it("百分号编码的地址能被中文命中", () => {
    expect(query("中文", "https://a.com/%E4%B8%AD%E6%96%87", "")).toBe(true);
  });

  it("协议前缀剥离有两条例外：后面跟空格、以及像 localhost:8888 的写法", () => {
    expect(stripUrlPrefix("https:// some words")).toBe("https:// some words");
    expect(stripUrlPrefix("localhost:8888")).toBe("localhost:8888");
    expect(stripUrlPrefix("https://ftai.chat")).toBe("ftai.chat");
  });
});

describe("历史来源过滤", () => {
  const base = { searchString: "ftai", url: "https://ftai.chat/", title: "", typed: true, behavior: matchBehavior.Boundary };

  it("没访问过的地址不参与历史候选", () => {
    expect(autocompleteMatch({ ...base, visitCount: 0 })).toBe(false);
    expect(autocompleteMatch({ ...base, visitCount: 1 })).toBe(true);
  });

  it("默认只搜历史；显式指定标题或地址时才分别只看一边", () => {
    expect(autocompleteMatch({ ...base, visitCount: 1, searchString: "标题词", title: "标题词" })).toBe(true);
    expect(autocompleteMatch({
      ...base,
      visitCount: 1,
      searchString: "标题词",
      title: "标题词",
      search: searchBehavior.URL,
    })).toBe(false);
  });

  it("javascript: 地址不是普通历史，除非用户输入的正是它", () => {
    const javascriptUrl = "javascript:alert(1)";
    expect(autocompleteMatch({
      ...base, url: javascriptUrl, searchString: "alert", visitCount: 1, behavior: matchBehavior.AnywhereUnmodified,
    })).toBe(false);
    expect(autocompleteMatch({
      ...base, url: javascriptUrl, searchString: "javascript:", visitCount: 1, behavior: matchBehavior.AnywhereUnmodified,
    })).toBe(true);
  });
});

describe("findInString", () => {
  it("只认词首时跳过单词内部的命中", () => {
    expect(findInString("ft", "soft", true)).toBe(false);
    expect(findInString("ft", "soft", false)).toBe(true);
  });

  it("源串比 token 短时直接不命中", () => {
    expect(findInString("longtoken", "short", false)).toBe(false);
  });
});
