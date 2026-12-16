/**
 * MCP 工具的审批卡片：按模型看到的工具名（`mcp__<服务器>__<工具>`）对到宿主列表里的服务器与工具，
 * 卡片上的「本次对话内允许」「始终允许」经宿主插件 mcp 记下（宿主的审批应答只有「允许这一次」）。
 */
import { logger } from "@/lib/logger";
import type { McpApprovalScope } from "@/types/host/mcp";
import { mcpService } from "../mcp.service";

/** 审批卡片上的 MCP 工具：服务器、工具标题，以及能不能记住（工具设成总是询问时不能）。 */
export interface McpApprovalTool {
  server: string;
  title: string;
  remember: boolean;
}

/**
 * 申请审批的工具是不是 MCP 工具。
 * @param toolName - 申请审批的工具名。
 * @returns MCP 工具的信息；不是 MCP 工具或读不到宿主列表时为 undefined（卡片按普通工具显示）。
 */
export async function mcpApprovalTool(toolName: string): Promise<McpApprovalTool | undefined> {
  if (!toolName.startsWith("mcp__")) return undefined;
  try {
    for (const server of await mcpService.list()) {
      const tool = server.tools.find((candidate) => candidate.publicName === toolName);
      if (tool !== undefined) {
        return { server: server.serverInfo?.title || server.name, title: tool.title || tool.name, remember: tool.approvalMode === "auto" };
      }
    }
  } catch (error) {
    logger.warn("[approval] 读取 MCP 服务器列表失败，卡片按普通工具显示", error);
  }
  return undefined;
}

/**
 * 记下「本次对话内允许」或「始终允许」。失败只记错误：这一次的批准照常生效。
 * @param sessionId - 会话。
 * @param toolName - 模型看到的工具名。
 * @param scope - 记住的范围。
 */
export async function rememberMcpApproval(sessionId: string, toolName: string, scope: McpApprovalScope): Promise<void> {
  try {
    await mcpService.rememberApproval(sessionId, toolName, scope);
  } catch (error) {
    logger.error("[approval] 记下 MCP 工具的放行失败", error);
  }
}
