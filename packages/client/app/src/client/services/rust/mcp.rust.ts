/**
 * MCP 服务器：Rust 宿主的插件 mcp（宿主协议 `ftaiMcp.*`，apps/rust-host/plugins/mcp），方法与 0.12 的 remote 一一对应，
 * 参数改按名字传。失败抛 `RustHostError`，错误码同 0.12（`ftai-mcp/*`）。
 */
import type {
  JsonValue,
  McpAppResource,
  McpAppToolResult,
  McpApprovalScope,
  McpEvent,
  McpLoginStart,
  McpResourceList,
  McpServerConfigInput,
  McpServerEntry,
} from "@/types/host/mcp";
import { rustRequest, rustWatch } from "./rust-client";

export const ftaiMcp = {
  list: (): Promise<McpServerEntry[]> => rustRequest("ftaiMcp.list"),
  resources: (name: string): Promise<McpResourceList> => rustRequest("ftaiMcp.resources", { name }),
  add: (name: string, config: McpServerConfigInput): Promise<void> => rustRequest("ftaiMcp.add", { name, config }),
  update: (name: string, config: McpServerConfigInput): Promise<void> => rustRequest("ftaiMcp.update", { name, config }),
  delete: (name: string): Promise<void> => rustRequest("ftaiMcp.delete", { name }),
  setEnabled: (name: string, enabled: boolean, pack?: string): Promise<void> =>
    rustRequest("ftaiMcp.setEnabled", { name, enabled, pack }),
  reload: (): Promise<void> => rustRequest("ftaiMcp.reload"),
  login: (name: string): Promise<McpLoginStart> => rustRequest("ftaiMcp.login", { name }),
  rememberApproval: (sessionId: string, toolName: string, scope: McpApprovalScope): Promise<void> =>
    rustRequest("ftaiMcp.rememberApproval", { sessionId, toolName, scope }),
  readAppResource: (server: string, uri: string): Promise<McpAppResource> =>
    rustRequest("ftaiMcp.readAppResource", { server, uri }),
  callAppTool: (server: string, tool: string, args: Record<string, JsonValue>): Promise<McpAppToolResult> =>
    rustRequest("ftaiMcp.callAppTool", { server, tool, args }),
  /** 常驻订阅变化推送（每次订阅宿主先推一次 `changed`），返回停止订阅。 */
  watch: (onEvent: (event: McpEvent) => void): (() => void) => rustWatch("ftaiMcp.watch", null, onEvent),
};
