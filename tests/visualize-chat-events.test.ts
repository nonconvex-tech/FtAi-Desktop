import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunTranslator, type RunEntry } from "@/services/rust/chat-events";
import { messagesFromSessionEvents } from "@/services/rust/chat-history";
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
  // 流式卡片按墙钟合并，用假时钟控制间隔
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("show_widget 在 tool-call-delta 阶段即发出 inProgress mcpToolCall，衔接 tool/call 与 tool/result 且与历史还原一致", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    const durableStart = [
      { type: "turn/start", seq: 1, time: 10, data: { turn: 1 } },
      { type: "step/start", seq: 2, time: 11, data: { turn: 1, step: 1 } },
    ];
    translator.translate(durableStart.map(event));

    // 普通工具的 tool-call-delta 不提前发出卡片
    expect(
      translator.translate([
        chunk("att-1", 1, 20, { type: "tool-call-delta", index: 0, id: "c-bash", name: "bash", argumentsDelta: '{"com' }),
      ]),
    ).toEqual([]);

    // show_widget 第一段即发出 started mcpToolCall，后续增量发出 updated
    const first = translator.translate([
      chunk("att-1", 1, 30, {
        type: "tool-call-delta",
        index: 1,
        id: "c-widget",
        name: "show_widget",
        argumentsDelta: '{"title":"arch","loading_messages":["绘制中"],"widget_code":"<svg>',
      }),
    ]);
    expect(first).toMatchObject([
      {
        type: "tool-lifecycle",
        event: {
          stage: "started",
          item: {
            type: "mcpToolCall",
            id: "c-widget",
            server: "ftai_visualize",
            tool: "show_widget",
            status: "inProgress",
            resourceUri: "ui://ftai-visualize/widget.html",
            arguments: { title: "arch", loading_messages: ["绘制中"], widget_code: "<svg>" },
          },
        },
      },
    ]);

    vi.advanceTimersByTime(50);
    const second = translator.translate([
      chunk("att-1", 1, 40, {
        type: "tool-call-delta",
        index: 1,
        id: "",
        argumentsDelta: '<rect/></svg>"}',
      }),
    ]);
    expect(second).toMatchObject([
      {
        type: "tool-lifecycle",
        event: {
          stage: "updated",
          item: {
            type: "mcpToolCall",
            id: "c-widget",
            status: "inProgress",
            arguments: { title: "arch", loading_messages: ["绘制中"], widget_code: "<svg><rect/></svg>" },
          },
        },
      },
    ]);

    // 持久 tool/call 到达时复用已有 startedAt 并发出 updated（不会重复发出 started）
    const fullArgs = '{"title":"arch","loading_messages":["绘制中"],"widget_code":"<svg><rect/></svg>"}';
    const committedCall = {
      type: "tool/call",
      seq: 3,
      time: 60,
      data: { turn: 1, step: 1, callId: "c-widget", name: "show_widget", arguments: fullArgs },
    };
    const afterCall = translator.translate([event(committedCall)]);
    expect(afterCall).toMatchObject([
      { type: "tool-lifecycle", event: { stage: "updated", item: { type: "mcpToolCall", id: "c-widget", status: "inProgress" } } },
    ]);

    const committedResult = {
      type: "tool/result",
      seq: 4,
      time: 85,
      data: {
        turn: 1,
        step: 1,
        message: {
          toolCallId: "c-widget",
          content: [{ type: "text", text: 'Rendered inline visualization "arch".' }],
        },
        meta: {
          server: "ftai_visualize",
          tool: "show_widget",
          resourceUri: "ui://ftai-visualize/widget.html",
          result: { content: [{ type: "text", text: 'Rendered inline visualization "arch".' }] },
        },
      },
    };
    const endTurn = { type: "turn/end", seq: 5, time: 90, data: { turn: 1, reason: { kind: "completed" } } };
    const afterResult = translator.translate([event(committedResult), event(endTurn)]);
    const completed = afterResult.find((entry) => entry.type === "tool-lifecycle");
    expect(completed).toMatchObject({
      type: "tool-lifecycle",
      event: {
        stage: "completed",
        item: {
          type: "mcpToolCall",
          id: "c-widget",
          server: "ftai_visualize",
          tool: "show_widget",
          status: "completed",
          durationMs: 55,
        },
      },
    });

    // 历史会话还原同样得到 mcpToolCall（不依赖 mcp__ 工具名前缀）
    const history = messagesFromSessionEvents(
      SESSION,
      "/w",
      [...durableStart, committedCall, committedResult, endTurn] as unknown as SessionEvent[],
    );
    const restored = history.flatMap((msg) => msg.blocks ?? []).find((block) => block.type === "tool");
    expect(restored).toMatchObject({
      type: "tool",
      item: {
        type: "mcpToolCall",
        id: "c-widget",
        server: "ftai_visualize",
        tool: "show_widget",
        status: "completed",
      },
    });
  });

  it("流式卡片 50ms 内只出一次，合并掉的尾巴在下一个工具调用开始或持久 tool/call 到达时补上", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate([
      event({ type: "turn/start", seq: 1, time: 10, data: { turn: 1 } }),
      event({ type: "step/start", seq: 2, time: 11, data: { turn: 1, step: 1 } }),
    ]);
    const delta = (index: number, id: string, name: string | undefined, argumentsDelta: string) =>
      chunk("att-1", 1, 20, { type: "tool-call-delta", index, id, ...(name === undefined ? {} : { name }), argumentsDelta });

    // 中途跟随补放的一批增量：第一段出卡片，其余合并
    const burst = translator.translate([
      delta(0, "c-widget", "show_widget", '{"title":"t","loading_messages":["m"],"widget_code":"<svg>'),
      delta(0, "", undefined, "<rect/>"),
      delta(0, "", undefined, "<circle/>"),
    ]);
    expect(burst).toHaveLength(1);
    expect(burst[0]).toMatchObject({ event: { stage: "started", item: { arguments: { widget_code: "<svg>" } } } });

    // 不到 50ms 的增量不出卡片
    vi.advanceTimersByTime(20);
    expect(translator.translate([delta(0, "", undefined, "</svg>")])).toEqual([]);

    // 下一个工具调用开始：前一个已经流完，补发最新快照；其他工具本身不出卡片
    const next = translator.translate([delta(1, "c-bash", "bash", '{"command":"ls"}')]);
    expect(next).toMatchObject([
      { event: { stage: "updated", item: { id: "c-widget", arguments: { widget_code: "<svg><rect/><circle/></svg>" } } } },
    ]);
  });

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
