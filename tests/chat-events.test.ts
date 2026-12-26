import { describe, expect, it } from "vitest";
import { chatErrorMessage, chatErrorTitleKey, isMessageBlocked } from "@/lib/chat-error";
import { compactionError, deliveredTurnOutcome, RunTranslator, forkSeq, scheduleRemindersOf, type RunEntry } from "@/services/rust/chat-events";
import type { SessionEvent } from "@/services/rust/session-events";
import { chatTurnId, turnOfTurnId } from "@/services/chat.service";
import { messagesFromSessionEvents } from "@/services/rust/chat-history";
// 提醒文本由宿主的 schedule 插件生成：用它录下的提醒造输入（见那边的 tests/ui_cases.rs），格式一变两边一起失败
import uiCases from "../apps/rust-host/plugins/schedule/tests/fixtures/ui-cases.json";

const SESSION = "s-1";

it("通用工具图片在实时结果与历史还原中保留相同附件", () => {
  const events = [
    turnStart(1, 1),
    { type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "doc", name: "documents_read", arguments: "{}" } },
    { type: "tool/result", seq: 3, time: 130, data: { turn: 1, step: 1, message: { toolCallId: "doc", content: [
      { type: "text", text: "Page 1" },
      { type: "image", attachment: { attachmentId: "sha256:pdf", mediaType: "image/png" } },
      { type: "image", attachment: { attachmentId: "sha256:slide", mediaType: "image/png" } },
    ] } } },
    turnEnd(4, 1, { kind: "completed" }),
  ];
  const translator = new RunTranslator(SESSION, 0, "/w");
  const live = translator.translate(append(...events)).findLast(event => event.type === "tool-lifecycle");
  expect(live).toMatchObject({ event: { item: { type: "toolCall", output: "Page 1", resultImages: [
    { sessionId: SESSION, attachmentId: "sha256:pdf" },
    { sessionId: SESSION, attachmentId: "sha256:slide" },
  ] } } });
  const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]);
  const restored = history.flatMap(message => message.blocks ?? []).find(block => block.type === "tool");
  expect(restored).toMatchObject({ item: live?.type === "tool-lifecycle" ? live.event.item : undefined });
});

it("插件工具给的卡片视图：待定时换标题，完成时换标题与展开的结果，实时与历史还原一致", () => {
  const record = (seq: number, kind: string, view: unknown) => ({ type: `plugin:tool-view/${kind}`, seq, time: 100 + seq, ignorable: true, data: { callId: "c", view } });
  const started = [
    turnStart(1, 1),
    { type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c", name: "plugin_tool", arguments: "{}" } },
    record(3, "call", { card: "generic", title: "Working on it" }),
  ];
  const translator = new RunTranslator(SESSION, 0, "/w");
  const pending = translator.translate(append(...started)).findLast(event => event.type === "tool-lifecycle");
  expect(pending).toMatchObject({ event: { stage: "updated", item: { type: "toolCall", status: "inProgress", displayTitle: "Working on it" } } });

  const finished = [
    record(4, "result", { card: "generic", title: "Done", content: [{ type: "text", text: "for the card" }] }),
    { type: "tool/result", seq: 5, time: 130, data: { turn: 1, step: 1, message: { toolCallId: "c", content: [{ type: "text", text: "for the model" }] } } },
    turnEnd(6, 1, { kind: "completed" }),
  ];
  const live = translator.translate(append(...finished)).findLast(event => event.type === "tool-lifecycle");
  expect(live).toMatchObject({ event: { stage: "completed", item: { displayTitle: "Done", output: "for the card" } } });
  const history = messagesFromSessionEvents(SESSION, "/w", [...started, ...finished] as unknown as SessionEvent[]);
  const restored = history.flatMap(message => message.blocks ?? []).find(block => block.type === "tool");
  expect(restored).toMatchObject({ item: live?.type === "tool-lifecycle" ? live.event.item : undefined });
});

it("工具卡片的视图：失败的调用仍显示原因，不认识的卡片只用标题", () => {
  const events = [
    turnStart(1, 1),
    { type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c", name: "plugin_tool", arguments: "{}" } },
    { type: "plugin:tool-view/result", seq: 3, time: 101, ignorable: true, data: { callId: "c", view: { card: "diff", title: "Edited", diffs: [] } } },
    { type: "tool/result", seq: 4, time: 130, data: { turn: 1, step: 1, message: { toolCallId: "c", isError: true, content: [{ type: "text", text: "Error: boom" }] } } },
    { type: "plugin:tool-view/result", seq: 5, time: 131, ignorable: true, data: { callId: "other", view: { card: "generic", title: "Unrelated" } } },
    turnEnd(6, 1, { kind: "completed" }),
  ];
  const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]);
  const restored = history.flatMap(message => message.blocks ?? []).find(block => block.type === "tool");
  expect(restored).toMatchObject({ item: { displayTitle: "Edited", output: "Error: boom", error: { message: "Error: boom" }, status: "failed" } });
});

it("工具卡片的视图：有中英两份标题时留着两份，形状不对时退回单语标题", () => {
  const view = (displayTitle: unknown) => {
    const events = [
      turnStart(1, 1),
      { type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c", name: "plugin_tool", arguments: "{}" } },
      { type: "plugin:tool-view/call", seq: 3, time: 101, ignorable: true, data: { callId: "c", view: { card: "generic", title: "Search", displayTitle } } },
    ];
    const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]);
    return history.flatMap(message => message.blocks ?? []).find(block => block.type === "tool");
  };
  expect(view({ en: "Search", zh: "搜索" })).toMatchObject({ item: { displayTitle: { en: "Search", zh: "搜索" } } });
  expect(view({ zh: "搜索" })).toMatchObject({ item: { displayTitle: "Search" } });
});

it("工具结果（surfaceOp 为 append）照常完成工具卡片，模型历史表层替换的 tool/result 不覆盖它，实时流与历史回放一致", () => {
  const events = [
    turnStart(1, 1),
    { type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c-read", name: "read", arguments: "{\"file_path\":\"a.txt\"}" } },
    { type: "tool/result", seq: 3, time: 130, surfaceOp: "append", data: { turn: 1, step: 1, message: { toolCallId: "c-read", content: [{ type: "text", text: "ORIGINAL_FULL_OUTPUT" }] } } },
    { type: "tool/result", seq: 4, time: 150, surfaceOp: { op: "replace", startSeq: 3, endSeq: 3 }, data: { turn: 1, step: 1, message: { toolCallId: "c-read", content: [{ type: "text", text: "[... tool result middle pruned ...]" }] } } },
    turnEnd(5, 1, { kind: "completed" }),
  ];
  const translator = new RunTranslator(SESSION, 0, "/w");
  const liveCompleted = translator.translate(append(...events)).filter(
    event => event.type === "tool-lifecycle" && event.event.stage === "completed",
  );
  expect(liveCompleted).toHaveLength(1);
  expect(liveCompleted[0]).toMatchObject({ event: { item: { output: "ORIGINAL_FULL_OUTPUT" } } });

  const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]);
  const restored = history.flatMap(message => message.blocks ?? []).filter(block => block.type === "tool");
  expect(restored).toHaveLength(1);
  expect(restored[0]).toMatchObject({ item: { output: "ORIGINAL_FULL_OUTPUT" } });
});

