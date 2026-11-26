//! 模型管理能力的四个工具（照 0.12 的 capability-tools.ts，翻译自旧版界面的应用内工具 `ftai_capabilities`）：列出已装的
//! 能力包、Skill 与 MCP 服务器，安装能力包、安装 Skill、添加 MCP 服务器。参数 schema、说明与规则逐字照 0.12：来源只收 git
//! 仓库与 https 的 zip 地址，不猜地址；能力包同名时先交回冲突，等用户选「另装一份」或「更新」；MCP 同名时除非说明要替换，
//! 否则交回冲突。
//!
//! 三个写工具会把第三方的代码（Skill 的脚本、MCP 服务器的命令）带到本机运行，所以要批准（[`install_approval_decision`]）：
//! 完全访问直接执行，其余问用户（替我审批下由核心交审查者代答）。失败同 0.12 抛出的普通错误：模型看到 `Error: <说明>`。

use std::path::PathBuf;
use std::sync::{Arc, Weak};

use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_ext::{PreToolDecision, ToolErrorInfo, ToolExecution, ToolSchema};
use ftai_plugin_skills::types::SkillInstallSource;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use url::Url;

use crate::FtaiPacks;
use crate::types::{ConflictAction, PackInstallOptions, PackInstallResult, PackInstallSource};

pub const TOOL_LIST_INSTALLED: &str = "list_installed";
pub const TOOL_INSTALL_PLUGIN: &str = "install_plugin";
pub const TOOL_INSTALL_SKILL: &str = "install_skill";
pub const TOOL_ADD_MCP_SERVER: &str = "add_mcp_server";

/// 要批准的写工具。
pub const CAPABILITY_WRITE_TOOLS: [&str; 3] =
    [TOOL_INSTALL_PLUGIN, TOOL_INSTALL_SKILL, TOOL_ADD_MCP_SERVER];

const LIST_DESCRIPTION: &str = "List installed plugins (capability packs), skills, and configured MCP servers to check for duplicates before installing.";
const INSTALL_PLUGIN_DESCRIPTION: &str = "Install a plugin (capability pack: skills and MCP servers bundled together) from a Git repository or HTTPS ZIP URL. Call only when the user explicitly asks to install, update, or reinstall a plugin. Do not set conflict_action on the first call; if it returns a conflict, retry only after the user chooses to keep both copies or update an existing plugin.";
const INSTALL_SKILL_DESCRIPTION: &str = "Install one skill from a Git repository or HTTPS ZIP URL. Call only when the user explicitly asks; the source must contain exactly one skill.";
const ADD_MCP_DESCRIPTION: &str = "Add or update a standalone MCP server to save the server configuration and start connecting. Call only when the user explicitly asks to add or update an MCP server. Use command for stdio and url for streamableHttp. Do not put secrets in arguments; pass environment variable names instead.";

