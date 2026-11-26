// 由 Rust 宿主 ftai-plugin-mcp 的边界类型生成，不要手改：改了类型之后运行
// UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-mcp --test typescript

/**
 * 一个服务器：配置与当前的运行情况。
 */
export type McpServerEntry = { name: string, 
/**
 * 能力包自带的：所属能力包的 id。配置来自能力包、只读（`config` 是叠加了用户开关与审批之后的），能力包关着时为
 * `disabled`。
 */
pack?: string, 
/**
 * 插件登记的：登记它的插件 id。配置来自插件、只读，随插件停用撤销；用户只能改工具审批。界面不在 MCP 列表里列出它，
 * 由登记它的插件自己展示。
 */
provider?: string, 
/**
 * 能力包自带或插件登记的服务器被同名的服务器盖住（用户的优先，其次插件的，能力包之间按 id 排序），不启动。只在为真时
 * 写出（同 0.12）。
 */
shadowed?: boolean, config: McpServerConfigView, state: McpServerState, error?: string, authStatus: McpAuthStatus, 
/**
 * 服务器在握手时报的信息；停用时不给。
 */
serverInfo?: ServerInfo, 
/**
 * 最近一次连上时同步到的工具（已按 `enabled_tools` / `disabled_tools` 过滤）。
 */
tools: Array<McpToolInfo>, };

/**
 * 工具的审批方式：`auto` 按工具标注与权限模式判断，`prompt` 除完全访问外总是询问，`approve` 不再询问。
 */
export type ApprovalMode = "auto" | "prompt" | "approve";

/**
 * 服务器的一个工具（只列模型能用的）。
 */
export type McpToolInfo = { 
/**
 * 服务器自己的工具名。
 */
name: string, 
/**
 * 模型看到的工具名 `mcp__<服务器>__<工具>`，审批申请里的就是它。
 */
publicName: string, title?: string, description?: string, 
/**
 * 生效的审批方式：工具自己的设置，其次是服务器的默认值，都没有时是 `auto`。
 */
approvalMode: ApprovalMode, };

/**
 * 认证方式（同旧版）：stdio 不涉及；令牌来自环境变量或请求头；已经 OAuth 登录；需要登录。
 */
export type McpAuthStatus = "unsupported" | "bearerToken" | "oAuth" | "notLoggedIn";

/**
 * 界面看到的服务器配置：环境变量与请求头只给名字，值一律为 null（表示已设置）。
 */
export type McpServerConfigView = McpServerConfigOf<null>;

/**
 * 界面看到与提交的服务器配置：字段与顺序同 `mcp.json` 里规范化的配置（沿用旧版 `config.toml` 的 `[mcp_servers.<名字>]`）。
 * 有 `command` 的是 stdio 服务器，有 `url` 的是 streamable HTTP 服务器，两种传输的字段不能混用。数字原样写回（`30` 不会
 * 写成 `30.0`）。提交的配置按 JSON 交给 [`parse_server_config`] 校验，与 `mcp.json`、能力包、插件登记的配置同一套报错。
 *
 * `S` 是环境变量与请求头的值：机密只写不读（M3 决定 4），界面看到的一律为 null、只给名字；提交时为 null 表示保留已存的值
 * （[`with_kept_values`]）。第三方插件的界面一半与应用同页运行，界面拿得到的它们也拿得到，所以值不出宿主。
 */
export type McpServerConfigOf<S> = { command?: string, args?: Array<string>, env?: { [key in string]: S }, env_vars?: Array<McpEnvVar>, cwd?: string, url?: string, 
/**
 * 令牌所在的环境变量名；令牌本身不写进配置。
 */
bearer_token_env_var?: string, http_headers?: { [key in string]: S }, 
/**
 * 请求头名 → 取值的环境变量名。
 */
env_http_headers?: { [key in string]: string }, oauth?: McpOAuthConfig, oauth_resource?: string, enabled?: boolean, startup_timeout_sec?: number, startup_timeout_ms?: number, tool_timeout_sec?: number, default_tools_approval_mode?: ApprovalMode, enabled_tools?: Array<string>, disabled_tools?: Array<string>, tools?: { [key in string]: McpToolConfig }, scopes?: Array<string>, };

