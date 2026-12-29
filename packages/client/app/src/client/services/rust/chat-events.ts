/**
 * 把宿主的会话事件（session-events.ts）翻译成现有界面消费的 `ChatStreamEvent`，stores 与组件不感知后端。
 *
 * 输入是宿主推来的记录（{@link RunEntry}）：新的持久事件，或流式中的临时块（`assistant/live-chunk`）。
 * 临时块直接翻译成增量文本；这一步的模型输出落盘（`assistant/message`）时只补发临时块没覆盖到的尾部，避免重复。
 *
 * 翻译的是宿主的一段运行：起点之后的每一轮都翻译，轮与轮之间各自以 `turn-started` 开始、以终态结束。
 * 补齐时把窗口里已有的事件当作一次 `append` 交进来，其中已落盘的模型输出（`assistant/message`）整段翻译。
 * 宿主为用户显式调用的 Skill 注入的消息紧跟在用户消息之后，所以用户消息等到下一个别的事件才发出，
 * 带上这些 Skill 的名字（与 chat-history.ts 的还原一致）。
 */
import { DENIAL_LIMIT_REASON as GUARDIAN_DENIAL_LIMIT } from "@/types/host/guardian";
import type { McpAppResultMeta } from "@/types/host/mcp";
import type { FtshareAuthMode, FtshareLimitKind, FtshareLimitNotice } from "@/types/host/data-sources";
import type { ChatRequestUsage, ChatStreamEvent, DroppedMessage } from "@/services/chat.service";
import type { ChatGoal, ChatItem, ChatTodo, JsonValue, LocalizedText, ToolInputStreamState, TurnUsage } from "@/types";
import { failureError, messageBlocked, type ChatErrorInfo } from "@/lib/chat-error";
import { isLocalizedText } from "@/lib/localized-text";
import { logger } from "@/lib/logger";
import { browserScreenshotAttachmentUrl } from "@/lib/chat-browser-activity";
import { dataToolKindOfName, isSubAgentToolName } from "@/lib/chat-task";
import { SHOW_WIDGET_TOOL_NAME, VISUALIZE_MCP_SERVER, VISUALIZE_RESOURCE_URI } from "@/lib/mcp-app-host";
import { PartialToolArgsScanner } from "@/lib/partial-json-tool";
import { parsePartialWidgetArgs } from "@/lib/partial-json-widget";
import { BROWSER_AGENT_PAGE_TOOLS, BROWSER_AGENT_TAB_TOOLS, BROWSER_AGENT_TOOL_NAMESPACE, BROWSER_CHROME_ONLY_TOOLS } from "@shared/browser/agent/browser-agent-contract";
import { chatTurnId } from "@/services/chat.service";
import { spliceInbox, type PendingMessage, type SubmittedMessage } from "./inbox-splice";
import { userInputFromPrompt } from "./prompt-content";
import type { GoalView, TodoItem } from "./protocol";
import type { ContentBlock, GoalChange, SessionEvent, StreamChunk, TokenUsage } from "./session-events";
import type { DeliveredPosition } from "./stream-consumer";
import { turnOutputOf } from "./turn-outputs";

/** 流式中的临时块：一段模型输出的增量（`session.follow` 的 `chunk`），不落盘；落盘的是同一轮、同一步的 `assistant/message`。 */
export interface LiveChunkEvent {
  type: "assistant/live-chunk";
  seq: number;
  time: number;
  data: { attemptId: string; turn: number; step: number; chunk: StreamChunk };
}

/** 交给翻译器的一条记录：持久事件，或临时块。 */
export type RunEntry = { type: "event"; event: SessionEvent } | { type: "transient"; event: LiveChunkEvent };

/** 以命令执行卡片展示的工具（审批卡片也按命令显示）；其余工具用通用工具卡片。 */
export const COMMAND_TOOLS: ReadonlySet<string> = new Set(["bash", "pwsh"]);

/** 向用户提问的工具：问题以提问卡片呈现，不另显示工具卡片。 */
export const ASK_USER_TOOL = "ask_user_question";

/** 模型新建对话的工具（宿主插件 sessions）。 */
export const CHAT_CREATE_TOOL = "chat_create";

/**
 * 把本机文件交给用户的工具（宿主插件 sessions）：显示成 main 的应用内工具项（命名空间 ftai_app），
 * 图片与文件卡片由 SendFileBlock 按参数与结果里的 JSON 画。
 */
const SEND_FILE_TOOL = "send_file";
const APP_TOOL_NAMESPACE = "ftai_app";

/** 写待办清单的工具：参数是整份清单，显示成待办清单卡片。 */
const TODO_TOOL = "todo_write";

/** 联网搜索工具（搜索由 Rust 宿主的 web-search 插件执行）：显示成联网搜索卡片。 */
const WEB_SEARCH_TOOL = "web_search";

/**
 * 浏览器工具（宿主插件 browser）：显示成旧版的浏览器活动项（命名空间 ftai_browser），
 * 折叠行、截图与「只显示结果」的卡片照用；工具名沿用旧版，历史里导入的旧调用也是这一种。
 */
const BROWSER_TOOLS: ReadonlySet<string> = new Set([
  ...Object.keys(BROWSER_AGENT_PAGE_TOOLS), ...BROWSER_AGENT_TAB_TOOLS, ...BROWSER_CHROME_ONLY_TOOLS,
]);

/** 事件是 Goal 变化时返回它的内容。 */
export function goalChangeOf(event: SessionEvent): GoalChange | undefined {
  return event.type === "goal/change" ? event.data : undefined;
}

/** 宿主的 Goal 换成界面的。 */
export function chatGoal(view: GoalView): ChatGoal {
  return {
    id: view.id,
    revision: view.revision,
    objective: view.objective,
    phase: view.phase,
    ...(view.blockedReason === undefined ? {} : { blockedReason: view.blockedReason.message }),
    roundsStarted: view.roundsStarted,
    maxRounds: view.maxGoalRounds,
    armed: view.activation === "armed",
  };
}

/** 父会话里一个子 agent 的建立（`subagent/catalog` 事件）中界面用到的部分：子会话 id 与委派时的描述。 */
export interface SubAgentStart {
  sessionId: string;
  label?: string;
}

/**
 * 事件是父会话记下的子 agent 建立时返回它，按结构读取。
 */
export function subAgentStartOf(event: SessionEvent): SubAgentStart | undefined {
  if (event.type !== "subagent/catalog") return undefined;
  const data = event.data;
  if (typeof data.childId !== "string") return undefined;
  return { sessionId: data.childId, ...(typeof data.label === "string" && data.label !== "" ? { label: data.label } : {}) };
}

/** 一次工具调用：名称、模型给出的参数原文与开始时间，以及插件工具给的卡片视图。 */
export interface ToolCallRecord {
  name: string;
  args: string;
  startedAt: number;
  view?: ToolCardView;
  /** 仅普通工具在 `tool-call-delta` 阶段存在；持久 `tool/call` 到达后清除。 */
  streamingInput?: ToolInputStreamState;
  /** 普通工具流式阶段已解析出的顶层短字段（路径、命令说明等）。 */
  partialArgs?: Record<string, JsonValue>;
}

/** 插件工具给的卡片视图里界面用的部分：标题与展开时看到的结果。其余的卡片（diff、search 等）按通用卡片显示，同 0.12 不支持这些卡片的界面。 */
export interface ToolCardView {
  title?: string | LocalizedText;
  output?: string;
}

/**
 * 工具卡片视图的插件记录（宿主在 tool/call 之后、tool/result 之前写下，见 crates/agent 的 tool_hooks）：哪次调用、给的视图。不是这种记录、
 * 视图的样子不对时为 undefined；格式归写它的工具所有，这里只按结构取。
 */
export function toolViewOf(event: SessionEvent): { callId: string; view: ToolCardView } | undefined {
  if (event.type !== "plugin:tool-view/call" && event.type !== "plugin:tool-view/result") return undefined;
  const data = event.data;
  if (typeof data.callId !== "string" || typeof data.view !== "object" || data.view === null) return undefined;
  const view = data.view as { title?: unknown; displayTitle?: unknown; card?: unknown; content?: unknown; output?: unknown };
  // 工具给了中英两份标题时用它，显示时才按界面语言取；历史里的卡片也跟着切换语言
  const title = isLocalizedText(view.displayTitle) ? view.displayTitle : typeof view.title === "string" ? view.title : undefined;
  const output = view.card === "terminal" ? view.output : Array.isArray(view.content) && view.card === "generic" ? textOf(view.content as ContentBlock[], "text") : undefined;
  return {
    callId: data.callId,
    view: {
      ...title === undefined ? {} : { title },
      ...typeof output === "string" ? { output } : {},
    },
  };
}

