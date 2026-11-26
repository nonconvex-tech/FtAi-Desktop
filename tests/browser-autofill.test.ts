import { describe, expect, it } from "vitest";
import { AUTOFILL_FRECENCY_THRESHOLD, computeAutofill } from "@shared/browser/browser-autofill";
import type { VisitSearchResult, VisitSuggestion } from "@shared/browser/browser-visit";

const NOW = Date.now();
const suggestion = (url: string, title = "", frecency = 100): VisitSuggestion =>
  ({ url, title, visitCount: 3, typedCount: 1, lastVisitMs: NOW, frecency });
const history = (...urls: Array<string | VisitSuggestion>): VisitSearchResult => ({
  queries: [],
  urls: urls.map((item) => (typeof item === "string" ? suggestion(item) : item)),
});

// 这些用例的输入与期望值直接取自上游
// `browser/components/urlbar/tests/unit/test_autofill_urls.js`。
describe("行内补全", () => {
  it("域名补全带上结尾斜杠", () => {
    expect(computeAutofill("f", history("https://ftai.chat/"))).toMatchObject({
      value: "ftai.chat/",
      url: "https://ftai.chat/",
      truncated: false,
    });
  });

  it("路径补全截到下一个斜杠", () => {
    expect(computeAutofill("example.com/foo/b", history("http://example.com/foo/bar/baz"))).toMatchObject({
      value: "example.com/foo/bar/",
      url: "http://example.com/foo/bar/",
      truncated: true,
    });
  });

  it("后面没有斜杠时补到地址结尾", () => {
    expect(computeAutofill("example.com/foo/bar/b", history("http://example.com/foo/bar/baz"))).toMatchObject({
      value: "example.com/foo/bar/baz",
      url: "http://example.com/foo/bar/baz",
      truncated: false,
    });
  });

  it("已输入部分保留原大小写，补全部分用命中地址的大小写", () => {
    expect(computeAutofill("example.com/abc/d", history("http://example.com/ABC/DEF"))).toMatchObject({
      value: "example.com/abc/dEF",
      url: "http://example.com/ABC/DEF",
    });
  });

  it("命中地址带 www 时，用户不输 www 也能补全", () => {
    // 上游行为：输入框里补出来的是不带 www 的写法，回车却打开带 www 的真实地址。
    expect(computeAutofill("exam", history("http://www.example.com/"))).toMatchObject({
      value: "example.com/",
      url: "http://www.example.com/",
      truncated: false,
    });
    // 用户自己输了 www 时按原样补全
    expect(computeAutofill("www.exa", history("http://www.example.com/"))).toMatchObject({
      value: "www.example.com/",
      url: "http://www.example.com/",
    });
  });

  it("端口不同不算命中", () => {
    expect(computeAutofill("example.com:8999/f", history("http://example.com:8888/foo"))).toBeUndefined();
    expect(computeAutofill("example.com:8888/f", history("http://example.com:8888/foo")))?.toMatchObject({
      value: "example.com:8888/foo",
    });
  });

  it("带空格的输入不补全——那已经进入搜索语义", () => {
    expect(computeAutofill("ftai chat", history("https://ftai.chat/"))).toBeUndefined();
  });

  it("frecency 没过阈值的地址不补全", () => {
    const below = history(suggestion("https://ftai.chat/", "", AUTOFILL_FRECENCY_THRESHOLD));
    expect(computeAutofill("ft", below)).toBeUndefined();
    expect(computeAutofill("ft", history(suggestion("https://ftai.chat/", "", AUTOFILL_FRECENCY_THRESHOLD + 1)))).toBeDefined();
  });

  it("非 http(s) 地址不补全", () => {
    expect(computeAutofill("file", history("file:///tmp/a"))).toBeUndefined();
  });

  it("同前缀竞争时优先完全命中，其次看 frecency", () => {
    const exact = history(suggestion("https://ftai.chat/", "", 100), suggestion("https://ftai.chat/docs", "", 900));
    expect(computeAutofill("ftai.chat/", exact)?.url).toBe("https://ftai.chat/");
    const byFrecency = history(suggestion("https://ftai.chat/", "", 900), suggestion("https://ftai.chatx.com/", "", 100));
    expect(computeAutofill("ftai.chat", byFrecency)?.url).toBe("https://ftai.chat/");
  });

  it("锁定项优先于重新挑选，保证本轮按键的补全不跳地址", () => {
    const record = history(suggestion("https://ftai.chat/", "", 900), suggestion("https://figma.com/", "", 100));
    expect(computeAutofill("f", record)?.url).toBe("https://ftai.chat/");
    expect(computeAutofill("f", record, "https://figma.com/")?.url).toBe("https://figma.com/");
  });

  it("补全截断时不返回标题，覆盖整个地址时才带标题", () => {
    expect(computeAutofill("ftai.chat/d", history(suggestion("https://ftai.chat/docs/intro", "Docs")))?.title).toBe("Docs");
    expect(computeAutofill("ftai.chat/d", history(suggestion("https://ftai.chat/docs/intro", "Docs")))?.truncated).toBe(true);
    expect(computeAutofill("ftai.chat/docs/i", history(suggestion("https://ftai.chat/docs/intro", "Docs")))?.truncated).toBe(false);
  });
});
