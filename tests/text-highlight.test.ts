import { describe, expect, it } from "vitest";
import { highlightMatches } from "@/lib/text-highlight";

const flat = (parts: ReturnType<typeof highlightMatches>) =>
  parts.map((p) => (p.match ? `[${p.text}]` : p.text)).join("");

describe("highlightMatches", () => {
  it("标出命中的片段，其余原样保留", () => {
    expect(flat(highlightMatches("ftai.chat", "ftai"))).toBe("[ftai].chat");
  });

  it("大小写不同也算命中，但保留原文的大小写", () => {
    // 显示的是页面标题，不能因为匹配就把它改成小写
    expect(flat(highlightMatches("FtAi 量化市场信号", "ftai"))).toBe("[FtAi] 量化市场信号");
  });

  it("同一段文本里多处命中都要标出", () => {
    expect(flat(highlightMatches("a-b-a-b", "b"))).toBe("a-[b]-a-[b]");
  });

  it("命中在开头、中间、结尾都能正确切分", () => {
    expect(flat(highlightMatches("abc", "a"))).toBe("[a]bc");
    expect(flat(highlightMatches("abc", "b"))).toBe("a[b]c");
    expect(flat(highlightMatches("abc", "c"))).toBe("ab[c]");
  });

  it("没命中时整段作为一个片段返回", () => {
    const parts = highlightMatches("example.com", "zzz");
    expect(parts).toEqual([{ text: "example.com", match: false }]);
  });

  it("空查询不做任何标记——刚聚焦还没输入时不该整行变粗", () => {
    expect(highlightMatches("example.com", "")).toEqual([
      { text: "example.com", match: false },
    ]);
    expect(highlightMatches("example.com", "   ")).toEqual([
      { text: "example.com", match: false },
    ]);
  });

  it("空文本不产出空片段，调用方不必再判空", () => {
    expect(highlightMatches("", "a")).toEqual([{ text: "", match: false }]);
  });

  it("拼回去必须和原文完全一致——切分不能吞字符", () => {
    // 这条守的是最容易出错的地方：截断或漏拼会让地址显示不全，而且很难一眼看出
    const text = "file:///Users/me/测试/probe.html?q=f&x=1";
    for (const needle of ["f", "e", "/", "测试", "html", "?"]) {
      expect(highlightMatches(text, needle).map((p) => p.text).join("")).toBe(text);
    }
  });
});
