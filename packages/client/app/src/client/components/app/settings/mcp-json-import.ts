import type { McpServerConfigInput, McpServerConfigView } from "@/services/mcp.service";
import type { PairRow } from "./mcp-edit-rows";

/**
 * MCP JSON 导入解析错误码（由界面层按国际化翻译）。
 */
export type McpJsonImportErrorCode =
  | "invalidJson"
  | "emptyConfig"
  | "multipleServers"
  | "missingTransport"
  | "mixedTransport"
  | "invalidField";

export class McpJsonImportError extends Error {
  constructor(
    readonly code: McpJsonImportErrorCode,
    readonly params: Record<string, unknown> = {},
  ) {
    super(code);
    this.name = "McpJsonImportError";
  }
}

export interface ParsedMcpJson {
  /** 从 JSON 外层键提取的服务器名；若粘贴的是裸配置对象则为 undefined。 */
  name?: string;
  transport: "http" | "stdio";
  command: string;
  args: string[];
  cwd: string;
  env: PairRow[];
  pass: string[];
  url: string;
  bearer: string;
  headers: PairRow[];
  envHeaders: PairRow[];
  /** 未在表单中展开的高级/保留字段（如超时、工具过滤、审批策略、OAuth 等）。 */
  extra: Partial<McpServerConfigInput>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 识别对象是否直接是一份服务器配置（包含典型传输字段）。 */
function looksLikeServerConfig(obj: Record<string, unknown>): boolean {
  return (
    "url" in obj ||
    "command" in obj ||
    "args" in obj ||
    "http_headers" in obj ||
    "headers" in obj ||
    "env" in obj
  );
}

/**
 * 将 JSON 中的密钥键值映射转为表单行。
 * 编辑已有服务器时，若键名已存在于 `storedKeys` 且新值为空串或 null，保留 `stored` 标记以沿用已存密钥。
 */
function parseSecretPairs(
  raw: unknown,
  field: string,
  storedKeys: ReadonlySet<string>,
): PairRow[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) {
    throw new McpJsonImportError("invalidField", { field });
  }
  const rows: PairRow[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (value === null) {
      rows.push({
        key,
        value: "",
        ...(storedKeys.has(key) ? { stored: key } : {}),
      });
      continue;
    }
    if (typeof value !== "string") {
      throw new McpJsonImportError("invalidField", { field: `${field}.${key}` });
    }
    rows.push({
      key,
      value,
      ...(storedKeys.has(key) ? { stored: key } : {}),
    });
  }
  return rows;
}

function parseStringPairs(raw: unknown, field: string): PairRow[] {
  if (raw === undefined) return [];
  if (!isPlainObject(raw)) {
    throw new McpJsonImportError("invalidField", { field });
  }
  const rows: PairRow[] = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== "string") {
      throw new McpJsonImportError("invalidField", { field: `${field}.${key}` });
    }
    rows.push({ key, value });
  }
  return rows;
}

function parseStringArray(raw: unknown, field: string): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new McpJsonImportError("invalidField", { field });
  }
  return raw.map((item) => {
    if (typeof item === "string") return item;
    throw new McpJsonImportError("invalidField", { field });
  });
}

function parseEnvPassThrough(raw: unknown): string[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) {
    throw new McpJsonImportError("invalidField", { field: "env_vars" });
  }
  return raw.map((item) => {
    if (typeof item === "string") return item;
    if (isPlainObject(item) && typeof item.name === "string") return item.name;
    throw new McpJsonImportError("invalidField", { field: "env_vars" });
  });
}

/**
 * 解析用户粘贴的 MCP JSON 配置片段，兼容三种常见形态：
 * 1. `{ "mcpServers": { "<name>": { ... } } }`（Claude Desktop / Cursor / Codex 标准格式）
 * 2. `{ "<name>": { ... } }`（单服务器命名对象）
 * 3. `{ "url": "..." }` 或 `{ "command": "..." }`（单服务器裸配置）
 */
