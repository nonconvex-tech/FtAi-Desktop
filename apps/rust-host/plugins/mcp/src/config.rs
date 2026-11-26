//! `mcp.json` 里单个服务器配置的校验与解析，规则照 0.12 的 config.ts（又照旧版 `config.toml` 的 `mcp_servers`）：
//! 有 `command` 是 stdio、有 `url` 是 streamable HTTP，另一种传输的字段出现即无效；不接受明文 `bearer_token`；
//! 不认识的字段无效。旧版只在远程主机上有意义的 `environment_id`、`env_vars` 的 `remote` 来源，以及 `required`、
//! `supports_parallel_tool_calls` 不迁移，出现即无效。错误说明逐字同 0.12，原样显示给用户。
//!
//! 规范化的配置是 JSON 对象（[`McpServerConfig`]），字段顺序同 0.12 写回 `mcp.json` 的顺序；数字原样保留（`30` 不会写成
//! `30.0`）。界面看到与提交的配置是同一套字段的类型（[`McpServerConfigView`]、[`McpServerConfigInput`]），校验仍按 JSON
//! 走这里，与 `mcp.json`、能力包、插件登记的配置共用一套报错。

use std::collections::{BTreeMap, BTreeSet};
use std::marker::PhantomData;

use serde::de::{MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Number, Value};
use ts_rs::TS;

/// 同旧版的默认值：启动 30 秒，单次工具调用 300 秒。
pub const DEFAULT_STARTUP_TIMEOUT_MS: f64 = 30_000.0;
pub const DEFAULT_TOOL_TIMEOUT_MS: f64 = 300_000.0;

const APPROVAL_MODES: [&str; 3] = ["auto", "prompt", "approve"];

/// 两种传输共用的字段。
const COMMON_FIELDS: [&str; 9] = [
    "enabled",
    "startup_timeout_sec",
    "startup_timeout_ms",
    "tool_timeout_sec",
    "default_tools_approval_mode",
    "enabled_tools",
    "disabled_tools",
    "tools",
    "scopes",
];
const STDIO_FIELDS: [&str; 5] = ["command", "args", "env", "env_vars", "cwd"];
const HTTP_FIELDS: [&str; 6] = [
    "url",
    "bearer_token_env_var",
    "http_headers",
    "env_http_headers",
    "oauth",
    "oauth_resource",
];
/// 旧版接受但忽略的字段（早期写法里的服务器名），读入时丢掉。
const IGNORED_FIELDS: [&str; 1] = ["name"];

/// 规范化的服务器配置（只含认识的字段）。
pub type McpServerConfig = Map<String, Value>;

/// 配置无效：说明哪个字段、为什么，原样显示给用户（技术文本，同旧版）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpConfigError(pub String);

impl std::fmt::Display for McpConfigError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for McpConfigError {}

fn invalid(message: impl Into<String>) -> McpConfigError {
    McpConfigError(message.into())
}

/// 工具的审批方式：`auto` 按工具标注与权限模式判断，`prompt` 除完全访问外总是询问，`approve` 不再询问。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ApprovalMode {
    Auto,
    Prompt,
    Approve,
}

impl ApprovalMode {
    fn parse(value: &str) -> Option<ApprovalMode> {
        match value {
            "auto" => Some(ApprovalMode::Auto),
            "prompt" => Some(ApprovalMode::Prompt),
            "approve" => Some(ApprovalMode::Approve),
            _ => None,
        }
    }
}

/// 名字 → 值，按写入的顺序（同 JS 对象的键序）：环境变量、请求头与工具设置照用户写的顺序列出，改完写回 `mcp.json` 时
/// 顺序不变。重复的名字取后一个值、留在先出现的位置（同 `JSON.parse`）。
#[derive(Debug, Clone, PartialEq, Default)]
pub struct OrderedMap<V>(pub Vec<(String, V)>);

impl<V: Serialize> Serialize for OrderedMap<V> {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.collect_map(self.0.iter().map(|(name, value)| (name, value)))
    }
}

