import { test, expect } from "vitest";
import type { Message } from "@/types/index.ts"
import {
  estimateChatMessagesTokens,
  estimateTextTokens,
} from "@/lib/chat-token-estimate.ts"

test("文本 token 兜底估算保持原有中英文权重", () => {
  expect(estimateTextTokens("你好 ab")).toBe(3)
})

test("超大工具输出不会被上下文进度完整扫描", () => {
  const message = {
    id: "assistant-1",
    sessionId: "session-1",
    role: "assistant",
    content: "",
    createdAt: 1,
    status: "done",
    blocks: [
      {
        type: "tool",
        item: {
          id: "command-1",
          type: "commandExecution",
          output: "x".repeat(4_000_000),
          aggregatedOutput: "y".repeat(1_000_000),
          status: "completed",
        },
      },
    ],
  } as unknown as Message

  const estimated = estimateChatMessagesTokens([message])

  expect(estimated > 0).toBeTruthy()
  expect(estimated < 20_000).toBeTruthy()
})

test("超长对话的兜底估算受全局字符预算约束", () => {
  const messages = Array.from({ length: 20 }, (_, index) => ({
    id: `assistant-${index}`,
    sessionId: "session-1",
    role: "assistant",
    content: "x".repeat(100_000),
    createdAt: index + 1,
    status: "done",
  })) as Message[]

  // 少量换行/role 元数据会贡献几个额外 token，但主体扫描仍被 25 万字符预算限制。
  expect(estimateChatMessagesTokens(messages) <= 62_510).toBeTruthy()
})