/** `exec`（Code Mode）内部真实发起的子工具调用记录（`plugin:code-mode/sub-call`，模型不可见，界面按普通工具卡片直接渲染）。 */
export function codeModeSubCallOf(event: SessionEvent): { callId: string; name: string; args: string } | undefined {
  const { type, data } = event as unknown as { type: string; data: { callId?: unknown; name?: unknown; arguments?: unknown } };
  if (type !== "plugin:code-mode/sub-call" || typeof data.callId !== "string" || typeof data.name !== "string") return undefined;
  return {
    callId: data.callId,
    name: data.name,
    args: typeof data.arguments === "string" ? data.arguments : "{}",
  };
}

/** `exec`（Code Mode）内部子工具调用的结算记录（`plugin:code-mode/sub-result`）。 */
export function codeModeSubResultOf(event: SessionEvent): { callId: string; name: string; result: Omit<ToolCallResult, "endedAt"> } | undefined {
  const { type, data } = event as unknown as {
    type: string;
    data: { callId?: unknown; name?: unknown; content?: unknown; isError?: unknown; errorCode?: unknown; meta?: unknown };
  };
  if (type !== "plugin:code-mode/sub-result" || typeof data.callId !== "string") return undefined;
  const rawBlocks = Array.isArray(data.content) ? (data.content as ContentBlock[]) : [];
  const blocks = rawBlocks.flatMap((block): ToolResultBlock[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    return block.type === "image" ? [{ type: "image", attachmentId: block.attachment.attachmentId }] : [];
  });
  return {
    callId: data.callId,
    name: typeof data.name === "string" ? data.name : "",
    result: {
      output: textOf(rawBlocks, "text"),
      blocks,
      failed: data.isError === true,
      ...(typeof data.errorCode === "string" && data.errorCode !== "" ? { errorCode: data.errorCode } : {}),
      ...(data.meta === undefined || data.meta === null ? {} : { meta: data.meta }),
    },
  };
}

/** 工具结果内容的一段：文字，或图片附件（浏览器截图要在对话里原样显示）。 */
export type ToolResultBlock = { type: "text"; text: string } | { type: "image"; attachmentId: string };

/** 工具调用的结果：输出正文、各段内容、是否失败、结束时间，以及工具自己写下的 `meta`（随事件落盘，格式归工具所有）。 */
export interface ToolCallResult {
  output: string;
  blocks: ToolResultBlock[];
  failed: boolean;
  endedAt: number;
  meta?: unknown;
  errorCode?: string;
}

/** 流式 show_widget 卡片的最短更新间隔（毫秒），与画布的 tool-input-partial 节流一致。 */
const STREAMED_WIDGET_INTERVAL_MS = 50;
/** 普通工具流式参数进度的常规刷新间隔（毫秒），避免高频 token 引发无谓重渲染。 */
const STREAMED_TOOL_INTERVAL_MS = 500;
/** 普通工具首次解析出路径/命令说明等短元信息时允许的更快刷新间隔（毫秒）。 */
const STREAMED_TOOL_META_INTERVAL_MS = 100;
/** 流式活性心跳的最短发射间隔（毫秒），用于 `block-start` 等无可见卡片时的保活。 */
const STREAM_HEARTBEAT_INTERVAL_MS = 1000;
/** 工具名尚未到达前暂存原始增量的防御上限（字符）。 */
const MAX_PENDING_RAW_CHARS = 4096;

interface StreamedToolCall {
  id: string;
  name: string;
  /** 只累积 show_widget 的参数；普通工具改由 scanner 增量扫描。 */
  args: string;
  /** 工具名尚未到达时的临时缓冲。 */
  pendingRaw: string;
  scanner?: PartialToolArgsScanner;
  startedAt: number;
  emitted: boolean;
  /** 上次发出卡片的墙钟时刻。 */
  emittedAt: number;
  /** 有还没发出卡片的增量。 */
  dirty: boolean;
  /** 后续工具调用开始后，本工具的参数已流完、正等待回复落盘后执行。 */
  frozen: boolean;
}

/** 「轮次:步骤」键：临时增量与落盘事件据此对上同一次模型调用。 */
function stepKey(turn: number, step: number): string {
  return `${String(turn)}:${String(step)}`;
}

function newAttempt(): StreamedAttempt {
  return { text: "", reasoning: "", reasoningSignaled: false, lastHeartbeatAt: 0, toolCalls: new Map() };
}

interface StreamedAttempt {
  text: string;
  reasoning: string;
  reasoningStartedAt?: number;
  reasoningSignaled: boolean;
  lastHeartbeatAt: number;
  toolCalls: Map<number, StreamedToolCall>;
}

/** 已记下、还没发出的用户消息：等宿主为它注入的 Skill 消息到齐。 */
interface PendingUser {
  seq: number;
  time: number;
  turn: number;
  blocks: readonly ContentBlock[];
  rpcId?: string;
  skills: string[];
}


/**
 * 分叉点：新会话保留的最后一个事件（含）。`after` 是这一轮的结束，连同紧跟其后的插件记录：行情卡片快照、中断的轮次
 * 补写的改动记录都在轮次结束之后才写，它们属于这一轮，分叉要带上（同旧版）；遇到别的事件就停，下一轮的输入不带进来。
 * `before` 是这一轮开始前的最后一个事件，即上一轮结束之后的单独事件（模型选择、标题等）也保留。
 * 找不到这一轮，或这一轮之前没有事件时为 undefined。
 */
export function forkSeq(events: readonly SessionEvent[], turn: number, at: "after" | "before"): number | undefined {
  const type = at === "after" ? "turn/end" : "turn/start";
  const index = events.findIndex((event) => event.type === type && (event as SessionEvent<"turn/start">).data.turn === turn);
  const boundary = events[index];
  if (boundary === undefined) return undefined;
  if (at === "before") return boundary.seq > 0 ? boundary.seq - 1 : undefined;
  let last = boundary;
  for (const event of events.slice(index + 1)) {
    if (!event.type.startsWith("plugin:")) break;
    last = event;
  }
  return last.seq;
}

export function textOf(content: readonly ContentBlock[], type: "text" | "reasoning"): string {
  let text = "";
  for (const block of content) {
    if (block.type === type) text += block.text;
  }
  return text;
}

/** 工具参数是模型给出的 JSON 文本；解析失败时原样当作字符串。 */
function parseArguments(raw: string): JsonValue {
  try {
    return JSON.parse(raw) as JsonValue;
  } catch {
    return raw;
  }
}

/** 命令行取自参数里的 `command`；参数不完整或不是对象时退回原始文本。 */
function commandOf(args: JsonValue, raw: string): string {
  if (typeof args === "object" && args !== null && !Array.isArray(args) && typeof args.command === "string") return args.command;
  return raw;
}

/** 模型给命令写的说明（`description` 参数）；没有或不是字符串时为 undefined，空白与是否可用由取标题时判断。 */
function descriptionOf(args: JsonValue): string | undefined {
  if (typeof args === "object" && args !== null && !Array.isArray(args) && typeof args.description === "string") return args.description;
  return undefined;
}

/** 宿主待办状态（`in_progress` 等）换成界面的写法；认不出的状态按待办处理。 */
function chatTodoStatus(status: unknown): ChatTodo["status"] {
  return status === "completed" ? "completed" : status === "in_progress" ? "inProgress" : "pending";
}

/** 宿主的待办清单（`todos` 投影，Rust 宿主的 `session.todos` 同形）换成界面的（状态名换成界面的写法）；没有清单时为空。 */
export function chatTodos(value: unknown): ChatTodo[] {
  return ((value as readonly TodoItem[] | null) ?? []).map((item) => ({
    content: item.content,
    status: chatTodoStatus(item.status),
  }));
}

/** todo_write 参数里的清单；认不出时返回 undefined，按通用工具卡片显示。 */
function todosOf(args: JsonValue): ChatTodo[] | undefined {
  if (typeof args !== "object" || args === null || Array.isArray(args) || !Array.isArray(args.todos)) return undefined;
  const todos: ChatTodo[] = [];
  for (const item of args.todos) {
    if (typeof item !== "object" || item === null || Array.isArray(item) || typeof item.content !== "string") continue;
    todos.push({ content: item.content, status: chatTodoStatus(item.status) });
  }
  return todos;
}

/** web_search 参数里的查询词（`queries`，一次可以有几条）；认不出时为空。 */
function searchQueriesOf(args: JsonValue): string[] {
  if (typeof args !== "object" || args === null || Array.isArray(args) || !Array.isArray(args.queries)) return [];
  return args.queries.filter((query): query is string => typeof query === "string" && query.trim() !== "");
}