// 测试只构造翻译器读取的字段，按结构断言；类型见 services/rust/session-events.ts
function append(...events: unknown[]): RunEntry[] {
  return events.map((event) => ({ type: "event", event })) as RunEntry[];
}

function chunk(attemptId: string, turn: number, value: unknown): RunEntry[] {
  return [{ type: "transient", event: { type: "assistant/live-chunk", seq: 0, time: 0, data: { attemptId, turn, step: 1, chunk: value } } }] as RunEntry[];
}

/** 这一步的模型输出落盘：按轮次与步骤对上之前的临时块。 */
function settle(seq: number, turn: number, content: unknown[]): RunEntry[] {
  return append({ type: "assistant/message", seq, time: 50, data: { turn, step: 1, message: { content } } });
}

const turnStart = (seq: number, turn: number) => ({ type: "turn/start", seq, time: 0, data: { turn } });
const turnEnd = (seq: number, turn: number, reason: unknown) => ({ type: "turn/end", seq, time: 99, data: { turn, reason } });
const stepStart = (seq: number, turn: number) => ({ type: "step/start", seq, time: 0, data: { turn, step: 1 } });
const userMessage = (seq: number, text: string, source: unknown) => ({ type: "user/message", seq, time: 10, data: { role: "user", content: [{ type: "text", text }], source } });

