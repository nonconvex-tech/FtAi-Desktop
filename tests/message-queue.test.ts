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

test("同一 turn 被插话切成几段：消息全部保留，除最后一段外的助手都算接续", () => {
  const messages = [
    turnMessage("user-1", "user"),
    turnMessage("assistant-1", "assistant"),
    turnMessage("user-2", "user"),
    turnMessage("assistant-2", "assistant"),
    turnMessage("user-3", "user"),
    turnMessage("assistant-3", "assistant", "streaming"),
  ];
  const presented = presentMessagesByBackendTurn(messages);

  expect(presented.map((entry) => entry.message.id)).toStrictEqual(messages.map((message) => message.id));
  expect(presented.filter((entry) => entry.message.role === "assistant").map((entry) => entry.turnContinues)).toStrictEqual([true, true, false]);
});