/**
 * 带界面的 MCP 工具调用与内置 `show_widget` 在 `tool/result.meta` 里写下服务器、工具、界面地址与完整结果
 * （McpAppResultMeta）。meta 的格式归写它的工具所有，这里按工具名与结构认，认不出时按普通工具显示。
 */
function mcpAppMetaOf(toolName: string, meta: unknown): McpAppResultMeta | undefined {
  if ((!toolName.startsWith("mcp__") && toolName !== SHOW_WIDGET_TOOL_NAME) || typeof meta !== "object" || meta === null) return undefined;
  const value = meta as Partial<McpAppResultMeta>;
  const valid = typeof value.server === "string"
    && typeof value.tool === "string"
    && typeof value.resourceUri === "string"
    && typeof value.result === "object" && value.result !== null && Array.isArray(value.result.content);
  return valid ? value as McpAppResultMeta : undefined;
}

/**
 * 工具调用在界面上的卡片：浏览器工具与 send_file 用旧版的应用内工具项，bash / pwsh 用命令执行卡片，todo_write 用待办清单卡片，
 * 带界面的 MCP 工具用 MCP App 卡片（只有成功的调用宿主才写下界面信息），其余用通用工具卡片。
 * 宿主拒收的待办清单（内容为空、重复等）按通用工具卡片显示错误。实时流式与历史还原共用。
 * @param callId - 工具调用 id。
 * @param call - 调用记录。
 * @param cwd - 会话工作目录，命令卡片显示用。
 * @param result - 结果；还在运行时为 undefined。
 */
export function toolCardItem(sessionId: string, callId: string, call: ToolCallRecord, cwd: string, result: ToolCallResult | undefined): ChatItem {
  // 内置可视化在流式增量阶段就挂载画布，无需等 tool/result 才升级为 mcpToolCall；校验失败时在 result 到齐后回退为通用错误卡片。
  // 放在 parseArguments 之前：流式参数是半截 JSON，parsePartialWidgetArgs 自带完整 JSON 的快路径，不再多解析一遍。
  if (call.name === SHOW_WIDGET_TOOL_NAME && result === undefined) {
    return {
      type: "mcpToolCall",
      id: callId,
      server: VISUALIZE_MCP_SERVER,
      tool: SHOW_WIDGET_TOOL_NAME,
      status: "inProgress",
      arguments: parsePartialWidgetArgs(call.args),
      resourceUri: VISUALIZE_RESOURCE_URI,
      result: { content: [] },
      durationMs: null,
    };
  }
  // 普通工具仍在流式生成参数时，统一以轻量行形态呈现并携带 streamingInput 进度，
  // 避免 send_file / web_search / todo_write 在半截 JSON 阶段提前升级为残缺卡片。
  if (call.streamingInput !== undefined && result === undefined) {
    const partialArgs: JsonValue = call.partialArgs ?? {};
    if (COMMAND_TOOLS.has(call.name)) {
      const description = descriptionOf(partialArgs);
      return {
        type: "commandExecution",
        id: callId,
        command: commandOf(partialArgs, ""),
        ...(description === undefined ? {} : { displayTitle: description }),
        cwd,
        status: "inProgress",
        aggregatedOutput: null,
        durationMs: null,
        streamingInput: call.streamingInput,
      };
    }
    if (BROWSER_TOOLS.has(call.name)) {
      return {
        type: "dynamicToolCall",
        id: callId,
        namespace: BROWSER_AGENT_TOOL_NAMESPACE,
        tool: call.name,
        arguments: partialArgs,
        status: "inProgress",
        contentItems: null,
        success: null,
        durationMs: null,
        streamingInput: call.streamingInput,
      };
    }
    return {
      type: "toolCall",
      id: callId,
      tool: call.name,
      arguments: partialArgs,
      status: "inProgress",
      output: null,
      error: null,
      durationMs: null,
      streamingInput: call.streamingInput,
    };
  }
  const args = parseArguments(call.args);
  const durationMs = result === undefined ? null : Math.max(0, result.endedAt - call.startedAt);
  const status = result === undefined ? "inProgress" : result.failed ? "failed" : "completed";
  if (BROWSER_TOOLS.has(call.name)) {
    return {
      type: "dynamicToolCall",
      id: callId,
      namespace: BROWSER_AGENT_TOOL_NAMESPACE,
      tool: call.name,
      arguments: args,
      status,
      // 截图在前、说明在后（同宿主交给模型的顺序）；截图按附件读，见 browserScreenshotAttachmentUrl
      contentItems: result === undefined
        ? null
        : result.blocks.map((block) => (block.type === "text"
          ? { type: "inputText" as const, text: block.text }
          : { type: "inputImage" as const, imageUrl: browserScreenshotAttachmentUrl(sessionId, block.attachmentId) })),
      success: result === undefined ? null : !result.failed,
      durationMs,
    };
  }
  if (call.name === SEND_FILE_TOOL) {
    return {
      type: "dynamicToolCall",
      id: callId,
      namespace: APP_TOOL_NAMESPACE,
      tool: call.name,
      arguments: args,
      status,
      contentItems: result === undefined ? null : [{ type: "inputText", text: result.output }],
      success: result === undefined ? null : !result.failed,
      durationMs,
    };
  }
  const todos = call.name === TODO_TOOL && result?.failed !== true ? todosOf(args) : undefined;
  if (todos !== undefined) return { type: "todoList", id: callId, todos, status };
  const app = result?.failed === false ? mcpAppMetaOf(call.name, result.meta) : undefined;
  if (app !== undefined) {
    return {
      type: "mcpToolCall",
      id: callId,
      server: app.server,
      ...typeof app.pack === "string" ? { pack: app.pack } : {},
      tool: app.tool,
      status,
      arguments: args,
      resourceUri: app.resourceUri,
      result: app.result,
      durationMs,
    };
  }
  // 同旧版显示「已搜索网页」与查询词；失败时用通用工具卡片，才看得到原因
  if (call.name === WEB_SEARCH_TOOL && result?.failed !== true) {
    const queries = searchQueriesOf(args);
    const results = searchResultsOf(result?.meta);
    return { type: "webSearch", id: callId, query: queries.join(" · "), queries, ...(results.length ? { results } : {}) };
  }
  if (COMMAND_TOOLS.has(call.name)) {
    // 非零的 shell 退出仍是正常工具结果；界面须读取退出码，而不能仅按 isError 判断命令成功。
    // ABORTED 是工具流水线的中止标识，独立于失败显示；实时与落盘历史都走这里。
    const aborted = result?.errorCode === "ABORTED";
    const exitCode = result?.output.match(/(?:^|\n)\[exit code: (-?\d+)\]\s*$/)?.[1];
    const description = descriptionOf(args);
    return {
      type: "commandExecution",
      id: callId,
      command: commandOf(args, call.args),
      ...(description === undefined ? {} : { displayTitle: description }),
      cwd,
      status: aborted ? "completed" : exitCode !== undefined && Number(exitCode) !== 0 ? "failed" : status,
      ...(aborted ? { aborted: true } : {}),
      aggregatedOutput: result?.output ?? null,
      durationMs,
    };
  }
  const createdSessionId = call.name === CHAT_CREATE_TOOL && result?.failed === false ? createdSessionOf(result.meta) : undefined;
  const subAgentSessionId = isSubAgentToolName(call.name) && result?.failed === false ? subAgentSessionOf(result.meta, result.output) : undefined;
  const ftshareLimit = dataToolKindOfName(call.name) === "query" && result?.failed === false ? ftshareLimitOf(result.meta) : undefined;
  // 通用工具也可以返回图片（如 documents_read）；实时推送与历史恢复必须保留同一组宿主附件。
  const resultImages = result?.blocks.flatMap((block) => block.type === "image"
    ? [{ sessionId, attachmentId: block.attachmentId }]
    : []) ?? [];
  return {
    type: "toolCall",
    id: callId,
    tool: call.name,
    arguments: args,
    status,
    output: (result?.failed === false ? call.view?.output ?? dataToolDisplayOf(call.name, result.meta) : undefined) ?? result?.output ?? null,
    ...(resultImages.length ? { resultImages } : {}),
    error: result?.failed === true ? { message: result.output } : null,
    durationMs,
    ...(createdSessionId === undefined ? {} : { createdSessionId }),
    ...(subAgentSessionId === undefined ? {} : { subAgentSessionId }),
    ...(ftshareLimit === undefined ? {} : { ftshareLimit }),
    ...(call.view?.title === undefined ? {} : { displayTitle: call.view.title }),
    ...(result?.meta === undefined ? {} : { meta: result.meta as JsonValue }),
  };
}

