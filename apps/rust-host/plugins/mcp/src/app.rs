//! MCP App（工具附带的 `ui://` 界面）的元数据解析与资源校验，同 0.12 的 mcp-app.ts（翻译自旧版 `ftai-mcp/src/mcp_apps.rs`），
//! 规则与报错逐字不变。App 的界面与它发起的调用都不可信：元数据写错、资源不合规时一律失败关闭，交给界面的只有校验后的
//! HTML、CSP 与边框偏好。界面用到的 MCP App 类型（界面资源、工具结果、`tool/result.meta`）也在这里，界面的类型由它们生成
//! （tests/typescript.rs）。

use std::collections::BTreeSet;

use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use ts_rs::TS;
use url::Url;

/// 握手时声明的扩展：声明了，按渐进增强设计的服务器才会给出带界面的工具。
pub const MCP_APPS_EXTENSION_ID: &str = "io.modelcontextprotocol/ui";
pub const MCP_APPS_RESOURCE_MIME_TYPE: &str = "text/html;profile=mcp-app";

/// 界面资源的上限（同旧版）：5 MB，读取 10 秒超时（即使工具调用的超时更长）。
pub const MCP_APP_MAX_RESOURCE_BYTES: usize = 5 * 1024 * 1024;
pub const MCP_APP_RESOURCE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

const MAX_URI_BYTES: usize = 2_048;
const PERMISSIONS: [&str; 4] = ["camera", "microphone", "geolocation", "clipboardWrite"];

/// 界面元数据或资源不合规；说明只记日志与给界面的 `reason`，不带 HTML。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpAppValidationError(pub String);

impl std::fmt::Display for McpAppValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for McpAppValidationError {}

fn invalid(message: impl Into<String>) -> McpAppValidationError {
    McpAppValidationError(message.into())
}

/// 谁能调一个带界面声明的工具。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Visibility {
    Model,
    App,
}

/// 工具 `_meta` 里的界面声明。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct McpAppToolMeta {
    /// 工具结果用这个界面显示。
    pub resource_uri: Option<String>,
    /// 谁能调这个工具；未声明时模型与 App 都能调（规范的默认值）。按 model、app 的顺序，不重复。
    pub visibility: Option<Vec<Visibility>>,
}

/// 界面资源声明的 CSP 来源（已规范化、排序）。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpAppCsp {
    pub connect_domains: Vec<String>,
    pub resource_domains: Vec<String>,
    pub frame_domains: Vec<String>,
    pub base_uri_domains: Vec<String>,
}

/// 校验过的 MCP App 界面：界面不会拿到服务器的原始 `resources/read` 内容。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpAppResource {
    pub uri: String,
    pub html: String,
    pub csp: McpAppCsp,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub prefers_border: Option<bool>,
}

/// 交给 App 或登记方的工具结果（MCP 的 CallToolResult）：只保留规范的四个字段，`isError` 原样交回。
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpAppToolResult {
    pub content: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub structured_content: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub is_error: Option<bool>,
    #[serde(rename = "_meta", default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub meta: Option<Map<String, Value>>,
}

/// 带界面的工具在 `tool/result.meta` 里存的内容，随会话落盘：对话里据此显示 MCP App，实时与历史还原同一来源，模型看不到。
/// 只有声明了 `ui.resourceUri`、调用成功的结果才有（调用失败与 isError 的不带）。模型调这类工具时由连接写下（connection.rs
/// 的 `McpTool`，同 0.12 的 presentationMeta），导入旧版会话时由导入器按这个类型写下。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct McpAppResultMeta {
    /// 服务器名。
    pub server: String,
    /// 能力包自带的服务器：所属能力包的 id（对话里标出「来自 某能力包」）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pack: Option<String>,
    /// 服务器自己的工具名。
    pub tool: String,
    /// 工具声明的界面（`ui://`）。
    pub resource_uri: String,
    /// 服务器的完整结果（content 原样、图片带原始数据，加上 structuredContent 与 `_meta`），不是交给模型的投影；不带 isError。
    pub result: McpAppToolResult,
}

fn optional_object<'a>(
    value: Option<&'a Value>,
    field: &str,
) -> Result<Option<&'a Map<String, Value>>, McpAppValidationError> {
    match value {
        None => Ok(None),
        Some(Value::Object(object)) => Ok(Some(object)),
        Some(_) => Err(invalid(format!(
            "MCP App metadata field `{field}` must be an object"
        ))),
    }
}

