import { describe, expect, it } from "vitest";
import { RunTranslator, type RunEntry } from "@/services/rust/chat-events";
import type { SessionEvent, StreamChunk } from "@/services/rust/session-events";

const SESSION = "s-vis";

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

describe("show_widget 流式与历史事件翻译", () => {
  it("流式请求中途触发 llm/retry 时，未落盘的流式 show_widget 进入 discardItemIds 被撤回", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 10, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 11, data: { turn: 1, step: 1 } }),
      chunk("att-fail", 1, 20, {
        type: "tool-call-delta",
        index: 0,
        id: "c-aborted-widget",
        name: "show_widget",
        argumentsDelta: '{"title":"draft"',
      }),
    ]);

    const retried = translator.translate([
      event({
        type: "llm/retry",
        seq: 3,
        time: 50,
        data: {
          turn: 1,
          step: 1,
          retry: 1,
          maxRetries: 3,
          mode: "normal",
          delayMs: 1000,
          failure: { kind: "transport", message: "connection reset" },
        },
      }),
    ]);

    expect(retried).toMatchObject([
      {
        type: "retrying",
        discardItemIds: ["text:att-fail", "reasoning:att-fail", "c-aborted-widget"],
      },
    ]);
  });
});
