import { describe, expect, it } from "vitest";
import { addressSuggestionText, buildOmniboxCandidates, canRequestOnlineSuggestions, omniboxFillText, type OmniboxCandidate } from "@shared/browser/browser-omnibox";
import { matchBehavior, matchesQuery } from "@shared/browser/browser-match";
import { browserSearchUrl } from "@shared/browser/browser-navigation";
import type { VisitSuggestion } from "@shared/browser/browser-visit";

const NOW = Date.now();
// frecency 默认给一个过补全阈值的值（阈值 20）：补全资格只看 frecency，
// 与上游一致；需要构造「不参与补全」的场景时显式传低值。
const visit = (url: string, title = "", count = 1, typed = 0, frecency = 100): VisitSuggestion =>
  ({ url, title, visitCount: count, typedCount: typed, lastVisitMs: NOW, frecency });
describe("地址栏候选与默认动作", () => {
  it("域名前缀补全到访问过的地址，并保留原词搜索", () => {
    const result = buildOmniboxCandidates("f", { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 9, 3)] }, []);
    expect(result.completion).toBe("ftai.chat/");
    expect(result.items[0].action).toEqual({ kind: "navigate", url: "https://ftai.chat/" });
    expect(result.items[1].action).toEqual({ kind: "search", query: "f" });
  });
  it("frecency 没过阈值的地址不补全、不抢原词搜索", () => {
    // 上游的判据是 frecency 阈值：很久以前偶然点开过一次的地址会被这条件挡住。
    const result = buildOmniboxCandidates("f", { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 1, 0, 10)] }, []);
    expect(result.completion).toBeUndefined();
    expect(result.items[0].action.kind).toBe("search");
  });
  it("只有标题命中时不补全", () => {
    expect(buildOmniboxCandidates("功能", { queries: [], urls: [visit("https://ftai.chat/", "功能说明", 9, 3)] }, []).completion).toBeUndefined();
  });
  it("同前缀竞争时补全落到 frecency 最高的那个", () => {
    const result = buildOmniboxCandidates("f", {
      queries: [],
      urls: [visit("https://ftai.chat/", "FtAi", 10, 5, 400), visit("https://figma.com/", "Figma", 8, 3, 300)],
    }, []);
    expect(result.completion).toBe("ftai.chat/");
    expect(result.items[0].action).toEqual({ kind: "navigate", url: "https://ftai.chat/" });
  });
  // 输入里出现点或斜杠只说明它长得像地址，不代表用户已经输完。之前这类输入会被判成
  // 「明确网址」而整个跳过补全，于是第一个点之后再也补不出来，照着补全内容原样输也不行。
  it("域名输到一半（已含点）仍补全", () => {
    const result = buildOmniboxCandidates("ftai.c", { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 9, 3)] }, []);
    expect(result.completion).toBe("ftai.chat/");
    expect(result.items[0].action).toEqual({ kind: "navigate", url: "https://ftai.chat/" });
  });
  // 上游的补全规则是「补到下一个斜杠为止」：输入停在斜杠上时没有可补的分量，
  // 再往后敲一个字符才会补出下一段路径。
  it("路径补全截到下一个斜杠，不把整段路径一次补完", () => {
    const history = { queries: [], urls: [visit("https://ftai.chat/docs/intro", "Docs", 9, 3)] };
    expect(buildOmniboxCandidates("ftai.chat/", history, []).completion).toBeUndefined();
    expect(buildOmniboxCandidates("ftai.chat/d", history, []).completion).toBe("ftai.chat/docs/");
    expect(buildOmniboxCandidates("ftai.chat/docs/i", history, []).completion).toBe("ftai.chat/docs/intro");
  });
  it("补全截断时首行是补出来的地址，不挂页面标题", () => {
    const result = buildOmniboxCandidates("ftai.chat/d", { queries: [], urls: [visit("https://ftai.chat/docs/intro", "Docs", 9, 3)] }, []);
    expect(result.completion).toBe("ftai.chat/docs/");
    expect(result.items[0]).toEqual({
      id: "autofill",
      kind: "visit",
      title: "ftai.chat/docs/",
      detail: "ftai.chat/docs/",
      action: { kind: "navigate", url: "https://ftai.chat/docs/" },
    });
    // 完整页面仍以普通历史候选留在列表里，供用户直接打开
    expect(result.items.some((item) => item.title === "Docs")).toBe(true);
  });
  it("输入已经等于完整地址时只补上结尾斜杠", () => {
    const history = { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 9, 3)] };
    expect(buildOmniboxCandidates("ftai.chat", history, []).completion).toBe("ftai.chat/");
    expect(buildOmniboxCandidates("https://ftai.chat", history, []).completion).toBe("https://ftai.chat/");
  });
  it("补全覆盖整个地址时首行是那条历史记录，标题可用", () => {
    const result = buildOmniboxCandidates("ft", { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 9, 3)] }, []);
    expect(result.completion).toBe("ftai.chat/");
    expect(result.items[0].kind).toBe("history");
    expect(result.items[0].title).toBe("FtAi");
    expect(result.items[0].action).toEqual({ kind: "navigate", url: "https://ftai.chat/" });
  });
  it("补全对带空格的输入不生效——那已经进入搜索语义", () => {
    const history = { queries: [], urls: [visit("https://ftai.chat/", "FtAi", 9, 3)] };
    expect(buildOmniboxCandidates("ftai chat", history, []).completion).toBeUndefined();
  });
  it("原词是明确网址时默认访问，带点的搜索建议仍强制搜索", () => {
    const result = buildOmniboxCandidates("vue.js", { queries: ["vue.js 教程"], urls: [] }, []);
    expect(result.items[0].action).toEqual({ kind: "navigate", url: "https://vue.js/" });
    const online = buildOmniboxCandidates("vue", { queries: [], urls: [] }, [], ["vue.js"]);
    expect(online.items[1].action).toEqual({ kind: "search", query: "vue.js" });
    expect(browserSearchUrl("vue.js", "google")).toBe("https://www.google.com/search?q=vue.js");
  });
  it("标签与同网址历史合并，保留切换位置与删除来源", () => {
    // 这条历史 frecency 没过补全阈值，首行仍是原词搜索，标签排在它之后
    const result = buildOmniboxCandidates("f", { queries: [], urls: [visit("https://ftai.chat/", "", 1, 0, 5)] }, [{ id: "b", url: "https://ftai.chat/", title: "FtAi", surface: "bottom" }]);
    const tabs = result.items.filter((item) => item.kind === "tab");
    expect(tabs).toHaveLength(1);
    expect(tabs[0].action).toEqual({ kind: "switch", tabId: "b", surface: "bottom" });
    expect(tabs[0].remove).toEqual({ url: "https://ftai.chat/" });
    // 未手输过的标签不再抢占首行（默认回车仍是原词搜索），但仍排在其余候选之前。
    expect(result.items[1].kind).toBe("tab");
  });
  it("词与搜索结果页去重，总量八条、在线至多三条", () => {
    const result = buildOmniboxCandidates("v", { queries: ["Vue", "vue"], urls: [visit("https://www.google.com/search?q=Vue"), ...Array.from({ length: 8 }, (_, i) => visit(`https://v${i}.com/`))] }, [], ["VUE", "vue router", "vue state", "vue guide", "vue test"]);
    expect(result.items).toHaveLength(8);
    expect(result.items.filter((item) => item.kind === "online")).toHaveLength(3);
    expect(result.items.filter((item) => item.title.toLowerCase() === "vue")).toHaveLength(1);
    expect(result.items.some((item) => item.id === "original")).toBe(true);
    expect(result.items.some((item) => item.detail?.includes("google.com"))).toBe(false);
  });
  it("同域不同路径与 fragment 保留身份，危险历史不能成为候选", () => {
    const result = buildOmniboxCandidates("a", { queries: [], urls: [visit("https://a.com/x#one"), visit("https://a.com/x#two"), visit("javascript:alert(1)")] }, []);
    expect(result.items.filter((item) => item.kind === "history")).toHaveLength(2);
    expect(addressSuggestionText("https://a.com/x#one")).toBe("a.com/x#one");
  });
  it("空输入展示本地记录，词首命中优先于正文包含", () => {
    expect(buildOmniboxCandidates("", { queries: ["vue"], urls: [visit("https://ftai.chat/")] }, []).items).toHaveLength(2);
    // 词首命中进 Boundary 档；夹在单词中间的「ft」要等放宽到 Anywhere 才算命中——
    // 上游把「词内」定义为两个 ASCII 小写字母之间，空格后仍然是词首。
    expect(matchesQuery({ searchString: "ft", url: "https://ftai.chat/", title: "", behavior: matchBehavior.Boundary })).toBe(true);
    expect(matchesQuery({ searchString: "ft", url: "https://other.com/", title: "soft 键盘", behavior: matchBehavior.Boundary })).toBe(false);
    expect(matchesQuery({ searchString: "ft", url: "https://other.com/", title: "soft 键盘", behavior: matchBehavior.Anywhere })).toBe(true);
  });
});
describe("在线请求输入边界", () => {
  it.each(["", " https://a.com/?token=x", "file:///tmp/a", "localhost", "localhost:5173", "127.0.0.1", "[::1]", "/Users/me/private", "~/private", "C:\\Users\\me", "\\\\server\\share", "token=abc", "user@example.com", "查找 https://a.com/private", "hello\nsecret"])("不发送 %s", (query) => {
    expect(canRequestOnlineSuggestions(query)).toBe(false);
  });
  it.each(["vue", "中文搜索", "f", "如何创建组件"])("允许普通关键词 %s", (query) => expect(canRequestOnlineSuggestions(query)).toBe(true));
});

