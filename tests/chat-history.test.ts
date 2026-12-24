import type { StockInterval, StockSeries } from "@ftai/market-data";
import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import type { SessionEvent } from "@/services/rust/session-events";
import { createStockCardSnapshot } from "@/services/stock-quote.service";
import type { Message } from "@/types";
import { RunTranslator } from "@/services/rust/chat-events";
import { chatTurnId, compactionTurnId } from "@/services/chat.service";
import { messagesFromSessionEvents } from "@/services/rust/chat-history";
import { mergeRestoredHistory } from "@/stores/session-history";
import { appendText, applyToolLifecycle, setReasoning } from "@/lib/chat-stream-blocks";

const SESSION = "session-1";

// 测试只构造还原读取的字段；类型见 services/rust/session-events.ts
let seq = 0;
function event(type: string, data: unknown, time = 100): SessionEvent {
  seq += 1;
  return { type, seq, time, data } as unknown as SessionEvent;
}
const turnStart = (turn: number) => event("turn/start", { turn });
const turnEnd = (turn: number, reason: unknown) => event("turn/end", { turn, reason }, 200);
const user = (text: string, kind = "user") => event("user/message", { role: "user", content: [{ type: "text", text }], source: { kind } });
const assistant = (turn: number, content: unknown[]) => event("assistant/message", { turn, step: 1, message: { content }, stream: [] }, 150);
const toolCall = (turn: number, callId: string, name: string, args: string) => event("tool/call", { turn, step: 1, callId, name, arguments: args }, 120);
const toolResult = (turn: number, callId: string, text: string, isError = false, error?: unknown) =>
  event("tool/result", { turn, step: 1, message: { toolCallId: callId, isError, content: [{ type: "text", text }] }, ...(error ? { error } : {}) }, 130);

function brief(messages: Message[]) {
  return messages.map((message) => ({
    role: message.role,
    status: message.status,
    content: message.content,
    blocks: (message.blocks ?? []).map((block) => block.type === "tool" ? `${block.item.type}:${block.item.status}` : block.type),
  }));
}

