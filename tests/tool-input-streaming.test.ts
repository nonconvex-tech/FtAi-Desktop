import { describe, expect, it } from "vitest";
import { RunTranslator, type RunEntry } from "@/services/rust/chat-events";
import { applyToolLifecycle, finalizeAssistantMessage } from "@/lib/chat-stream-blocks";
import type { Message } from "@/types";
import type { SessionEvent, StreamChunk } from "@/services/rust/session-events";

const SESSION = "s-tool-stream";

function event(raw: Record<string, unknown>): RunEntry {
  return { type: "event", event: raw as unknown as SessionEvent };
}

function chunk(attemptId: string, step: number, time: number, payload: StreamChunk): RunEntry {
  return {
    type: "transient",
    event: {
      type: "assistant/live-chunk",
      seq: 0,
      time,
      data: { attemptId, turn: 1, step, chunk: payload },
    },
  };
}

describe("普通工具流式参数进度与活性心跳", () => {
  it("write 在 tool-call-delta 阶段展示 streamingInput 进度，持久 tool/call 到达后原地过渡并保持执行耗时口径与历史一致", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 100, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 101, data: { turn: 1, step: 1 } }),
    ]);

    const bigChunk = `${"print('slide')\\n".repeat(180)}"}`;
    const streamed = translator.translate([
      chunk("att-1", 1, 200, {
        type: "tool-call-delta",
        index: 0,
        id: "call-write",
        name: "write",
        argumentsDelta: '{"file_path":"deck.py","content":"',
      }),
      chunk("att-1", 1, 700, {
        type: "tool-call-delta",
        index: 0,
        id: "",
        argumentsDelta: bigChunk,
      }),
    ]);
    expect(streamed[0]).toMatchObject({
      type: "tool-lifecycle",
      event: {
        stage: "started",
        item: {
          type: "toolCall",
          id: "call-write",
          tool: "write",
          status: "inProgress",
          arguments: { file_path: "deck.py" },
          streamingInput: { startedAt: 200 },
        },
      },
    });
    const lastStreamed = streamed[streamed.length - 1];
    const updatedItem = lastStreamed?.type === "tool-lifecycle" && lastStreamed.event.stage === "updated" ? lastStreamed.event.item : undefined;
    expect(updatedItem?.type === "toolCall" && updatedItem.streamingInput?.preview).toContain("print('slide')");
    expect(updatedItem?.type === "toolCall" && (updatedItem.streamingInput?.estimatedTokens ?? 0)).toBeGreaterThan(100);

    // 持久 tool/call 到达：原地 updated，清除 streamingInput，并以 tool/call.time 作为执行起点
    const fullArgs = JSON.stringify({ file_path: "deck.py", content: "print('slide')\n".repeat(180) });
    const committed = translator.translate([
      event({
        type: "assistant/message",
        seq: 3,
        time: 5_000,
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "tool-call", id: "call-write", name: "write", arguments: fullArgs }] },
        },
      }),
      event({
        type: "tool/call",
        seq: 4,
        time: 5_100,
        data: { turn: 1, step: 1, callId: "call-write", name: "write", arguments: fullArgs },
      }),
    ]);
    const callEvent = committed.find((e) => e.type === "tool-lifecycle");
    expect(callEvent).toMatchObject({
      type: "tool-lifecycle",
      event: { stage: "updated", item: { type: "toolCall", id: "call-write", status: "inProgress" } },
    });
    expect(callEvent?.type === "tool-lifecycle" && callEvent.event.stage === "updated" && !("streamingInput" in callEvent.event.item)).toBe(true);

    // 工具完成后 durationMs 只计算本地执行耗时（5_150 - 5_100 = 50），不把流式吐参数的 5 秒算进去
    const done = translator.translate([
      event({
        type: "tool/result",
        seq: 5,
        time: 5_150,
        data: { turn: 1, step: 1, message: { toolCallId: "call-write", content: [{ type: "text", text: "ok" }] } },
      }),
    ]);
    expect(done).toMatchObject([
      { type: "tool-lifecycle", event: { stage: "completed", item: { id: "call-write", status: "completed", durationMs: 50 } } },
    ]);
  });

  it("后续工具开始时冻结前一个流式工具；被 max_tokens 截断未落盘的流式工具在 settle 时发出 discarded", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 100, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 101, data: { turn: 1, step: 1 } }),
    ]);

    translator.translate([
      chunk("att-1", 1, 200, { type: "tool-call-delta", index: 0, id: "c-1", name: "write", argumentsDelta: '{"file_path":"a.py"}' }),
    ]);
    const switched = translator.translate([
      chunk("att-1", 1, 300, { type: "tool-call-delta", index: 1, id: "c-2", name: "write", argumentsDelta: '{"file_path":"b.py","content":"half' }),
    ]);
    expect(switched).toMatchObject([
      { type: "tool-lifecycle", event: { stage: "updated", item: { id: "c-1", streamingInput: { frozen: true } } } },
      { type: "tool-lifecycle", event: { stage: "started", item: { id: "c-2", streamingInput: { startedAt: 300 } } } },
    ]);

    // 落盘消息只有 c-1（c-2 因 max_tokens 被宿主截断丢弃）
    const settled = translator.translate([
      event({
        type: "assistant/message",
        seq: 3,
        time: 900,
        data: {
          turn: 1,
          step: 1,
          message: { role: "assistant", content: [{ type: "tool-call", id: "c-1", name: "write", arguments: '{"file_path":"a.py"}' }] },
        },
      }),
    ]);
    expect(settled).toContainEqual({ type: "tool-lifecycle", event: { stage: "discarded", id: "c-2" } });

    const blocks: NonNullable<Message["blocks"]> = [];
    for (const ev of switched) {
      if (ev.type === "tool-lifecycle") applyToolLifecycle(blocks, ev.event);
    }
    for (const ev of settled) {
      if (ev.type === "tool-lifecycle") applyToolLifecycle(blocks, ev.event);
    }
    expect(blocks.map((b) => (b.type === "tool" ? b.item.id : ""))).toEqual([]);
  });

  it("中途停止时 finalizeAssistantMessage 清理未落盘的 streamingInput 占位与隐藏思考态", () => {
    const message: Message = {
      id: "m-1",
      sessionId: SESSION,
      role: "assistant",
      content: "",
      createdAt: 100,
      status: "streaming",
      hiddenReasoningStartedAt: 120,
      blocks: [
        {
          type: "tool",
          item: {
            type: "toolCall",
            id: "c-done",
            tool: "read",
            arguments: { file_path: "a.md" },
            status: "completed",
            output: "ok",
            error: null,
            durationMs: 10,
          },
        },
        {
          type: "tool",
          item: {
            type: "toolCall",
            id: "c-streaming",
            tool: "write",
            arguments: { file_path: "ppt.py" },
            status: "inProgress",
            output: null,
            error: null,
            durationMs: null,
            streamingInput: { bytes: 5000, estimatedTokens: 1200, startedAt: 200 },
          },
        },
      ],
    };

    finalizeAssistantMessage(message, false, true);
    expect(message.status).toBe("stopped");
    expect(message.hiddenReasoningStartedAt).toBeUndefined();
    expect(message.blocks?.map((b) => (b.type === "tool" ? b.item.id : ""))).toEqual(["c-done"]);
  });

  it("block-start(reasoning) 发出思考活性事件，ask_user_question 不提前建卡但保持流式心跳", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 100, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 101, data: { turn: 1, step: 1 } }),
    ]);

    const reasoningStart = translator.translate([
      chunk("att-1", 1, 200, { type: "block-start", index: 0, blockType: "reasoning" }),
    ]);
    expect(reasoningStart).toEqual([{ type: "stream-activity", kind: "reasoning", startedAt: 200 }]);

    const askDelta = translator.translate([
      chunk("att-2", 2, 1200, {
        type: "tool-call-delta",
        index: 0,
        id: "c-ask",
        name: "ask_user_question",
        argumentsDelta: '{"questions":[]}',
      }),
    ]);
    expect(askDelta).toEqual([{ type: "stream-activity", kind: "stream" }]);
  });

  it("中途跟随补放一整批增量时，在批尾统一补发最新累计进度", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 100, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 101, data: { turn: 1, step: 1 } }),
    ]);

    const replay = translator.translate([
      chunk("att-1", 1, 200, { type: "tool-call-delta", index: 0, id: "c-w", name: "write", argumentsDelta: '{"file_path":' }),
      chunk("att-1", 1, 210, { type: "tool-call-delta", index: 0, id: "", argumentsDelta: '"slides.py",' }),
      chunk("att-1", 1, 220, { type: "tool-call-delta", index: 0, id: "", argumentsDelta: `"content":"${"a".repeat(2500)}` }),
    ]);
    expect(replay).toHaveLength(2);
    expect(replay[0]).toMatchObject({ type: "tool-lifecycle", event: { stage: "started", item: { id: "c-w" } } });
    expect(replay[1]).toMatchObject({
      type: "tool-lifecycle",
      event: { stage: "updated", item: { id: "c-w", arguments: { file_path: "slides.py" } } },
    });
    const lastItem = replay[1]!.type === "tool-lifecycle" && replay[1]!.event.stage === "updated" ? replay[1]!.event.item : undefined;
    expect(lastItem?.type === "toolCall" && lastItem.streamingInput?.preview).toBeDefined();
  });
});