describe("宿主的会话事件翻译成 ChatStreamEvent", () => {
  it("命令带上模型写的说明，供界面取作标题", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const started = translator.translate(append({ type: "tool/call", seq: 2, time: 1, data: { turn: 1, step: 1, callId: "c", name: "bash", arguments: JSON.stringify({ description: "查看工作区文件", command: "ls" }) } }));
    expect(started[0]).toMatchObject({ event: { item: { type: "commandExecution", command: "ls", displayTitle: "查看工作区文件" } } });
  });

  it("命令非零退出与 ABORTED 不能都映射成已运行或运行失败", () => {
    for (const [id, output, error, expected] of [
      ['failed', 'missing\n[exit code: 1]', undefined, { status: 'failed' }],
      ['stopped', 'Error: tool call aborted', { name: 'AbortError', code: 'ABORTED' }, { status: 'completed', aborted: true }],
    ] as const) {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(turnStart(1, 1)));
      translator.translate(append({ type: 'tool/call', seq: 2, time: 1, data: { turn: 1, step: 1, callId: id, name: 'pwsh', arguments: '{"command":"Get-Item x"}' } }));
      const result = translator.translate(append({ type: 'tool/result', seq: 3, time: 2, data: { turn: 1, step: 1, error, message: { toolCallId: id, content: [{ type: 'text', text: output }], isError: error !== undefined } } }));
      expect(result[0]).toMatchObject({ event: { item: { type: 'commandExecution', ...expected } } });
    }
  });

  it("翻译起点之后的每一轮，起点之前的事件忽略", () => {
    const translator = new RunTranslator(SESSION, 10, "/w");
    expect(translator.translate(append(turnStart(5, 1)))).toEqual([]);
    expect(translator.turnOpen).toBe(false);
    expect(translator.translate(append(turnStart(11, 2)))).toEqual([
      { type: "turn-started", turnId: chatTurnId(SESSION, 2), operation: "turn" },
    ]);
    expect(translator.turnOpen).toBe(true);
    // 不是进行中这一轮的临时块不翻译
    expect(translator.translate(chunk("a", 3, { type: "text-delta", text: "x" }))).toEqual([]);
    expect(translator.translate(append(turnEnd(12, 2, { kind: "completed" })))[0]).toMatchObject({ type: "done" });
    expect(translator.turnOpen).toBe(false);
    // 下一轮（宿主队列里的消息）接着翻译
    expect(translator.translate(append(turnStart(13, 3)))[0]).toMatchObject({ type: "turn-started", turnId: chatTurnId(SESSION, 3) });
  });

  it("用户消息带上界面的 id，并等宿主注入的 Skill 消息到齐再发出", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append(userMessage(2, "/review\n看看这个", { kind: "user", rpcId: "m-1" })))).toEqual([]);
    expect(translator.handled("m-1")).toBe(true);
    expect(translator.translate(append(userMessage(3, "skill body", { kind: "skill-invocation", name: "review" })))).toEqual([]);
    const events = translator.translate(chunk("a", 1, { type: "text-delta", text: "好" }));
    expect(events[0]).toMatchObject({
      type: "user-message",
      itemId: "user:2",
      clientUserMessageId: "m-1",
      turnId: chatTurnId(SESSION, 1),
      input: { content: "/review\n看看这个", skills: [{ name: "review" }] },
    });
    expect(events[1]).toEqual({ type: "text-delta", itemId: "text:a", delta: "好" });
    // 宿主自己生成的用户消息（没有 rpcId）照样发出，压缩检查点等宿主注入的消息不发
    translator.translate(append(userMessage(4, "插一句", { kind: "user" })));
    expect(translator.translate(append(userMessage(5, "summary", { kind: "compact-checkpoint" })))).toMatchObject([
      { type: "user-message", input: { content: "插一句" } },
    ]);
  });

  it("流式文本按增量输出，落盘时只补发尾部，思考过程整段定稿", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(chunk("a", 1, { type: "reasoning-delta", text: "想" }))[0]).toMatchObject({ type: "reasoning-delta", itemId: "reasoning:a", delta: "想" });
    expect(translator.translate(chunk("a", 1, { type: "text-delta", text: "你好" }))).toEqual([
      { type: "text-delta", itemId: "text:a", delta: "你好" },
    ]);
    expect(translator.translate(settle(2, 1, [{ type: "reasoning", text: "想好了" }, { type: "text", text: "你好，世界" }]))).toEqual([
      expect.objectContaining({ type: "reasoning-full", itemId: "reasoning:a", text: "想好了", endedAt: 50 }),
      { type: "text-delta", itemId: "text:a", delta: "，世界" },
      { type: "text-settled", itemId: "text:a", seq: 2 },
    ]);
  });

  it("bash 调用显示为命令卡片，其他工具显示为通用工具卡片，提问不显示工具卡片", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const started = translator.translate(append({ type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c1", name: "bash", arguments: "{\"command\":\"ls\"}" } }));
    expect(started).toEqual([{ type: "tool-lifecycle", event: { stage: "started", item: expect.objectContaining({ type: "commandExecution", id: "c1", command: "ls", cwd: "/w", status: "inProgress" }) } }]);
    expect(started[0]).not.toHaveProperty("event.item.displayTitle");
    const completed = translator.translate(append({ type: "tool/result", seq: 3, time: 130, data: { turn: 1, step: 1, message: { toolCallId: "c1", content: [{ type: "text", text: "a.txt" }] } } }));
    expect(completed[0]).toMatchObject({
      type: "tool-lifecycle",
      event: { stage: "completed", item: { type: "commandExecution", status: "completed", aggregatedOutput: "a.txt", durationMs: 30 } },
    });

    translator.translate(append({ type: "tool/call", seq: 4, time: 200, data: { turn: 1, step: 2, callId: "c2", name: "glob", arguments: "{\"pattern\":\"*\"}" } }));
    const failed = translator.translate(append({ type: "tool/result", seq: 5, time: 210, data: { turn: 1, step: 2, message: { toolCallId: "c2", isError: true, content: [{ type: "text", text: "denied" }] } } }));
    expect(failed[0]).toMatchObject({
      event: { item: { type: "toolCall", tool: "glob", arguments: { pattern: "*" }, status: "failed", error: { message: "denied" } } },
    });

    expect(translator.translate(append({ type: "tool/call", seq: 6, time: 300, data: { turn: 1, step: 3, callId: "c3", name: "ask_user_question", arguments: "{}" } }))).toEqual([]);
    expect(translator.translate(append({ type: "tool/result", seq: 7, time: 310, data: { turn: 1, step: 3, message: { toolCallId: "c3", content: [{ type: "text", text: "{}" }] } } }))).toEqual([]);
  });

  it("带界面的 MCP 工具按宿主写下的 meta 显示成 MCP App 卡片；没有 meta 的、不是 MCP 工具的照旧", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const result = { content: [{ type: "text", text: "上海: 23°C" }], structuredContent: { temperature: 23 } };
    const meta = { server: "weather", tool: "show-weather", resourceUri: "ui://weather/app.html", result };
    const call = (seq: number, callId: string, name: string) =>
      ({ type: "tool/call", seq, time: 100, data: { turn: 1, step: 1, callId, name, arguments: "{\"city\":\"上海\"}" } });
    const done = (seq: number, callId: string, extra: object) =>
      ({ type: "tool/result", seq, time: 130, data: { turn: 1, step: 1, message: { toolCallId: callId, content: result.content }, ...extra } });

    translator.translate(append(call(2, "c1", "mcp__weather__show-weather")));
    expect(translator.translate(append(done(3, "c1", { meta })))[0]).toMatchObject({
      event: {
        stage: "completed",
        item: {
          type: "mcpToolCall", id: "c1", server: "weather", tool: "show-weather", status: "completed",
          arguments: { city: "上海" }, resourceUri: "ui://weather/app.html", result, durationMs: 30,
        },
      },
    });

    translator.translate(append(call(4, "c2", "mcp__weather__show-weather")));
    expect(translator.translate(append(done(5, "c2", {})))[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "mcp__weather__show-weather" } } });
    translator.translate(append(call(6, "c3", "write")));
    expect(translator.translate(append(done(7, "c3", { meta })))[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "write" } } });
  });

  it("轮次中的自动压缩显示成压缩卡片，手动压缩不在轮次里翻译", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append({ type: "compaction/start", seq: 2, time: 0, data: { compactionId: "k1", turn: 1 } }))).toEqual([
      { type: "tool-lifecycle", event: { stage: "started", item: { type: "contextCompaction", id: "k1", status: "inProgress", error: null } } },
    ]);
    expect(translator.translate(append({ type: "compaction/end", seq: 3, time: 0, data: { compactionId: "k1", turn: 1 } }))).toEqual([
      { type: "tool-lifecycle", event: { stage: "completed", item: { type: "contextCompaction", id: "k1", status: "completed", error: null } } },
    ]);
    expect(translator.translate(append({ type: "compaction/end", seq: 4, time: 0, data: { compactionId: "k2", turn: null } }))).toEqual([]);
  });

  it("手动压缩的命令结果与历史记录保留相同的超时诊断，不展示网关页面", () => {
    const failure = { errorCode: "TIMEOUT", status: 504 };
    const done: SessionEvent<"command/done"> = {
      type: "command/done", seq: 2, time: 2, data: { commandId: "cmd", kind: "error", ...failure },
    };
    const live = compactionError(done);
    expect(live).toEqual({ type: "compaction", code: "TIMEOUT", status: 504, message: "" });
    expect(chatErrorTitleKey(live)).toBe("chat.compaction.timeout");
    expect(chatErrorMessage(live).key).toBe("chat.compaction.retry");
    const history = messagesFromSessionEvents(SESSION, "/w", [
      { type: "compaction/end", seq: 1, time: 1, data: {
        compactionId: "k", sourceCommandId: "cmd", turn: null, error: "HTTP 504: <!DOCTYPE html><html>...</html>", ...failure,
      } },
      done,
    ]);
    expect(history).toMatchObject([{ operation: "compaction", status: "error", error: live, blocks: [{ type: "tool", item: { status: "failed" } }] }]);
  });

  it("只有摘要校验码才提示摘要不可用，旧记录不从原文推断失败类型", () => {
    const data = { compactionId: "k", turn: null, error: "TIMEOUT" };
    const summary = compactionError({ type: "compaction/end", seq: 1, time: 1, data: { ...data, errorCode: "COMPACTION_SUMMARY" } });
    const legacy = compactionError({ type: "compaction/end", seq: 2, time: 2, data });
    expect(chatErrorTitleKey(summary)).toBe("chat.compaction.noSummary");
    expect(chatErrorTitleKey(legacy)).toBe("chat.tool.compactFailed");
    expect(chatErrorMessage(legacy).key).toBe("chat.compaction.checkHistory");
  });

  it("自动压缩失败只更新工具行，实时和历史都允许所在轮次正常完成", () => {
    const events: SessionEvent[] = [
      { type: "turn/start", seq: 1, time: 1, data: { turn: 1 } },
      { type: "compaction/end", seq: 2, time: 2, data: { compactionId: "k", turn: 1, error: "<html>...</html>", errorCode: "RATE_LIMIT", status: 429 } },
      { type: "turn/end", seq: 3, time: 3, data: { turn: 1, reason: { kind: "completed" } } },
    ];
    const item = { type: "contextCompaction", status: "failed", error: { type: "compaction", code: "RATE_LIMIT", status: 429, message: "" } };
    const live = new RunTranslator(SESSION, 0, "/w").translate(append(...events));
    expect(live).toMatchObject([{ type: "turn-started" }, { type: "tool-lifecycle", event: { stage: "completed", item } }, { type: "done" }]);
    expect(messagesFromSessionEvents(SESSION, "/w", events)).toMatchObject([{ status: "done", blocks: [{ type: "tool", item }] }]);
  });

  it("补齐窗口里已有的事件：已落盘的模型输出整段翻译，翻译到的位置随之前进", () => {
    const translator = new RunTranslator(SESSION, 2, "/w");
    const events = translator.translate(append(
      turnStart(2, 1),
      turnStart(3, 2),
      userMessage(4, "压缩期间排的", { kind: "user", rpcId: "m-9" }),
      { type: "assistant/message", seq: 5, time: 50, data: { turn: 2, step: 1, message: { content: [{ type: "text", text: "收到" }] } } },
      turnEnd(6, 2, { kind: "completed" }),
    ));
    expect(events.map((event) => event.type)).toEqual(["turn-started", "user-message", "text-delta", "text-settled", "done"]);
    expect(events[2]).toEqual({ type: "text-delta", itemId: "text:seq:5", delta: "收到" });
    expect(translator.through).toBe(6);
    // 同一批事件再交进来（补齐与实时变化重叠）不会重复翻译
    expect(translator.translate(append(turnEnd(6, 2, { kind: "completed" })))).toEqual([]);
  });

  it("流式过的调用落盘时以普通追加到达，也只补临时块没覆盖到的部分", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    translator.translate(chunk("a", 1, { type: "text-delta", text: "压缩后" }));
    expect(translator.translate(append({ type: "assistant/message", seq: 2, time: 50, data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "压缩后收到" }] } } }))).toEqual([
      { type: "text-delta", itemId: "text:a", delta: "收到" },
      { type: "text-settled", itemId: "text:a", seq: 2 },
    ]);
  });

  it("web_search 显示成联网搜索卡片，带上查询词；失败时用通用工具卡片显示原因", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const started = translator.translate(append({ type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "w1", name: "web_search", arguments: JSON.stringify({ queries: ["deepseek v4", "", "价格"] }) } }));
    expect(started).toEqual([{ type: "tool-lifecycle", event: { stage: "started", item: {
      type: "webSearch", id: "w1", query: "deepseek v4 · 价格", queries: ["deepseek v4", "价格"],
    } } }]);
    translator.translate(append({ type: "tool/call", seq: 3, time: 200, data: { turn: 1, step: 2, callId: "w2", name: "web_search", arguments: JSON.stringify({ queries: ["x"] }) } }));
    const failed = translator.translate(append({ type: "tool/result", seq: 4, time: 210, data: { turn: 1, step: 2, message: { toolCallId: "w2", isError: true, content: [{ type: "text", text: "web search is temporarily unavailable" }] } } }));
    expect(failed[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "web_search", status: "failed", error: { message: "web search is temporarily unavailable" } } } });
  });

  it("数据工具：卡片展开看的是插件写在 meta 里的展示文本（文档、查询回来的数据），没有时用给模型的结果", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    translator.translate(append({ type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "d1", name: "data_read", arguments: JSON.stringify({ source_id: "ftshare", node_id: "gdp" }) } }));
    const read = translator.translate(append({ type: "tool/result", seq: 3, time: 110, data: { turn: 1, step: 1, message: { toolCallId: "d1", content: [{ type: "text", text: "{\"doc\":\"# GDP\"}" }] }, meta: { display: "# GDP" } } }));
    expect(read[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "data_read", arguments: { source_id: "ftshare", node_id: "gdp" }, status: "completed", output: "# GDP" } } });
    translator.translate(append({ type: "tool/call", seq: 4, time: 200, data: { turn: 1, step: 2, callId: "d2", name: "data_list", arguments: "{}" } }));
    const listed = translator.translate(append({ type: "tool/result", seq: 5, time: 210, data: { turn: 1, step: 2, message: { toolCallId: "d2", content: [{ type: "text", text: "{\"sources\":[]}" }] } } }));
    expect(listed[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "data_list", output: "{\"sources\":[]}" } } });
    translator.translate(append({ type: "tool/call", seq: 6, time: 300, data: { turn: 1, step: 3, callId: "d3", name: "data_search", arguments: JSON.stringify({ query: "涨停池", display_title: "搜索涨停池" }) } }));
    const searched = translator.translate(append({ type: "tool/result", seq: 7, time: 310, data: { turn: 1, step: 3, message: { toolCallId: "d3", content: [{ type: "text", text: "{\"results\":[]}" }] }, meta: { display: "{\n  \"results\": []\n}" } } }));
    expect(searched[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "data_search", arguments: { query: "涨停池", display_title: "搜索涨停池" }, status: "completed", output: "{\n  \"results\": []\n}" } } });
  });

  it("data_query：FTShare 限额提示取自插件写在 meta 里的结构，认不出的整条不认、非法数值只丢那一项", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const query = (seq: number, callId: string, meta: object) => {
      translator.translate(append({ type: "tool/call", seq, time: 100, data: { turn: 1, step: seq, callId, name: "data_query", arguments: JSON.stringify({ source_id: "ftshare", node_id: "k" }) } }));
      const events = translator.translate(append({ type: "tool/result", seq: seq + 1, time: 110, data: { turn: 1, step: seq, message: { toolCallId: callId, content: [{ type: "text", text: "{\"status\":429}" }] }, meta } }));
      return (events[0] as { event: { item: Record<string, unknown> } }).event.item;
    };
    const limited = query(2, "q1", { display: "GET x → 429", ftshareLimit: { kind: "quotaLimit", authMode: "unauthenticatedSignedOut", status: 429, gatewayCode: "anonymous_rate_limited", retryAfterSeconds: 86058, rateLimit: 500 } });
    expect(limited).toMatchObject({ tool: "data_query", output: "GET x → 429", ftshareLimit: { kind: "quotaLimit", authMode: "unauthenticatedSignedOut", status: 429, gatewayCode: "anonymous_rate_limited", retryAfterSeconds: 86058, rateLimit: 500 } });
    const partial = query(4, "q2", { ftshareLimit: { kind: "burstRateLimit", authMode: "accountKey", status: 429, retryAfterSeconds: -1, rateLimit: "500" } });
    expect(partial.ftshareLimit).toEqual({ kind: "burstRateLimit", authMode: "accountKey", status: 429 });
    expect(query(6, "q3", { ftshareLimit: { kind: "dailyLimit", authMode: "accountKey", status: 429 } })).not.toHaveProperty("ftshareLimit");
    expect(query(8, "q4", { ftshareLimit: { kind: "quotaLimit", authMode: "accountKey" } })).not.toHaveProperty("ftshareLimit");
    expect(query(10, "q5", { display: "GET x → 200" })).not.toHaveProperty("ftshareLimit");
    // 别的工具写了同名字段也不认
    translator.translate(append({ type: "tool/call", seq: 12, time: 300, data: { turn: 1, step: 12, callId: "r1", name: "data_read", arguments: "{}" } }));
    const read = translator.translate(append({ type: "tool/result", seq: 13, time: 310, data: { turn: 1, step: 12, message: { toolCallId: "r1", content: [{ type: "text", text: "{}" }] }, meta: { ftshareLimit: { kind: "quotaLimit", authMode: "accountKey", status: 429 } } } }));
    expect((read[0] as { event: { item: object } }).event.item).not.toHaveProperty("ftshareLimit");
  });

  it("chat_create：建出的对话取自插件写在 meta 里的 id；失败的调用没有", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    translator.translate(append({ type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "c1", name: "chat_create", arguments: JSON.stringify({ prompt: "整理周报" }) } }));
    const created = translator.translate(append({ type: "tool/result", seq: 3, time: 110, data: { turn: 1, step: 1, message: { toolCallId: "c1", content: [{ type: "text", text: "{\"status\":\"created\"}" }] }, meta: { sessionId: "s-new" } } }));
    expect(created[0]).toMatchObject({ event: { item: { type: "toolCall", tool: "chat_create", status: "completed", createdSessionId: "s-new" } } });
    translator.translate(append({ type: "tool/call", seq: 4, time: 200, data: { turn: 1, step: 2, callId: "c2", name: "chat_create", arguments: "{}" } }));
    const failed = translator.translate(append({ type: "tool/result", seq: 5, time: 210, data: { turn: 1, step: 2, message: { toolCallId: "c2", content: [{ type: "text", text: "prompt is required" }], isError: true } } }));
    expect(failed[0]).toMatchObject({ event: { item: { type: "toolCall", status: "failed" } } });
    expect((failed[0] as { event: { item: object } }).event.item).not.toHaveProperty("createdSessionId");
  });

  it("委派：子会话 id 取自宿主写在 meta 里的 id，没有 meta 的旧会话取自结果文字；失败的委派没有", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const delegate = (seq: number, callId: string, name: string, result: object) => {
      translator.translate(append({ type: "tool/call", seq, time: 100, data: { turn: 1, step: seq, callId, name, arguments: JSON.stringify({ description: "查资料", prompt: "…" }) } }));
      return translator.translate(append({ type: "tool/result", seq: seq + 1, time: 110, data: { turn: 1, step: seq, message: { toolCallId: callId, ...result } } }));
    };
    expect(delegate(2, "a1", "subagent", { content: [{ type: "text", text: "started subagent child-1" }] , meta: { sessionId: "child-1" } } as object)[0])
      .toMatchObject({ event: { item: { type: "toolCall", tool: "subagent", status: "completed", subAgentSessionId: "child-1" } } });
    expect(delegate(4, "a2", "subagent_fork", { content: [{ type: "text", text: "started subagent child-2" }] })[0])
      .toMatchObject({ event: { item: { type: "toolCall", tool: "subagent_fork", subAgentSessionId: "child-2" } } });
    const failed = delegate(6, "a3", "subagent", { content: [{ type: "text", text: "subagent limit reached" }], isError: true });
    expect((failed[0] as { event: { item: object } }).event.item).not.toHaveProperty("subAgentSessionId");
  });

  it("todo_write 显示成待办清单卡片；这一轮里 Goal 完成时发出完成事件", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append({ type: "tool/call", seq: 2, time: 100, data: { turn: 1, step: 1, callId: "t1", name: "todo_write", arguments: JSON.stringify({ todos: [{ content: "改代码", status: "in_progress" }] }) } }))).toEqual([
      { type: "tool-lifecycle", event: { stage: "started", item: { type: "todoList", id: "t1", status: "inProgress", todos: [{ content: "改代码", status: "inProgress" }] } } },
    ]);
    expect(translator.translate(append({ type: "goal/change", seq: 3, time: 110, data: { kind: "goal/change", version: 1, operation: "complete", goal: { objective: "x" }, roundsStarted: 4 } }))).toEqual([
      { type: "goal-completed", rounds: 4 },
    ]);
    // 轮次之外的 Goal 变化（用户创建、暂停等）不在流里显示
    translator.translate(append(turnEnd(4, 1, { kind: "completed" })));
    expect(translator.translate(append({ type: "goal/change", seq: 5, time: 120, data: { kind: "goal/change", version: 1, operation: "create", goal: { objective: "y" }, roundsStarted: 0 } }))).toEqual([]);
  });

  it("这一轮里建出的子 agent 发出建立事件，带上子会话与委派时的描述；轮次之外的不发", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const catalog = (seq: number, childId: string, label?: string) =>
      ({ type: "subagent/catalog", seq, time: 100, data: { version: 0, childId, childCreatedAt: 1, mode: "one-shot", ...(label === undefined ? {} : { label }) } });
    expect(translator.translate(append(catalog(2, "child-1", "查资料"), catalog(3, "child-2")))).toEqual([
      { type: "subagent-started", sessionId: "child-1", label: "查资料" },
      { type: "subagent-started", sessionId: "child-2" },
    ]);
    translator.translate(append(turnEnd(4, 1, { kind: "completed" })));
    expect(translator.translate(append(catalog(5, "child-3", "x")))).toEqual([]);
  });

  it("子 agent 的回报与结束通知翻译成提示行事件，去掉宿主加的前缀", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append(
      userMessage(2, "Agent child-1 sent a message: 好了", { kind: "agent-message", form: "relay", senderSessionId: "child-1" }),
      userMessage(3, "Background subagent child-1 finished.", { kind: "subagent-settled", form: "notice", summary: "x", senderSessionId: "child-1" }),
    ))).toEqual([
      { type: "subagent-note", itemId: "subagent-note:2", turnId: chatTurnId(SESSION, 1), event: "message", subAgentSessionId: "child-1", text: "好了" },
      { type: "subagent-note", itemId: "subagent-note:3", turnId: chatTurnId(SESSION, 1), event: "settled", subAgentSessionId: "child-1", text: "" },
    ]);
  });

  it("定时任务投递来的提醒翻译成一行提示，带上任务与当时的指令", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append(userMessage(2, uiCases.reminders.once, { kind: "schedule" })))).toEqual([
      { type: "schedule-note", itemId: "schedule-note:2", turnId: chatTurnId(SESSION, 1), reminders: [{ scheduleId: "schedule-a", prompt: "看看\n\"构建\"" }] },
    ]);
  });

  it("同时到点的重复任务合在一条提醒里；认不出的提醒没有任务", () => {
    expect(scheduleRemindersOf(uiCases.reminders.batch)).toEqual([
      { scheduleId: "schedule-b", prompt: "第一" },
      { scheduleId: "schedule-c", prompt: "第二" },
    ]);
    expect(scheduleRemindersOf("[SCHEDULE REMINDER]\nschedule_id_json: not-json")).toEqual([]);
    expect(scheduleRemindersOf("随便一段话")).toEqual([]);
  });

  it("投递的消息引起的那一轮结束时给出结局；在队列里等着的消息归到之后开始的那一轮", () => {
    const delivered = (seq: number, id: string) => ({ ...userMessage(seq, "x", { kind: "schedule" }), data: { role: "user", id, content: [], source: { kind: "schedule" } } });
    const events = [
      turnStart(1, 1), delivered(2, "m1"), turnEnd(3, 1, { kind: "completed" }),
      delivered(4, "m2"), turnStart(5, 2), turnEnd(6, 2, { kind: "error", error: { message: "boom" } }),
      turnStart(7, 3), delivered(8, "m3"), turnEnd(9, 3, { kind: "aborted", reason: { kind: "user" } }),
      turnStart(10, 4), delivered(11, "m4"),
    ] as unknown as SessionEvent[];
    expect(deliveredTurnOutcome(events, "m1")).toBe("completed");
    expect(deliveredTurnOutcome(events, "m2")).toBe("failed");
    expect(deliveredTurnOutcome(events, "m3")).toBe("stopped");
    expect(deliveredTurnOutcome(events, "m4")).toBeUndefined();
    expect(deliveredTurnOutcome(events, "missing")).toBeUndefined();
  });

  it("宿主的改动记录与 present 交付的文件翻译成这一轮的产出，按事件所属的轮次挂，不论运行到了哪一轮", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    const record = {
      type: "plugin:ftai/workspace-changes", seq: 2, time: 70, ignorable: true,
      data: { turn: 1, cwd: "/w", repositoryPrefix: "", total: 1, added: 1, deleted: 0, store: { session: SESSION }, files: [
        { path: "a.txt", display: "a.txt", status: "renamed", oldPath: "b.txt", added: 1, deleted: 0, before: { kind: "absent" }, after: { kind: "absent" } },
      ] },
    };
    expect(translator.translate(append(record))).toEqual([{
      type: "turn-output",
      turnId: chatTurnId(SESSION, 1),
      output: { kind: "changes", changes: {
        sessionId: SESSION, seq: 2, recordedAt: 70, turnId: chatTurnId(SESSION, 1), cwd: "/w", repositoryPrefix: "", total: 1,
        files: [{ path: "a.txt", oldPath: "b.txt", kind: "update", added: 1, removed: 0 }],
      } },
    }]);
    translator.translate(append(turnEnd(3, 1, { kind: "completed" }), turnStart(4, 2)));
    // 下一轮开始之后才到的上一轮记录（中断的轮次在轮次结束后才写）挂回第 1 轮
    expect(translator.translate(append({ ...record, seq: 5 }))[0]).toMatchObject({ type: "turn-output", turnId: chatTurnId(SESSION, 1) });
    expect(translator.translate(append({
      type: "deliverables/presented", seq: 6, time: 80, data: { turn: 2, callId: "c", files: [{ path: "/w/AGENTS.md", description: "说明" }, { path: "" }] },
    }))).toEqual([{
      type: "turn-output", turnId: chatTurnId(SESSION, 2), output: { kind: "presented", seq: 6, files: [{ seq: 6, path: "/w/AGENTS.md", description: "说明" }] },
    }]);
    // 认不出的记录整条忽略：文件下标要与宿主一致
    expect(translator.translate(append({ ...record, seq: 7, data: { ...record.data, files: [{ path: "x", status: "copied" }] } }))).toEqual([]);
  });

  it("回合结束：完成、中断与出错分别对应 done、interrupted 与 error，用户停止的带上标记", () => {
    const cases: [unknown, string][] = [
      [{ kind: "completed" }, "done"],
      [{ kind: "aborted", reason: { kind: "parent" } }, "interrupted"],
      [{ kind: "max-tokens" }, "interrupted"],
      [{ kind: "error", error: { message: "boom" } }, "error"],
    ];
    for (const [reason, type] of cases) {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(turnStart(1, 1), stepStart(2, 1)));
      expect(translator.translate(append(turnEnd(3, 1, reason)))[0]?.type).toBe(type);
    }
    // 宿主记的中断原因：用户停止（任何客户端的停止、暂停 Goal）、Guardian 拒绝过多、输出超限；其他 hook 取消不带原因
    const causes = [
      [{ kind: "aborted", reason: { kind: "user" } }, "user"],
      [{ kind: "aborted", reason: { kind: "hook", reason: "ftai-guardian/denial-limit" } }, "autoReviewLimit"],
      [{ kind: "aborted", reason: { kind: "hook", reason: "some-hook" } }, undefined],
      [{ kind: "max-tokens" }, "maxTokens"],
    ] as const;
    for (const [reason, cause] of causes) {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(turnStart(1, 1), stepStart(2, 1)));
      expect(translator.translate(append(turnEnd(3, 1, reason)))[0]).toEqual({ type: "interrupted", endedAt: expect.any(Number), ...(cause === undefined ? {} : { cause }) });
    }
  });

  it("没走到第一步就停了的一轮（输入还在队列里）不出 interrupted，占位由界面收口；走到过第一步的照常", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    expect(translator.translate(append(turnEnd(2, 1, { kind: "aborted", reason: { kind: "user" } })))).toEqual([]);
    expect(translator.turnOpen).toBe(false);
    translator.translate(append(turnStart(3, 2), stepStart(4, 2)));
    expect(translator.translate(append(turnEnd(5, 2, { kind: "aborted", reason: { kind: "user" } })))[0]?.type).toBe("interrupted");
    // 没走到第一步但不是停止的（否决、失败）照常给结局
    translator.translate(append(turnStart(6, 3)));
    expect(translator.translate(append(turnEnd(7, 3, { kind: "blocked" })))[0]?.type).toBe("done");
  });

  describe("第一步之前就结束的一轮", () => {
    const spliced = (seq: number, data: Record<string, unknown>) => ({ type: "agent/inbox/spliced", seq, time: 0, data });
    const notice = { source: { kind: "user-approval" }, content: [] };
    const sent = (rpcId: string) => ({ source: { kind: "user", rpcId }, content: [{ type: "text", text: `text of ${rpcId}` }] });

    it("否决丢掉了用户的消息：以被拦截的错误收尾，这条消息算处理过", () => {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(
        spliced(1, { target: "next-step", start: 0, inserted: [notice] }),
        spliced(2, { target: "next-step", start: 1, inserted: [sent("m-1")] }),
      ));
      expect(translator.handled("m-1")).toBe(false);
      translator.translate(append(turnStart(3, 1), spliced(4, { target: "next-step", start: 0, removedCount: 2, inserted: [] })));
      expect(translator.handled("m-1")).toBe(true);
      const [event] = translator.translate(append(turnEnd(5, 1, { kind: "blocked" })));
      expect(event?.type === "error" && isMessageBlocked(event.error)).toBe(true);
      // 带上丢掉的内容，由界面安置
      expect(event).toMatchObject({ dropped: [{ clientUserMessageId: "m-1", input: { content: "text of m-1" } }] });
      // 之后的一轮不再算在它头上
      translator.translate(append(turnStart(6, 2)));
      expect(translator.translate(append(turnEnd(7, 2, { kind: "blocked" })))[0]?.type).toBe("done");
    });

    it("中止时丢掉的消息不带到下一轮", () => {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(
        spliced(1, { target: "next-step", start: 0, inserted: [sent("m-1")] }),
        turnStart(2, 1),
        spliced(3, { target: "next-step", start: 0, removedCount: 1, inserted: [] }),
        turnEnd(4, 1, { kind: "aborted", reason: { kind: "user" } }),
        turnStart(5, 2),
      ));
      expect(translator.translate(append(turnEnd(6, 2, { kind: "blocked" })))[0]?.type).toBe("done");
    });

    it("认领后又放回队列的、别的位置上的都不算处理过；用户删掉的算，但不报被拦截", () => {
      const translator = new RunTranslator(SESSION, 0, "/w");
      translator.translate(append(
        spliced(1, { target: "next-step", start: 0, inserted: [sent("m-1")] }),
        spliced(2, { target: "next-turn", start: 0, inserted: [sent("m-2"), sent("m-3")] }),
        turnStart(3, 1),
        spliced(4, { target: "next-step", start: 0, removedCount: 1, inserted: [] }),
        spliced(5, { target: "next-turn", start: 0, inserted: [sent("m-1")] }),
        spliced(6, { target: "next-turn", start: 1, removedCount: 1, inserted: [], outcome: "canceled" }),
      ));
      expect(["m-1", "m-2", "m-3"].map((id) => translator.handled(id))).toEqual([false, true, false]);
      expect(translator.translate(append(turnEnd(7, 1, { kind: "blocked" })))[0]?.type).toBe("done");
    });
  });

  it("已流出正文后失败，错误卡保留失败路由、服务商错误码和状态，不透传额外载荷", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    translator.translate(chunk("a", 1, { type: "text-delta", text: "partial" }));
    const error = { message: "limited", code: "QUOTA", status: 429, provider: "personal", providerCode: "limit" };
    const events = translator.translate(append(turnEnd(2, 1, { kind: "error", error: { ...error, extra: "private" } })));
    expect(events).toEqual([{ type: "error", error: { type: "failure", ...error } }]);
  });

  it("请求失败后重试：显示重试中并撤掉失败那次流出的临时块；完成时带上请求次数与最后一次请求的用量", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    translator.translate(append(turnStart(1, 1)));
    translator.translate(chunk("a", 1, { type: "text-delta", text: "半截" }));
    const failure = { message: "upstream 502", code: "HTTP_ERROR", status: 502 };
    expect(translator.translate(append({ type: "llm/retry", seq: 2, time: 0, data: { turn: 1, step: 1, retry: 1, maxRetries: 3, mode: "normal", failure } }))).toEqual([
      { type: "retrying", error: expect.any(Object), attempt: 1, maxAttempts: 3, discardItemIds: ["text:a", "reasoning:a"] },
    ]);
    translator.translate(append({ type: "llm/retry-started", seq: 3, time: 0, data: { turn: 1, step: 1, retry: 1 } }));
    // 重试那次从头输出，与失败那次无关
    expect(translator.translate(chunk("b", 1, { type: "text-delta", text: "完整" }))).toEqual([{ type: "text-delta", itemId: "text:b", delta: "完整" }]);
    const usage = { inputTokens: 100, cacheReadTokens: 50, cacheWriteTokens: 10, outputTokens: 20, totalTokens: 180 };
    translator.translate(append({ type: "assistant/message", seq: 4, time: 50, data: { turn: 1, step: 1, message: { content: [{ type: "text", text: "完整" }] }, usage } }));
    expect(translator.translate(append(turnEnd(5, 1, { kind: "completed" })))).toEqual([{
      type: "done",
      messageId: chatTurnId(SESSION, 1),
      samplingRequestCount: 2,
      samplingRetryCount: 1,
      usage: { totalTokens: 180, inputTokens: 160, cachedInputTokens: 50 },
      turnUsage: { models: [], tokens: { inputTokens: 160, cachedInputTokens: 50, outputTokens: 20 } },
    }]);

    // 下一轮重新计数；适配器没报总数时按输入加输出算，没报用量时不带
    translator.translate(append(turnStart(6, 2)));
    translator.translate(append({ type: "assistant/message", seq: 7, time: 0, data: { turn: 2, step: 1, message: { content: [] }, usage: { inputTokens: 7, outputTokens: 3 } } }));
    expect(translator.translate(append(turnEnd(8, 2, { kind: "completed" })))[0]).toMatchObject({
      samplingRequestCount: 1, samplingRetryCount: 0, usage: { totalTokens: 10, inputTokens: 7, cachedInputTokens: 0 },
    });
    translator.translate(append(turnStart(9, 3)));
    translator.translate(append({ type: "assistant/message", seq: 10, time: 0, data: { turn: 3, step: 1, message: { content: [] } } }));
    expect(translator.translate(append(turnEnd(11, 3, { kind: "completed" })))[0]).not.toHaveProperty("usage");
  });

  it("一轮的模型与用量：各步相加，模型按首次用到的顺序去重，轮次里的自动压缩也算；实时与历史一致", () => {
    const reply = (seq: number, step: number, model: string, usage?: unknown, extra: object = {}) => ({
      type: "assistant/message", seq, time: seq, data: { turn: 1, step, message: { content: [], source: { kind: "model", provider: "ftai", model } }, ...(usage === undefined ? {} : { usage }), ...extra },
    });
    const events = [
      turnStart(1, 1),
      reply(2, 1, "a", { inputTokens: 100, cacheReadTokens: 300, outputTokens: 10 }),
      { type: "compaction/start", seq: 3, time: 3, data: { compactionId: "k", turn: 1 } },
      { type: "compaction/summary", seq: 4, time: 4, data: { compactionId: "k", provider: "ftai", model: "a", usage: { inputTokens: 1000, outputTokens: 50 } } },
      { type: "compaction/end", seq: 5, time: 5, data: { compactionId: "k", turn: 1 } },
      reply(6, 2, "b", { inputTokens: 20, outputTokens: 5 }),
      // 0.12 有的版本用量只记在流式记录里
      reply(7, 3, "a", undefined, { stream: [{ type: "chunk", chunk: { type: "usage", usage: { inputTokens: 1, outputTokens: 2 } } }, { type: "chunk", chunk: { type: "finish", reason: { kind: "stop" } } }] }),
      reply(8, 4, "a"),
      turnEnd(9, 1, { kind: "completed" }),
    ];
    const expected = {
      models: [{ providerName: "ftai", model: "a" }, { providerName: "ftai", model: "b" }],
      tokens: { inputTokens: 1421, cachedInputTokens: 300, outputTokens: 67 },
    };
    const live = new RunTranslator(SESSION, 0, "/w").translate(append(...events));
    expect(live.find(event => event.type === "done")).toMatchObject({ turnUsage: expected });
    const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]);
    expect(history.find(message => message.role === "assistant")?.turnUsage).toEqual(expected);
  });

  it("一轮的模型与用量：停止与失败的轮次同样带上，两轮之间的手动压缩与没报用量的回复不计数", () => {
    const translator = new RunTranslator(SESSION, 0, "/w");
    const reply = (seq: number, turn: number, usage?: unknown) => ({
      type: "assistant/message", seq, time: seq, data: { turn, step: 1, message: { content: [{ type: "text", text: "x" }], source: { kind: "model", provider: "custom", model: "m" } }, ...(usage === undefined ? {} : { usage }) },
    });
    const events = [
      turnStart(1, 1), stepStart(2, 1), reply(3, 1, { inputTokens: 5, outputTokens: 1 }), turnEnd(4, 1, { kind: "aborted", reason: { kind: "user" } }),
      { type: "compaction/summary", seq: 5, time: 5, data: { compactionId: "manual", provider: "custom", model: "m", usage: { inputTokens: 900, outputTokens: 9 } } },
      turnStart(6, 2), stepStart(7, 2), reply(8, 2), turnEnd(9, 2, { kind: "error", error: { message: "boom", code: "X" } }),
    ];
    const live = translator.translate(append(...events));
    expect(live.find(event => event.type === "interrupted")).toMatchObject({ turnUsage: { models: [{ providerName: "custom", model: "m" }], tokens: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 } } });
    expect(live.find(event => event.type === "error")).toMatchObject({ turnUsage: { models: [{ providerName: "custom", model: "m" }] } });
    expect(live.find(event => event.type === "error")).not.toHaveProperty("turnUsage.tokens");
    const history = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]).filter(message => message.role === "assistant");
    expect(history.map(message => message.turnUsage)).toEqual([
      { models: [{ providerName: "custom", model: "m" }], tokens: { inputTokens: 5, cachedInputTokens: 0, outputTokens: 1 } },
      { models: [{ providerName: "custom", model: "m" }] },
    ]);
  });

  it("一轮的模型与用量记在这一轮最后一段回答上：插话之前的那段不带", () => {
    const reply = (seq: number, step: number) => ({
      type: "assistant/message", seq, time: seq, data: { turn: 1, step, message: { content: [{ type: "text", text: "段" + seq }], source: { kind: "model", provider: "ftai", model: "a" } }, usage: { inputTokens: 10, outputTokens: 1 } },
    });
    const events = [turnStart(1, 1), userMessage(2, "问", { kind: "user" }), reply(3, 1), userMessage(4, "插话", { kind: "user" }), reply(5, 2), turnEnd(6, 1, { kind: "completed" })];
    const answers = messagesFromSessionEvents(SESSION, "/w", events as unknown as SessionEvent[]).filter(message => message.role === "assistant");
    expect(answers.map(message => message.turnUsage?.tokens)).toEqual([undefined, { inputTokens: 20, cachedInputTokens: 0, outputTokens: 2 }]);
  });
});