fn optional_string<'a>(
    value: Option<&'a Value>,
    field: &str,
) -> Result<Option<&'a str>, McpAppValidationError> {
    match value {
        None => Ok(None),
        Some(Value::String(text)) if !text.is_empty() => Ok(Some(text)),
        Some(_) => Err(invalid(format!(
            "MCP App metadata field `{field}` must be a non-empty string"
        ))),
    }
}

/// 校验 `ui://` 资源地址：有长度上限，不带用户信息，主机或路径至少有一个。
pub fn validate_ui_resource_uri(uri: &str) -> Result<(), McpAppValidationError> {
    if uri.len() > MAX_URI_BYTES || !uri.starts_with("ui://") {
        return Err(invalid(
            "MCP App resource URI is invalid: expected a bounded ui:// URI",
        ));
    }
    let parsed =
        Url::parse(uri).map_err(|_| invalid("MCP App resource URI is invalid: malformed URI"))?;
    let has_identity = parsed.host_str().is_some_and(|host| !host.is_empty())
        || !parsed.path().trim_matches('/').is_empty();
    if !parsed.username().is_empty() || parsed.password().is_some() || !has_identity {
        return Err(invalid(
            "MCP App resource URI is invalid: URI contains unsupported authority or an empty identity",
        ));
    }
    Ok(())
}

/// 按规范解析工具 `_meta.ui`，兼容扁平的旧字段 `ui/resourceUri` 与 `openai/outputTemplate`。几处声明的地址不一致时失败，
/// 免得选错资源。没有任何界面字段时为 None。
pub fn parse_app_tool_meta(
    meta: Option<&Value>,
) -> Result<Option<McpAppToolMeta>, McpAppValidationError> {
    let Some(Value::Object(meta)) = meta else {
        return Ok(None);
    };
    let ui = optional_object(meta.get("ui"), "ui")?;
    let declared: Vec<&str> = [
        optional_string(ui.and_then(|ui| ui.get("resourceUri")), "ui.resourceUri")?,
        optional_string(meta.get("ui/resourceUri"), "ui/resourceUri")?,
        optional_string(meta.get("openai/outputTemplate"), "openai/outputTemplate")?,
    ]
    .into_iter()
    .flatten()
    .collect();
    if declared.iter().any(|uri| *uri != declared[0]) {
        return Err(invalid(
            "MCP App metadata declares conflicting resource URIs",
        ));
    }
    let resource_uri = match declared.first() {
        Some(uri) => {
            validate_ui_resource_uri(uri)?;
            Some((*uri).to_owned())
        }
        None => None,
    };
    let visibility = parse_visibility(ui.and_then(|ui| ui.get("visibility")))?;
    if resource_uri.is_none() && visibility.is_none() {
        return Ok(None);
    }
    Ok(Some(McpAppToolMeta {
        resource_uri,
        visibility,
    }))
}

fn parse_visibility(
    value: Option<&Value>,
) -> Result<Option<Vec<Visibility>>, McpAppValidationError> {
    let Some(value) = value else {
        return Ok(None);
    };
    let Some(items) = value.as_array() else {
        return Err(invalid(
            "MCP App metadata field `ui.visibility` must be an array",
        ));
    };
    let mut targets = BTreeSet::new();
    for item in items {
        let Some(item) = item.as_str() else {
            return Err(invalid(
                "MCP App metadata field `ui.visibility[]` must be a string",
            ));
        };
        targets.insert(match item {
            "model" => Visibility::Model,
            "app" => Visibility::App,
            other => {
                return Err(invalid(format!(
                    "MCP App tool visibility `{other}` is unsupported"
                )));
            }
        });
    }
    Ok(Some(targets.into_iter().collect()))
}