describe("从宿主的会话事件还原消息", () => {
  it("Orchestrator 的交接都在同一轮里：计划在交接行里，交回是带报告的一个块，要求交回与压缩后重发的计划不显示，都不切段", () => {
    const handover = (form: string, text: string) => event("user/message", { role: "user", content: [{ type: "text", text }], source: { kind: "orchestrator", form } });
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("改个名"),
      assistant(1, [{ type: "text", text: "计划如下" }, { type: "tool-call", id: "c1" }]),
      toolCall(1, "c1", "exit_plan_mode", JSON.stringify({ plan: "# 改名\n\nRe-plan if:\n- 有别的调用方" })),
      toolResult(1, "c1", "Handed to the execution model."),
      handover("handoff", "[plan handoff] Plan mode is off…\n<plan>\n# 改名\n</plan>\nThe plan was written by the planning model."),
      assistant(1, [{ type: "text", text: "开始改" }]),
      handover("plan-repeat", "[plan handoff] Earlier messages were condensed…"),
      assistant(1, [{ type: "text", text: "接着改" }]),
      handover("review-request", "[plan review due] The execution model has taken 100 steps…"),
      assistant(1, [{ type: "text", text: "报告" }]),
      handover("handback", "[plan review] Plan mode is on…\n<report>\n还有两处调用方\n在 main.rs\n</report>\nThe report was written by the execution model."),
      assistant(1, [{ type: "text", text: "需要你决定" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    // 整条交接链是一条助手消息：变更、产出与回合尾部的控件只在最后出现一次
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const blocks = messages[1]!.blocks!;
    expect(blocks.map((block) => block.type === "text" ? block.text : block.type === "handback" ? `handback${block.requested ? ":requested" : ""}:${block.text}` : block.type)).toEqual([
      "计划如下", "tool", "开始改", "接着改", "报告",
      // 宿主要求过交回：这次交回标成「按要求」
      "handback:requested:还有两处调用方\n在 main.rs",
      "需要你决定",
    ]);
    // 交出的计划是普通的工具条目，界面按工具名画成交接行
    expect(blocks.find((block) => block.type === "tool")).toMatchObject({ item: { type: "toolCall", tool: "exit_plan_mode", arguments: { plan: "# 改名\n\nRe-plan if:\n- 有别的调用方" }, error: null } });
  });

  it("用户消息带回界面的消息 id；宿主为显式调用注入的 Skill 记到这条消息上，正文保留行内手势", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      event("user/message", { role: "user", content: [{ type: "text", text: "/review\n看一下" }], source: { kind: "user", rpcId: "m-42" } }),
      event("user/message", { role: "user", content: [{ type: "text", text: "<skill_content name=\"review\">…</skill_content>" }], source: { kind: "skill-invocation", name: "review", form: "instructions" } }),
      assistant(1, [{ type: "text", text: "好" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(messages[0]).toMatchObject({
      clientUserMessageId: "m-42",
      content: "/review\n看一下",
      skills: [{ id: "review", name: "review", displayName: "review", path: "" }],
    });
  });

  it("一轮还原成用户消息加助手消息：思考、工具卡片与正文按事件顺序排列", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("列一下文件"),
      user("Current working directory: /w", "runtime-context"),
      assistant(1, [{ type: "reasoning", text: "先看目录" }, { type: "tool-call", id: "c1" }]),
      toolCall(1, "c1", "bash", "{\"command\":\"ls\"}"),
      toolResult(1, "c1", "a.txt"),
      assistant(1, [{ type: "text", text: "有 a.txt" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(brief(messages)).toEqual([
      { role: "user", status: "done", content: "列一下文件", blocks: [] },
      { role: "assistant", status: "done", content: "有 a.txt", blocks: ["reasoning", "commandExecution:completed", "text"] },
    ]);
    expect(messages.map((message) => message.turnId)).toEqual([chatTurnId(SESSION, 1), chatTurnId(SESSION, 1)]);
    // 宿主注入给模型的提示（工作目录、时间等）不显示
    expect(messages.some((message) => message.content.includes("Current working directory"))).toBe(false);
  });

  it("还原出的助手消息与实时流式时的内容块一致", () => {
    const events = [
      turnStart(1),
      user("列一下文件"),
      toolCall(1, "c1", "glob", "{\"pattern\":\"*\"}"),
      toolResult(1, "c1", "denied", true),
      assistant(1, [{ type: "text", text: "没有权限" }]),
      turnEnd(1, { kind: "completed" }),
    ];
    const restored = messagesFromSessionEvents(SESSION, "/w", events).find((message) => message.role === "assistant")!;

    // 实时路径：事件按宿主推送的顺序逐条交给翻译器，
    // 产出的流式事件再用同一组追加函数写进消息
    const translator = new RunTranslator(SESSION, 0, "/w");
    const live: Message = { id: "live", sessionId: SESSION, role: "assistant", content: "", blocks: [], createdAt: 0 };
    for (const item of events) {
      for (const ev of translator.translate([{ type: "event", event: item }])) {
        if (ev.type === "tool-lifecycle") applyToolLifecycle(live.blocks!, ev.event);
        if (ev.type === "text-delta") { live.content += ev.delta; appendText(live.blocks!, ev.delta, ev.itemId); }
        if (ev.type === "reasoning-full") setReasoning(live.blocks!, ev.itemId, ev.text, ev.startedAt, ev.endedAt);
      }
    }
    expect(restored.content).toBe(live.content);
    expect(restored.blocks!.map((block) => block.type === "tool" ? block.item : block.type))
      .toEqual(live.blocks!.map((block) => block.type === "tool" ? block.item : block.type));
  });

  it("轮次中插入的用户消息之后另起一条助手消息", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("先做 A"),
      assistant(1, [{ type: "text", text: "在做 A" }]),
      user("再加上 B"),
      assistant(1, [{ type: "text", text: "A 和 B 都好了" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(brief(messages).map((message) => `${message.role}:${message.content}`)).toEqual([
      "user:先做 A",
      "assistant:在做 A",
      "user:再加上 B",
      "assistant:A 和 B 都好了",
    ]);
  });

  it("没走到第一步就停了的一轮没有内容，不留「已停止」；走到过第一步的照常留一条", () => {
    const stopped = { kind: "aborted", reason: { kind: "user" } };
    expect(messagesFromSessionEvents(SESSION, "/w", [turnStart(1), turnEnd(1, stopped)] as never)).toEqual([]);
    const later = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1), turnEnd(1, stopped),
      turnStart(2), event("step/start", { turn: 2, step: 1 }), user("q"), turnEnd(2, stopped),
    ] as never);
    expect(later.map((message) => [message.role, message.status])).toEqual([["user", "done"], ["assistant", "stopped"]]);
    // 导入的旧会话没有 step/start，空轮照旧留一条「已停止」
    // 第一步之前就被否决的同样没有内容
    expect(messagesFromSessionEvents(SESSION, "/w", [turnStart(1), turnEnd(1, { kind: "blocked" })] as never)).toEqual([]);
    const legacy = messagesFromSessionEvents(SESSION, "/w", [turnStart(1), turnEnd(1, { kind: "aborted", reason: { kind: "legacy" } })] as never);
    expect(legacy.map((message) => [message.role, message.status])).toEqual([["assistant", "stopped"]]);
  });

  it("用户停止的显示为已停止，自动审批拒绝过多的单独说明，其他取消与崩溃后补记的收尾显示为中断，出错显示错误，没有结束的轮次留给调用方处理", () => {
    const ended = (reason: unknown) => messagesFromSessionEvents(SESSION, "/w", [turnStart(1), user("q"), assistant(1, [{ type: "text", text: "半" }]), turnEnd(1, reason)])
      .find((message) => message.role === "assistant")!;
    expect(ended({ kind: "aborted", reason: { kind: "user" } })).toMatchObject({ status: "stopped", interruption: { source: "user" } });
    expect(ended({ kind: "aborted", reason: { kind: "hook", reason: "ftai-guardian/denial-limit" } })).toMatchObject({ status: "stopped", interruption: { source: "autoReviewLimit" } });
    expect(ended({ kind: "max-tokens" })).toMatchObject({ status: "stopped", interruption: { source: "maxTokens" } });
    expect(ended({ kind: "aborted", reason: { kind: "parent" } })).toMatchObject({ status: "stopped", interruption: { source: "backend" } });
    expect(ended({ kind: "interrupted" })).toMatchObject({ status: "stopped", interruption: { source: "backend" } });
    expect(ended({ kind: "error", error: { message: "boom", code: "SERVER", status: 503 } })).toMatchObject({ status: "error", error: { type: "failure", code: "SERVER", message: "boom", status: 503 } });
    const failure = { message: "limited", code: "QUOTA", provider: "personal", providerCode: "limit", status: 429 };
    expect(ended({ kind: "error", error: failure })).toMatchObject({ status: "error", error: { type: "failure", ...failure } });

    const open = messagesFromSessionEvents(SESSION, "/w", [turnStart(1), user("q"), assistant(1, [{ type: "text", text: "半" }])]);
    expect(open.at(-1)?.status).toBe("streaming");
  });

  it("向用户的提问还原成提问摘要：回答换回卡片的格式，没回答按原因记为关掉了提问或中断", () => {
    const args = JSON.stringify({ questions: [{ id: "q1", question: "用哪种？", header: "选择", options: [{ label: "A" }, { label: "B" }], multi_select: true }] });
    const answered = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("问我"),
      toolCall(1, "c1", "ask_user_question", args),
      toolResult(1, "c1", JSON.stringify({ answers: [{ id: "q1", selected: ["A"], custom: "都行" }] })),
      turnEnd(1, { kind: "completed" }),
    ]).find((message) => message.role === "assistant")!;
    expect(answered.blocks).toEqual([{
      type: "userInput",
      blockId: "question:c1",
      requestId: "c1",
      questions: [{ id: "q1", header: "选择", question: "用哪种？", isOther: true, isMultiSelect: true, options: [{ label: "A" }, { label: "B" }] }],
      answers: { q1: ["A", "都行"] },
      decided: true,
    }]);

    const dismissed = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("问我"),
      toolCall(1, "c1", "ask_user_question", args),
      toolResult(1, "c1", "The user dismissed the question.", true, { name: "UserQuestionError", code: "ASK_CANCELLED" }),
      turnEnd(1, { kind: "completed" }),
    ]).find((message) => message.role === "assistant")!;
    expect(dismissed.blocks?.[0]).toMatchObject({ type: "userInput", continued: true, decided: true });

    const stopped = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("问我"),
      toolCall(1, "c1", "ask_user_question", args),
      toolResult(1, "c1", "aborted", true, { name: "UserQuestionError", code: "ASK_ABORTED" }),
      turnEnd(1, { kind: "aborted", reason: "user" }),
    ]).find((message) => message.role === "assistant")!;
    expect(stopped.blocks?.[0]).toMatchObject({ type: "userInput", interrupted: true, decided: true });
  });

  it("轮次中的自动压缩显示在那一轮的回复里，手动压缩单独一条", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("q"),
      event("compaction/start", { compactionId: "k1", turn: 1 }),
      event("compaction/end", { compactionId: "k1", turn: 1 }),
      assistant(1, [{ type: "text", text: "a" }]),
      turnEnd(1, { kind: "completed" }),
      event("command/run", { commandId: "cmd", name: "compact", source: { kind: "user" } }),
      event("compaction/start", { compactionId: "k2", sourceCommandId: "cmd", turn: null }),
      event("compaction/end", { compactionId: "k2", sourceCommandId: "cmd", turn: null, error: "too long" }),
    ]);
    expect(brief(messages)).toEqual([
      { role: "user", status: "done", content: "q", blocks: [] },
      { role: "assistant", status: "done", content: "a", blocks: ["contextCompaction:completed", "text"] },
      { role: "assistant", status: "error", content: "", blocks: ["contextCompaction:failed"] },
    ]);
    expect(messages[2]).toMatchObject({ operation: "compaction" });
  });

  it("待办清单还原成待办卡片；宿主拒收的清单按通用工具卡片显示错误", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("做三件事"),
      toolCall(1, "t1", "todo_write", JSON.stringify({ todos: [{ content: "读代码", status: "completed" }, { content: "改代码", status: "in_progress" }, { content: "跑测试", status: "pending" }] })),
      toolResult(1, "t1", "Updated todo list"),
      toolCall(1, "t2", "todo_write", JSON.stringify({ todos: [{ content: "", status: "pending" }] })),
      toolResult(1, "t2", "todo content must not be empty", true),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(messages[1]!.blocks).toMatchObject([
      { type: "tool", item: { type: "todoList", id: "t1", status: "completed", todos: [
        { content: "读代码", status: "completed" },
        { content: "改代码", status: "inProgress" },
        { content: "跑测试", status: "pending" },
      ] } },
      { type: "tool", item: { type: "toolCall", id: "t2", tool: "todo_write", status: "failed" } },
    ]);
  });

  it("一轮里建出的子 agent 记在那一轮的回答上，同一个只记一次", () => {
    const catalog = (childId: string, label?: string) =>
      event("subagent/catalog", { version: 0, childId, childCreatedAt: 1, mode: "one-shot", ...(label === undefined ? {} : { label }) });
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("分头查"),
      toolCall(1, "a1", "subagent", JSON.stringify({ description: "查资料", prompt: "…" })),
      catalog("child-1", "查资料"),
      catalog("child-1", "查资料"),
      catalog("child-2"),
      toolResult(1, "a1", "done"),
      assistant(1, [{ type: "text", text: "汇总" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(messages[1]!.blocks?.filter((block) => block.type === "subagent")).toEqual([
      { type: "subagent", sessionId: "child-1", label: "查资料" },
      { type: "subagent", sessionId: "child-2" },
    ]);
  });

  it("子 agent 的回报与结束是这一轮轨迹里的步骤：记进同一条助手消息，不把输出切段", () => {
    const notice = (kind: string, text: string) =>
      event("user/message", { role: "user", content: [{ type: "text", text }], source: { kind, senderSessionId: "child-1", ...(kind === "subagent-settled" ? { summary: "done" } : {}) } });
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("委派"),
      assistant(1, [{ type: "text", text: "已委派" }]),
      notice("agent-message", "Agent child-1 sent a message: 找到 3 个文件"),
      notice("subagent-settled", "Background subagent child-1 finished."),
      assistant(1, [{ type: "text", text: "汇总" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant"]);
    const blocks = messages[1]!.blocks ?? [];
    expect(blocks.map((block) => block.type === "subagentNote" ? `${block.event}:${block.text}` : block.type === "text" ? block.text : block.type)).toEqual([
      "已委派", "message:找到 3 个文件", "settled:", "汇总",
    ]);
    expect(blocks.find((block) => block.type === "subagentNote")).toMatchObject({ subAgentSessionId: "child-1", itemId: expect.stringMatching(/^subagent-note:/) });
    expect(messages[1]!.turnId).toBe(chatTurnId(SESSION, 1));
  });

  it("父会话空闲时由结束通知开出的一轮：结束是这一轮助手消息的第一步", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("委派"),
      assistant(1, [{ type: "text", text: "已委派" }]),
      turnEnd(1, { kind: "completed" }),
      turnStart(2),
      event("user/message", { role: "user", content: [{ type: "text", text: "Background subagent child-1 finished." }], source: { kind: "subagent-settled", senderSessionId: "child-1", summary: "done" } }),
      assistant(2, [{ type: "text", text: "子 Agent 做完了" }]),
      turnEnd(2, { kind: "completed" }),
    ]);
    expect(messages.map((message) => message.role)).toEqual(["user", "assistant", "assistant"]);
    expect(messages[2]!.blocks?.map((block) => block.type)).toEqual(["subagentNote", "text"]);
    expect(messages[2]!.turnId).toBe(chatTurnId(SESSION, 2));
  });

  it("定时任务投递来的提醒还原成一行提示，之后的回答不回应任何用户消息", () => {
    const reminder = [
      "[SCHEDULE REMINDER]",
      "This is a scheduled message from the user",
      'schedule_id_json: "schedule-a"',
      "occurrence_at: 2026-10-17T00:00:00.000Z",
      'reminder_prompt_json: "汇总今天的进展"',
    ].join("\n");
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user(reminder, "schedule"),
      assistant(1, [{ type: "text", text: "今天完成了两件事" }]),
      turnEnd(1, { kind: "completed" }),
    ]);
    expect(messages.map((message) => [message.role, message.systemNote ?? message.content])).toEqual([
      ["system", { kind: "schedule", scheduleIds: ["schedule-a"] }],
      ["assistant", "今天完成了两件事"],
    ]);
    expect(messages[0]!.content).toBe("汇总今天的进展");
    expect(messages[0]!.turnId).toBe(chatTurnId(SESSION, 1));
    expect(messages[1]!.responseToClientUserMessageId).toBeUndefined();
  });

  it("用户创建的 Goal 还原成目标气泡，每一轮的提示词不显示，完成的那一轮记下轮数；模型创建的不另显示", () => {
    const goal = (operation: string, roundsStarted: number) =>
      event("goal/change", { kind: "goal/change", version: 1, operation, goal: { objective: "把测试跑通" }, roundsStarted });
    const round = (turn: number, text: string, extra: SessionEvent[] = []) => [
      turnStart(turn),
      user("<goal_round>…</goal_round>", "goal"),
      ...extra,
      assistant(turn, [{ type: "text", text }]),
      turnEnd(turn, { kind: "completed" }),
    ];
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      goal("create", 0),
      ...round(1, "第一轮"),
      ...round(2, "完成了", [goal("complete", 2)]),
      turnStart(3),
      user("帮我定个目标"),
      goal("create", 0),
      assistant(3, [{ type: "text", text: "已设定" }]),
      turnEnd(3, { kind: "completed" }),
    ]);
    expect(messages.map((message) => [message.role, message.systemNote?.kind ?? message.content])).toEqual([
      ["system", "goalPrompt"],
      ["assistant", "第一轮"],
      ["assistant", "完成了"],
      ["user", "帮我定个目标"],
      ["assistant", "已设定"],
    ]);
    expect(messages[0]!.content).toBe("把测试跑通");
    expect(messages[1]!.completedGoalRounds).toBeUndefined();
    expect(messages[2]!.completedGoalRounds).toBe(2);
  });
});

