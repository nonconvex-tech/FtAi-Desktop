import { expect, it } from "vitest";
import { applyEditorTextInsert } from "@/lib/composer-text-move";

/**
 * 修 bug B2 · P6：外部拖入的文字、以及主输入框与编辑框之间互拖，都按「复制」处理——
 * 在落点插入纯文字、原处不删。编辑框不走原生编辑命令，直接按这里的结果改值。
 */
it("在落点插入，光标停在插入内容之后", () => {
  expect(applyEditorTextInsert("看看行情", 2, "茅台")).toEqual({ value: "看看茅台行情", caret: 4 });
});

it("落点在开头与末尾", () => {
  expect(applyEditorTextInsert("行情", 0, "茅台")).toEqual({ value: "茅台行情", caret: 2 });
  expect(applyEditorTextInsert("行情", 2, "茅台")).toEqual({ value: "行情茅台", caret: 4 });
});

it("多行文字原样插入", () => {
  expect(applyEditorTextInsert("AB", 1, "x\ny")).toEqual({ value: "Ax\nyB", caret: 4 });
});

it("落点超出文本范围时夹到末尾，不丢字", () => {
  expect(applyEditorTextInsert("AB", 9, "C")).toEqual({ value: "ABC", caret: 3 });
  expect(applyEditorTextInsert("AB", -1, "C")).toEqual({ value: "CAB", caret: 1 });
});