describe("方向键选中行回填地址栏", () => {
  const tabs = [{ id: "t1", url: "https://github.com/foo", title: "Foo", surface: "side" as const }];
  const row = (candidate: Partial<OmniboxCandidate> & Pick<OmniboxCandidate, "action">): OmniboxCandidate =>
    ({ id: "url:x", kind: "history", title: "标题", ...candidate });

  it("原始输入行回填用户敲的文本，不回填解析后的地址", () => {
    expect(omniboxFillText(row({ id: "original", kind: "visit", title: "github.com", action: { kind: "navigate", url: "https://github.com" } }), "github.com", tabs)).toBe("github.com");
    expect(omniboxFillText(row({ id: "original", kind: "search", title: "g", action: { kind: "search", query: "g" } }), "g", tabs)).toBe("g");
  });

  it("网页行回填带协议的完整地址", () => {
    expect(omniboxFillText(row({ detail: "github.com/foo?a=1", action: { kind: "navigate", url: "https://github.com/foo?a=1" } }), "g", tabs)).toBe("https://github.com/foo?a=1");
  });

  it("搜索词行回填搜索词", () => {
    expect(omniboxFillText(row({ id: "query:vue router", kind: "query", title: "vue router", action: { kind: "search", query: "vue router" } }), "vue", tabs)).toBe("vue router");
    expect(omniboxFillText(row({ id: "online:vue.js", kind: "online", title: "vue.js", action: { kind: "search", query: "vue.js" } }), "vue", tabs)).toBe("vue.js");
  });

  it("切换标签行回填该标签的完整地址", () => {
    expect(omniboxFillText(row({ kind: "tab", detail: "github.com/foo", action: { kind: "switch", tabId: "t1", surface: "side" } }), "g", tabs)).toBe("https://github.com/foo");
  });

  it("标签已不在列表里时退回原始输入，不回填残缺地址", () => {
    expect(omniboxFillText(row({ kind: "tab", detail: "github.com/foo", action: { kind: "switch", tabId: "gone", surface: "side" } }), "g", tabs)).toBe("g");
  });
});