describe("一轮的产出", () => {
  const record = (turn: number, files: unknown[], time = 160) => event("plugin:ftai/workspace-changes", {
    turn, cwd: "/w", total: files.length, added: 0, deleted: 0, store: { session: SESSION }, files,
  }, time);
  const file = (path: string) => ({ path, display: path, status: "added", added: 1, deleted: 0, before: { kind: "absent" }, after: { kind: "capture", id: "a".repeat(40), binary: false } });

  it("改动记录与交付的文件挂在那一轮最后一条回答上；轮次结束后才写的记录同样挂回去，后写的取代先写的", () => {
    const messages = messagesFromSessionEvents(SESSION, "/w", [
      turnStart(1),
      user("写文件"),
      assistant(1, [{ type: "text", text: "先写" }]),
      user("再加一个"),
      assistant(1, [{ type: "text", text: "好" }]),
      record(1, [file("a.txt")]),
      event("deliverables/presented", { turn: 1, callId: "c", files: [{ path: "/w/a.txt" }] }),
      turnEnd(1, { kind: "aborted", reason: { kind: "user" } }),
      record(1, [file("a.txt"), file("b.txt")]),
      turnStart(2),
      user("什么都不改"),
      assistant(1, [{ type: "text", text: "嗯" }]),
      turnEnd(2, { kind: "completed" }),
    ]);
    const assistants = messages.filter((message) => message.role === "assistant");
    expect(assistants[0]?.turnChanges).toBeUndefined();
    expect(assistants[1]?.turnChanges?.files.map((entry) => entry.path)).toEqual(["a.txt", "b.txt"]);
    expect(assistants[1]?.presentedFiles).toEqual([{ seq: expect.any(Number), path: "/w/a.txt" }]);
    expect(assistants[2]?.turnChanges).toBeUndefined();
  });

  it("行情卡片快照按轮次挂回那一轮的回答，晚写的同样挂回；同一张卡以先写的为准；认不出的忽略；分叉出的会话里卡片 id 换成它自己的轮次", () => {
    const decimal = (value: string) => new Decimal(value);
    const candle: StockSeries = {
      kind: "candlesticks",
      candles: [{ openTimeMillis: 1785300000000, closeTimeMillis: 1785389247000, open: decimal("1426"), high: decimal("1445"), low: decimal("1420"), close: decimal("1438.2"), turnover: decimal("3300"), volume: decimal("2300") }],
    };
    const intraday: StockSeries = { kind: "intraday", points: [{ timeMillis: 1785389247000, price: decimal("1438.2"), turnover: decimal("100"), volume: decimal("10") }] };
    const card = (cardKey: string, cardIndex: number) => createStockCardSnapshot(
      chatTurnId(SESSION, 1),
      `${chatTurnId(SESSION, 1)}:${cardKey}`,
      cardIndex,
      { instrumentType: "stock", symbol: "600519.SH", interval: "1d" },
      {
        instrumentType: "stock", updatedAtMillis: 1785389247000, symbol: "600519.SH", name: "贵州茅台",
        price: decimal("1438.20"), change: decimal("12.40"), changePercent: decimal("0.87"), previousClose: decimal("1425.80"),
        open: decimal("1426"), high: decimal("1445"), low: decimal("1420"), volume: decimal("2300"), turnover: decimal("3300"),
      },
      new Map<StockInterval, StockSeries>([["intraday", intraday], ["1d", candle], ["1w", candle], ["1mo", candle]]),
      1785389250000,
    );
    // 宿主记录的形状：轮次是序号，卡片 id 去掉轮次前缀，正文去掉了标识字段
    const put = (snapshot: ReturnType<typeof card>, payload: Record<string, unknown> = {}) => {
      const { schemaVersion, turnId, cardId, cardIndex, capturedAtMillis, quoteUpdatedAtMillis, ...body } = snapshot;
      return event("plugin:ftai/stock-card", {
        turn: 1, cardId: cardId.slice(turnId.length + 1), cardIndex, schemaVersion, capturedAtMillis, quoteUpdatedAtMillis, snapshot: { ...body, ...payload },
      }, 300);
    };
    const first = card("text-0:0", 0);
    const log = [
      turnStart(1),
      user("看看茅台"),
      assistant(1, [{ type: "text", text: "行情如下" }]),
      turnEnd(1, { kind: "completed" }),
      turnStart(2),
      user("谢谢"),
      assistant(2, [{ type: "text", text: "不客气" }]),
      turnEnd(2, { kind: "completed" }),
      put(card("text-0:1", 1)),
      put(first),
      put(first, { quote: { ...first.quote, price: "1" } }),
      put(card("text-0:2", 2), { quote: "broken" }),
    ];
    const assistants = messagesFromSessionEvents(SESSION, "/w", log).filter((message) => message.role === "assistant");
    expect(assistants[0]?.stockCardSnapshotVersion).toBe(1);
    expect(assistants[0]?.stockCardSnapshots?.map((entry) => entry.cardId)).toEqual([`${chatTurnId(SESSION, 1)}:text-0:0`, `${chatTurnId(SESSION, 1)}:text-0:1`]);
    expect(assistants[0]?.stockCardSnapshots?.[0]?.quote.price).toBe(first.quote.price);
    expect(assistants[0]?.stockCardSnapshots?.[0]?.turnId).toBe(chatTurnId(SESSION, 1));
    expect(assistants[1]?.stockCardSnapshots).toBeUndefined();

    const forked = messagesFromSessionEvents("session-fork", "/w", log).filter((message) => message.role === "assistant");
    expect(forked[0]?.stockCardSnapshots?.map((entry) => [entry.turnId, entry.cardId])).toEqual([
      [chatTurnId("session-fork", 1), `${chatTurnId("session-fork", 1)}:text-0:0`],
      [chatTurnId("session-fork", 1), `${chatTurnId("session-fork", 1)}:text-0:1`],
    ]);
  });
});

