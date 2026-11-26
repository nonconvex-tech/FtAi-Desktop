import { describe, expect, it } from "vitest";
import { cardAnswers, cardQuestion, hostAnswer } from "@/services/rust/user-questions";

describe("宿主的提问与界面提问卡片之间的转换", () => {
  it("问题换成卡片的问题：总带「其他」，没有标题时为空", () => {
    expect(cardQuestion({ id: "q", question: "选哪个？", detail: "# 计划", options: [{ label: "A" }], multiSelect: true })).toEqual({
      id: "q",
      header: "",
      question: "选哪个？",
      detail: "# 计划",
      isOther: true,
      isMultiSelect: true,
      options: [{ label: "A" }],
    });
  });

  it("卡片的回答换成宿主的回答：选项标签算选中，其余合起来算自己写的，没回答的问题记为空选择", () => {
    const questions = [
      { id: "q1", options: [{ label: "A" }, { label: "B" }] },
      { id: "q2" },
      { id: "q3", options: [{ label: "X" }] },
    ];
    expect(hostAnswer(questions, { q1: ["A", "还有 C"], q2: ["随便"] })).toEqual({
      answers: [
        { id: "q1", selected: ["A"], custom: "还有 C" },
        { id: "q2", selected: [], custom: "随便" },
        { id: "q3", selected: [] },
      ],
    });
  });

  it("宿主的回答换回卡片的回答", () => {
    expect(cardAnswers({ answers: [{ id: "q1", selected: ["A"], custom: "C" }, { id: "q2", selected: [] }] })).toEqual({ q1: ["A", "C"], q2: [] });
  });
});
