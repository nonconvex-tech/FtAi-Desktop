import { describe, expect, it } from "vitest";
import { applyEditorTextMove, planEditorTextMove } from "@/lib/composer-text-move";

/**
 * 修 bug B2 · P2：输入框里拖动自己选中的文字，要保持「移动」语义——
 * 按纯文字插入到落点，再删掉原选区（同 codex）。
 * 这里只测偏移换算；真实拖拽、落点取光标、撤销步数只能实机看。
 */
describe("planEditorTextMove：原选区与落点的位置换算", () => {
  it("往后拖：先删原选区，插入位置扣掉原选区长度", () => {
    // "AB CD EF"，把开头的 "AB" 拖到末尾
    expect(planEditorTextMove({ start: 0, end: 2 }, 8)).toEqual({ deleteStart: 0, deleteEnd: 2, insertAt: 6 });
  });

  it("往前拖：插入位置不受删除影响", () => {
    // "AB CD EF"，把末尾的 "EF" 拖到开头
    expect(planEditorTextMove({ start: 6, end: 8 }, 0)).toEqual({ deleteStart: 6, deleteEnd: 8, insertAt: 0 });
  });

  it("落在原选区内部 → 不移动", () => {
    expect(planEditorTextMove({ start: 2, end: 6 }, 4)).toBeNull();
  });

  it("落在原选区两端 → 不移动", () => {
    expect(planEditorTextMove({ start: 2, end: 6 }, 2)).toBeNull();
    expect(planEditorTextMove({ start: 2, end: 6 }, 6)).toBeNull();
  });

  it("原选区为空（只是光标）→ 不算移动", () => {
    expect(planEditorTextMove({ start: 3, end: 3 }, 0)).toBeNull();
  });
});

describe("applyEditorTextMove：按方案得到新文本与光标", () => {
  it("往后拖：原处删掉、落点出现，光标停在插入内容之后", () => {
    const plan = planEditorTextMove({ start: 0, end: 2 }, 8)!;

    expect(applyEditorTextMove("AB CD EF", plan, "AB")).toEqual({ value: " CD EFAB", caret: 8 });
  });

  it("往前拖：原处删掉、落点出现", () => {
    const plan = planEditorTextMove({ start: 6, end: 8 }, 0)!;

    expect(applyEditorTextMove("AB CD EF", plan, "EF")).toEqual({ value: "EFAB CD ", caret: 2 });
  });

  it("跨行移动保留换行", () => {
    const plan = planEditorTextMove({ start: 0, end: 3 }, 7)!;

    expect(applyEditorTextMove("第一行\n第二行", plan, "第一行")).toEqual({ value: "\n第二行第一行", caret: 7 });
  });

  it("插入的是拖拽给出的纯文字，不是原选区里的原样内容", () => {
    const plan = planEditorTextMove({ start: 0, end: 3 }, 6)!;

    expect(applyEditorTextMove("abcXYZ", plan, "ABC")).toEqual({ value: "XYZABC", caret: 6 });
  });
});
