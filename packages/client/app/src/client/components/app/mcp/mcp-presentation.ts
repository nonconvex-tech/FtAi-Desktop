/**
 * MCP 服务器在列表、详情与对话 `/mcp` 面板里共用的显示规则：状态、认证方式与连接信息。返回文案键，由组件翻译。
 */
import type { McpAuthStatus, McpServerConfigView, McpServerEntry, McpServerState } from "@/services/mcp.service";

const STATE_LABELS: Record<McpServerState, string> = {
  disabled: "settings.mcpStatus.disabled",
  starting: "settings.mcpStatus.starting",
  ready: "settings.mcpStatus.ready",
  failed: "settings.mcpStatus.failed",
};

const STATE_CLASSES: Record<McpServerState, string> = {
  disabled: "bg-accent/60 text-muted-foreground",
  starting: "bg-info/10 text-info",
  ready: "bg-success/10 text-success",
  failed: "bg-destructive/10 text-destructive",
};

const AUTH_LABELS: Record<McpAuthStatus, string> = {
  notLoggedIn: "settings.auth.unverified",
  oAuth: "settings.auth.oauth",
  bearerToken: "settings.auth.token",
  unsupported: "settings.auth.unsupported",
};

export function stateLabelKey(server: Pick<McpServerEntry, "state">): string {
  return STATE_LABELS[server.state];
}

export function stateClass(server: Pick<McpServerEntry, "state">): string {
  return STATE_CLASSES[server.state];
}

export function authLabelKey(status: McpAuthStatus): string {
  return AUTH_LABELS[status];
}

export function authClass(status: McpAuthStatus): string {
  if (status === "notLoggedIn") return "bg-warning/10 text-warning";
  if (status === "oAuth" || status === "bearerToken") return "bg-success/10 text-success";
  return "bg-accent/60 text-muted-foreground";
}

/** 去掉用户名、口令、查询串与片段：地址里可能带着令牌，界面上不显示。 */
export function displayUrl(value: string): string {
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return value.split(/[?#]/, 1)[0];
  }
}

/** 连接信息：HTTP 服务器的地址，stdio 服务器的命令与参数。 */
export function configSummary(config: McpServerConfigView): string {
  if (config.url !== undefined) return displayUrl(config.url);
  return [config.command ?? "", ...(config.args ?? [])].filter(Boolean).join(" ");
}

export function serverTitle(server: Pick<McpServerEntry, "name" | "serverInfo">): string {
  return server.serverInfo?.title || server.serverInfo?.name || server.name;
}