impl<'de, V: Deserialize<'de>> Deserialize<'de> for OrderedMap<V> {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct Entries<V>(PhantomData<V>);

        impl<'de, V: Deserialize<'de>> Visitor<'de> for Entries<V> {
            type Value = OrderedMap<V>;

            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("an object")
            }

            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
                let mut entries: Vec<(String, V)> = Vec::new();
                while let Some((name, value)) = map.next_entry::<String, V>()? {
                    match entries.iter_mut().find(|(existing, _)| *existing == name) {
                        Some(entry) => entry.1 = value,
                        None => entries.push((name, value)),
                    }
                }
                Ok(OrderedMap(entries))
            }
        }

        deserializer.deserialize_map(Entries(PhantomData))
    }
}

/// stdio 服务器要从宿主环境带过去的变量：写名字，或 `{ name, source: "local" }`（旧版的写法）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(untagged)]
pub enum McpEnvVar {
    Name(String),
    Entry {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[ts(optional)]
        source: Option<String>,
    },
}

/// 单个工具的设置。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct McpToolConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub approval_mode: Option<ApprovalMode>,
}

/// HTTP 服务器的 OAuth 设置。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
pub struct McpOAuthConfig {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub client_id: Option<String>,
}

/// 界面看到与提交的服务器配置：字段与顺序同 `mcp.json` 里规范化的配置（沿用旧版 `config.toml` 的 `[mcp_servers.<名字>]`）。
/// 有 `command` 的是 stdio 服务器，有 `url` 的是 streamable HTTP 服务器，两种传输的字段不能混用。数字原样写回（`30` 不会
/// 写成 `30.0`）。提交的配置按 JSON 交给 [`parse_server_config`] 校验，与 `mcp.json`、能力包、插件登记的配置同一套报错。
///
/// `S` 是环境变量与请求头的值：机密只写不读（M3 决定 4），界面看到的一律为 null、只给名字；提交时为 null 表示保留已存的值
/// （[`with_kept_values`]）。第三方插件的界面一半与应用同页运行，界面拿得到的它们也拿得到，所以值不出宿主。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(deny_unknown_fields)]
#[ts(optional_fields)]
pub struct McpServerConfigOf<S> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<std::collections::HashMap<String, S>>")]
    pub env: Option<OrderedMap<S>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env_vars: Option<Vec<McpEnvVar>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    /// 令牌所在的环境变量名；令牌本身不写进配置。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_token_env_var: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<std::collections::HashMap<String, S>>")]
    pub http_headers: Option<OrderedMap<S>>,
    /// 请求头名 → 取值的环境变量名。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<std::collections::HashMap<String, String>>")]
    pub env_http_headers: Option<OrderedMap<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth: Option<McpOAuthConfig>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub oauth_resource: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_timeout_sec: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub startup_timeout_ms: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_timeout_sec: Option<Number>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_tools_approval_mode: Option<ApprovalMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub enabled_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disabled_tools: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<std::collections::HashMap<String, McpToolConfig>>")]
    pub tools: Option<OrderedMap<McpToolConfig>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub scopes: Option<Vec<String>>,
}

/// 界面看到的服务器配置：环境变量与请求头只给名字，值一律为 null（表示已设置）。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct McpServerConfigView(pub McpServerConfigOf<()>);

/// 添加与修改时提交的配置。环境变量与请求头给出完整的名字集合：值为字符串时设为它，为 null 时保留已存的值（只有修改、
/// 且这个名字已存时可用），不在里面的名字删除。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct McpServerConfigInput(pub McpServerConfigOf<Option<String>>);

/// stdio 服务器的传输。
#[derive(Debug, Clone, PartialEq)]
pub struct StdioTransport {
    pub command: String,
    pub args: Vec<String>,
    /// 按配置里的顺序。
    pub env: Vec<(String, String)>,
    /// 要从宿主环境带过去的变量名。
    pub env_vars: Vec<String>,
    pub cwd: Option<String>,
}

