import { test, expect } from "vitest";
import { markMessageInterrupted, reconcileStaleMessages } from "@/lib/chat-interruption.ts";
import type { Message } from "@/types/index.ts";

function streamingMessage(): Message {
  return {
    id: "assistant-1",
    sessionId: "session-1",
    role: "assistant",
    content: "已经生成的部分",
    createdAt: 1_000,
    lastActivityAt: 3_500,
    status: "streaming",
    operation: "turn",
    steps: [
      {
        id: "step-1",
        messageId: "assistant-1",
        toolName: "read",
        args: {},
        status: "running",
        startedAt: 2_000,
      },
    ],
    blocks: [
      { type: "text", text: "已经生成的部分", itemId: "message-1" },
      { type: "reasoning", itemId: "reasoning-1", text: "思考中", startedAt: 2_200 },
      {
        type: "tool",
        item: {
          type: "toolCall",
          id: "tool-1",
          tool: "read",
          arguments: null,
          status: "inProgress",
          output: null,
          error: null,
          durationMs: null,
        },
      },
    ],
    retryState: {
      status: "retrying",
      attempt: 1,
      maxAttempts: 5,
      error: {
        kind: "connection",
        title: "连接中断",
        message: "正在恢复",
        recoverable: true,
      },
      startedAt: 3_000,
      updatedAt: 3_500,
    },
  };
}

test("中断会冻结耗时并关闭残留的 reasoning、工具和步骤状态", () => {
  const message = streamingMessage();

  markMessageInterrupted(message, "backend", 4_000);

  expect(message.status).toBe("stopped");
  expect(message.endedAt).toBe(4_000);
  expect(message.lastActivityAt).toBe(4_000);
  expect(message.interruption).toStrictEqual({ source: "backend", occurredAt: 4_000 });
  expect(message.retryState).toBe(undefined);
  expect(message.content).toBe("已经生成的部分");
  expect(message.steps?.[0].status).toBe("failed");
  expect(message.steps?.[0].endedAt).toBe(4_000);
  expect(message.blocks?.[1].type === "reasoning" && message.blocks[1].endedAt).toBe(4_000);
  const toolBlock = message.blocks?.[2];
  expect(toolBlock?.type === "tool" && "status" in toolBlock.item
      ? toolBlock.item.status
      : undefined).toBe("failed");
});

test("重启后磁盘里的 streaming 会按最后活动时间收敛为 stopped", () => {
  const message = streamingMessage();

  expect(reconcileStaleMessages([message])).toBe(true);
  expect(message.status).toBe("stopped");
  expect(message.endedAt).toBe(3_500);
  expect(message.interruption).toStrictEqual({ source: "appRestart", occurredAt: 3_500 });
});

test("已经完整收敛的 stopped 消息不会被重复改写", () => {
  const message = streamingMessage();
  markMessageInterrupted(message, "user", 3_800);

  expect(reconcileStaleMessages([message])).toBe(false);
  expect(message.interruption).toStrictEqual({ source: "user", occurredAt: 3_800 });
});

test("中断的上下文压缩会保留操作类型", () => {
  const message = streamingMessage();
  message.content = "";
  message.operation = undefined;
  message.blocks = [
    {
      type: "tool",
      item: { type: "contextCompaction", id: "compact-1", status: "inProgress", error: null },
    },
  ];

  markMessageInterrupted(message, "appRestart", 4_200);

  expect(message.operation).toBe("compaction");
  expect(message.blocks[0].type === "tool" && "status" in message.blocks[0].item
      ? message.blocks[0].item.status
      : undefined).toBe("failed");
});