/**
 * stdio 服务器要从宿主环境带过去的变量：写名字，或 `{ name, source: "local" }`（旧版的写法）。
 */
export type McpEnvVar = string | { name: string, source?: string, };

/**
 * HTTP 服务器的 OAuth 设置。
 */
export type McpOAuthConfig = { client_id?: string, };

/**
 * 单个工具的设置。
 */
export type McpToolConfig = { approval_mode?: ApprovalMode, };

/**
 * 服务器的运行状态。配置无效、连不上、需要登录都是 `failed`，原因在 `error`。
 */
export type McpServerState = "disabled" | "starting" | "ready" | "failed";

/**
 * 服务器在握手时报的信息（界面的服务器列表里原样给出）。
 */
export type ServerInfo = { name: string, version: string, title?: string, description?: string, };

/**
 * 添加与修改时提交的配置。环境变量与请求头给出完整的名字集合：值为字符串时设为它，为 null 时保留已存的值（只有修改、
 * 且这个名字已存时可用），不在里面的名字删除。
 */
export type McpServerConfigInput = McpServerConfigOf<string | null>;

/**
 * 详情页打开时再取的资源与资源模板。
 */
export type McpResourceList = { resources: Array<McpResource>, resourceTemplates: Array<McpResourceTemplate>, };

export type McpResource = { uri: string, name: string, title?: string, description?: string, mimeType?: string, };

export type McpResourceTemplate = { uriTemplate: string, name: string, title?: string, description?: string, mimeType?: string, };

/**
 * `login` 的结果：在浏览器里打开这个地址完成授权，结果经 `watch` 的 `oauth` 事件送达。
 */
export type McpLoginStart = { authorizationUrl: string, };

/**
 * `watch` 推送的事件。
 */
export type McpEvent = { "type": "changed" } | { "type": "oauth", name: string, success: boolean, error?: string, };

/**
 * 审批卡片上的「本次对话内允许」与「始终允许」。
 */
export type McpApprovalScope = "session" | "always";

/**
 * 校验过的 MCP App 界面：界面不会拿到服务器的原始 `resources/read` 内容。
 */
export type McpAppResource = { uri: string, html: string, csp: McpAppCsp, prefersBorder?: boolean, };

/**
 * 界面资源声明的 CSP 来源（已规范化、排序）。
 */
export type McpAppCsp = { connectDomains: Array<string>, resourceDomains: Array<string>, frameDomains: Array<string>, baseUriDomains: Array<string>, };

/**
 * 交给 App 或登记方的工具结果（MCP 的 CallToolResult）：只保留规范的四个字段，`isError` 原样交回。
 */
export type McpAppToolResult = { content: Array<JsonValue>, structuredContent?: JsonValue, isError?: boolean, _meta?: { [key in string]: JsonValue }, };

export type JsonValue = number | string | boolean | Array<JsonValue> | { [key in string]: JsonValue } | null;

/**
 * 带界面的工具在 `tool/result.meta` 里存的内容，随会话落盘：对话里据此显示 MCP App，实时与历史还原同一来源，模型看不到。
 * 只有声明了 `ui.resourceUri`、调用成功的结果才有（调用失败与 isError 的不带）。模型调这类工具时由连接写下（connection.rs
 * 的 `McpTool`，同 0.12 的 presentationMeta），导入旧版会话时由导入器按这个类型写下。
 */
export type McpAppResultMeta = { 
/**
 * 服务器名。
 */
server: string, 
/**
 * 能力包自带的服务器：所属能力包的 id（对话里标出「来自 某能力包」）。
 */
pack?: string, 
/**
 * 服务器自己的工具名。
 */
tool: string, 
/**
 * 工具声明的界面（`ui://`）。
 */
resourceUri: string, 
/**
 * 服务器的完整结果（content 原样、图片带原始数据，加上 structuredContent 与 `_meta`），不是交给模型的投影；不带 isError。
 */
result: McpAppToolResult, };