describe("分叉点", () => {
  const events = [
    { type: "permission/preset", seq: 0 },
    { type: "turn/start", seq: 1, data: { turn: 1 } },
    { type: "turn/end", seq: 2, data: { turn: 1 } },
    { type: "model/selection", seq: 3 },
    { type: "turn/start", seq: 4, data: { turn: 2 } },
    { type: "turn/end", seq: 5, data: { turn: 2 } },
  ] as unknown as SessionEvent[];

  it("从回答分叉保留到这一轮结束；编辑重发保留到这一轮开始之前（上一轮之后的单独事件也保留）", () => {
    expect(forkSeq(events, 1, "after")).toBe(2);
    expect(forkSeq(events, 2, "before")).toBe(3);
    expect(forkSeq(events, 1, "before")).toBe(0);
    expect(forkSeq(events, 3, "after")).toBeUndefined();
    // 第一轮之前没有事件时没法在它之前分叉
    expect(forkSeq([{ type: "turn/start", seq: 0, data: { turn: 1 } }] as unknown as SessionEvent[], 1, "before")).toBeUndefined();
  });

  it("从回答分叉时带上这一轮结束后紧跟着的插件记录（行情卡片快照、补写的改动记录），遇到别的事件就停", () => {
    const trailing = [
      { type: "turn/start", seq: 0, data: { turn: 1 } },
      { type: "turn/end", seq: 1, data: { turn: 1 } },
      { type: "plugin:ftai/stock-card", seq: 2, data: { turn: 1 } },
      { type: "plugin:ftai/workspace-changes", seq: 3, data: { turn: 1 } },
      { type: "command/run", seq: 4 },
      { type: "plugin:ftai/stock-card", seq: 5, data: { turn: 1 } },
      { type: "agent/inbox/spliced", seq: 6 },
      { type: "turn/start", seq: 7, data: { turn: 2 } },
    ] as unknown as SessionEvent[];
    expect(forkSeq(trailing, 1, "after")).toBe(3);
    expect(forkSeq(trailing, 2, "before")).toBe(6);
  });

  it("界面的 turn id 里取轮次序号，压缩等其他格式取不到", () => {
    expect(turnOfTurnId(chatTurnId("session-1", 7))).toBe(7);
    expect(turnOfTurnId("session-1:compact:c1")).toBeUndefined();
  });
});
