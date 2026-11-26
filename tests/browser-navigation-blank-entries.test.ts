import { describe, expect, it } from "vitest";
import { stripBlankEntries } from "../apps/electron/main/browser/browser-navigation-history";

const entry = (url: string, pageState?: string) => (
  pageState ? { url, title: url, pageState } : { url, title: url }
);

const record = (urls: string[], index: number) => ({
  index,
  entries: urls.map((url) => entry(url)),
  updatedAtMs: 1,
});

describe("stripBlankEntries", () => {
  it("没有空白页条目时原样返回，不做无谓的对象重建", () => {
    const input = record(["https://a", "https://b"], 1);
    expect(stripBlankEntries(input)).toEqual(input);
  });

  it("滤掉栈底的 about:blank 并把 index 前移——这是存量污染数据的实际形状", () => {
    // 线上文件里现存的就是这个：restore 失败后回退 loadURL 留下的两条坏栈
    expect(stripBlankEntries(record(["about:blank", "https://example.com/"], 1))).toEqual({
      index: 0,
      entries: [entry("https://example.com/")],
      updatedAtMs: 1,
    });
  });

  it("滤掉夹在中间的 about:blank，index 按被滤掉的条数换算", () => {
    expect(stripBlankEntries(record(["https://a", "about:blank", "https://b"], 2))).toEqual({
      index: 1,
      entries: [entry("https://a"), entry("https://b")],
      updatedAtMs: 1,
    });
  });

  it("index 正指在被滤掉的 about:blank 上时，落到它后面那条真实条目", () => {
    // 往后倒而不是往前：用户上次停在空白页，恢复到"下一个真实页面"比退回上一个更接近本意
    expect(stripBlankEntries(record(["https://a", "about:blank", "https://b"], 1))).toEqual({
      index: 1,
      entries: [entry("https://a"), entry("https://b")],
      updatedAtMs: 1,
    });
  });

  it("index 指向末尾的 about:blank 时，落到最后一条真实条目", () => {
    expect(stripBlankEntries(record(["https://a", "about:blank"], 1))).toEqual({
      index: 0,
      entries: [entry("https://a")],
      updatedAtMs: 1,
    });
  });

  it("整条记录只有 about:blank 时返回 null，没有值得恢复的东西", () => {
    expect(stripBlankEntries(record(["about:blank"], 0))).toBeNull();
    expect(stripBlankEntries(record(["about:blank", "about:blank"], 1))).toBeNull();
  });

  it("保留 pageState：滚动位置和表单值不能在过滤过程中掉队", () => {
    const input = {
      index: 1,
      entries: [entry("about:blank"), entry("https://a", "cGFnZXN0YXRl")],
      updatedAtMs: 7,
    };
    expect(stripBlankEntries(input)).toEqual({
      index: 0,
      entries: [entry("https://a", "cGFnZXN0YXRl")],
      updatedAtMs: 7,
    });
  });
});
