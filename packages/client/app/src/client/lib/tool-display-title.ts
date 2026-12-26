import type { ChatItem } from "@/types";
import { localizedTextOf } from "./localized-text";
import { isSubAgentToolCall } from "./chat-task";

/** 普通对象（非 null、非数组）才返回，否则 null。 */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizeTitle(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.replace(/\s+/gu, " ").trim() || null;
}

/** 展示元数据不借用业务 title；仅兼容已明确用 title 描述执行目的的 REPL。 */
export function toolDisplayTitle(item: ChatItem): string | null {
  // 命令以模型写的说明为标题。导入的旧会话把命令原文填进了说明，与命令相同的不算标题，照旧显示命令
  if (item.type === "commandExecution") {
    const title = normalizeTitle(item.displayTitle);
    return title !== null && title !== normalizeTitle(item.command) ? title : null;
  }
  if (item.type !== "toolCall" && item.type !== "dynamicToolCall" && item.type !== "mcpToolCall") return null;
  const args = asRecord(item.arguments);
  // 委派子 agent 的调用以委派时的描述为标题（失败的调用才显示成工具行，成功的由胶囊代替）
  if (isSubAgentToolCall(item)) return normalizeTitle(args?.description);
  // 插件工具自己给的卡片标题（presentCall、presentResult）
  const presented = item.type === "toolCall" && item.displayTitle !== undefined ? normalizeTitle(localizedTextOf(item.displayTitle)) : null;
  if (presented) return presented;
  const title = normalizeTitle(args?.display_title);
  if (title) return title;
  return isTitledRepl(item) ? normalizeTitle(args?.title) : null;
}

function isTitledRepl(item: ChatItem): item is Extract<ChatItem, { type: "mcpToolCall" }> {
  return item.type === "mcpToolCall" && item.tool === "js"
    && (item.server === "node_repl" || item.server === "cua_repl");
}

function isCodeModeTool(item: ChatItem): item is Extract<ChatItem, { type: "toolCall" }> {
  return item.type === "toolCall" && (item.tool === "exec" || item.tool === "run_code");
}

/** 脚本保持原文，不能像单行标题一样压缩空白或截断。 */
export function toolDisplayScript(item: ChatItem): string | null {
  if (!isTitledRepl(item) && !isCodeModeTool(item)) return null;
  const code = asRecord(item.arguments)?.code;
  return typeof code === "string" && code.length > 0 ? code : null;
}

/**
 * 把宿主注册的 MCP 工具名（`mcp__<服务器>__<工具>`）拆成服务器与工具两段；
 * 服务器名里不含 `__`（见 Rust 宿主 mcp 插件），格式不符或任一段为空时返回 null。
 */
export function parseMcpToolName(name: string): { server: string; tool: string } | null {
  if (!name.startsWith("mcp__")) return null;
  const rest = name.slice(5);
  const split = rest.indexOf("__");
  if (split <= 0) return null;
  const server = rest.slice(0, split);
  const tool = rest.slice(split + 2);
  return tool ? { server, tool } : null;
}

/**
 * MCP 工具在轨迹行里的可读名称（与 `mcpToolCall` 一致的 `server · tool`）；
 * 非 MCP 工具或无法拆出两段时原样返回。
 */
export function formatMcpToolName(name: string): string {
  const parsed = parseMcpToolName(name);
  return parsed ? `${parsed.server} · ${parsed.tool}` : name;
}