/// streamable HTTP 服务器的传输与认证。
#[derive(Debug, Clone, PartialEq)]
pub struct HttpTransport {
    pub url: String,
    pub bearer_token_env_var: Option<String>,
    pub http_headers: Vec<(String, String)>,
    pub env_http_headers: Vec<(String, String)>,
    pub scopes: Option<Vec<String>>,
    pub oauth_client_id: Option<String>,
    pub oauth_resource: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Transport {
    Stdio(StdioTransport),
    Http(HttpTransport),
}

/// 解析后的服务器：运行时只读这一份。
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedServer {
    pub name: String,
    pub enabled: bool,
    pub transport: Transport,
    pub startup_timeout_ms: f64,
    pub tool_timeout_ms: f64,
    /// 只开放这些工具；没写时全部开放。
    pub enabled_tools: Option<BTreeSet<String>>,
    pub disabled_tools: BTreeSet<String>,
    pub default_approval_mode: Option<ApprovalMode>,
    pub tool_approval_modes: BTreeMap<String, ApprovalMode>,
}

/// 服务器名：同旧版只许字母、数字、`_` 与 `-`；模型看到的工具名超长时由工具桥加摘要截断。
pub fn assert_server_name(name: &str) -> Result<(), McpConfigError> {
    let valid = !name.is_empty()
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-');
    if valid {
        Ok(())
    } else {
        Err(invalid(format!(
            "server name \"{name}\" may only contain letters, digits, \"_\" and \"-\""
        )))
    }
}

fn string_field(value: &Value, field: &str) -> Result<Value, McpConfigError> {
    match value.as_str() {
        Some(text) if !text.trim().is_empty() => Ok(value.clone()),
        _ => Err(invalid(format!("{field} must be a non-empty string"))),
    }
}

fn string_list(value: &Value, field: &str) -> Result<Value, McpConfigError> {
    match value.as_array() {
        Some(items) if items.iter().all(Value::is_string) => Ok(value.clone()),
        _ => Err(invalid(format!("{field} must be a list of strings"))),
    }
}

fn string_map(value: &Value, field: &str) -> Result<Value, McpConfigError> {
    match value.as_object() {
        Some(map) if map.values().all(Value::is_string) => Ok(value.clone()),
        _ => Err(invalid(format!("{field} must map names to strings"))),
    }
}

fn seconds(value: &Value, field: &str) -> Result<Value, McpConfigError> {
    match value.as_f64() {
        Some(number) if value.is_number() && number.is_finite() && number >= 0.0 => {
            Ok(value.clone())
        }
        _ => Err(invalid(format!("{field} must be a non-negative number"))),
    }
}

fn approval_mode(value: &Value, field: &str) -> Result<Value, McpConfigError> {
    match value.as_str().and_then(ApprovalMode::parse) {
        Some(_) => Ok(value.clone()),
        None => Err(invalid(format!(
            "{field} must be one of {}",
            APPROVAL_MODES.join(", ")
        ))),
    }
}

/// JS 的 `String(value)`：报错里引用来源时用。
fn js_string(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        Value::Null => "null".to_owned(),
        Value::Array(_) => value
            .as_array()
            .unwrap()
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(other),
            })
            .collect::<Vec<_>>()
            .join(","),
        Value::Object(_) => "[object Object]".to_owned(),
        other => other.to_string(),
    }
}

fn env_var_list(value: &Value) -> Result<Value, McpConfigError> {
    let Some(items) = value.as_array() else {
        return Err(invalid("env_vars must be a list"));
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        if item.is_string() {
            out.push(item.clone());
            continue;
        }
        let entry = item.as_object().filter(|entry| {
            entry.get("name").is_some_and(Value::is_string)
                && entry.keys().all(|key| key == "name" || key == "source")
        });
        let Some(entry) = entry else {
            return Err(invalid(
                "env_vars entries must be a name or { name, source }",
            ));
        };
        let name = entry["name"].as_str().unwrap();
        // 旧版的 remote 来源只对远程主机上的 stdio 服务器有意义，远程环境不迁移
        match entry.get("source") {
            None => out.push(serde_json::json!({ "name": name })),
            Some(Value::String(source)) if source == "local" => {
                out.push(serde_json::json!({ "name": name, "source": "local" }))
            }
            Some(source) => {
                return Err(invalid(format!(
                    "env_vars entry `{name}` uses source `{}`, which is not supported",
                    js_string(source)
                )));
            }
        }
    }
    Ok(Value::Array(out))
}

