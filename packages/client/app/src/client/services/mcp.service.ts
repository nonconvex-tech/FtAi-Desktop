/**
 * MCP 服务器：配置与连接都在 Rust 宿主的核心插件 mcp 上（apps/rust-host/plugins/mcp），配置文件是 `FTAI_HOST_HOME/mcp.json`。
 * 界面只镜像宿主的服务器列表：宿主每次变化（增删改、启动、连上、失败、工具变化）经 `watch` 推一次，订阅方重新读列表；
 * OAuth 登录的结果也经它送达。对话里的 MCP App 经它读界面、替 App 调工具（7b）。
 */
import type {
  JsonValue,
  McpAppResource,
  McpAppToolResult,
  McpApprovalScope,
  McpEvent,
  McpResourceList,
  McpServerConfigInput,
  McpServerEntry,
} from "@/types/host/mcp";
import { ftaiMcp } from "./rust/mcp.rust";
import { RustHostError } from "./rust/rust-client";

export type {
  McpApprovalScope,
  McpAuthStatus,
  McpEvent,
  McpResourceList,
  McpServerConfigInput,
  McpServerConfigView,
  McpServerEntry,
  McpServerState,
  McpToolInfo,
} from "@/types/host/mcp";

/**
 * 宿主拒绝的原因（稳定的错误码）：
 * - `invalidConfig`：配置无效，`detail` 是宿主给的技术说明（字段与原因），原样显示；
 * - `configUnreadable`：`mcp.json` 读不了或不是合法 JSON，`detail` 同上；
 * - `serverExists` / `serverNotFound`：添加时重名、操作的服务器不存在；
 * - `oauthUnsupported`：不是 HTTP 服务器，不能登录；`oauthFailed`：没能开始登录，`detail` 是原因；
 * - `serverUnavailable`：服务器停用或没连上；
 * - `appResourceInvalid`：MCP App 的界面不合规，`detail` 是技术说明（只记日志）；
 * - `appToolDenied`：App 要调的工具没有开放给 App；
 * - `failed`：其余失败（连接断开等），`detail` 是说明。
 */
export type McpErrorCode =
  | "invalidConfig"
  | "configUnreadable"
  | "serverExists"
  | "serverNotFound"
  | "oauthUnsupported"
  | "oauthFailed"
  | "serverUnavailable"
  | "appResourceInvalid"
  | "appToolDenied"
  | "failed";

export class McpError extends Error {
  constructor(readonly code: McpErrorCode, readonly detail = "") {
    super(detail ? `${code}: ${detail}` : code);
    this.name = "McpError";
  }
}

// 错误码与 details 的键照 0.12；认不出的码落到 `failed`
const CODES: Record<string, McpErrorCode> = {
  "ftai-mcp/invalid-config": "invalidConfig",
  "ftai-mcp/config-unreadable": "configUnreadable",
  "ftai-mcp/server-exists": "serverExists",
  "ftai-mcp/server-not-found": "serverNotFound",
  "ftai-mcp/oauth-unsupported": "oauthUnsupported",
  "ftai-mcp/oauth-failed": "oauthFailed",
  "ftai-mcp/server-unavailable": "serverUnavailable",
  "ftai-mcp/app-resource-invalid": "appResourceInvalid",
  "ftai-mcp/app-tool-denied": "appToolDenied",
};

/** 宿主的失败翻成 {@link McpError}：`details.reason` 是技术说明，没有时用宿主的说明。 */
function fail(code: string, message: string, details: unknown): never {
  const reason = (details as { reason?: unknown } | undefined)?.reason;
  throw new McpError(CODES[code] ?? "failed", typeof reason === "string" ? reason : message);
}

/** 只翻译宿主的失败，撤销等其余异常原样抛出。 */
async function rescue<T>(pending: Promise<T>): Promise<T> {
  try {
    return await pending;
  } catch (error) {
    if (error instanceof RustHostError) return fail(error.code, error.message, error.details);
    throw error;
  }
}

const handlers = new Set<(event: McpEvent) => void>();

function subscribe(handler: (event: McpEvent) => void): () => void {
  handlers.add(handler);
  return () => { handlers.delete(handler); };
}

let watching = false;

/**
 * 第一个订阅者到来时常驻订阅，之后一直跟随。宿主重启后 `rustWatch` 自动重订，宿主每次订阅先推一次 changed，
 * 订阅方因此重新读列表。
 */
function watch(): void {
  if (watching) return;
  watching = true;
  ftaiMcp.watch((event) => {
    for (const handler of handlers) handler(event);
  });
}

export const mcpService = {
  /** 全部服务器，按名字排序。 */
  async list(): Promise<McpServerEntry[]> {
    return rescue(ftaiMcp.list());
  },

  /** 服务器的资源与资源模板；服务器没连上时为空。 */
  async resources(name: string): Promise<McpResourceList> {
    return rescue(ftaiMcp.resources(name));
  },

  /** 添加服务器；环境变量与请求头的值都要给出。 */
  async add(name: string, config: McpServerConfigInput): Promise<void> {
    await rescue(ftaiMcp.add(name, config));
  },

  /** 整体替换服务器的配置；环境变量与请求头里值为 null 的保留已存的值（列表只给名字，值只写不读）。 */
  async update(name: string, config: McpServerConfigInput): Promise<void> {
    await rescue(ftaiMcp.update(name, config));
  },

  /** 删除服务器，连同它存下的 OAuth 令牌。 */
  async remove(name: string): Promise<void> {
    await rescue(ftaiMcp.delete(name));
  },

  /** 启用或停用；能力包自带的服务器给出所属能力包的 id（开关存在 `mcp.json` 的 `packServers`）。 */
  async setEnabled(name: string, enabled: boolean, pack?: string): Promise<void> {
    await rescue(ftaiMcp.setEnabled(name, enabled, pack));
  },

  /** 重新读 `mcp.json`（用户可能手改过），失败了的服务器重连一次。 */
  async reload(): Promise<void> {
    await rescue(ftaiMcp.reload());
  },

  /** 开始 OAuth 登录，返回在浏览器里打开的授权地址；结果经 {@link mcpService.onEvent} 的 `oauth` 事件送达。 */
  async login(name: string): Promise<string> {
    return (await rescue(ftaiMcp.login(name))).authorizationUrl;
  },

  /** 审批卡片上的「本次对话内允许」或「始终允许」；之后卡片照常应答「允许这一次」。 */
  async rememberApproval(sessionId: string, toolName: string, scope: McpApprovalScope): Promise<void> {
    await rescue(ftaiMcp.rememberApproval(sessionId, toolName, scope));
  },

  /** MCP App：读工具声明的界面（`ui://`），宿主校验后只交回 HTML、CSP 与边框偏好。 */
  async readAppResource(server: string, uri: string): Promise<McpAppResource> {
    return rescue(ftaiMcp.readAppResource(server, uri));
  },

  /** MCP App 调同一服务器上的工具；宿主只放行开放给 App 的工具，不审批、不进对话。 */
  async callAppTool(server: string, tool: string, args: Record<string, JsonValue>): Promise<McpAppToolResult> {
    return rescue(ftaiMcp.callAppTool(server, tool, args));
  },

  /** 宿主推送的变化；返回取消订阅。 */
  onEvent(handler: (event: McpEvent) => void): () => void {
    const unsubscribe = subscribe(handler);
    watch();
    return unsubscribe;
  },
};
