import type { ChatItem } from "@/types";
import { isSubAgentToolCall } from "./chat-task";

function record(value: unknown): Record<string, unknown> | null {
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
  const args = record(item.arguments);
  // 委派子 agent 的调用以委派时的描述为标题（失败的调用才显示成工具行，成功的由胶囊代替）
  if (isSubAgentToolCall(item)) return normalizeTitle(args?.description);
  // 插件工具自己给的卡片标题（presentCall、presentResult）
  const presented = item.type === "toolCall" ? normalizeTitle(item.displayTitle) : null;
  if (presented) return presented;
  const title = normalizeTitle(args?.display_title);
  if (title) return title;
  return isTitledRepl(item) ? normalizeTitle(args?.title) : null;
}

function isTitledRepl(item: ChatItem): boolean {
  return item.type === "mcpToolCall" && item.tool === "js"
    && (item.server === "node_repl" || item.server === "cua_repl");
}

/** 脚本保持原文，不能像单行标题一样压缩空白或截断。 */
export function toolDisplayScript(item: ChatItem): string | null {
  if (!isTitledRepl(item) || item.type !== "mcpToolCall") return null;
  const code = record(item.arguments)?.code;
  return typeof code === "string" && code.length > 0 ? code : null;
}