fn tools_map(value: &Value) -> Result<Value, McpConfigError> {
    let Some(tools) = value.as_object() else {
        return Err(invalid("tools must map tool names to settings"));
    };
    let mut out = Map::new();
    for (tool, settings) in tools {
        let settings = settings
            .as_object()
            .filter(|settings| settings.keys().all(|key| key == "approval_mode"));
        let Some(settings) = settings else {
            return Err(invalid(format!("tools.{tool} may only set approval_mode")));
        };
        let mut entry = Map::new();
        if let Some(mode) = settings.get("approval_mode") {
            entry.insert(
                "approval_mode".into(),
                approval_mode(mode, &format!("tools.{tool}.approval_mode"))?,
            );
        }
        out.insert(tool.clone(), Value::Object(entry));
    }
    Ok(Value::Object(out))
}

/// 校验一个服务器的配置并整理成规范形状（只含认识的字段，旧版忽略的字段丢掉），写回文件的就是它。
pub fn parse_server_config(value: &Value) -> Result<McpServerConfig, McpConfigError> {
    let Some(value) = value.as_object() else {
        return Err(invalid("server config must be an object"));
    };
    for key in value.keys() {
        if key == "bearer_token" {
            return Err(invalid(
                "bearer_token is not supported; put the token in an environment variable and set bearer_token_env_var",
            ));
        }
        let known = COMMON_FIELDS.contains(&key.as_str())
            || STDIO_FIELDS.contains(&key.as_str())
            || HTTP_FIELDS.contains(&key.as_str())
            || IGNORED_FIELDS.contains(&key.as_str());
        if !known {
            return Err(invalid(format!("unknown field `{key}`")));
        }
    }
    // JSON 里的 null 与 0.12 的 undefined 不同：写了 null 当作写了这个字段（同 0.12 按 `!== undefined` 判断）
    let field = |key: &str| value.get(key);
    let stdio = field("command").is_some();
    let http = !stdio && field("url").is_some();
    if !stdio && !http {
        return Err(invalid(
            "set either command (stdio) or url (streamable HTTP)",
        ));
    }
    // 另一种传输的字段出现即无效（同旧版的 throw_if_set）
    let others: &[&str] = if stdio { &HTTP_FIELDS } else { &STDIO_FIELDS };
    for key in others {
        if field(key).is_some() {
            let kind = if stdio { "stdio" } else { "streamable HTTP" };
            return Err(invalid(format!(
                "{key} is not supported for {kind} servers"
            )));
        }
    }

    let mut config = Map::new();
    if stdio {
        config.insert(
            "command".into(),
            string_field(&value["command"], "command")?,
        );
        if let Some(args) = field("args") {
            config.insert("args".into(), string_list(args, "args")?);
        }
        if let Some(env) = field("env") {
            config.insert("env".into(), string_map(env, "env")?);
        }
        if let Some(env_vars) = field("env_vars") {
            config.insert("env_vars".into(), env_var_list(env_vars)?);
        }
        if let Some(cwd) = field("cwd") {
            config.insert("cwd".into(), string_field(cwd, "cwd")?);
        }
    } else {
        let url = string_field(&value["url"], "url")?;
        let text = url.as_str().unwrap();
        let parsed = url::Url::parse(text)
            .map_err(|_| invalid(format!("url \"{text}\" is not a valid URL")))?;
        if parsed.scheme() != "http" && parsed.scheme() != "https" {
            return Err(invalid("url must use http or https"));
        }
        config.insert("url".into(), url);
        if let Some(variable) = field("bearer_token_env_var") {
            config.insert(
                "bearer_token_env_var".into(),
                string_field(variable, "bearer_token_env_var")?,
            );
        }
        if let Some(headers) = field("http_headers") {
            config.insert("http_headers".into(), string_map(headers, "http_headers")?);
        }
        if let Some(headers) = field("env_http_headers") {
            config.insert(
                "env_http_headers".into(),
                string_map(headers, "env_http_headers")?,
            );
        }
        if let Some(oauth) = field("oauth") {
            let oauth = oauth
                .as_object()
                .filter(|oauth| oauth.keys().all(|key| key == "client_id"));
            let Some(oauth) = oauth else {
                return Err(invalid("oauth may only set client_id"));
            };
            let mut entry = Map::new();
            if let Some(client) = oauth.get("client_id") {
                entry.insert("client_id".into(), string_field(client, "oauth.client_id")?);
            }
            config.insert("oauth".into(), Value::Object(entry));
        }
        if let Some(resource) = field("oauth_resource") {
            config.insert(
                "oauth_resource".into(),
                string_field(resource, "oauth_resource")?,
            );
        }
    }
    if let Some(enabled) = field("enabled") {
        if !enabled.is_boolean() {
            return Err(invalid("enabled must be true or false"));
        }
        config.insert("enabled".into(), enabled.clone());
    }
    for key in [
        "startup_timeout_sec",
        "startup_timeout_ms",
        "tool_timeout_sec",
    ] {
        if let Some(number) = field(key) {
            config.insert(key.into(), seconds(number, key)?);
        }
    }
    if let Some(mode) = field("default_tools_approval_mode") {
        config.insert(
            "default_tools_approval_mode".into(),
            approval_mode(mode, "default_tools_approval_mode")?,
        );
    }
    for key in ["enabled_tools", "disabled_tools"] {
        if let Some(list) = field(key) {
            config.insert(key.into(), string_list(list, key)?);
        }
    }
    if let Some(tools) = field("tools") {
        config.insert("tools".into(), tools_map(tools)?);
    }
    if let Some(scopes) = field("scopes") {
        config.insert("scopes".into(), string_list(scopes, "scopes")?);
    }
    Ok(config)
}

