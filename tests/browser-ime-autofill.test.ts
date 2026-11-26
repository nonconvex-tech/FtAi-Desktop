import { describe, expect, it } from "vitest";
import { collapseImePreedit, imeAutofillSuffix, imeCompositionQuery } from "@/lib/browser/browser-ime-autofill";

const atEnd = (before = "") => ({ before, after: "" });

describe("折叠预编辑串", () => {
  it("去掉 Apple 拼音的音节分隔空格", () => {
    expect(collapseImePreedit("f tai")).toBe("ftai");
  });

  it("连续空格与全角空格一并折叠", () => {
    expect(collapseImePreedit("f  t　ai")).toBe("ftai");
  });

  it("没有空格或为空时原样返回", () => {
    expect(collapseImePreedit("ftai")).toBe("ftai");
    expect(collapseImePreedit("")).toBe("");
  });
});

describe("组合期查询", () => {
  it("光标在末尾时按折叠后的预编辑串查询并允许补全", () => {
    expect(imeCompositionQuery(atEnd(), "f tai", "composing")).toEqual({ query: "ftai", allowAutofill: true });
  });

  it("组合前已有内容时拼在前缀后面查询（图一：git + hu）", () => {
    expect(imeCompositionQuery(atEnd("git"), "h u", "composing")).toEqual({ query: "githu", allowAutofill: true });
  });

  it("光标在中间时只查询不补全", () => {
    expect(imeCompositionQuery({ before: "a", after: "b" }, "x y", "composing")).toEqual({ query: "axyb", allowAutofill: false });
  });

  it("预编辑串为空时不补全", () => {
    expect(imeCompositionQuery(atEnd("git"), "", "composing")).toEqual({ query: "git", allowAutofill: false });
  });
});

describe("上屏查询", () => {
  it("上屏文本拼在前缀后面并允许补全", () => {
    expect(imeCompositionQuery(atEnd(), "ftai", "committed")).toEqual({ query: "ftai", allowAutofill: true });
    expect(imeCompositionQuery(atEnd("git"), "hu", "committed")).toEqual({ query: "githu", allowAutofill: true });
  });

  it("上屏文本已是真实文本，不折叠空格", () => {
    expect(imeCompositionQuery(atEnd(), "f tai", "committed")).toEqual({ query: "f tai", allowAutofill: true });
  });

  it("上屏汉字同样允许补全，能不能补出来交给补全算法", () => {
    expect(imeCompositionQuery(atEnd(), "本地", "committed")).toEqual({ query: "本地", allowAutofill: true });
  });

  it("空上屏（Esc 撤回）回到组合前的前缀，不补全", () => {
    expect(imeCompositionQuery(atEnd("git"), "", "committed")).toEqual({ query: "git", allowAutofill: false });
    expect(imeCompositionQuery(atEnd(), "", "committed")).toEqual({ query: "", allowAutofill: false });
  });

  it("光标在中间上屏不补全", () => {
    expect(imeCompositionQuery({ before: "a", after: "b" }, "x", "committed")).toEqual({ query: "axb", allowAutofill: false });
  });
});

describe("组合期后缀", () => {
  it("补全属于当前查询时切出新增部分", () => {
    expect(imeAutofillSuffix("ftai", { input: "ftai", value: "ftai.chat/" })).toBe(".chat/");
  });

  it("补全属于上一轮输入时丢弃", () => {
    expect(imeAutofillSuffix("ftai", { input: "fta", value: "fta" + "i.chat/" })).toBe("");
  });

  it("没有补全或补全没有新增内容时为空", () => {
    expect(imeAutofillSuffix("ftai", undefined)).toBe("");
    expect(imeAutofillSuffix("ftai.chat/", { input: "ftai.chat/", value: "ftai.chat/" })).toBe("");
  });

  it("补全文本与查询前缀对不上时不挂后缀", () => {
    expect(imeAutofillSuffix("ftai", { input: "ftai", value: "other.com/" })).toBe("");
  });
});
