import { test, expect } from "vitest";
import { readBrowserDocument } from "@shared/browser/agent/browser-read-script";
import ts from "typescript";

// 辅助函数已移入共享注入函数；从真实函数体重建，仍检查原来的所有遮盖规则。
const ast = ts.createSourceFile("read.js", readBrowserDocument.toString(), ts.ScriptTarget.Latest, true);
function nestedFunction(name: string): (...args: any[]) => any {
  let found: ts.FunctionDeclaration | undefined;
  function visit(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === name) found = node;
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!found) throw new Error(`缺少注入辅助函数 ${name}`);
  return new Function(`return (${found.getText(ast)})`)();
}
const shouldMaskControl = nestedFunction("shouldMaskControl");
const formatFormControlValue = nestedFunction("formatFormControlValue");

const REDACTED = "<browser__redacted_form_control />";

// ---------- 遮盖判断 ----------

test("密码框一律按遮盖处理", () => {
  expect(shouldMaskControl("password", "none")).toBe(true);
});

test("CSS 遮盖的普通文本框同样按遮盖处理", () => {
  expect(shouldMaskControl("text", "disc")).toBe(true);
});

test("遮盖样式值为 none 时不算遮盖", () => {
  expect(shouldMaskControl("text", "none")).toBe(false);
});

test("浏览器不支持该属性时取到空字符串，不能误判成遮盖", () => {
  expect(shouldMaskControl("text", "")).toBe(false);
});

// ---------- 插入文本 ----------

test("六种文本类控件都产出各自的值", () => {
  const cases: Array<[string, string]> = [
    ["email", "zhang@a.com"],
    ["number", "42"],
    ["search", "关键词"],
    ["tel", "13800138000"],
    ["text", "普通文本"],
    ["url", "https://example.com"],
  ];
  for (const [type, value] of cases) {
    expect(formatFormControlValue(type, value, false)).toBe(value);
  }
});

test("其余类型的控件一律跳过", () => {
  for (const type of ["checkbox", "radio", "date", "file", "range", "hidden", "submit"]) {
    expect(formatFormControlValue(type, "某个值", false)).toBeNull();
  }
});

test("遮盖的控件产出占位标记，原值不出现", () => {
  const result = formatFormControlValue("password", "hunter2", true);
  expect(result).toBe(REDACTED);
  expect(result).not.toContain("hunter2");
});

test("空的密码框仍然产出占位标记：有个东西藏在这里，这件事本身要告诉模型", () => {
  expect(formatFormControlValue("password", "", true)).toBe(REDACTED);
});

test("遮盖判断压过类型过滤：被遮盖的 date 也产出占位标记，而不是被跳过", () => {
  expect(formatFormControlValue("date", "2026-01-01", true)).toBe(REDACTED);
});

test("值为空的文本框跳过，不往页面里插空文本节点", () => {
  expect(formatFormControlValue("text", "", false)).toBeNull();
});