describe("还原的历史与内存里的消息合并", () => {
  const message = (id: string, turnId?: string): Message => ({ id, sessionId: SESSION, role: "assistant", content: id, createdAt: 0, ...(turnId ? { turnId } : {}) });

  it("内存里有的轮次以内存为准，只在内存里的提示条接在后面", () => {
    const history = [message("h-user-1", "t1"), message("h-asst-1", "t1"), message("h-user-2", "t2"), message("h-asst-2", "t2")];
    const current = [message("m-user-2", "t2"), message("m-asst-2", "t2"), message("note")];
    expect(mergeRestoredHistory(history, current).map((item) => item.id)).toEqual(["h-user-1", "h-asst-1", "m-user-2", "m-asst-2", "note"]);
  });

  it("内存里没有消息时直接用还原的历史", () => {
    const history = [message("h-1", "t1")];
    expect(mergeRestoredHistory(history, [])).toBe(history);
  });

  it("反复重读历史，手动压缩与 Goal 提示都不重复、不换位置", () => {
    const history = messagesFromSessionEvents(SESSION, "/w", [
      event("goal/change", { kind: "goal/change", version: 1, operation: "create", goal: { id: "goal-a", objective: "把测试跑通" }, roundsStarted: 0 }),
      turnStart(1),
      user("一"),
      assistant(1, [{ type: "text", text: "答一" }]),
      turnEnd(1, { kind: "completed" }),
      event("compaction/start", { compactionId: "k1", sourceCommandId: "cmd-1", turn: null }),
      event("compaction/end", { compactionId: "k1", sourceCommandId: "cmd-1", turn: null }),
      // 插件发起的压缩没有命令
      event("compaction/end", { compactionId: "k2", turn: null }),
      turnStart(2),
      user("二"),
      assistant(2, [{ type: "text", text: "答二" }]),
      turnEnd(2, { kind: "completed" }),
    ]);
    const once = mergeRestoredHistory(structuredClone(history), history);
    expect(mergeRestoredHistory(structuredClone(history), once)).toEqual(history);
  });

  it("实时压缩过的对话重读历史时，那次压缩只留内存里的一条", () => {
    const history = messagesFromSessionEvents(SESSION, "/w", [
      event("compaction/start", { compactionId: "k1", sourceCommandId: "cmd-1", turn: null }),
      event("compaction/end", { compactionId: "k1", sourceCommandId: "cmd-1", turn: null }),
    ]);
    const live = message("m-live", compactionTurnId(SESSION, "cmd-1"));
    expect(mergeRestoredHistory(history, [live])).toEqual([live]);
  });

  it("顺序以宿主为准：内存里没有的轮次按历史的位置插入，只在内存里的留在原来的两条之间", () => {
    const history = [message("h-1", "t1"), message("h-2", "t2"), message("h-3", "t3"), message("h-4", "t4")];
    const current = [message("m-1", "t1"), message("note"), message("m-3", "t3"), message("sending")];
    expect(mergeRestoredHistory(history, current).map((item) => item.id)).toEqual(["m-1", "h-2", "note", "m-3", "h-4", "sending"]);
  });
});