/// 校验 `resources/read` 的完整响应并取出 HTML：只能有一项内容、地址与请求的一致、MIME 为 MCP App 专用的、不超过上限、
/// HTML 非空；`_meta.ui` 里的 CSP 来源、权限、域名与边框偏好按规范校验。错误里不带 HTML。
pub fn validate_app_resource(
    requested_uri: &str,
    result: &Value,
    max_bytes: usize,
) -> Result<McpAppResource, McpAppValidationError> {
    validate_ui_resource_uri(requested_uri)?;
    let contents = result
        .get("contents")
        .and_then(Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    if contents.len() != 1 {
        return Err(invalid(format!(
            "MCP App resource response must contain exactly one content item, got {}",
            contents.len()
        )));
    }
    let content = contents[0]
        .as_object()
        .filter(|content| content.get("uri").is_some_and(Value::is_string))
        .ok_or_else(|| invalid("MCP App resource content is malformed"))?;
    let html = if let Some(Value::String(text)) = content.get("text") {
        ensure_size(text.len(), max_bytes)?;
        text.clone()
    } else if let Some(Value::String(blob)) = content.get("blob") {
        // 先按编码长度设限，免得超大的 base64 先被整段解码
        if blob.len() > max_bytes.div_ceil(3) * 4 + 4 {
            return Err(too_large(max_bytes));
        }
        let bytes = decode_base64(blob)
            .ok_or_else(|| invalid("MCP App blob resource is not valid base64"))?;
        ensure_size(bytes.len(), max_bytes)?;
        String::from_utf8(bytes).map_err(|_| invalid("MCP App HTML must be valid UTF-8"))?
    } else {
        return Err(invalid("MCP App resource content is malformed"));
    };
    if html.trim().is_empty() {
        return Err(invalid("MCP App HTML must not be empty"));
    }
    let uri = content["uri"].as_str().unwrap_or_default();
    if uri != requested_uri {
        return Err(invalid(
            "MCP App resource response URI does not match the requested URI",
        ));
    }
    if content.get("mimeType").and_then(Value::as_str) != Some(MCP_APPS_RESOURCE_MIME_TYPE) {
        return Err(invalid(format!(
            "MCP App resource MIME type must be `{MCP_APPS_RESOURCE_MIME_TYPE}`"
        )));
    }
    let (csp, prefers_border) = parse_resource_meta(content.get("_meta"))?;
    Ok(McpAppResource {
        uri: uri.to_owned(),
        html,
        csp,
        prefers_border,
    })
}

/// 标准 base64（同 0.12 先用正则挡掉空白与 URL 安全字母表、再交给 `Buffer.from`：末尾多余的位不追究）。
pub(crate) fn decode_base64(text: &str) -> Option<Vec<u8>> {
    let engine = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_allow_trailing_bits(true)
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::RequireCanonical),
    );
    engine.decode(text).ok()
}

fn too_large(max_bytes: usize) -> McpAppValidationError {
    invalid(format!(
        "MCP App resource exceeds the {max_bytes}-byte limit"
    ))
}

fn ensure_size(actual: usize, max_bytes: usize) -> Result<(), McpAppValidationError> {
    if actual > max_bytes {
        Err(too_large(max_bytes))
    } else {
        Ok(())
    }
}

fn parse_resource_meta(
    meta: Option<&Value>,
) -> Result<(McpAppCsp, Option<bool>), McpAppValidationError> {
    let ui = optional_object(meta.and_then(|meta| meta.get("ui")), "_meta.ui")?;
    let Some(ui) = ui else {
        return Ok((McpAppCsp::default(), None));
    };
    let csp = match optional_object(ui.get("csp"), "_meta.ui.csp")? {
        None => McpAppCsp::default(),
        // 规范只举了 resourceDomains 的通配，但官方 server-map 在 connectDomains 里发布 `https://*.domain`；
        // connect-src 本来就支持这种写法，因此接受，且只允许紧跟在 scheme 后的一个通配标签
        Some(csp) => McpAppCsp {
            connect_domains: parse_origins(
                csp.get("connectDomains"),
                "connectDomains",
                true,
                true,
            )?,
            resource_domains: parse_origins(
                csp.get("resourceDomains"),
                "resourceDomains",
                false,
                true,
            )?,
            frame_domains: parse_origins(csp.get("frameDomains"), "frameDomains", false, false)?,
            base_uri_domains: parse_origins(
                csp.get("baseUriDomains"),
                "baseUriDomains",
                false,
                false,
            )?,
        },
    };
    // 权限与域名界面目前不用，但写错时同样拒绝（同旧版）：不确定服务器的意图就不加载
    if let Some(permissions) = ui.get("permissions") {
        validate_permissions(permissions)?;
    }
    if let Some(domain) = ui.get("domain")
        && !domain.as_str().is_some_and(is_valid_domain)
    {
        return Err(invalid("MCP App requested domain is invalid"));
    }
    let prefers_border = match ui.get("prefersBorder") {
        None => None,
        Some(Value::Bool(value)) => Some(*value),
        Some(_) => {
            return Err(invalid(
                "MCP App metadata field `_meta.ui.prefersBorder` must be a boolean",
            ));
        }
    };
    Ok((csp, prefers_border))
}