/** 搜到的网页：宿主插件 web-search 写在 `tool/result.meta.sources`，同一份也在给模型的文本里。 */
function searchResultsOf(meta: unknown): { url: string; title?: string }[] {
  const sources = typeof meta === "object" && meta !== null ? (meta as { sources?: unknown }).sources : undefined;
  if (!Array.isArray(sources)) return [];
  return sources.flatMap((source: { url?: unknown; title?: unknown }) => typeof source?.url === "string"
    ? [{ url: source.url, ...typeof source.title === "string" ? { title: source.title } : {} }]
    : []);
}

/**
 * 委派建出的子 agent 会话 id：宿主写在 `tool/result.meta.sessionId`，不给模型。之前的会话（含 0.12 写下的）没有这个 meta，
 * 从当时写给模型的结果「started subagent <id>」里取：那段文字已经落盘、不会再变，新会话只认 meta。
 */
export function subAgentSessionOf(meta: unknown, output: string): string | undefined {
  return createdSessionOf(meta) ?? /^started subagent (\S+)$/.exec(output.trim())?.[1];
}

const FTSHARE_LIMIT_KINDS: ReadonlySet<string> = new Set<FtshareLimitKind>(["quotaLimit", "burstRateLimit", "routeNotAllowed"]);
const FTSHARE_AUTH_MODES: ReadonlySet<string> = new Set<FtshareAuthMode>(["accountKey", "manualKey", "unauthenticatedSignedOut", "unauthenticatedSignedIn"]);

/**
 * FTShare 网关拒绝 `data_query` 的提示：宿主插件 data-sources 写在 `tool/result.meta.ftshareLimit`，不给模型。实时与落盘历史
 * 都走这里；种类、鉴权来源或状态码认不出（更新的宿主加了新取值）时整条不认，可选的数值不是非负整数时只丢那一项。
 */
function ftshareLimitOf(meta: unknown): FtshareLimitNotice | undefined {
  const value = typeof meta === "object" && meta !== null ? (meta as { ftshareLimit?: unknown }).ftshareLimit : undefined;
  if (typeof value !== "object" || value === null) return undefined;
  const { kind, authMode, status, gatewayCode, retryAfterSeconds, rateLimit } = value as Record<string, unknown>;
  if (typeof kind !== "string" || !FTSHARE_LIMIT_KINDS.has(kind) || typeof authMode !== "string" || !FTSHARE_AUTH_MODES.has(authMode)) return undefined;
  if (typeof status !== "number" || !Number.isInteger(status)) return undefined;
  const count = (field: unknown) => typeof field === "number" && Number.isInteger(field) && field >= 0 ? field : undefined;
  const retry = count(retryAfterSeconds), limit = count(rateLimit);
  return {
    kind: kind as FtshareLimitKind,
    authMode: authMode as FtshareAuthMode,
    status,
    ...(typeof gatewayCode === "string" && gatewayCode !== "" ? { gatewayCode } : {}),
    ...(retry === undefined ? {} : { retryAfterSeconds: retry }),
    ...(limit === undefined ? {} : { rateLimit: limit }),
  };
}

/** `chat_create` 建出的对话 id：宿主插件 sessions 写在 `tool/result.meta.sessionId`，不给模型。 */
function createdSessionOf(meta: unknown): string | undefined {
  if (typeof meta !== "object" || meta === null) return undefined;
  const sessionId = (meta as { sessionId?: unknown }).sessionId;
  return typeof sessionId === "string" && sessionId !== "" ? sessionId : undefined;
}

/**
 * 数据工具给用户展开看的内容（读到的文档、查询回来的数据）：宿主插件 data-sources 写在 `tool/result.meta.display` 里，
 * 不占模型的上下文（同旧版的轨迹条目）。不是数据工具、或没有写时为 undefined，用给模型的结果。
 */
function dataToolDisplayOf(toolName: string, meta: unknown): string | undefined {
  if (dataToolKindOfName(toolName) === null || typeof meta !== "object" || meta === null) return undefined;
  const display = (meta as { display?: unknown }).display;
  return typeof display === "string" ? display : undefined;
}

/** 宿主投递给父会话的一条子 agent 消息：回报（`message`）或结束通知（`settled`）。 */
export interface SubAgentNote {
  event: "message" | "settled";
  subAgentSessionId: string;
  /** 回报的内容（去掉宿主加的「Agent … sent a message: 」前缀）；结束通知为空。 */
  text: string;
}

/**
 * 用户消息是子 agent 的回报（来源 `agent-message`）或结束通知（`subagent-settled`）时返回它，来源按结构读取。
 * 结束通知的正文是宿主写给模型的英文说明，界面只显示一行提示。
 */
export function subAgentNoteOf(event: SessionEvent<"user/message">): SubAgentNote | undefined {
  const source = event.data.source as { kind: string; senderSessionId?: unknown };
  if (typeof source.senderSessionId !== "string") return undefined;
  if (source.kind === "subagent-settled") return { event: "settled", subAgentSessionId: source.senderSessionId, text: "" };
  if (source.kind !== "agent-message") return undefined;
  const prefix = `Agent ${source.senderSessionId} sent a message: `;
  const text = textOf(event.data.content, "text");
  return { event: "message", subAgentSessionId: source.senderSessionId, text: (text.startsWith(prefix) ? text.slice(prefix.length) : text).trim() };
}

/** 用户消息在界面上的 id：实时与历史还原一致，补齐时据此不重复添加。 */
export function userItemId(seq: number): string {
  return `user:${String(seq)}`;
}

/** 子 agent 消息的提示行在界面上的 id：实时与历史还原一致，补齐时据此不重复添加。 */
export function subAgentNoteId(seq: number): string {
  return `subagent-note:${String(seq)}`;
}

/** 定时任务投递来的一条提醒：任务 id 与它的指令。 */
export interface ScheduleReminder {
  scheduleId: string;
  prompt: string;
}

/**
 * 读出宿主投递的定时提醒里的任务与指令。提醒是写给模型的固定格式（宿主插件 schedule 的
 * `renderReminderFraming` 与 `renderRecurringReminderBatchFraming`）：一次性任务每条一行 JSON 字段，
 * 同一会话里同时到点的重复任务合成一条，`reminders_json` 是它们的数组。
 * @returns 提醒里的任务；不是这两种格式时为空数组。
 */
export function scheduleRemindersOf(text: string): ScheduleReminder[] {
  const lines = text.split("\n");
  const field = (name: string): unknown => {
    const line = lines.find((candidate) => candidate.startsWith(`${name}: `));
    if (line === undefined) return undefined;
    try {
      return JSON.parse(line.slice(name.length + 2)) as unknown;
    } catch {
      return undefined;
    }
  };
  if (lines[0] === "[SCHEDULE REMINDER]") {
    const scheduleId = field("schedule_id_json");
    const prompt = field("reminder_prompt_json");
    return typeof scheduleId === "string" && typeof prompt === "string" ? [{ scheduleId, prompt }] : [];
  }
  if (lines[0] === "[SCHEDULE REMINDER BATCH]") {
    const batch = field("reminders_json");
    if (!Array.isArray(batch)) return [];
    return batch.flatMap((item: { schedule_id?: unknown; reminder_prompt?: unknown }) => (
      typeof item?.schedule_id === "string" && typeof item.reminder_prompt === "string"
        ? [{ scheduleId: item.schedule_id, prompt: item.reminder_prompt }]
        : []
    ));
  }
  return [];
}

/** 用户消息是定时任务投递的提醒（来源 `schedule`）时返回其中的任务；宿主把它当作这一轮的输入，界面显示成一行提示。 */
export function scheduleNoteOf(event: SessionEvent<"user/message">): ScheduleReminder[] | undefined {
  if ((event.data.source as { kind: string }).kind !== "schedule") return undefined;
  return scheduleRemindersOf(textOf(event.data.content, "text"));
}

/** Orchestrator 模式的一次交接。 */
export interface OrchestratorNote {
  form: "handoff" | "handback";
  /** 交回时执行模型的报告；交出时为空（交出的内容在 `exit_plan_mode` 那一行里，不在这里重复）。 */
  text: string;
}

/**
 * 用户消息是 Orchestrator 模式的交接（来源 `orchestrator`）时返回它。正文是宿主写给模型的英文说明，界面只取交回消息里
 * `<report>` 包着的报告；宿主要求交回的消息（见 {@link isOrchestratorReviewRequest}）与压缩后重发的计划不显示。
 */
export function orchestratorNoteOf(event: SessionEvent<"user/message">): OrchestratorNote | undefined {
  const source = event.data.source as { kind: string; form?: unknown };
  if (source.kind !== "orchestrator") return undefined;
  if (source.form === "handoff") return { form: "handoff", text: "" };
  if (source.form !== "handback") return undefined;
  const report = /<report>\n([\s\S]*)\n<\/report>/.exec(textOf(event.data.content, "text"));
  return { form: "handback", text: report?.[1] ?? "" };
}