export function parseMcpJsonSnippet(
  rawText: string,
  options: {
    storedEnvKeys?: ReadonlySet<string>;
    storedHeaderKeys?: ReadonlySet<string>;
  } = {},
): ParsedMcpJson {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new McpJsonImportError("emptyConfig");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new McpJsonImportError("invalidJson", {
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if (!isPlainObject(parsed)) {
    throw new McpJsonImportError("emptyConfig");
  }

  let name: string | undefined;
  let configObj: Record<string, unknown>;

  if ("mcpServers" in parsed) {
    const servers = parsed.mcpServers;
    if (!isPlainObject(servers)) {
      throw new McpJsonImportError("invalidField", { field: "mcpServers" });
    }
    const entries = Object.entries(servers);
    if (entries.length === 0) {
      throw new McpJsonImportError("emptyConfig");
    }
    if (entries.length > 1) {
      throw new McpJsonImportError("multipleServers", { count: entries.length });
    }
    const [serverName, rawConfig] = entries[0]!;
    if (!isPlainObject(rawConfig)) {
      throw new McpJsonImportError("invalidField", { field: serverName });
    }
    name = serverName;
    configObj = rawConfig;
  } else if (looksLikeServerConfig(parsed)) {
    configObj = parsed;
  } else {
    const entries = Object.entries(parsed);
    if (entries.length === 0) {
      throw new McpJsonImportError("emptyConfig");
    }
    if (entries.length > 1) {
      throw new McpJsonImportError("multipleServers", { count: entries.length });
    }
    const [serverName, rawConfig] = entries[0]!;
    if (!isPlainObject(rawConfig)) {
      throw new McpJsonImportError("invalidField", { field: serverName });
    }
    name = serverName;
    configObj = rawConfig;
  }

  // 兼容部分客户端使用 `serverUrl` / `httpUrl` 作为 HTTP 地址别名
  const rawUrl = configObj.url ?? configObj.serverUrl ?? configObj.httpUrl;
  const rawCommand = configObj.command;

  const hasUrl = rawUrl !== undefined && rawUrl !== null && rawUrl !== "";
  const hasCommand = rawCommand !== undefined && rawCommand !== null && rawCommand !== "";

  if (hasUrl && hasCommand) {
    throw new McpJsonImportError("mixedTransport");
  }
  if (!hasUrl && !hasCommand) {
    throw new McpJsonImportError("missingTransport");
  }

  if (hasUrl && typeof rawUrl !== "string") {
    throw new McpJsonImportError("invalidField", { field: "url" });
  }
  if (hasCommand && typeof rawCommand !== "string") {
    throw new McpJsonImportError("invalidField", { field: "command" });
  }

  const storedEnvKeys = options.storedEnvKeys ?? new Set<string>();
  const storedHeaderKeys = options.storedHeaderKeys ?? new Set<string>();

  const transport: "http" | "stdio" = hasUrl ? "http" : "stdio";
  const command = hasCommand ? (rawCommand as string).trim() : "";
  const url = hasUrl ? (rawUrl as string).trim() : "";
  const args = parseStringArray(configObj.args, "args");

  let cwd = "";
  if (configObj.cwd !== undefined) {
    if (typeof configObj.cwd !== "string") {
      throw new McpJsonImportError("invalidField", { field: "cwd" });
    }
    cwd = configObj.cwd;
  }

  let bearer = "";
  if (configObj.bearer_token_env_var !== undefined) {
    if (typeof configObj.bearer_token_env_var !== "string") {
      throw new McpJsonImportError("invalidField", { field: "bearer_token_env_var" });
    }
    bearer = configObj.bearer_token_env_var;
  }

  const env = parseSecretPairs(configObj.env, "env", storedEnvKeys);
  const pass = parseEnvPassThrough(configObj.env_vars);

  // 兼容部分社区配置写 `headers` 而非 `http_headers`
  const mergedHeadersRaw =
    configObj.http_headers !== undefined
      ? configObj.http_headers
      : configObj.headers;
  const headers = parseSecretPairs(
    mergedHeadersRaw,
    configObj.http_headers !== undefined ? "http_headers" : "headers",
    storedHeaderKeys,
  );
  const envHeaders = parseStringPairs(configObj.env_http_headers, "env_http_headers");

  // 保留宿主支持的其余标准字段，避免粘贴完整配置时静默丢失
  const extra: Partial<McpServerConfigInput> = {};
  if (typeof configObj.startup_timeout_sec === "number") {
    extra.startup_timeout_sec = configObj.startup_timeout_sec;
  }
  if (typeof configObj.startup_timeout_ms === "number") {
    extra.startup_timeout_ms = configObj.startup_timeout_ms;
  }
  if (typeof configObj.tool_timeout_sec === "number") {
    extra.tool_timeout_sec = configObj.tool_timeout_sec;
  }
  if (
    configObj.default_tools_approval_mode === "auto" ||
    configObj.default_tools_approval_mode === "prompt" ||
    configObj.default_tools_approval_mode === "approve"
  ) {
    extra.default_tools_approval_mode = configObj.default_tools_approval_mode;
  }
  if (Array.isArray(configObj.enabled_tools)) {
    extra.enabled_tools = parseStringArray(configObj.enabled_tools, "enabled_tools");
  }
  if (Array.isArray(configObj.disabled_tools)) {
    extra.disabled_tools = parseStringArray(configObj.disabled_tools, "disabled_tools");
  }
  if (Array.isArray(configObj.scopes)) {
    extra.scopes = parseStringArray(configObj.scopes, "scopes");
  }
  if (typeof configObj.oauth_resource === "string") {
    extra.oauth_resource = configObj.oauth_resource;
  }
  if (isPlainObject(configObj.oauth)) {
    const clientId = configObj.oauth.client_id;
    extra.oauth = typeof clientId === "string" ? { client_id: clientId } : {};
  }

  return {
    name,
    transport,
    command,
    args,
    cwd,
    env,
    pass,
    url,
    bearer,
    headers,
    envHeaders,
    extra,
  };
}

/**
 * 将当前表单值格式化为标准 `mcpServers` JSON，用于「表单 ↔ JSON」模式切换。
 * 已存密钥若未修改则输出 `null`（表示保留原值），不暴露任何明文。
 */
export function formatMcpFormToJson(params: {
  name: string;
  transport: "http" | "stdio";
  command: string;
  args: string[];
  cwd: string;
  env: readonly PairRow[];
  pass: readonly string[];
  url: string;
  bearer: string;
  headers: readonly PairRow[];
  envHeaders: readonly PairRow[];
  base?: McpServerConfigView;
}): string {
  const serverName = params.name.trim() || "my-mcp";
  const body: Record<string, unknown> = {};

  if (params.transport === "http") {
    body.url = params.url.trim() || "https://example.com/mcp";
    if (params.bearer.trim()) body.bearer_token_env_var = params.bearer.trim();
    const headerRecord: Record<string, string | null> = {};
    for (const row of params.headers) {
      const key = row.key.trim();
      if (!key) continue;
      headerRecord[key] =
        row.stored !== undefined && row.stored === key && row.value === ""
          ? null
          : row.value;
    }
    if (Object.keys(headerRecord).length) body.http_headers = headerRecord;
    const envHeaderRecord: Record<string, string> = {};
    for (const row of params.envHeaders) {
      const key = row.key.trim();
      if (!key) continue;
      envHeaderRecord[key] = row.value;
    }
    if (Object.keys(envHeaderRecord).length) body.env_http_headers = envHeaderRecord;
  } else {
    body.command = params.command.trim() || "npx";
    if (params.args.length) body.args = params.args;
    if (params.cwd.trim()) body.cwd = params.cwd.trim();
    const envRecord: Record<string, string | null> = {};
    for (const row of params.env) {
      const key = row.key.trim();
      if (!key) continue;
      envRecord[key] =
        row.stored !== undefined && row.stored === key && row.value === ""
          ? null
          : row.value;
    }
    if (Object.keys(envRecord).length) body.env = envRecord;
    const passed = params.pass.map((item) => item.trim()).filter(Boolean);
    if (passed.length) body.env_vars = passed;
  }

  return JSON.stringify({ mcpServers: { [serverName]: body } }, null, 2);
}
