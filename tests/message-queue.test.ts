import { test, expect } from "vitest";
import {
  cloneQueuedMessagePayload,
  restoreQueueModeEnabled,
  type QueuedMessagePayload,
} from "@/lib/message-queue.ts";
import { presentMessagesByBackendTurn } from "@/lib/chat-turn-presentation.ts";
import type { Message } from "@/types/index.ts";

function payload(id: string): QueuedMessagePayload {
  return {
    editorContent: `message ${id} [/Skill](skill:///tmp/${id}/SKILL.md)`,
    content: `message ${id}`,
    attachments: [{
      id: `attachment-${id}`,
      kind: "file",
      name: `${id}.txt`,
      path: `/tmp/${id}.txt`,
      createdAt: 1,
    }],
    references: [{
      id: `reference-${id}`,
      kind: "snapshot",
      origin: {
        type: "message",
        messageId: `source-${id}`,
        role: "assistant",
        selection: { segmentId: `segment-${id}`, start: 1, end: 4 },
      },
      content: `reference ${id}`,
      comment: `comment ${id}`,
      createdAt: 1,
    }],
    reviewComments: [{
      id: `review-${id}`,
      origin: "review",
      path: `/tmp/${id}.ts`,
      side: "right",
      startLine: 3,
      endLine: 3,
      comment: `review ${id}`,
      snapshot: `source ${id}`,
      sourceIdentity: `source-${id}`,
      scopeId: `scope-${id}`,
      contextIdentity: `context-${id}`,
      createdAt: 1,
    }],
    skills: [{
      id: `skill-${id}`,
      name: "test-skill",
      displayName: "Test Skill",
      path: `/tmp/${id}/SKILL.md`,
    }],
  };
}

test("交给宿主时留的那份输入是隔离快照，之后改草稿不会影响它", () => {
  const source = payload("m1");
  const copy = cloneQueuedMessagePayload(source);

  source.content = "changed";
  source.editorContent = "changed editor";
  source.attachments[0]!.name = "changed.txt";
  source.references[0]!.content = "changed reference";
  if (source.references[0]!.origin.type === "message") source.references[0]!.origin.selection!.start = 99;
  source.reviewComments[0]!.comment = "changed review";
  source.skills[0]!.displayName = "Changed Skill";

  expect(copy).toStrictEqual(payload("m1"));
});

test("排队偏好从持久化读取，兼容旧版把整个队列存在同一个键下的格式", () => {
  expect(restoreQueueModeEnabled(null)).toBe(true);
  expect(restoreQueueModeEnabled({ version: 6, queueModeEnabled: false })).toBe(false);
  // 旧版的队列内容不再恢复（队列改由宿主保存），只取偏好
  expect(restoreQueueModeEnabled({ version: 5, queuesByThreadId: { t: [] }, queueModeEnabled: false })).toBe(false);
  expect(restoreQueueModeEnabled({ queueModeEnabled: "yes" })).toBe(true);
});

function turnMessage(
  id: string,
  role: "user" | "assistant",
  status: Message["status"] = "done",
): Message {
  return {
    id,
    clientUserMessageId: role === "user" ? id : undefined,
    responseToClientUserMessageId: role === "assistant" ? id.replace("assistant", "user") : undefined,
    turnId: "turn-shared",
    sessionId: "session-a",
    role,
    content: id,
    createdAt: 1,
    status,
  };
}

test("同一 turn 流式期间只让首段助手保留持续计时的已处理入口", () => {
  const messages = [
    turnMessage("user-1", "user"),
    turnMessage("assistant-1", "assistant"),
    turnMessage("user-2", "user"),
    turnMessage("assistant-2", "assistant", "streaming"),
  ];
  const presented = presentMessagesByBackendTurn(messages);

  expect(presented.map((entry) => entry.message.id)).toStrictEqual(messages.map((message) => message.id));
  expect(presented.filter((entry) => entry.message.role === "assistant").map((entry) => entry.turnContinues)).toStrictEqual([true, true]);
  expect(presented.filter((entry) => entry.message.role === "assistant").map((entry) => entry.turnProgressAnchor)).toStrictEqual([true, false]);
  expect(presented[1]?.turnStartedAt).toBe(1);
  expect(presented.every((entry) => entry.turnHistory.length === 0)).toBeTruthy();
});

test("同一 turn 完成后只保留首条用户消息和最终回答，其余片段进入同一已处理详情", () => {
  const messages = [
    turnMessage("user-1", "user"),
    turnMessage("assistant-1", "assistant"),
    turnMessage("user-2", "user"),
    turnMessage("assistant-2", "assistant"),
    turnMessage("user-3", "user"),
    turnMessage("assistant-3", "assistant"),
  ];
  const presented = presentMessagesByBackendTurn(messages);

  expect(presented.map((entry) => entry.message.id)).toStrictEqual(["user-1", "assistant-3"]);
  expect(presented[1]?.turnHistory.map((message) => message.id)).toStrictEqual(["assistant-1", "user-2", "assistant-2", "user-3"]);
  expect(presented[1]?.turnContinues).toBe(false);
  expect(presented[1]?.turnProgressAnchor).toBe(false);
  expect(presented[1]?.turnStartedAt).toBe(1);
});

test("同一 turn 被中断后仍只产生一个终态并保留全部前置历史", () => {
  const messages = [
    turnMessage("user-1", "user"),
    turnMessage("assistant-1", "assistant"),
    turnMessage("user-2", "user"),
    turnMessage("assistant-2", "assistant", "stopped"),
  ];
  const presented = presentMessagesByBackendTurn(messages);

  expect(presented.map((entry) => entry.message.id)).toStrictEqual(["user-1", "assistant-2"]);
  expect(presented[1]?.turnHistory.map((message) => message.id)).toStrictEqual(["assistant-1", "user-2"]);
});