/// 对模型可见的参数 schema，与 0.12 的 `tools` 编译出的逐字相同（键序不能变）。
const LIST_PARAMETERS: &str = r#"{"type":"object","properties":{}}"#;
const INSTALL_PLUGIN_PARAMETERS: &str = r#"{"type":"object","properties":{"source_type":{"type":"string","description":"Installation source: a Git repository (git) or an HTTPS ZIP URL (url).","enum":["git","url"]},"url":{"type":"string","description":"A verified Git repository URL or HTTPS ZIP URL. Never guess it."},"ref":{"type":"string","description":"Optional Git branch, tag, or commit; only for source_type git."},"conflict_action":{"type":"string","description":"Only to resolve a conflict returned by a previous call: installCopy keeps both copies; updateExisting updates target_plugin_id.","enum":["installCopy","updateExisting"]},"target_plugin_id":{"type":"string","description":"The plugin ID from the previous conflict result; required with conflict_action updateExisting."}},"required":["source_type","url"]}"#;
const INSTALL_SKILL_PARAMETERS: &str = r#"{"type":"object","properties":{"source_type":{"type":"string","description":"Installation source: a Git repository (git) or an HTTPS ZIP URL (url).","enum":["git","url"]},"url":{"type":"string","description":"A verified Git repository URL or HTTPS ZIP URL. Never guess it."},"ref":{"type":"string","description":"Optional Git branch, tag, or commit; only for source_type git."}},"required":["source_type","url"]}"#;
const ADD_MCP_PARAMETERS: &str = r#"{"type":"object","properties":{"name":{"type":"string","description":"Server name: letters, digits, underscores, and hyphens only."},"transport":{"type":"string","enum":["stdio","streamableHttp"]},"command":{"type":"string","description":"Executable for a stdio server, without arguments."},"args":{"type":"array","description":"Arguments for the stdio command.","items":{"type":"string"}},"cwd":{"type":"string","description":"Optional working directory for the stdio server."},"env":{"type":"object","description":"Non-secret environment variables (string values) for the stdio server.","additionalProperties":true},"env_vars":{"type":"array","description":"Names of environment variables to pass through to the stdio server.","items":{"type":"string"}},"url":{"type":"string","description":"Streamable HTTP endpoint URL."},"bearer_token_env_var":{"type":"string","description":"Name of the environment variable that holds the bearer token (not the token)."},"http_headers":{"type":"object","description":"Non-secret fixed request headers (string values).","additionalProperties":true},"env_http_headers":{"type":"object","description":"Request header name to the environment variable that holds its value.","additionalProperties":true},"replace_existing":{"type":"boolean","description":"Set true only when the user asked to update an existing server with this name; otherwise a duplicate returns a conflict."}},"required":["name","transport"]}"#;

/// 参数里的字符串字段（去掉首尾空白）；没有或不是字符串时为空。
fn field(args: &Value, key: &str) -> String {
    args.get(key)
        .and_then(Value::as_str)
        .map(|value| value.trim().to_owned())
        .unwrap_or_default()
}

/// 审批卡上说明要装什么：来源地址，或 MCP 服务器的名字与命令（地址）。0.12 另给中文一份由界面按语言选，Rust 宿主的询问
/// 只带一段说明（扩展点表的 `ask` 还没有显示用的多语言说明），给英文。
pub fn install_approval_reason(tool: &str, args: &Value) -> String {
    if tool == TOOL_ADD_MCP_SERVER {
        let name = field(args, "name");
        let command = field(args, "command");
        return if command.is_empty() {
            format!(
                "The model wants to add MCP server {name} ({})",
                field(args, "url")
            )
        } else {
            format!("The model wants to add MCP server {name} (command {command})")
        };
    }
    let url = field(args, "url");
    if tool == TOOL_INSTALL_SKILL {
        format!("The model wants to install a skill from {url}")
    } else {
        format!("The model wants to install a plugin from {url}")
    }
}

/// 写工具要不要批准：完全访问放行（None）；参数不合法时也放行给执行器直接报错，避免弹出空参数审批卡；
/// 问不了时拒绝；其余要问，并说明要装什么。
pub fn install_approval_decision(
    tool: &str,
    args: &Value,
    full_access: bool,
    can_ask: bool,
) -> Option<PreToolDecision> {
    if full_access {
        return None;
    }
    if let Some(kind) = Kind::from_name(tool)
        && validate_write_input(kind, args).is_err()
    {
        return None;
    }
    if !can_ask {
        return Some(PreToolDecision::Deny {
            reason: "Installing a capability needs approval, but approval cannot be requested in this session, so nothing was installed.".into(),
            info: Some(ToolErrorInfo::new("ftai-packs", "CAPABILITY_APPROVAL_UNAVAILABLE")),
        });
    }
    Some(PreToolDecision::ask(
        Some(install_approval_reason(tool, args)),
        None,
    ))
}

