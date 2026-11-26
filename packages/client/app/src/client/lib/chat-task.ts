import type { ChatItem, ChatItemStatus } from "@/types";

export function isWebFetchToolCall(item: ChatItem): boolean {
  return item.type === "toolCall" && item.tool === "web_fetch";
}

export function webFetchUrl(item: ChatItem): string {
  if (
    item.type !== "toolCall" ||
    item.tool !== "web_fetch" ||
    !item.arguments ||
    typeof item.arguments !== "object"
  )
    return "";
  const url = (item.arguments as Record<string, unknown>).url;
  return typeof url === "string" ? url.trim() : "";
}

export type DataToolKind = "list" | "search" | "read" | "query";

/** 宿主插件 data-sources 的四个数据工具（旧版叫 data.list 等，模型接口的函数名不允许点） */
const DATA_TOOL_KINDS: Record<string, DataToolKind> = {
  data_list: "list",
  data_search: "search",
  data_read: "read",
  data_query: "query",
};

/** 工具名对应的数据工具种类；不是数据工具时为 null。 */
export function dataToolKindOfName(tool: string): DataToolKind | null {
  return DATA_TOOL_KINDS[tool] ?? null;
}

export function dataToolKind(item: ChatItem): DataToolKind | null {
  if (item.type !== "toolCall") return null;
  return dataToolKindOfName(item.tool);
}

/** 数据工具入参里的定位信息：list 用 category_id 指向分类，read/query 用 node_id 指向条目，search 用 query 指向搜索词 */
export function dataToolTarget(item: ChatItem): { sourceId: string; nodeId: string; query: string } {
  const args = item.type === "toolCall" && item.arguments && typeof item.arguments === "object"
    ? (item.arguments as Record<string, unknown>)
    : {};
  const sourceId = typeof args.source_id === "string" ? args.source_id : "";
  const node = args.node_id ?? args.category_id;
  const query = typeof args.query === "string" ? args.query.trim() : "";
  return { sourceId, nodeId: typeof node === "string" ? node : "", query };
}

/** 数据工具的动词文案键：按工具种类与状态三选一 */
export function dataToolVerbKey(kind: DataToolKind, status: ChatItemStatus | null): string {
  const state = status === "failed" ? "failed" : status === "inProgress" ? "running" : "done";
  return `chat.tool.data.${kind}.${state}`;
}

/** 工具耗时的紧凑文案：不足 1 秒显示毫秒，否则保留一位小数的秒 */
export function formatDurationMs(ms: number): string {
  return ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 委派子 agent 的工具（0.12 的 `tool-subagent`，组合包里配了这两个名字）。成功的调用在轨迹里画成委派行，点开子 agent。 */
const SUBAGENT_TOOLS: ReadonlySet<string> = new Set(["subagent", "subagent_fork"]);

export function isSubAgentToolName(name: string): boolean {
  return SUBAGENT_TOOLS.has(name);
}

export function isSubAgentToolCall(item: ChatItem): boolean {
  return item.type === "toolCall" && SUBAGENT_TOOLS.has(item.tool);
}

/** 有执行状态的任务条目返回其 status；网页搜索没有状态，返回 null */
export function taskItemStatus(item: ChatItem): ChatItemStatus | null {
  return item.type === "webSearch" ? null : item.status ?? null;
}

/** Orchestrator 模式的两个交接工具（宿主的 `orchestrator::protocol::EXIT_TOOL`、`ENTER_TOOL`）。 */
const EXIT_PLAN_TOOL = "exit_plan_mode", ENTER_PLAN_TOOL = "enter_plan_mode";

/** 执行模型交回的那次工具调用：交回由随后的 `handback` 块画成一行（报告在里面），这次调用本身不再显示。报错的调用照普通工具行显示。 */
export function isHandbackCall(item: ChatItem): boolean {
  return item.type === "toolCall" && item.tool === ENTER_PLAN_TOOL && item.error === null;
}

/**
 * 交出的计划：成功的（或还在进行的）`exit_plan_mode` 调用里的 `plan`。没开 Orchestrator 的会话里这个工具总是报错，
 * 报错的调用照普通工具行显示，这里返回 undefined。
 */
export function handedOffPlan(item: ChatItem): string | undefined {
  if (item.type !== "toolCall" || item.tool !== EXIT_PLAN_TOOL || item.error !== null) return undefined;
  const args = item.arguments;
  if (args === null || typeof args !== "object" || Array.isArray(args)) return undefined;
  return typeof args.plan === "string" && args.plan.trim() !== "" ? args.plan : undefined;
}