/// 交给界面的配置：环境变量值与请求头值换成 null，只留名字（M3 决定 4：机密只写不读）。
pub fn config_view(config: &McpServerConfig) -> McpServerConfigView {
    let mut view = config.clone();
    for key in ["env", "http_headers"] {
        if let Some(Value::Object(values)) = view.get_mut(key) {
            for value in values.values_mut() {
                *value = Value::Null;
            }
        }
    }
    // 规范化的配置只含视图认识的字段、类型也一致（都由 parse_server_config 校验过），转换不会失败；万一两边对不上
    // （改了一边忘了另一边），记错误并显示空配置
    serde_json::from_value(Value::Object(view)).unwrap_or_else(|error| {
        tracing::error!("ftai-mcp: normalized config does not fit the view: {error}");
        McpServerConfigView::default()
    })
}

/// 把界面提交的配置里要保留的值（null）换成已存的值，结果再交给 [`parse_server_config`] 校验。添加时 `stored` 为 None，
/// 此时不接受 null。
pub fn with_kept_values(
    input: &Value,
    stored: Option<&McpServerConfig>,
) -> Result<Value, McpConfigError> {
    let Some(object) = input.as_object() else {
        return Ok(input.clone());
    };
    let mut out = object.clone();
    for field in ["env", "http_headers"] {
        let Some(Value::Object(values)) = object.get(field) else {
            continue;
        };
        let saved = stored
            .and_then(|stored| stored.get(field))
            .and_then(Value::as_object);
        let mut resolved = Map::new();
        for (key, value) in values {
            if !value.is_null() {
                resolved.insert(key.clone(), value.clone());
                continue;
            }
            let Some(kept) = saved.and_then(|saved| saved.get(key)) else {
                return Err(invalid(format!(
                    "{field}.{key} has no saved value to keep; enter its value"
                )));
            };
            resolved.insert(key.clone(), kept.clone());
        }
        out.insert(field.into(), Value::Object(resolved));
    }
    Ok(Value::Object(out))
}

fn strings(value: Option<&Value>) -> Vec<String> {
    value
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| item.as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default()
}

