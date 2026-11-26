import { test, expect } from "vitest";
import {
  createRefTable,
  invalidateRefTable,
  lookupRef,
  type BrowserRefEntry,
} from "@shared/browser/agent/browser-ref-table";

const SUBMIT: BrowserRefEntry = {
  ref: "e1",
  backendDOMNodeId: 8,
  role: "button",
  name: "提交",
};
const EMAIL: BrowserRefEntry = {
  ref: "e2",
  backendDOMNodeId: 12,
  role: "textbox",
  name: "邮箱",
};

test("snapshot 分配的 ref 可以立刻用于定位元素", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT, EMAIL]);
  const found = lookupRef(table, "browser:t1", "e2");
  expect(found).toStrictEqual({ ok: true, entry: EMAIL });
});

test("模型习惯写 @e1，前缀要能被接受", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT]);
  expect(lookupRef(table, "browser:t1", "@e1")).toStrictEqual({ ok: true, entry: SUBMIT });
});

test("导航后旧 ref 整批作废，且不做模糊匹配", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT, EMAIL]);
  const afterNavigation = invalidateRefTable(table);

  expect(afterNavigation.generation).toBe(2);
  expect(afterNavigation.entries.size).toBe(0);
  expect(lookupRef(afterNavigation, "browser:t1", "e1")).toStrictEqual({
    ok: false,
    code: "unknown-ref",
  });
});

test("从未 snapshot 就直接操作，要能和 ref 不存在区分开", () => {
  expect(lookupRef(null, "browser:t1", "e1")).toStrictEqual({
    ok: false,
    code: "no-snapshot",
  });
});

test("ref 作用域限定在单个标签，拿到别的标签用要报错", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT]);
  expect(lookupRef(table, "browser:t2", "e1")).toStrictEqual({
    ok: false,
    code: "wrong-tab",
  });
});

test("标签不匹配时优先报 wrong-tab，不能因为 ref 名字碰巧存在就放行", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT]);
  // e1 在表里确实存在，但这张表根本不属于 t2，报 unknown-ref 会误导模型去重新 snapshot t2
  expect(lookupRef(table, "browser:t2", "e1")).toStrictEqual({
    ok: false,
    code: "wrong-tab",
  });
});

test("表里没有的 ref 报 unknown-ref", () => {
  const table = createRefTable("browser:t1", 1, [SUBMIT]);
  expect(lookupRef(table, "browser:t1", "e99")).toStrictEqual({
    ok: false,
    code: "unknown-ref",
  });
});
