import assert from "node:assert/strict";
import { test } from "vitest";
import {
  isAutomationChatCandidate,
  recentAutomationChatSessions,
  searchAutomationChatSessions,
} from "@/lib/session-chat-picker.ts";
import type { Session } from "@/types/index.ts";

function session(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    projectId: null,
    title: id,
    messages: [],
    createdAt: 0,
    updatedAt: 0,
    webSearchEnabled: true,
    ...overrides,
  };
}

test("候选排除归档与草稿的聊天，不依赖置顶", () => {
  assert.equal(isAutomationChatCandidate(session("plain", { pinned: false })), true);
  assert.equal(isAutomationChatCandidate(session("archived", { archived: true })), false);
  assert.equal(isAutomationChatCandidate(session("pending", { pending: true })), false);
});

test("默认列表按互动时间 updatedAt 倒序截取八条，不依赖消息内容或时间窗口", () => {
  const sessions = Array.from({ length: 10 }, (_, index) => session(`chat-${index}`, {
    // 这些时间值不依赖当前时钟，且消息为空，确保排序依据只有 updatedAt。
    updatedAt: 100 + index,
    messages: [],
  }));
  assert.deepEqual(
    recentAutomationChatSessions(sessions).map(({ id }) => id),
    ["chat-9", "chat-8", "chat-7", "chat-6", "chat-5", "chat-4", "chat-3", "chat-2"],
  );
});

test("默认列表保持互动时间相同时的原顺序", () => {
  const sessions = [
    session("first", { updatedAt: 1_000 }),
    session("second", { updatedAt: 1_000 }),
    session("latest", { updatedAt: 2_000 }),
  ];
  assert.deepEqual(
    recentAutomationChatSessions(sessions).map(({ id }) => id),
    ["latest", "first", "second"],
  );
});

test("搜索归一化全角、大小写与分隔符，并按关键词覆盖率过滤", () => {
  const sessions = [
    session("exact", { title: "ＦＴ—ＡＩ, Desktop" }),
    session("partial", { title: "FT API Desktop" }),
    session("insufficient", { title: "FT only" }),
  ];

  assert.deepEqual(
    searchAutomationChatSessions(sessions, "ft ai desktop").map(({ id }) => id),
    ["exact", "partial"],
  );
  assert.deepEqual(
    searchAutomationChatSessions(sessions, "ft ai desktop", 1).map(({ id }) => id),
    ["exact"],
  );
});

test("中文无分隔符查询支持保持顺序的按字回退", () => {
  const sessions = [
    session("ordered", { title: "自动化计划任务" }),
    session("reversed", { title: "任务自动执行" }),
    session("unrelated", { title: "日程提醒" }),
  ];

  assert.deepEqual(
    searchAutomationChatSessions(sessions, "自动任务").map(({ id }) => id),
    ["ordered"],
  );
});

test("搜索按匹配质量、覆盖率、标题长度和原顺序稳定排序", () => {
  const sessions = [
    session("stable-first", { title: "alpha x beta" }),
    session("substring", { title: "notes alpha beta gamma archive" }),
    session("keyword-full", { title: "alpha notes beta gamma" }),
    session("short-partial", { title: "alpha beta" }),
    session("exact", { title: "alpha beta gamma" }),
    session("prefix", { title: "alpha beta gamma notes" }),
    session("stable-second", { title: "alpha y beta" }),
  ];

  assert.deepEqual(
    searchAutomationChatSessions(sessions, "alpha beta gamma").map(({ id }) => id),
    [
      "exact",
      "prefix",
      "substring",
      "keyword-full",
      "short-partial",
      "stable-first",
      "stable-second",
    ],
  );
});

test("搜索也可复用到按名称命名的已安排任务", () => {
  const automations = [
    { id: "daily", name: "每日工作简报" },
    { id: "weekly", name: "每周回顾" },
  ];

  assert.deepEqual(
    searchAutomationChatSessions(automations, "工作简报").map(({ id }) => id),
    ["daily"],
  );
});