fn pairs(value: Option<&Value>) -> Vec<(String, String)> {
    value
        .and_then(Value::as_object)
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| {
                    value.as_str().map(|value| (key.clone(), value.to_owned()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn text(value: Option<&Value>) -> Option<String> {
    value.and_then(Value::as_str).map(str::to_owned)
}

/// 把规范化的配置解析成运行时用的形状。
pub fn resolve_server(name: &str, config: &McpServerConfig) -> ResolvedServer {
    let transport = if config.contains_key("command") {
        Transport::Stdio(StdioTransport {
            command: text(config.get("command")).unwrap_or_default(),
            args: strings(config.get("args")),
            env: pairs(config.get("env")),
            env_vars: config
                .get("env_vars")
                .and_then(Value::as_array)
                .map(|items| {
                    items
                        .iter()
                        .filter_map(|item| {
                            item.as_str()
                                .or_else(|| item.get("name").and_then(Value::as_str))
                                .map(str::to_owned)
                        })
                        .collect()
                })
                .unwrap_or_default(),
            cwd: text(config.get("cwd")),
        })
    } else {
        Transport::Http(HttpTransport {
            url: text(config.get("url")).unwrap_or_default(),
            bearer_token_env_var: text(config.get("bearer_token_env_var")),
            http_headers: pairs(config.get("http_headers")),
            env_http_headers: pairs(config.get("env_http_headers")),
            scopes: config.get("scopes").map(|scopes| strings(Some(scopes))),
            oauth_client_id: text(config.get("oauth").and_then(|oauth| oauth.get("client_id"))),
            oauth_resource: text(config.get("oauth_resource")),
        })
    };
    let number = |key: &str| config.get(key).and_then(Value::as_f64);
    // 秒优先于毫秒（同旧版）
    let startup_timeout_ms = number("startup_timeout_sec")
        .map(|seconds| seconds * 1000.0)
        .or_else(|| number("startup_timeout_ms"))
        .unwrap_or(DEFAULT_STARTUP_TIMEOUT_MS);
    let mut tool_approval_modes = BTreeMap::new();
    if let Some(Value::Object(tools)) = config.get("tools") {
        for (tool, settings) in tools {
            if let Some(mode) = settings
                .get("approval_mode")
                .and_then(Value::as_str)
                .and_then(ApprovalMode::parse)
            {
                tool_approval_modes.insert(tool.clone(), mode);
            }
        }
    }
    ResolvedServer {
        name: name.to_owned(),
        enabled: config
            .get("enabled")
            .and_then(Value::as_bool)
            .unwrap_or(true),
        transport,
        startup_timeout_ms,
        tool_timeout_ms: number("tool_timeout_sec")
            .map_or(DEFAULT_TOOL_TIMEOUT_MS, |seconds| seconds * 1000.0),
        enabled_tools: config
            .get("enabled_tools")
            .map(|tools| strings(Some(tools)).into_iter().collect()),
        disabled_tools: strings(config.get("disabled_tools")).into_iter().collect(),
        default_approval_mode: config
            .get("default_tools_approval_mode")
            .and_then(Value::as_str)
            .and_then(ApprovalMode::parse),
        tool_approval_modes,
    }
}

/// 工具是否开放给模型：先看 `enabled_tools`（写了就只开放其中的），再去掉 `disabled_tools`（同旧版）。
pub fn tool_included(server: &ResolvedServer, tool: &str) -> bool {
    if server
        .enabled_tools
        .as_ref()
        .is_some_and(|enabled| !enabled.contains(tool))
    {
        return false;
    }
    !server.disabled_tools.contains(tool)
}

/// 工具生效的审批方式：工具自己的设置，其次是服务器的默认值，都没有时是 `auto`（同旧版）。
pub fn tool_approval_mode(server: &ResolvedServer, tool: &str) -> ApprovalMode {
    server
        .tool_approval_modes
        .get(tool)
        .copied()
        .or(server.default_approval_mode)
        .unwrap_or(ApprovalMode::Auto)
}