/// 远端来源：git 仓库（可带分支、标签或提交），或 https 的 zip 地址（不带账号密码）。
pub fn remote_source(
    source_type: &str,
    url: &str,
    reference: Option<&str>,
) -> Result<PackInstallSource, String> {
    let address = url.trim();
    if address.is_empty() {
        return Err("url is required".into());
    }
    if source_type == "git" {
        let reference = reference
            .map(str::trim)
            .filter(|reference| !reference.is_empty())
            .map(str::to_owned);
        return Ok(PackInstallSource::Git {
            url: address.into(),
            reference,
            subpath: None,
        });
    }
    if reference.is_some() {
        return Err("ref is only valid for a git source".into());
    }
    let parsed = Url::parse(address).map_err(|_| format!("invalid url: {address}"))?;
    if parsed.scheme() != "https" || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("a zip url must use https and carry no credentials".into());
    }
    Ok(PackInstallSource::Url {
        url: address.into(),
    })
}

/// 空白项去掉，去完为空时不写（同旧版）。
fn strings(values: Option<&Vec<String>>) -> Option<Value> {
    let kept: Vec<Value> = values?
        .iter()
        .map(|value| value.trim())
        .filter(|value| !value.is_empty())
        .map(Value::from)
        .collect();
    (!kept.is_empty()).then(|| kept.into())
}

/// 键去掉首尾空白，空键丢掉；值必须都是字符串。去完为空时不写。
fn string_map(name: &str, values: Option<&Map<String, Value>>) -> Result<Option<Value>, String> {
    let Some(values) = values else {
        return Ok(None);
    };
    if values.values().any(|value| !value.is_string()) {
        return Err(format!("{name} values must be strings"));
    }
    let map: Map<String, Value> = values
        .iter()
        .map(|(key, value)| (key.trim().to_owned(), value.clone()))
        .filter(|(key, _)| !key.is_empty())
        .collect();
    Ok((!map.is_empty()).then(|| map.into()))
}

fn non_empty(name: &str, value: Option<&str>) -> Result<String, String> {
    let text = value.map(str::trim).unwrap_or_default();
    if text.is_empty() {
        return Err(format!("{name} is required"));
    }
    Ok(text.to_owned())
}

fn optional(value: Option<&str>) -> Option<String> {
    value
        .map(str::trim)
        .filter(|text| !text.is_empty())
        .map(str::to_owned)
}

#[derive(Deserialize)]
struct McpArgs {
    name: Option<String>,
    transport: String,
    command: Option<String>,
    args: Option<Vec<String>>,
    cwd: Option<String>,
    env: Option<Map<String, Value>>,
    env_vars: Option<Vec<String>>,
    url: Option<String>,
    bearer_token_env_var: Option<String>,
    http_headers: Option<Map<String, Value>>,
    env_http_headers: Option<Map<String, Value>>,
    replace_existing: Option<bool>,
}

/// 按工具参数拼出 MCP 服务器配置（字段同 `mcp.json`，键序同 0.12），配置本身的校验交给 mcp 插件。
fn mcp_server_config(args: &McpArgs) -> Result<Map<String, Value>, String> {
    let env = string_map("env", args.env.as_ref())?;
    let http_headers = string_map("http_headers", args.http_headers.as_ref())?;
    let env_http_headers = string_map("env_http_headers", args.env_http_headers.as_ref())?;
    let mut config = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            config.insert(key.into(), value);
        }
    };
    match args.transport.as_str() {
        "stdio" => {
            for (field, present) in [
                ("url", args.url.is_some()),
                ("bearer_token_env_var", args.bearer_token_env_var.is_some()),
                ("http_headers", args.http_headers.is_some()),
                ("env_http_headers", args.env_http_headers.is_some()),
            ] {
                if present {
                    return Err(format!("{field} is not supported for stdio servers"));
                }
            }
            put(
                "command",
                Some(non_empty("command", args.command.as_deref())?.into()),
            );
            put("args", strings(args.args.as_ref()));
            put("env", env);
            put("env_vars", strings(args.env_vars.as_ref()));
            put("cwd", optional(args.cwd.as_deref()).map(Value::from));
        }
        "streamableHttp" => {
            for (field, present) in [
                ("command", args.command.is_some()),
                ("args", args.args.is_some()),
                ("cwd", args.cwd.is_some()),
                ("env", args.env.is_some()),
                ("env_vars", args.env_vars.is_some()),
            ] {
                if present {
                    return Err(format!(
                        "{field} is not supported for streamableHttp servers"
                    ));
                }
            }
            let url = non_empty("url", args.url.as_deref())?;
            let lower = url.to_ascii_lowercase();
            if !(lower.starts_with("http://") || lower.starts_with("https://")) {
                return Err("url must be an http or https address".into());
            }
            put("url", Some(url.into()));
            put(
                "bearer_token_env_var",
                optional(args.bearer_token_env_var.as_deref()).map(Value::from),
            );
            put("http_headers", http_headers);
            put("env_http_headers", env_http_headers);
        }
        other => return Err(format!("unknown transport \"{other}\"")),
    }
    Ok(config)
}

