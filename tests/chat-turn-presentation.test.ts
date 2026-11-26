import { expect, test } from "vitest";
import { canCollapseStreamingTrajectory, presentMessagesByBackendTurn } from "@/lib/chat-turn-presentation";
import type { ChatBlock, ChatItem, Message } from "@/types";

function assistant(blocks: ChatBlock[] = []): Message {
  return { id: "answer", sessionId: "session", turnId: "turn", role: "assistant", status: "streaming", content: "", createdAt: 30, blocks };
}

function finalText(text = "回答"): ChatBlock {
  return { type: "text", itemId: "final", phase: "final_answer", text };
}

function mcpApp(): ChatBlock {
  return { type: "tool", item: {
    id: "app", type: "mcpToolCall", server: "test", tool: "app", status: "completed",
    arguments: {}, resourceUri: "ui://test/app.html", result: { content: [] }, durationMs: null,
  } satisfies ChatItem };
}

test("最终回答的首段非空文本才触发提前折叠，过程说明与无标记文本继续展示", () => {
  for (const blocks of [[], [finalText("")], [finalText(" \n")], [{ type: "text", text: "回答" }], [{ type: "text", phase: "commentary", text: "继续检查" }]] as ChatBlock[][]) {
    expect(canCollapseStreamingTrajectory(assistant(blocks))).toBe(false);
  }
  expect(canCollapseStreamingTrajectory(assistant([finalText()]))).toBe(true);
});

test("阶段标记晚到时可折叠，后续活动、报错和停止仍由原布局处理", () => {
  const block: ChatBlock = { type: "text", itemId: "final", text: "回答" };
  const message = assistant([block]);
  expect(canCollapseStreamingTrajectory(message)).toBe(false);
  block.phase = "final_answer";
  expect(canCollapseStreamingTrajectory(message)).toBe(true);
  message.blocks!.push({ type: "reasoning", text: "继续检查", startedAt: 40 });
  expect(canCollapseStreamingTrajectory(message)).toBe(false);
  message.blocks!.pop();
  for (const status of ["error", "stopped", "done"] as const) {
    message.status = status;
    expect(canCollapseStreamingTrajectory(message)).toBe(false);
  }
});

test("最终回答开始即归并同 turn 历史，同时保留流式状态、原始消息与整轮起点", () => {
  const messages: Message[] = [
    { ...assistant(), id: "user-1", role: "user", status: "done", createdAt: 10 },
    { ...assistant([{ type: "text", text: "前置说明" }]), id: "previous", status: "done", createdAt: 15 },
    { ...assistant(), id: "user-2", role: "user", status: "done", createdAt: 20 },
    assistant([finalText()]),
  ];
  const snapshot = structuredClone(messages);
  const presented = presentMessagesByBackendTurn(messages);
  expect(presented.map((entry) => entry.message.id)).toEqual(["user-1", "answer"]);
  expect(presented[1]?.turnHistory.map((message) => message.id)).toEqual(["previous", "user-2"]);
  expect(presented[1]?.turnStartedAt).toBe(10);
  expect(presented[1]?.turnContinues).toBe(false);
  expect(presented[1]?.message.status).toBe("streaming");
  expect(messages).toEqual(snapshot);
});

test("当前消息或前置片段含 MCP App 时不提前折叠和重建 Surface", () => {
  expect(canCollapseStreamingTrajectory(assistant([mcpApp(), finalText()]))).toBe(false);
  const messages: Message[] = [
    { ...assistant(), id: "user-1", role: "user", status: "done" },
    { ...assistant([mcpApp()]), id: "previous", status: "done" },
    { ...assistant(), id: "user-2", role: "user", status: "done" },
    assistant([finalText()]),
  ];
  const presented = presentMessagesByBackendTurn(messages);
  expect(presented.map((entry) => entry.message.id)).toEqual(messages.map((message) => message.id));
  expect(presented.every((entry) => entry.turnHistory.length === 0)).toBe(true);
  expect(presented[3]?.turnContinues).toBe(true);
});