/**
 * 用户消息是宿主要求执行模型交回（定期复查到期，或执行中用户发来了消息）。它不单独显示，也不把这一轮的输出切段，
 * 只让随后的那次交回标成「按要求」。
 */
export function isOrchestratorReviewRequest(event: SessionEvent<"user/message">): boolean {
  const source = event.data.source as { kind: string; form?: unknown };
  return source.kind === "orchestrator" && source.form === "review-request";
}

/** 交接提示行在界面上的 id：实时与历史还原一致，补齐时据此不重复添加。 */
export function orchestratorNoteId(seq: number): string {
  return `orchestrator-note:${String(seq)}`;
}

/** 定时提醒的提示行在界面上的 id：实时与历史还原一致，补齐时据此不重复添加。 */
export function scheduleNoteId(seq: number): string {
  return `schedule-note:${String(seq)}`;
}

/** 一轮的结局：完成、出错或被中断，或用户停止。 */
export type TurnOutcome = "completed" | "failed" | "stopped";

/**
 * 投递进会话的一条消息（定时任务的提醒）引起的那一轮的结局。消息在轮次里记下，那一轮的 `turn/end` 给出结局；
 * 消息等在队列里时还没有轮次，归到它之后开始的那一轮。
 * @returns 结局；消息还没出现或那一轮还没结束时为 undefined。
 */
export function deliveredTurnOutcome(events: readonly SessionEvent[], messageId: string): TurnOutcome | undefined {
  let turn: number | undefined;
  let found = false;
  let target: number | undefined;
  for (const event of events) {
    if (event.type === "turn/start") {
      turn = event.data.turn;
      if (found && target === undefined) target = turn;
    } else if (event.type === "user/message" && !found && event.data.id === messageId) {
      found = true;
      target = turn;
    } else if (event.type === "turn/end" && target !== undefined && event.data.turn === target) {
      const reason = event.data.reason;
      if (reason.kind === "aborted" || reason.kind === "interrupted") return interruptionCause(reason) === "user" ? "stopped" : "failed";
      return reason.kind === "completed" ? "completed" : "failed";
    } else if (event.type === "turn/end" && event.data.turn === turn) {
      turn = undefined;
    }
  }
  return undefined;
}

