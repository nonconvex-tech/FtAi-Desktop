import { test, expect } from "vitest";
import { normalizeSessionProjectId } from "@/lib/session-project.ts";

test("合法项目归属保持不变", () => {
  expect(normalizeSessionProjectId("project-1")).toBe("project-1");
  expect(normalizeSessionProjectId(null, "project-1")).toBe(null);
});

test("持久化的非法项目归属回落为无项目", () => {
  expect(normalizeSessionProjectId({ _vts: 1, isTrusted: true })).toBe(null);
  expect(normalizeSessionProjectId(undefined)).toBe(null);
});

test("新对话入口收到点击事件时继承当前项目", () => {
  expect(normalizeSessionProjectId({ _vts: 1, isTrusted: true }, "project-current")).toBe("project-current");
});
