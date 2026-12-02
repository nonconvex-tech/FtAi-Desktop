import { test, expect } from "vitest";
import {
  chatScopeKey,
  featureScopeKey,
  normalizeScopeKey,
  sidePanelScopeKey,
} from "@/stores/side-panel-scope.ts";

test("会话作用域的键带 chat 前缀", () => {
  expect(sidePanelScopeKey({ kind: "chat", sessionId: "x1" })).toBe("chat:x1");
});

test("功能视图借用右栏使用 feature: 前缀的固定作用域键，id 与核心作用域同名也不撞键", () => {
  expect(sidePanelScopeKey({ kind: "feature", id: "watchlist" })).toBe("feature:watchlist");
  expect(featureScopeKey("chat")).not.toBe(chatScopeKey("chat"));
  expect(normalizeScopeKey("feature:watchlist")).toBe("feature:watchlist");
});

test("已带前缀的键保持原样，不重复加前缀", () => {
  expect(normalizeScopeKey("chat:s1")).toBe("chat:s1");
});