fn parse_origins(
    value: Option<&Value>,
    field: &str,
    allow_web_socket: bool,
    allow_wildcard: bool,
) -> Result<Vec<String>, McpAppValidationError> {
    let Some(value) = value else {
        return Ok(Vec::new());
    };
    let Some(items) = value.as_array() else {
        return Err(invalid(format!(
            "MCP App metadata field `{field}` must be an array"
        )));
    };
    let mut normalized = BTreeSet::new();
    for origin in items {
        let Some(origin) = origin.as_str() else {
            return Err(invalid(format!(
                "MCP App metadata field `{field}` must be an array of strings"
            )));
        };
        normalized.insert(normalize_origin(
            origin,
            field,
            allow_web_socket,
            allow_wildcard,
        )?);
    }
    Ok(normalized.into_iter().collect())
}

/// 只接受来源（scheme + 主机 + 端口），规范化后返回；通配只能是 scheme 后的第一个标签。
fn normalize_origin(
    origin: &str,
    field: &str,
    allow_web_socket: bool,
    allow_wildcard: bool,
) -> Result<String, McpAppValidationError> {
    let invalid_origin = |reason: &str| {
        invalid(format!(
            "MCP App CSP field `{field}` contains an invalid origin: {reason}"
        ))
    };
    let marker = origin.find("://*.");
    if marker.is_some() && !allow_wildcard {
        return Err(invalid_origin(
            "wildcard subdomains are not allowed for this directive",
        ));
    }
    let candidate = match marker {
        Some(index) => format!("{}{}", &origin[..index + 3], &origin[index + 5..]),
        None => origin.to_owned(),
    };
    let parsed =
        Url::parse(&candidate).map_err(|_| invalid_origin("value is not a valid absolute URL"))?;
    let scheme = parsed.scheme();
    let web = scheme == "http" || scheme == "https";
    let socket = allow_web_socket && (scheme == "ws" || scheme == "wss");
    let reason = if !(web || socket) {
        Some("scheme is not allowed")
    } else if parsed.host_str().is_none_or(str::is_empty) {
        Some("host is missing")
    } else if !parsed.username().is_empty() || parsed.password().is_some() {
        Some("credentials are not allowed")
    } else if parsed.path() != "/" {
        Some("paths are not allowed; declare an origin only")
    // URL 把空的查询与片段（结尾的 `?`、`#`）也规范化掉了，按原文判断
    } else if parsed.query().is_some_and(|query| !query.is_empty()) || candidate.contains('?') {
        Some("query parameters are not allowed")
    } else if parsed
        .fragment()
        .is_some_and(|fragment| !fragment.is_empty())
        || candidate.contains('#')
    {
        Some("fragments are not allowed")
    } else {
        None
    };
    if let Some(reason) = reason {
        return Err(invalid_origin(reason));
    }
    let origin = parsed.origin().ascii_serialization();
    Ok(match marker {
        Some(_) => origin.replacen("://", "://*.", 1),
        None => origin,
    })
}

fn validate_permissions(value: &Value) -> Result<(), McpAppValidationError> {
    let Some(value) = value.as_object() else {
        return Err(invalid(
            "MCP App metadata field `_meta.ui.permissions` must be an object",
        ));
    };
    for permission in PERMISSIONS {
        let entry = value.get(permission);
        if entry.is_some_and(|entry| !entry.as_object().is_some_and(Map::is_empty)) {
            return Err(invalid(format!(
                "MCP App permission `{permission}` must be an empty object"
            )));
        }
    }
    Ok(())
}

fn is_valid_domain(domain: &str) -> bool {
    if domain.is_empty() || domain.len() > 253 || domain.contains(['/', ':', '@']) {
        return false;
    }
    Url::parse(&format!("https://{domain}/"))
        .is_ok_and(|url| url.host_str().is_some_and(|host| !host.is_empty()))
}