/** 宿主为用户显式调用的 Skill 注入的消息来源（`skill-invocation`，宿主侧 apps/rust-host/plugins/skills）。 */
export function invokedSkillName(source: { kind: string }): string | undefined {
  if (source.kind !== "skill-invocation") return undefined;
  const name = (source as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
}

/** 手动命令的实时结果和压缩记录共用错误模型。旧会话可能存有整页网关 HTML，不带到界面或复制详情里。 */
export function compactionError(event: SessionEvent<"compaction/end" | "command/done">): Extract<ChatErrorInfo, { type: "compaction" }> {
  const { errorCode, status } = event.data;
  const text = (event.type === "command/done" ? event.data.text : event.data.error)?.trim() ?? "";
  return {
    type: "compaction",
    message: /^<|<(?:!doctype\s+html|html|head|body|title)\b/i.test(text) ? "" : text,
    ...(errorCode === undefined ? {} : { code: errorCode }),
    ...(status === undefined ? {} : { status }),
  };
}

/** 手动压缩已有独立的终态错误卡片；自动压缩只在工具行里说明失败原因，不中止所在轮次。 */
export function compactionItem(event: SessionEvent<"compaction/start" | "compaction/end">): Extract<ChatItem, { type: "contextCompaction" }> {
  const failed = event.type === "compaction/end" && (event.data.error !== undefined || event.data.errorCode !== undefined);
  return {
    type: "contextCompaction",
    id: event.data.compactionId,
    status: event.type === "compaction/start" ? "inProgress" : failed ? "failed" : "completed",
    error: failed && event.data.turn !== null ? compactionError(event) : null,
  };
}

/**
 * 宿主记的这一轮的中断原因：用户停止（任何客户端的停止、暂停 Goal 等）、自动审批拒绝过多，或达到单次输出上限；
 * 不是中断、或是别的原因中断时为 undefined。
 */
export function interruptionCause(reason: SessionEvent<"turn/end">["data"]["reason"]): "user" | "autoReviewLimit" | "maxTokens" | undefined {
  if (reason.kind === "max-tokens") return "maxTokens";
  if (reason.kind !== "aborted") return undefined;
  if (reason.reason.kind === "user") return "user";
  return reason.reason.kind === "hook" && reason.reason.reason === GUARDIAN_DENIAL_LIMIT ? "autoReviewLimit" : undefined;
}

/** 工具结果事件里的输出正文、各段内容、成败与工具写下的 meta。 */
export function toolResultOf(event: SessionEvent<"tool/result">): Omit<ToolCallResult, "endedAt"> {
  const blocks = event.data.message.content.flatMap((block): ToolResultBlock[] => {
    if (block.type === "text") return [{ type: "text", text: block.text }];
    return block.type === "image" ? [{ type: "image", attachmentId: block.attachment.attachmentId }] : [];
  });
  return {
    output: textOf(event.data.message.content, "text"),
    blocks,
    failed: event.data.message.isError === true || event.data.error !== undefined,
    ...(event.data.error?.code === undefined ? {} : { errorCode: event.data.error.code }),
    ...(event.data.meta === undefined ? {} : { meta: event.data.meta }),
  };
}

/**
 * 一次请求的用量，按旧版埋点的口径：输入含缓存命中与缓存写入（宿主报的各项互不包含）。
 * 适配器没报总数时按输入加输出算。
 */
export function requestUsageOf(usage: TokenUsage): ChatRequestUsage {
  const inputTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return {
    totalTokens: usage.totalTokens ?? inputTokens + usage.outputTokens,
    inputTokens,
    cachedInputTokens: usage.cacheReadTokens ?? 0,
  };
}

/** 一步回复报的用量：`usage`；0.12 有的版本只记在流式记录里，取最后一个用量块（同宿主 catalog.rs 的 `usage_of`）。 */
function replyUsage(data: SessionEvent<"assistant/message">["data"]): TokenUsage | undefined {
  if (data.usage !== undefined) return data.usage;
  const chunk = [...(data.stream ?? [])].reverse().find((record) => record.type === "chunk" && record.chunk?.type === "usage")?.chunk;
  return chunk?.type === "usage" ? chunk.usage : undefined;
}

/**
 * 把一个事件计入这一轮的模型与用量：每一步的回复，与轮次中自动压缩的摘要请求（同样耗 token）；其余事件原样返回。
 * 模型按首次用到的顺序去重；用量逐次相加，输入含缓存命中（同 {@link requestUsageOf}）。失败的请求宿主不记用量，不在其中。
 * 调用方只交这一轮里的事件。
 */
export function addTurnUsage(total: TurnUsage | undefined, event: SessionEvent): TurnUsage | undefined {
  let call: { provider?: unknown; model?: unknown; usage?: TokenUsage };
  if (event.type === "assistant/message") {
    // 导入或旧版本写的回复可能没有来源
    const source = event.data.message.source as SessionEvent<"assistant/message">["data"]["message"]["source"] | undefined;
    call = { ...(source?.kind === "model" ? { provider: source.provider, model: source.model } : {}), usage: replyUsage(event.data) };
  } else if (event.type === "compaction/summary") {
    call = event.data;
  } else {
    return total;
  }
  let models = total?.models ?? [];
  const { provider, model, usage } = call;
  if (typeof provider === "string" && typeof model === "string" && model !== "" && !models.some((item) => item.providerName === provider && item.model === model)) {
    models = [...models, { providerName: provider, model }];
  }
  let tokens = total?.tokens;
  if (usage !== undefined) {
    const request = requestUsageOf(usage);
    tokens = {
      inputTokens: (tokens?.inputTokens ?? 0) + request.inputTokens,
      cachedInputTokens: (tokens?.cachedInputTokens ?? 0) + request.cachedInputTokens,
      outputTokens: (tokens?.outputTokens ?? 0) + usage.outputTokens,
    };
  }
  return models.length === 0 && tokens === undefined ? undefined : { models, ...(tokens === undefined ? {} : { tokens }) };
}

export class RunTranslator {
  /** 进行中的轮次；两轮之间为 undefined。 */
  private turn: number | undefined;
  /** 进行中这一轮的 turn/start 的 seq。 */
  private turnStartSeq: number | undefined;
  /** 这一轮走到过第一步。 */
  private stepped = false;
  /** 翻译到的最后一个持久事件。 */
  private lastSeq: number;
  private pendingUser: PendingUser | undefined;
  private readonly requestIds = new Set<string>();
  /** 进行中这一轮的 turn/start 时收件箱里的消息：从轮首补放时要从它接着算。 */
  private turnStartInbox: readonly PendingMessage[] = [];
  /** 离开了收件箱的消息；又放回来的去掉。 */
  private readonly gone = new Set<string>();
  /** 进行中这一轮认领的消息（不含用户删掉的）；又放回来的去掉。 */
  private readonly claimed = new Map<string, SubmittedMessage>();
  private readonly streamed = new Map<string, StreamedAttempt>();
  /** 每一步最近一次流式输出的模型调用：落盘的输出按轮次与步骤对上它，只补临时块没覆盖到的部分。 */
  private readonly attemptByStep = new Map<string, string>();
  private readonly calls = new Map<string, ToolCallRecord>();
  /**
   * 进行中这一轮的模型请求统计，轮次完成时随 `done` 交给埋点：落盘的回复数（成功的请求）、
   * 失败后重试的次数，以及最后一次成功请求的用量（旧版埋点报的就是最后一次请求的用量）。
   */
  private requests = 0;
  private retries = 0;
  private lastUsage: TokenUsage | undefined;
  /** 进行中这一轮用的模型与用量的合计，轮次结束时随终态交给界面。 */
  private usage: TurnUsage | undefined;
  /** Orchestrator：宿主要求过执行模型交回、还没交回；下一次交回标成「按要求」。 */
  private reviewRequested = false;

  /**
   * @param sessionId - 宿主的会话 id，也是界面上的会话 id。
   * @param afterSeq - 起点：只翻译 seq 大于它的持久事件。
   * @param cwd - 会话工作目录，命令卡片显示用。
   * @param inbox - 起点处收件箱里的消息：起点之前排队、之后才轮到的也要认得。
   */
  constructor(
    private readonly sessionId: string,
    afterSeq: number,
    private readonly cwd: string,
    private inbox: readonly PendingMessage[] = [],
  ) {
    this.lastSeq = afterSeq;
  }

  /** 翻译到的最后一个持久事件的 seq。 */
  get through(): number {
    return this.lastSeq;
  }

  /** 有一轮开始了还没结束。 */
  get turnOpen(): boolean {
    return this.turn !== undefined;
  }

  /** 翻译到的位置。交付停在一轮中间时，补放从这一轮的 turn/start 开始。 */
  get position(): DeliveredPosition {
    const inbox = this.turnStartSeq === undefined ? this.inbox : this.turnStartInbox;
    return {
      through: this.lastSeq,
      ...(this.turnStartSeq === undefined ? {} : { openTurnSeq: this.turnStartSeq }),
      ...(inbox.length === 0 ? {} : { inbox }),
    };
  }

  /**
   * 界面提交的这条消息宿主已经处理过：写进了对话，或从收件箱取走了。后者不一定写进对话：第一步开始之前被否决或失败的
   * 一轮会把它丢掉，只等它写进对话的话就永远等不到。
   */
  handled(requestId: string): boolean {
    return this.requestIds.has(requestId) || this.gone.has(requestId);
  }

  translate(entries: readonly RunEntry[]): ChatStreamEvent[] {
    const events: ChatStreamEvent[] = [];
    for (const entry of entries) this.entry(entry, events);
    // 中途跟随补放会一次性吃进一整批增量；批尾为仍在流式中的普通工具补发一次最新快照，避免漏掉累计进度。
    if (entries.length > 1) {
      for (const attempt of this.streamed.values()) {
        for (const tc of attempt.toolCalls.values()) {
          if (tc.name !== SHOW_WIDGET_TOOL_NAME && tc.name !== ASK_USER_TOOL && tc.emitted && tc.dirty) {
            this.emitStreamedTool(tc, events);
          }
        }
      }
    }
    return events;
  }

  /** 流异常中止前把已经收到、仍在等后续 Skill 事件合并的用户消息冲刷出来。 */
  flushPending(): ChatStreamEvent[] {
    const events: ChatStreamEvent[] = [];
    this.flushUser(events);
    return events;
  }

  private entry(entry: RunEntry, events: ChatStreamEvent[]): void {
    if (entry.type === "transient") {
      const { turn, step, attemptId, chunk } = entry.event.data;
      if (this.turn !== undefined && turn === this.turn) {
        this.flushUser(events);
        this.attemptByStep.set(stepKey(turn, step), attemptId);
        this.chunk(attemptId, chunk, entry.event.time, events);
      }
      return;
    }
    this.durable(entry.event, events);
  }

  /** `time` 是宿主推出这段增量的时刻：中途开始的跟随补放增量时，思考的开始时间仍是第一段推出的那一刻。 */
  private chunk(attemptId: string, chunk: StreamChunk, time: number, events: ChatStreamEvent[]): void {
    if (chunk.type !== "block-start" && chunk.type !== "text-delta" && chunk.type !== "reasoning-delta" && chunk.type !== "tool-call-delta") return;
    let attempt = this.streamed.get(attemptId);
    if (attempt === undefined) {
      attempt = newAttempt();
      this.streamed.set(attemptId, attempt);
    }
    if (chunk.type === "block-start") {
      if (chunk.blockType === "reasoning" && !attempt.reasoningSignaled) {
        attempt.reasoningSignaled = true;
        attempt.lastHeartbeatAt = Date.now();
        events.push({ type: "stream-activity", kind: "reasoning", startedAt: time });
      } else {
        this.emitStreamHeartbeat(attempt, events);
      }
      return;
    }
    if (chunk.type === "text-delta") {
      attempt.text += chunk.text;
      events.push({ type: "text-delta", itemId: `text:${attemptId}`, delta: chunk.text });
    } else if (chunk.type === "reasoning-delta") {
      attempt.reasoningStartedAt ??= time;
      attempt.reasoning += chunk.text;
      events.push({ type: "reasoning-delta", itemId: `reasoning:${attemptId}`, delta: chunk.text, startedAt: attempt.reasoningStartedAt });
    } else if (chunk.type === "tool-call-delta") {
      let tc = attempt.toolCalls.get(chunk.index);
      if (tc === undefined) {
        // 模型按顺序流出各个工具调用：下一个开始时，前一个的参数已经流完，补发合并掉的尾巴并冻结进度
        for (const previous of attempt.toolCalls.values()) {
          if (previous.name === SHOW_WIDGET_TOOL_NAME) {
            this.emitStreamedWidget(previous, events);
          } else if (previous.emitted && !previous.frozen) {
            previous.frozen = true;
            previous.dirty = true;
            this.emitStreamedTool(previous, events);
          }
        }
        tc = { id: chunk.id, name: chunk.name ?? "", args: "", pendingRaw: "", startedAt: time, emitted: false, emittedAt: 0, dirty: false, frozen: false };
        attempt.toolCalls.set(chunk.index, tc);
      } else {
        if (chunk.id !== "" && tc.id === "") tc.id = chunk.id;
        if (chunk.name !== undefined && chunk.name !== "" && tc.name === "") tc.name = chunk.name;
      }
      if (tc.name === SHOW_WIDGET_TOOL_NAME) {
        if (tc.pendingRaw !== "") {
          tc.args += tc.pendingRaw;
          tc.pendingRaw = "";
        }
        tc.args += chunk.argumentsDelta;
        if (tc.id === "") {
          this.emitStreamHeartbeat(attempt, events);
          return;
        }
        this.calls.set(tc.id, { name: tc.name, args: tc.args, startedAt: tc.startedAt });
        tc.dirty = true;
        // 每次出卡片都要把累积的参数整段重新解析，按墙钟合并：逐个增量出卡片是 O(n²)，中途跟随补放的一批增量也只出一次。
        // 合并掉的尾巴由下一个增量、下一个工具调用开始或持久的 tool/call 补上。
        if (!tc.emitted || Date.now() - tc.emittedAt >= STREAMED_WIDGET_INTERVAL_MS) this.emitStreamedWidget(tc, events);
        return;
      }
      if (tc.name === ASK_USER_TOOL) {
        this.emitStreamHeartbeat(attempt, events);
        return;
      }
      if (tc.name === "") {
        if (tc.pendingRaw.length < MAX_PENDING_RAW_CHARS) {
          tc.pendingRaw += chunk.argumentsDelta.slice(0, MAX_PENDING_RAW_CHARS - tc.pendingRaw.length);
        }
        this.emitStreamHeartbeat(attempt, events);
        return;
      }
      if (tc.scanner === undefined) {
        tc.scanner = new PartialToolArgsScanner(tc.name);
        if (tc.pendingRaw !== "") {
          tc.scanner.push(tc.pendingRaw);
          tc.pendingRaw = "";
        }
      }
      const { metadataChanged } = tc.scanner.push(chunk.argumentsDelta);
      if (tc.id === "") {
        this.emitStreamHeartbeat(attempt, events);
        return;
      }
      tc.dirty = true;
      const now = Date.now();
      const elapsed = now - tc.emittedAt;
      if (!tc.emitted || (metadataChanged && elapsed >= STREAMED_TOOL_META_INTERVAL_MS) || elapsed >= STREAMED_TOOL_INTERVAL_MS) {
        this.emitStreamedTool(tc, events);
        attempt.lastHeartbeatAt = now;
      } else {
        this.emitStreamHeartbeat(attempt, events);
      }
    }
  }

  /** 一次模型调用落盘：补发临时块没覆盖到的正文尾部，思考过程整段定稿，并清理被截断丢弃的流式工具占位。 */
  private settle(attemptId: string, event: SessionEvent<"assistant/message">, events: ChatStreamEvent[]): void {
    if (this.turn === undefined || event.data.turn !== this.turn) return;
    this.requests += 1;
    this.lastUsage = event.data.usage;
    this.usage = addTurnUsage(this.usage, event);
    this.attemptByStep.delete(stepKey(event.data.turn, event.data.step));
    const attempt: StreamedAttempt = this.streamed.get(attemptId) ?? newAttempt();
    this.streamed.delete(attemptId);
    const settledToolIds = new Set<string>();
    for (const block of event.data.message.content) {
      if (block.type === "tool-call") settledToolIds.add(block.id);
    }
    // 撞到 max_tokens 上限时，宿主会把参数被截断的 tool-call 整块丢掉而不发持久 tool/call；这里同步撤回对应的流式占位。
    for (const tc of attempt.toolCalls.values()) {
      if (tc.emitted && tc.id !== "" && !settledToolIds.has(tc.id)) {
        this.calls.delete(tc.id);
        events.push({ type: "tool-lifecycle", event: { stage: "discarded", id: tc.id } });
      }
    }
    const text = textOf(event.data.message.content, "text");
    const reasoning = textOf(event.data.message.content, "reasoning");
    if (reasoning.length > 0) {
      events.push({
        type: "reasoning-full",
        itemId: `reasoning:${attemptId}`,
        text: reasoning,
        startedAt: attempt.reasoningStartedAt,
        endedAt: event.time,
      });
    }
    // 流式文本是最终文本的前缀时只补尾部。宿主给中途开始的跟随补放这次调用的全部增量，不一致就是宿主那边出了错：
    // 以流式内容为准、不重复输出，记一条日志（不记正文）
    if (!text.startsWith(attempt.text)) {
      logger.warn("[RustHost] 流式正文不是落盘正文的前缀", { sessionId: this.sessionId, attemptId, streamed: attempt.text.length, settled: text.length });
    } else if (text.length > attempt.text.length) {
      events.push({ type: "text-delta", itemId: `text:${attemptId}`, delta: text.slice(attempt.text.length) });
    }
    if (text) events.push({ type: "text-settled", itemId: `text:${attemptId}`, seq: event.seq });
  }

  private durable(event: SessionEvent, events: ChatStreamEvent[]): void {
    if (event.seq <= this.lastSeq) return;
    this.lastSeq = event.seq;
    if (event.type === "user/message" && this.pendingUser !== undefined) {
      const skill = invokedSkillName(event.data.source);
      if (skill !== undefined) {
        this.pendingUser.skills.push(skill);
        return;
      }
    }
    this.flushUser(events);
    const presented = toolViewOf(event);
    if (presented !== undefined) {
      const call = this.calls.get(presented.callId);
      if (call !== undefined) {
        call.view = { ...call.view, ...presented.view };
        events.push({ type: "tool-lifecycle", event: { stage: "updated", item: this.toolItem(presented.callId, undefined) } });
      }
      return;
    }
    const subCall = codeModeSubCallOf(event);
    if (subCall !== undefined) {
      if (this.turn === undefined) return;
      this.calls.set(subCall.callId, {
        name: subCall.name,
        args: subCall.args,
        startedAt: event.time,
      });
      if (subCall.name !== ASK_USER_TOOL) {
        events.push({
          type: "tool-lifecycle",
          event: { stage: "started", item: this.toolItem(subCall.callId, undefined) },
        });
      }
      return;
    }
    const subResult = codeModeSubResultOf(event);
    if (subResult !== undefined) {
      if (this.turn === undefined) return;
      if (!this.calls.has(subResult.callId) && subResult.name) {
        this.calls.set(subResult.callId, { name: subResult.name, args: "{}", startedAt: event.time });
      }
      if (this.calls.get(subResult.callId)?.name !== ASK_USER_TOOL) {
        events.push({
          type: "tool-lifecycle",
          event: {
            stage: "completed",
            item: this.toolItem(subResult.callId, { ...subResult.result, endedAt: event.time }),
          },
        });
      }
      this.calls.delete(subResult.callId);
      return;
    }
    switch (event.type) {
      case "turn/start":
        this.turn = event.data.turn;
        this.turnStartSeq = event.seq;
        this.turnStartInbox = this.inbox;
        this.stepped = false;
        this.requests = 0;
        this.retries = 0;
        this.lastUsage = undefined;
        this.usage = undefined;
        events.push({ type: "turn-started", turnId: chatTurnId(this.sessionId, event.data.turn), operation: "turn" });
        break;
      case "agent/inbox/spliced": {
        const { pending, removed } = spliceInbox(this.inbox, event.data);
        this.inbox = pending;
        for (const message of removed) {
          this.gone.add(message.requestId);
          if (event.data.outcome !== "canceled") this.claimed.set(message.requestId, message);
        }
        for (const { requestId } of pending) {
          this.gone.delete(requestId);
          this.claimed.delete(requestId);
        }
        break;
      }
      case "step/start":
        this.stepped = true;
        break;
      case "user/message": {
        const source = event.data.source;
        const note = subAgentNoteOf(event);
        if (note !== undefined && this.turn !== undefined) {
          events.push({ type: "subagent-note", itemId: subAgentNoteId(event.seq), turnId: chatTurnId(this.sessionId, this.turn), ...note });
          break;
        }
        const reminders = scheduleNoteOf(event);
        if (reminders !== undefined && this.turn !== undefined) {
          events.push({ type: "schedule-note", itemId: scheduleNoteId(event.seq), turnId: chatTurnId(this.sessionId, this.turn), deliveryId: event.data.id, reminders });
          break;
        }
        if (isOrchestratorReviewRequest(event)) {
          this.reviewRequested = true;
          break;
        }
        const handover = orchestratorNoteOf(event);
        if (handover !== undefined && this.turn !== undefined) {
          const requested = handover.form === "handback" && this.reviewRequested;
          this.reviewRequested = false;
          events.push({ type: "orchestrator-note", itemId: orchestratorNoteId(event.seq), turnId: chatTurnId(this.sessionId, this.turn), ...handover, ...(requested ? { requested } : {}) });
          break;
        }
        // 只认用户亲自发出的消息；压缩的检查点、工作目录变更等宿主注入的消息不显示
        if (source.kind !== "user" || this.turn === undefined) break;
        const rpcId = "rpcId" in source && typeof source.rpcId === "string" ? source.rpcId : undefined;
        if (rpcId !== undefined) this.requestIds.add(rpcId);
        this.pendingUser = { seq: event.seq, time: event.time, turn: this.turn, blocks: event.data.content, rpcId, skills: [] };
        break;
      }
      // 以普通追加到达的落盘输出（补齐时窗口里已有的，或没经 settle-assistant 的）：对上同一步流式过的调用
      case "assistant/message":
        this.settle(this.attemptByStep.get(stepKey(event.data.turn, event.data.step)) ?? `seq:${String(event.seq)}`, event, events);
        break;
      case "tool/call": {
        if (event.data.turn !== this.turn) break;
        const existing = this.calls.get(event.data.callId);
        // 普通工具的流式参数占位不计入本地执行耗时：持久 tool/call 到达时以本事件时刻作起点，与历史还原的 durationMs 一致；
        // show_widget 在流式阶段即持续渲染，沿用首次流式开始的 startedAt。
        const startedAt = existing !== undefined && existing.streamingInput === undefined ? existing.startedAt : event.time;
        this.calls.set(event.data.callId, {
          name: event.data.name,
          args: event.data.arguments,
          startedAt,
          ...(existing?.view === undefined ? {} : { view: existing.view }),
        });
        if (event.data.name !== ASK_USER_TOOL) {
          events.push({
            type: "tool-lifecycle",
            event: { stage: existing === undefined ? "started" : "updated", item: this.toolItem(event.data.callId, undefined) },
          });
        }
        break;
      }
      case "tool/result": {
        // 替换（对象形式）只裁剪模型上下文，不是新的执行结果；普通结果带的是 "append"
        if (typeof event.surfaceOp === "object" || event.data.turn !== this.turn) break;
        const callId = event.data.message.toolCallId;
        if (this.calls.get(callId)?.name !== ASK_USER_TOOL) {
          events.push({
            type: "tool-lifecycle",
            event: {
              stage: "completed",
              item: this.toolItem(callId, { ...toolResultOf(event), endedAt: event.time }),
            },
          });
        }
        this.calls.delete(callId);
        break;
      }
      // 一次请求失败、等一会儿重试：界面显示「重试中」，撤掉这次请求已经流出来的临时块与未落盘的流式工具卡片
      case "llm/retry": {
        if (event.data.turn !== this.turn) break;
        this.retries += 1;
        const key = stepKey(event.data.turn, event.data.step);
        const attemptId = this.attemptByStep.get(key);
        this.attemptByStep.delete(key);
        const discardedTools: string[] = [];
        if (attemptId !== undefined) {
          const failedAttempt = this.streamed.get(attemptId);
          this.streamed.delete(attemptId);
          if (failedAttempt !== undefined) {
            for (const tc of failedAttempt.toolCalls.values()) {
              if (tc.emitted && tc.id !== "") {
                this.calls.delete(tc.id);
                discardedTools.push(tc.id);
              }
            }
          }
        }
        events.push({
          type: "retrying",
          error: failureError(event.data.failure),
          attempt: event.data.retry,
          ...(event.data.mode === "normal" ? { maxAttempts: event.data.maxRetries } : {}),
          discardItemIds: attemptId === undefined ? [] : [`text:${attemptId}`, `reasoning:${attemptId}`, ...discardedTools],
        });
        break;
      }
      // 轮次中的自动压缩显示在这一轮的回复里；手动压缩（turn 为 null）由压缩流处理
      case "compaction/start":
        if (event.data.turn === null || event.data.turn !== this.turn) break;
        events.push({ type: "tool-lifecycle", event: { stage: "started", item: compactionItem(event) } });
        break;
      // 摘要请求不带轮次：手动压缩在两轮之间，这时没有进行中的轮次
      case "compaction/summary":
        if (this.turn !== undefined) this.usage = addTurnUsage(this.usage, event);
        break;
      case "compaction/end":
        if (event.data.turn === null || event.data.turn !== this.turn) break;
        events.push({ type: "tool-lifecycle", event: { stage: "completed", item: compactionItem(event) } });
        break;
      case "turn/end": {
        if (event.data.turn !== this.turn) break;
        this.turn = undefined;
        this.turnStartSeq = undefined;
        this.streamed.clear();
        for (const [callId, record] of this.calls) {
          if (record.streamingInput !== undefined) this.calls.delete(callId);
        }
        const dropped = [...this.claimed.values()].filter(({ requestId }) => !this.requestIds.has(requestId)).map(({ requestId, content }) => ({
          clientUserMessageId: requestId,
          input: userInputFromPrompt(content, { sessionId: this.sessionId, idPrefix: `${requestId}:`, createdAt: event.time, skills: [] }),
        }));
        this.claimed.clear();
        // 同历史（chat-history.ts）：没走到第一步就停了的一轮没有内容，占位由界面收口
        if (event.data.reason.kind === "aborted" && !this.stepped) break;
        this.end(event.data.turn, event.data.reason, event.time, dropped, events);
        break;
      }
      default: {
        // Goal 在这一轮里完成（模型标记完成），完成标记记在这一轮的回答上
        const change = goalChangeOf(event);
        if (change?.operation === "complete" && this.turn !== undefined) {
          events.push({ type: "goal-completed", rounds: change.roundsStarted ?? 0 });
        }
        // 这一轮里建出的子 agent（委派工具、工作流等建的都在这里记一条）
        const subAgent = subAgentStartOf(event);
        if (subAgent !== undefined && this.turn !== undefined) events.push({ type: "subagent-started", ...subAgent });
        // 一轮的产出按它自己的轮次挂：改动记录可能在下一轮开始之后才写下（中断的轮次）
        const produced = turnOutputOf(this.sessionId, event);
        if (produced !== undefined) events.push({ type: "turn-output", ...produced });
        break;
      }
    }
  }

  /** 发出等着的用户消息，带上随后注入的 Skill。 */
  private flushUser(events: ChatStreamEvent[]): void {
    const user = this.pendingUser;
    if (user === undefined) return;
    this.pendingUser = undefined;
    const itemId = userItemId(user.seq);
    events.push({
      type: "user-message",
      itemId,
      ...(user.rpcId === undefined ? {} : { clientUserMessageId: user.rpcId }),
      turnId: chatTurnId(this.sessionId, user.turn),
      input: userInputFromPrompt(user.blocks, { sessionId: this.sessionId, idPrefix: `${itemId}:`, createdAt: user.time, skills: user.skills }),
    });
  }

  /** `dropped`：这一轮认领了、却没写进对话的用户消息。 */
  private end(turn: number, reason: SessionEvent<"turn/end">["data"]["reason"], time: number, dropped: readonly DroppedMessage[], events: ChatStreamEvent[]): void {
    const usage = this.usage === undefined ? {} : { turnUsage: this.usage };
    this.usage = undefined;
    const lost = dropped.length === 0 ? {} : { dropped };
    if (reason.kind === "aborted" || reason.kind === "interrupted" || reason.kind === "max-tokens") {
      const cause = interruptionCause(reason);
      events.push({ type: "interrupted", endedAt: time, ...(cause === undefined ? {} : { cause }), ...usage });
    } else if (reason.kind === "error") {
      events.push({ type: "error", error: failureError(reason.error), ...lost, ...usage });
    } else if (reason.kind === "blocked" && dropped.length > 0) {
      // 没有丢掉用户消息的否决（归档会话的提醒、作废的 Goal 轮次）不用告诉用户，照常结束
      events.push({ type: "error", error: messageBlocked(), ...lost, ...usage });
    } else {
      events.push({
        type: "done",
        messageId: chatTurnId(this.sessionId, turn),
        samplingRequestCount: this.requests + this.retries,
        samplingRetryCount: this.retries,
        ...(this.lastUsage === undefined ? {} : { usage: requestUsageOf(this.lastUsage) }),
        ...usage,
      });
    }
  }

  /** 按流式参数的最新快照发出 show_widget 卡片；没有新增量时不发。 */
  private emitStreamedWidget(tc: StreamedToolCall, events: ChatStreamEvent[]): void {
    if (!tc.dirty) return;
    tc.dirty = false;
    const stage = tc.emitted ? "updated" : "started";
    tc.emitted = true;
    tc.emittedAt = Date.now();
    events.push({ type: "tool-lifecycle", event: { stage, item: this.toolItem(tc.id, undefined) } });
  }

  /** 按增量扫描快照发出普通工具的流式准备卡片；没有新增量或无扫描器时不发。 */
  private emitStreamedTool(tc: StreamedToolCall, events: ChatStreamEvent[]): void {
    if (!tc.dirty || tc.scanner === undefined || tc.id === "" || tc.name === "") return;
    tc.dirty = false;
    const snapshot = tc.scanner.snapshot();
    const streamingInput: ToolInputStreamState = {
      bytes: snapshot.bytes,
      estimatedTokens: snapshot.estimatedTokens,
      startedAt: tc.startedAt,
      ...(snapshot.preview === undefined ? {} : { preview: snapshot.preview }),
      ...(snapshot.previewTruncated ? { previewTruncated: true } : {}),
      ...(tc.frozen ? { frozen: true } : {}),
    };
    this.calls.set(tc.id, {
      name: tc.name,
      args: "",
      startedAt: tc.startedAt,
      streamingInput,
      partialArgs: snapshot.args,
    });
    const stage = tc.emitted ? "updated" : "started";
    tc.emitted = true;
    tc.emittedAt = Date.now();
    events.push({ type: "tool-lifecycle", event: { stage, item: this.toolItem(tc.id, undefined) } });
  }

  /** 节流发送流式活性心跳，确保无可见卡片变化期间也能刷新 lastActivityAt。 */
  private emitStreamHeartbeat(attempt: StreamedAttempt, events: ChatStreamEvent[]): void {
    const now = Date.now();
    if (now - attempt.lastHeartbeatAt < STREAM_HEARTBEAT_INTERVAL_MS) return;
    attempt.lastHeartbeatAt = now;
    events.push({ type: "stream-activity", kind: "stream" });
  }

  private toolItem(callId: string, result: ToolCallResult | undefined): ChatItem {
    return toolCardItem(this.sessionId, callId, this.calls.get(callId) ?? { name: "", args: "", startedAt: Date.now() }, this.cwd, result);
  }
}
