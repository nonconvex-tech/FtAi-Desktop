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

test("chatScopeKey 与作用域键推导一致", () => {
  expect(chatScopeKey("abc")).toBe(sidePanelScopeKey({ kind: "chat", sessionId: "abc" }));
});

test("已安排旧面板不恢复，任务聊天使用普通会话作用域", () => {
  expect(normalizeScopeKey("automations:home")).toBeNull();
  expect(chatScopeKey("run")).toBe("chat:run");
});

test("功能视图借用右栏使用 feature: 前缀的固定作用域键，id 与核心作用域同名也不撞键", () => {
  expect(sidePanelScopeKey({ kind: "feature", id: "watchlist" })).toBe("feature:watchlist");
  expect(featureScopeKey("chat")).not.toBe(chatScopeKey("chat"));
  expect(normalizeScopeKey("feature:watchlist")).toBe("feature:watchlist");
});

test("统一前的功能右栏键迁到新键", () => {
  expect(normalizeScopeKey("watchlist:browser")).toBe("feature:watchlist");
});

test("已废弃的带前缀作用域在恢复时丢弃", () => {
  expect(normalizeScopeKey("watchlist:home")).toBeNull();
  // AIQA 迁为功能后作用域是 feature:aiqa，旧的发起页与改革前逐次运行留下的键都丢弃
  expect(normalizeScopeKey("aiqa:home")).toBeNull();
  expect(normalizeScopeKey("aiqa:r1")).toBeNull();
});

test("旧持久化键（裸 sessionId）迁移为 chat 作用域", () => {
  expect(normalizeScopeKey("session-123")).toBe("chat:session-123");
});

test("已带前缀的键保持原样，不重复加前缀", () => {
  expect(normalizeScopeKey("chat:s1")).toBe("chat:s1");
});