/// 给模型看的 MCP 服务器摘要：传输方式与地址或命令，不带环境变量与请求头。
fn server_summary(name: &str, config: &Value) -> Map<String, Value> {
    let url = config.get("url").and_then(Value::as_str);
    let command = config.get("command").and_then(Value::as_str);
    json!({
        "name": name,
        "enabled": config.get("enabled") != Some(&Value::Bool(false)),
        "transport": if url.is_none() { "stdio" } else { "streamableHttp" },
        "endpoint": url.or(command).unwrap_or_default(),
    })
    .as_object()
    .cloned()
    .expect("object")
}

#[derive(Deserialize)]
struct SourceArgs {
    source_type: String,
    url: String,
    #[serde(rename = "ref")]
    reference: Option<String>,
    conflict_action: Option<String>,
    target_plugin_id: Option<String>,
}

#[derive(Clone, Copy)]
enum Kind {
    ListInstalled,
    InstallPlugin,
    InstallSkill,
    AddMcpServer,
}

impl Kind {
    fn from_name(name: &str) -> Option<Self> {
        match name {
            TOOL_LIST_INSTALLED => Some(Kind::ListInstalled),
            TOOL_INSTALL_PLUGIN => Some(Kind::InstallPlugin),
            TOOL_INSTALL_SKILL => Some(Kind::InstallSkill),
            TOOL_ADD_MCP_SERVER => Some(Kind::AddMcpServer),
            _ => None,
        }
    }

    fn parameters_str(self) -> &'static str {
        match self {
            Kind::ListInstalled => LIST_PARAMETERS,
            Kind::InstallPlugin => INSTALL_PLUGIN_PARAMETERS,
            Kind::InstallSkill => INSTALL_SKILL_PARAMETERS,
            Kind::AddMcpServer => ADD_MCP_PARAMETERS,
        }
    }
}

struct CapabilityTool {
    packs: Weak<FtaiPacks>,
    kind: Kind,
}

fn parse_args<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|error| error.to_string())
}

/// 校验插件安装参数（含冲突处理组合约束），供审批拦截与工具执行共用，避免两处校验漂移。
fn parse_plugin_request(value: Value) -> Result<(PackInstallSource, PackInstallOptions), String> {
    let args: SourceArgs = parse_args(value)?;
    let source = remote_source(&args.source_type, &args.url, args.reference.as_deref())?;
    let target = optional(args.target_plugin_id.as_deref());
    let action = match args.conflict_action.as_deref() {
        Some("installCopy") => Some(ConflictAction::InstallCopy),
        Some("updateExisting") => Some(ConflictAction::UpdateExisting),
        Some(other) => return Err(format!("unknown conflict_action \"{other}\"")),
        None => None,
    };
    if action == Some(ConflictAction::UpdateExisting) && target.is_none() {
        return Err("target_plugin_id is required to update an existing plugin".into());
    }
    if target.is_some() && action != Some(ConflictAction::UpdateExisting) {
        return Err(
            "target_plugin_id is only valid with conflict_action \"updateExisting\"".into(),
        );
    }
    Ok((
        source,
        PackInstallOptions {
            conflict_action: action,
            target,
        },
    ))
}

fn parse_skill_request(value: Value) -> Result<SkillInstallSource, String> {
    let args: SourceArgs = parse_args(value)?;
    match remote_source(&args.source_type, &args.url, args.reference.as_deref())? {
        PackInstallSource::Git { url, reference, .. } => {
            Ok(SkillInstallSource::Git { url, reference })
        }
        PackInstallSource::Url { url } => Ok(SkillInstallSource::Url { url }),
        PackInstallSource::Local { .. } => unreachable!("remote sources are git or url"),
    }
}

