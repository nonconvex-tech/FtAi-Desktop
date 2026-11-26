//! 能力包自带的 MCP 服务器（由 packs 插件经 [`crate::FtaiMcp::set_packs`] 登记），规则同 0.12 的 pack-servers.ts（又照旧版
//! `ftai-mcp/src/plugin_config.rs`）：
//! - 配置来自能力包的 `.mcp.json`：去掉 `type`，`oauth.callbackPort` 丢掉（用全局的回调设置）、`oauth.clientId` 改名 `client_id`，
//!   相对的 `cwd` 按能力包根目录解析；旧版不认识的字段静默忽略（如 Claude 格式的 `headers`），这里同样丢掉；明文的
//!   `bearer_token` 留给校验报错；`${VAR}` 不展开。
//! - 用户的开关与工具审批不写进能力包（升级会覆盖），存在 `mcp.json` 的 `packServers.<能力包 id>.<服务器>`，只存覆盖项。

use std::path::Path;

use serde_json::{Map, Value};

use crate::config::{McpConfigError, McpServerConfig, parse_server_config};

/// 能力包登记的服务器。
#[derive(Debug, Clone, PartialEq)]
pub struct PackServers {
    /// 能力包 id（`<名字>@<命名空间>`）。
    pub pack: String,
    /// 能力包的根目录：相对的 `cwd` 相对它。
    pub root: std::path::PathBuf,
    /// `.mcp.json` 里的服务器，原样。
    pub servers: Map<String, Value>,
    /// 能力包开着：关着的服务器只列出，不启动，也不占用名字。
    pub enabled: bool,
}

/// 用户对能力包服务器（或插件登记的服务器）的覆盖项：只含这几个字段，已校验。
pub type PackServerOverride = Map<String, Value>;

const OVERRIDE_FIELDS: [&str; 5] = [
    "enabled",
    "default_tools_approval_mode",
    "enabled_tools",
    "disabled_tools",
    "tools",
];

/// 留给校验的字段（`mcp.json` 认识的，加上要报错的 `bearer_token`）；其余静默丢掉。
const PACK_FIELDS: [&str; 21] = [
    "bearer_token",
    "enabled",
    "startup_timeout_sec",
    "startup_timeout_ms",
    "tool_timeout_sec",
    "default_tools_approval_mode",
    "enabled_tools",
    "disabled_tools",
    "tools",
    "scopes",
    "command",
    "args",
    "env",
    "env_vars",
    "cwd",
    "url",
    "bearer_token_env_var",
    "http_headers",
    "env_http_headers",
    "oauth",
    "oauth_resource",
];

/// 整理并校验能力包里的一个服务器。
pub fn pack_server_config(value: &Value, root: &Path) -> Result<McpServerConfig, McpConfigError> {
    let Some(value) = value.as_object() else {
        return Err(McpConfigError("server config must be an object".into()));
    };
    let mut object = Map::new();
    for (key, item) in value {
        if PACK_FIELDS.contains(&key.as_str()) {
            object.insert(key.clone(), item.clone());
        }
    }
    if let Some(Value::Object(oauth)) = value.get("oauth") {
        let mut oauth = oauth.clone();
        oauth.shift_remove("callbackPort");
        if let Some(client) = oauth.shift_remove("clientId")
            && !oauth.contains_key("client_id")
        {
            oauth.insert("client_id".into(), client);
        }
        if oauth.is_empty() {
            object.shift_remove("oauth");
        } else {
            object.insert("oauth".into(), Value::Object(oauth));
        }
    }
    if let Some(Value::String(cwd)) = object.get("cwd")
        && !Path::new(cwd).is_absolute()
    {
        let joined = lexical_join(root, cwd).to_string_lossy().into_owned();
        object.insert("cwd".into(), Value::String(joined));
    }
    parse_server_config(&Value::Object(object))
}

/// 同 Node 的 `path.join`：拼上后按字面去掉 `.`、消掉 `..`，不访问文件系统。
fn lexical_join(root: &Path, relative: &str) -> std::path::PathBuf {
    use std::path::Component;
    let mut joined = std::path::PathBuf::new();
    for component in root.join(relative).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                if !joined.pop() {
                    joined.push("..");
                }
            }
            other => joined.push(other),
        }
    }
    joined
}

/// 校验覆盖项。`value` 是 `mcp.json` 里的原始值；没有时为空。
pub fn parse_pack_override(value: Option<&Value>) -> Result<PackServerOverride, McpConfigError> {
    let Some(value) = value else {
        return Ok(Map::new());
    };
    let Some(object) = value.as_object() else {
        return Err(McpConfigError("packServers entries must be objects".into()));
    };
    for key in object.keys() {
        if !OVERRIDE_FIELDS.contains(&key.as_str()) {
            return Err(McpConfigError(format!(
                "packServers: unknown field `{key}`"
            )));
        }
    }
    // 借服务器配置的校验：覆盖项的字段与它同名同形
    let mut probe = object.clone();
    probe.insert("command".into(), Value::String("override".into()));
    let mut parsed = parse_server_config(&Value::Object(probe))?;
    parsed.shift_remove("command");
    Ok(parsed)
}

/// 叠加覆盖项（同旧版 `apply_plugin_mcp_server_policy`）：开关、默认审批、工具的开放名单整体替换，单个工具的审批逐个覆盖。
pub fn apply_pack_override(
    config: &McpServerConfig,
    override_: &PackServerOverride,
) -> McpServerConfig {
    let mut tools = match config.get("tools") {
        Some(Value::Object(tools)) => tools.clone(),
        _ => Map::new(),
    };
    if let Some(Value::Object(overrides)) = override_.get("tools") {
        for (tool, settings) in overrides {
            let mut merged = match tools.get(tool) {
                Some(Value::Object(current)) => current.clone(),
                _ => Map::new(),
            };
            if let Value::Object(settings) = settings {
                for (key, value) in settings {
                    merged.insert(key.clone(), value.clone());
                }
            }
            tools.insert(tool.clone(), Value::Object(merged));
        }
    }
    let mut result = config.clone();
    for key in [
        "enabled",
        "default_tools_approval_mode",
        "enabled_tools",
        "disabled_tools",
    ] {
        if let Some(value) = override_.get(key) {
            result.insert(key.into(), value.clone());
        }
    }
    if !tools.is_empty() {
        result.insert("tools".into(), Value::Object(tools));
    }
    result
}