fn parse_mcp_request(value: Value) -> Result<(String, Value, bool), String> {
    let args: McpArgs = parse_args(value)?;
    let name = non_empty("name", args.name.as_deref())?;
    if !name
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
    {
        return Err("name may contain only letters, digits, underscores, and hyphens".into());
    }
    let config = Value::Object(mcp_server_config(&args)?);
    Ok((name, config, args.replace_existing == Some(true)))
}

/// 审批拦截阶段对写工具执行完整 schema + 语义校验，确保传给 `install_approval_reason` 的参数完整有效。
fn validate_write_input(kind: Kind, value: &Value) -> Result<(), String> {
    let schema: Value = serde_json::from_str(kind.parameters_str()).expect("valid schema");
    let violations = ftai_agent::args::violations(&schema, value);
    if !violations.is_empty() {
        return Err(violations.join("; "));
    }
    match kind {
        Kind::ListInstalled => Ok(()),
        Kind::InstallPlugin => parse_plugin_request(value.clone()).map(|_| ()),
        Kind::InstallSkill => parse_skill_request(value.clone()).map(|_| ()),
        Kind::AddMcpServer => parse_mcp_request(value.clone()).map(|_| ()),
    }
}

/// 格式化 `install_plugin` 返回给模型的 JSON，更新既有插件时返回 `"status": "updated"` 与 `add_mcp_server` 对齐。
pub fn format_pack_install_result(
    action: Option<ConflictAction>,
    outcome: PackInstallResult,
) -> Value {
    match outcome {
        PackInstallResult::Conflict(conflict) => {
            let candidates: Vec<Value> = conflict
                .candidates
                .iter()
                .map(|entry| {
                    let mut value = json!({ "id": entry.id, "name": entry.name });
                    if let Some(source) = entry
                        .installed_from
                        .as_ref()
                        .and_then(|origin| origin.source.clone())
                    {
                        value["source"] = source.into();
                    }
                    value
                })
                .collect();
            json!({ "status": "conflict", "candidates": candidates })
        }
        PackInstallResult::Pack(pack) => json!({
            "status": if action == Some(ConflictAction::UpdateExisting) { "updated" } else { "installed" },
            "plugin": { "id": pack.id, "name": pack.name, "version": pack.version },
        }),
    }
}

impl CapabilityTool {
    async fn run(packs: Arc<FtaiPacks>, kind: Kind, value: Value) -> Result<Value, String> {
        let remote = |error: ftai_remote::RemoteError| error.message;
        match kind {
            Kind::ListInstalled => {
                let entries = packs.list().await.map_err(remote)?;
                let skills = packs.skills.list(None).await;
                let servers = packs.mcp.list().await.map_err(remote)?;
                let plugins: Vec<Value> = entries
                    .iter()
                    .map(|pack| {
                        let mut value = json!({
                            "id": pack.id,
                            "name": pack.name,
                            "version": pack.version,
                            "enabled": pack.enabled,
                        });
                        if let Some(source) = pack
                            .installed_from
                            .as_ref()
                            .and_then(|origin| origin.source.clone())
                        {
                            value["source"] = source.into();
                        }
                        value
                    })
                    .collect();
                let skills: Vec<Value> = skills
                    .skills
                    .iter()
                    .map(|skill| {
                        let mut value = json!({ "name": skill.name, "path": skill.path, "enabled": skill.enabled });
                        if let Some(pack) = &skill.pack {
                            value["plugin"] = pack.clone().into();
                        }
                        value
                    })
                    .collect();
                let servers: Vec<Value> = servers
                    .iter()
                    .map(|server| {
                        let mut value = server_summary(
                            server["name"].as_str().unwrap_or_default(),
                            &server["config"],
                        );
                        if let Some(pack) = server.get("pack").and_then(Value::as_str) {
                            value.insert("plugin".into(), pack.into());
                        }
                        Value::Object(value)
                    })
                    .collect();
                Ok(json!({ "plugins": plugins, "skills": skills, "mcp_servers": servers }))
            }
            Kind::InstallPlugin => {
                let (source, options) = parse_plugin_request(value)?;
                let action = options.conflict_action;
                let outcome = packs.add(source, options).await.map_err(remote)?;
                Ok(format_pack_install_result(action, outcome))
            }
            Kind::InstallSkill => {
                let source = parse_skill_request(value)?;
                let path = packs.skills.add(source).await.map_err(remote)?;
                Ok(json!({ "status": "installed", "path": path }))
            }
            Kind::AddMcpServer => {
                let (name, config, replace_existing) = parse_mcp_request(value)?;
                // 只比用户自己添加的：能力包带的同名服务器会被用户的盖住（同界面添加），但不阻止覆盖并附带提醒
                let servers = packs.mcp.list().await.map_err(remote)?;
                let existing = servers
                    .iter()
                    .find(|server| server["name"] == name.as_str() && server.get("pack").is_none());
                let shadowed_pack = servers
                    .iter()
                    .find_map(|server| {
                        (server["name"] == name.as_str())
                            .then(|| server.get("pack").and_then(Value::as_str))
                            .flatten()
                    })
                    .map(str::to_owned);
                if let Some(existing) = existing
                    && !replace_existing
                {
                    return Ok(
                        json!({ "status": "conflict", "existing": server_summary(&name, &existing["config"]) }),
                    );
                }
                let status = if existing.is_none() {
                    packs.mcp.add(&name, &config).await.map_err(remote)?;
                    "installed"
                } else {
                    packs.mcp.update(&name, &config).await.map_err(remote)?;
                    "updated"
                };
                let mut out = json!({ "status": status, "server": server_summary(&name, &config) });
                if let Some(pack_id) = shadowed_pack {
                    out["warning"] = json!(format!(
                        "MCP server \"{name}\" is already provided by plugin \"{pack_id}\"; this user configuration now shadows it."
                    ));
                }
                Ok(out)
            }
        }
    }
}

impl ToolExecutor for CapabilityTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let packs = self.packs.upgrade();
        let kind = self.kind;
        async move {
            let schema: Value = serde_json::from_str(kind.parameters_str()).expect("valid schema");
            let value = ftai_agent::args::parse(&exec.arguments);
            let violations = ftai_agent::args::violations(&schema, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let Some(packs) = packs else {
                return ToolResult::error("plugins are unavailable");
            };
            match CapabilityTool::run(packs, kind, value).await {
                Ok(value) => ToolResult::ok(value.to_string()),
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

fn tool(
    packs: &Weak<FtaiPacks>,
    kind: Kind,
    name: &str,
    description: &str,
    parameters: &str,
) -> Tool {
    Tool {
        schema: ToolSchema {
            name: name.into(),
            description: description.into(),
            parameters: serde_json::from_str(parameters).expect("valid schema"),
        },
        executor: Arc::new(CapabilityTool {
            packs: packs.clone(),
            kind,
        }),
        // 审批在 `tools/pre-execute` 上按权限模式判断
        needs_approval: false,
    }
}

/// 四个工具。
pub fn capability_tools(packs: &Weak<FtaiPacks>) -> [Tool; 4] {
    [
        tool(
            packs,
            Kind::ListInstalled,
            TOOL_LIST_INSTALLED,
            LIST_DESCRIPTION,
            LIST_PARAMETERS,
        ),
        tool(
            packs,
            Kind::InstallPlugin,
            TOOL_INSTALL_PLUGIN,
            INSTALL_PLUGIN_DESCRIPTION,
            INSTALL_PLUGIN_PARAMETERS,
        ),
        tool(
            packs,
            Kind::InstallSkill,
            TOOL_INSTALL_SKILL,
            INSTALL_SKILL_DESCRIPTION,
            INSTALL_SKILL_PARAMETERS,
        ),
        tool(
            packs,
            Kind::AddMcpServer,
            TOOL_ADD_MCP_SERVER,
            ADD_MCP_DESCRIPTION,
            ADD_MCP_PARAMETERS,
        ),
    ]
}
