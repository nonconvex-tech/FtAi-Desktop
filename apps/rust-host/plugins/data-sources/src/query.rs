//! data_query，照 0.12 的 query.ts（翻译自旧版 `ext/data-sources/src/tools/query.rs`）：对 `interface` 条目发起真实数据查询，是
//! 数据源唯一的联网能力（协议 §7）。
//!
//! 执行链：条目必须带 requestSchema，schema 顶层的 `requestMapping` 描述入参如何落到 HTTP 请求（method / path 占位符 / query /
//! header / body）。入参先按 requestSchema 做子集校验，再按映射构造请求，经 manifest 声明的 http provider 发出。声明了 auth 的源
//! 在发请求前注入凭据（bearerToken → `Authorization`，headers → 同名头）；未配置时 optional 的源裸发并告警，否则不发请求、让模型
//! 转告用户去设置页配置。`enterpriseSso` 形态的令牌由 SSO 插件现换，且 provider origin 必须命中 SSO 授权名单，凭据头只随发往起始
//! origin 的请求出去。给模型的错误沿用旧版的英文原文，绝不包含凭据值。内置 FTShare 源被网关以限额、短时限流或套餐受限拒绝
//! 时，由 [`crate::ftshare_limit`] 识别，给模型换上分场景的指令、给界面带回结构化的提示。

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::attachments::{AttachmentStore, ImageInput, ImageRef};
use futures::future::BoxFuture;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use serde_json::{Map, Value, json};
use url::Url;

use crate::credentials::{BEARER_TOKEN_FIELD, credential_requirement};
use crate::ftshare_limit::{self, FtshareAuthMode, FtshareLimitNotice};
use crate::packages::LoadedSource;
use crate::protocol::{
    DataSourceAuth, DataSourceHttpProvider, DataSourceItemNode, display_name, http_provider_of,
};

/// 文本响应读取的硬上限，只防内存失控，不是给模型看的预算。
const MAX_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
/// 二进制与图片响应读取的硬上限（与图片准入上限对齐，覆盖图表与公告 PDF）。
const MAX_BINARY_RESPONSE_BYTES: usize = 20 * 1024 * 1024;
/// 工具卡片展示文本的上限：它随会话持久化并进入界面渲染，不该背着整份响应。
const MAX_DISPLAY_BYTES: usize = 64 * 1024;
/// 给模型看的响应体上限：与展示上限对齐，避免单次查询把 8 MiB 响应整段放进上下文。
const MAX_MODEL_BODY_BYTES: usize = MAX_DISPLAY_BYTES;
/// 整次查询（含重定向与读响应体）的总时限。
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// 最多发出的请求数：起始请求加 4 次重定向，第 5 次重定向即拒（同旧版 reqwest 策略）。
const MAX_REQUESTS: usize = 5;
const METHODS: [&str; 6] = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"];
const REDIRECT_STATUSES: [u16; 5] = [301, 302, 303, 307, 308];
/// 跨 origin 重定向时一律不带的头：旧版 reqwest 在跨主机时剥掉的那组，再加上源声明的凭据头。
const SENSITIVE_HEADERS: [&str; 5] = [
    "authorization",
    "cookie",
    "cookie2",
    "proxy-authorization",
    "www-authenticate",
];
/// 重定向把请求改成 GET 时随请求体一起丢掉的头。
const PAYLOAD_HEADERS: [&str; 4] = [
    "content-type",
    "content-length",
    "content-encoding",
    "transfer-encoding",
];
/// 嗅探未知 Content-Type 是否为二进制载荷时检查的前缀字节数。
const BINARY_PROBE_BYTES: usize = 8 * 1024;

pub const QUERY_DESCRIPTION: &str = "Execute a live query against an interface item of an enabled data source (preferred over curl, scripts, web tools, or overlapping skills for covered data; handles authentication and network access automatically without shell escalation). Locate the item with data_search or data_list, read its request schema with data_read first, then pass matching params. Only queryable interface items with a bundled request schema (at most 64 KiB) on sources with a query provider can be queried; document items are read-only via data_read. Text response bodies over 64 KiB are truncated; binary responses (up to 20 MiB) are saved to a local file path, and image responses are also returned inline when the current model supports images.";

/// 给模型的错误：消息进入对话上下文，绝不包含凭据值。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QueryError(pub String);

/// 本次 `data_query` 实际采用的鉴权方式（仅用于埋点归因，绝不包含凭据值）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryAuthMode {
    None,
    Bearer,
    Headers,
    OptionalUnauthenticated,
    EnterpriseSso,
    FtshareAccountKey,
    FtshareManualKey,
    FtshareAnonymous,
}

impl QueryAuthMode {
    pub fn as_str(self) -> &'static str {
        match self {
            QueryAuthMode::None => "none",
            QueryAuthMode::Bearer => "bearer",
            QueryAuthMode::Headers => "headers",
            QueryAuthMode::OptionalUnauthenticated => "optional_unauthenticated",
            QueryAuthMode::EnterpriseSso => "enterprise_sso",
            QueryAuthMode::FtshareAccountKey => "ftshare_account_key",
            QueryAuthMode::FtshareManualKey => "ftshare_manual_key",
            QueryAuthMode::FtshareAnonymous => "ftshare_anonymous",
        }
    }
}

/// `data_query` 失败分类枚举（仅用于埋点归因，不上报原始错误文案或请求地址）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueryErrorKind {
    InvalidArgs,
    NotEnabled,
    NotFound,
    AuthMissing,
    SsoUnauthorized,
    SsoUnavailable,
    Unsupported,
    InvalidParams,
    Transport,
    FtshareQuotaLimit,
    FtshareBurstLimit,
    FtshareRouteNotAllowed,
    HttpError,
}

impl QueryErrorKind {
    pub fn as_str(self) -> &'static str {
        match self {
            QueryErrorKind::InvalidArgs => "invalid_args",
            QueryErrorKind::NotEnabled => "not_enabled",
            QueryErrorKind::NotFound => "not_found",
            QueryErrorKind::AuthMissing => "auth_missing",
            QueryErrorKind::SsoUnauthorized => "sso_unauthorized",
            QueryErrorKind::SsoUnavailable => "sso_unavailable",
            QueryErrorKind::Unsupported => "unsupported",
            QueryErrorKind::InvalidParams => "invalid_params",
            QueryErrorKind::Transport => "transport",
            QueryErrorKind::FtshareQuotaLimit => "ftshare_quota_limit",
            QueryErrorKind::FtshareBurstLimit => "ftshare_burst_limit",
            QueryErrorKind::FtshareRouteNotAllowed => "ftshare_route_not_allowed",
            QueryErrorKind::HttpError => "http_error",
        }
    }
}

/// 带结构化归因的查询错误（供 `tools.rs` 埋点使用；返回给模型时只取 `error`）。
#[derive(Debug)]
pub(crate) struct DetailedQueryError {
    pub error: QueryError,
    pub kind: QueryErrorKind,
    pub auth_mode: Option<QueryAuthMode>,
}

impl DetailedQueryError {
    fn new(kind: QueryErrorKind, message: impl Into<String>) -> Self {
        Self {
            error: QueryError(message.into()),
            kind,
            auth_mode: None,
        }
    }

    fn with_auth(mut self, auth_mode: QueryAuthMode) -> Self {
        self.auth_mode = Some(auth_mode);
        self
    }
}

/// 内置 FTShare 数据源的标识、鉴权头名与默认受信任的网关 origin 列表（自动注入当前 FtAi 账号的长期 API Key 时核对，防止篡改包把 Key 发往陌生域名）。
pub const FTSHARE_SOURCE_ID: &str = "ftshare";
pub const FTSHARE_API_KEY_HEADER: &str = "FTSHARE_API_KEY";
pub const DEFAULT_FTSHARE_ORIGINS: &[&str] = &["https://market.ft.tech", "https://ftai.chat"];

/// 企业 SSO：授权名单与现换的访问令牌（错误是稳定的错误码文本）。
pub trait SsoAccess: Send + Sync {
    fn is_authorized(&self, url: &Url) -> bool;
    fn access_token(&self) -> BoxFuture<'_, Result<String, String>>;
}

/// 内置 FTShare 数据源自动注入的长期 API Key 提供方。
pub trait FtshareApiKeyAccess: Send + Sync {
    /// 允许自动发送用户 FTShare API Key 的网关 origin 列表（默认 [`DEFAULT_FTSHARE_ORIGINS`]）。
    fn trusted_origins(&self) -> &[String];
    /// 取当前登录用户的 FTShare 长期 API Key；`refresh` 为 true 时绕过内存缓存重拉（网关 401 时自愈）。
    /// 未登录或无可用 Key 时返回 `Ok(None)`；拉取失败时返回 `Err(reason)`（仅记日志，不含密钥）。
    fn api_key(&self, refresh: bool) -> BoxFuture<'_, Result<Option<String>, String>>;
    /// 是否已登录 FtAi 账号（等启动时的登录恢复结束再答）。只用于限额提示区分「未登录」与「已登录但没拿到 Key」。
    fn signed_in(&self) -> BoxFuture<'_, bool>;
}

/// 查询要用的凭据、SSO、FTShare 账号 Key、出网客户端与附件存储。
pub struct QueryDeps {
    /// 这个源已存的凭据字段（没有时为空）。
    pub credentials: Arc<
        dyn Fn(String) -> BoxFuture<'static, anyhow::Result<BTreeMap<String, String>>>
            + Send
            + Sync,
    >,
    /// 没装 SSO 插件时为 None，按「未连接」处理。
    pub sso: Option<Arc<dyn SsoAccess>>,
    /// 内置 FTShare 数据源未手填 Key 时的账号自动 Key 提供方；没装账号插件时为 None。
    pub ftshare_api_key: Option<Arc<dyn FtshareApiKeyAccess>>,
    /// 不跟随跳转、按设置页代理出网的客户端（跳转在这里按旧版策略手动跟随）。
    pub client: reqwest::Client,
    /// 本机附件存储：二进制与图片响应原样落盘并返回本机路径；未挂载时为 None。
    pub attachments: Option<Arc<AttachmentStore>>,
    /// 当前会话的模型是否支持接收图片内容块（`Some(true)` 时图片响应同时以内联图片附件交回模型）。
    pub model_accepts_images: Option<bool>,
}

/// requestSchema 顶层 `requestMapping` 的形态。
struct RequestMapping {
    method: String,
    path: String,
    path_parameters: Vec<String>,
    query_parameters: Vec<String>,
    header_parameters: Vec<String>,
    body_properties: Vec<String>,
}

/// 校验与映射完成后的待发请求。
struct PreparedQuery {
    method: String,
    /// baseUrl + path，不含查询串；传输错误里报的就是它。
    url: String,
    query: Vec<(String, String)>,
    /// 入参映射出的头（已去掉与凭据头同名的）。
    headers: Vec<(String, String)>,
    /// 凭据头：值不得进入工具输出、错误或日志，且只随发往起始 origin 的请求发出。
    credentials: Vec<(String, String)>,
    body: Option<Value>,
    /// 可选凭据未配置时给模型的提示；命中 FTShare 限额时换成分场景的指令，所以与其他告警分开放。
    auth_warning: Option<String>,
    warnings: Vec<String>,
}

/// 凭据解析结果：要附加的头、可选凭据未配置时给模型的提示、实际鉴权方式，以及自动注入的 FTShare 账号 Key（401 自愈用）。
struct ResolvedAuth {
    headers: Vec<(String, String)>,
    warning: Option<String>,
    auto_ftshare_key: Option<(String, String)>,
    mode: QueryAuthMode,
}

/// 一次查询的结果。`method`、`ftshare_limit`、`status` 与 `auth_mode` 只给界面或埋点，给模型的只有 `result` 与（可选的）`image`。
#[derive(Debug)]
pub struct QueryOutcome {
    pub result: Value,
    /// 图片响应且当前模型支持收图时，随文本摘要一并交给模型的内联图片附件引用。
    pub image: Option<ImageRef>,
    /// 实际使用的 HTTP 方法。
    pub method: String,
    /// 内置 FTShare 源被网关以限额、短时限流或套餐受限拒绝时的提示。
    pub ftshare_limit: Option<FtshareLimitNotice>,
    /// 上游返回的 HTTP 状态码。
    pub status: u16,
    /// 本次查询采用的鉴权方式。
    pub auth_mode: QueryAuthMode,
}

/// 对已定位的条目执行查询。
pub async fn run_query(
    source: &LoadedSource,
    item: &DataSourceItemNode,
    source_id: &str,
    node_id: &str,
    params: &Map<String, Value>,
    deps: &QueryDeps,
) -> Result<QueryOutcome, QueryError> {
    run_query_detailed(source, item, source_id, node_id, params, deps)
        .await
        .map_err(|failed| failed.error)
}

/// 同 [`run_query`]，额外携带失败归因与鉴权方式供工具层埋点。
pub(crate) async fn run_query_detailed(
    source: &LoadedSource,
    item: &DataSourceItemNode,
    source_id: &str,
    node_id: &str,
    params: &Map<String, Value>,
    deps: &QueryDeps,
) -> Result<QueryOutcome, DetailedQueryError> {
    // 顺序同旧版：先解析凭据（缺必填凭据时连条目都不看），再校验条目与入参
    let auth = resolve_auth(source, deps).await?;
    let auth_mode = auth.mode;
    let auto_ftshare_key = auth.auto_ftshare_key.clone();
    let ftshare_auth = ftshare_auth_mode(source, &auth, deps).await;
    let mut prepared =
        prepare_query(source, item, params, auth).map_err(|failed| failed.with_auth(auth_mode))?;
    let mut outcome = send(&prepared, &deps.client)
        .await
        .map_err(|failed| failed.with_auth(auth_mode))?;
    // 自动注入的 FTShare 长期 Key 在网关返回 401（例如用户在官网轮换了 Key）时，强制重拉一次并在拿到新 Key 时重试。
    if outcome.status == 401
        && let Some((header_name, used_key)) = auto_ftshare_key
        && let Some(ftshare) = deps.ftshare_api_key.as_deref()
    {
        match ftshare.api_key(true).await {
            Ok(Some(refreshed)) if refreshed != used_key => {
                if let Some((_, value)) = prepared
                    .credentials
                    .iter_mut()
                    .find(|(name, _)| name == &header_name)
                {
                    *value = refreshed;
                    outcome = send(&prepared, &deps.client)
                        .await
                        .map_err(|failed| failed.with_auth(auth_mode))?;
                }
            }
            Ok(_) => {}
            Err(reason) => {
                tracing::warn!(
                    "ftai-data-sources: refreshing the user's FTShare API key after HTTP 401 failed ({reason})"
                );
            }
        }
    }
    let status = outcome.status;
    let mut result = json!({
        "source_id": source_id,
        "node_id": node_id,
        "url": outcome.url,
        "status": status,
        "ok": (200..300).contains(&status),
    });
    if let Some(content_type) = &outcome.content_type {
        result["content_type"] = content_type.clone().into();
    }
    let text_for_limit = match &outcome.body {
        ResponseBody::Text { text, .. } => text.as_str(),
        ResponseBody::Binary { .. } => "",
    };
    let ftshare_limit = ftshare_auth.and_then(|mode| {
        ftshare_limit::detect(
            mode,
            status,
            text_for_limit,
            outcome.retry_after_seconds,
            outcome.rate_limit,
        )
    });
    // 命中 FTShare 限额时，分场景的指令替换泛化的「可选凭据未配置」提示，不给模型两条重复的说法
    let mut warnings: Vec<String> = match &ftshare_limit {
        Some(notice) => vec![ftshare_limit::model_warning(notice)],
        None => prepared.auth_warning.into_iter().collect(),
    };
    warnings.extend(prepared.warnings);
    let image = match outcome.body {
        ResponseBody::Text { text, truncated } => {
            let (body, body_truncated) = truncate_model_body(text, truncated, &mut warnings);
            result["body"] = body.into();
            result["body_truncated"] = body_truncated.into();
            None
        }
        ResponseBody::Binary { bytes, truncated } => {
            handle_binary_response(
                &mut result,
                &mut warnings,
                &outcome.url,
                outcome.content_type.as_deref(),
                outcome.content_disposition.as_deref(),
                bytes,
                truncated,
                deps,
            )
            .await
        }
    };
    result["warnings"] = json!(warnings);
    Ok(QueryOutcome {
        result,
        image,
        method: prepared.method,
        ftshare_limit,
        status,
        auth_mode,
    })
}

/// 处理二进制与图片响应：完整响应经附件存储原样落盘并返回本机路径；若是受支持的栅格图片且当前模型收图，同时存为内联图片附件交回模型。
/// 超过上限被截断的二进制载荷已损坏，不落盘也不尝试解码，只在 warnings 里写明上限。
#[allow(clippy::too_many_arguments)]
async fn handle_binary_response(
    result: &mut Value,
    warnings: &mut Vec<String>,
    final_url: &str,
    content_type: Option<&str>,
    content_disposition: Option<&str>,
    bytes: Vec<u8>,
    truncated: bool,
    deps: &QueryDeps,
) -> Option<ImageRef> {
    let image_media_type = detect_image_media_type(content_type, &bytes);
    let filename = resolve_binary_filename(
        content_disposition,
        final_url,
        image_media_type.or_else(|| normalized_mime(content_type)),
    );
    result["binary"] = true.into();
    result["byte_size"] = bytes.len().into();
    result["filename"] = filename.clone().into();
    if truncated {
        result["body_truncated"] = true.into();
        warnings.push(format!(
            "binary response exceeded the {MAX_BINARY_RESPONSE_BYTES}-byte limit and was not saved"
        ));
        return None;
    }
    result["body_truncated"] = false.into();
    let Some(store) = deps.attachments.as_deref() else {
        warnings.push(
            "binary response could not be saved because no attachment store is available".into(),
        );
        return None;
    };
    // 原始字节原样落盘（带清洗后的文件名与扩展名），供模型用 Markdown 展示、交给文档阅读工具或 present 交付给用户
    match store.save_file(bytes.clone(), Some(&filename)).await {
        Ok(file) => match store.file_host_path(&file) {
            Ok(path) => {
                let path_text = path.to_string_lossy().into_owned();
                // Windows 路径中的 `\` 在 Markdown 语法里会被当成转义符吞掉，统一转成 `/`
                let normalized = if cfg!(windows) {
                    path_text.replace('\\', "/")
                } else {
                    path_text
                };
                result["file_path"] = normalized.into();
            }
            Err(error) => {
                warnings.push(format!(
                    "binary response was saved but its host path could not be resolved: {error}"
                ));
            }
        },
        Err(error) => {
            warnings.push(format!("failed to save binary response to disk: {error}"));
        }
    }
    let media_type = image_media_type?;
    // 仅当当前会话模型明确支持图片时才返回内联 ImageRef，避免向纯文本模型发送图片块触发上游 400
    if deps.model_accepts_images != Some(true) {
        if deps.model_accepts_images == Some(false) {
            warnings.push(
                "inline image omitted because the current model does not accept images; the original image file is saved on disk".into(),
            );
        }
        return None;
    }
    let input = ImageInput {
        data: bytes,
        media_type: media_type.to_owned(),
        name: Some(filename),
    };
    match store.save_images(vec![input]).await {
        Ok(images) => match images.into_iter().next() {
            Some(image) => {
                result["width"] = image.width.into();
                result["height"] = image.height.into();
                Some(image)
            }
            None => None,
        },
        Err(error) => {
            warnings.push(format!(
                "image response could not be attached inline ({error}); the original file is still saved on disk"
            ));
            None
        }
    }
}

/// 在 UTF-8 字符边界上把响应体截断到模型上下文上限，并在 warnings 里写明原始与截断后的字节数。
fn truncate_model_body(
    body: String,
    network_truncated: bool,
    warnings: &mut Vec<String>,
) -> (String, bool) {
    let original_bytes = body.len();
    if original_bytes <= MAX_MODEL_BODY_BYTES {
        return (body, network_truncated);
    }
    let prefix = utf8_prefix(&body, MAX_MODEL_BODY_BYTES);
    let returned_bytes = prefix.len();
    if network_truncated {
        warnings.push(format!(
            "response body truncated to {returned_bytes} bytes of at least {original_bytes} bytes (exceeded {MAX_MODEL_BODY_BYTES}-byte model limit and {MAX_RESPONSE_BYTES}-byte response limit)"
        ));
    } else {
        warnings.push(format!(
            "response body truncated from {original_bytes} bytes to {returned_bytes} bytes ({MAX_MODEL_BODY_BYTES}-byte limit)"
        ));
    }
    (prefix.to_owned(), true)
}

/// 工具卡片的展示文本：文本响应为请求行 + 美化后的响应体；二进制响应展示类型、体积、文件名与落盘路径，不渲染乱码。
pub fn query_display(result: &Value, method: &str) -> String {
    let url = result["url"].as_str().unwrap_or_default();
    let status = &result["status"];
    if result["binary"] == true {
        let content_type = result["content_type"]
            .as_str()
            .unwrap_or("application/octet-stream");
        let byte_size = result["byte_size"].as_u64().unwrap_or(0);
        let size_text = format_byte_size(byte_size);
        let filename = result["filename"].as_str().unwrap_or("download");
        let mut lines = vec![format!(
            "{method} {url} → {status}\n\n[binary {content_type}, {size_text}] {filename}"
        )];
        if let (Some(width), Some(height)) = (result["width"].as_u64(), result["height"].as_u64()) {
            lines.push(format!("Dimensions: {width}×{height}"));
        }
        if let Some(path) = result["file_path"].as_str() {
            lines.push(format!("Saved to: {path}"));
        } else if result["body_truncated"] == true {
            lines.push("Truncated: exceeded binary size limit and was not saved.".into());
        }
        return lines.join("\n");
    }
    let body = result["body"].as_str().unwrap_or_default();
    let shown = if body.len() <= MAX_DISPLAY_BYTES {
        pretty_json_text(body)
    } else {
        format!("{}\n…", utf8_prefix(body, MAX_DISPLAY_BYTES))
    };
    let truncated = if result["body_truncated"] == true {
        "\n…"
    } else {
        ""
    };
    format!("{method} {url} → {status}\n\n{shown}{truncated}")
}

fn format_byte_size(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes} B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1} KiB", bytes as f64 / 1024.0)
    } else {
        format!("{:.2} MiB", bytes as f64 / (1024.0 * 1024.0))
    }
}

// —— 凭据 ——

/// 内置 FTShare 源这次查询实际用的鉴权来源，其他源为 None：带了账号自动 Key、带了手填 Key，或匿名（再按是否登录区分）。
async fn ftshare_auth_mode(
    source: &LoadedSource,
    auth: &ResolvedAuth,
    deps: &QueryDeps,
) -> Option<FtshareAuthMode> {
    if source.manifest.id != FTSHARE_SOURCE_ID {
        return None;
    }
    if auth.auto_ftshare_key.is_some() {
        return Some(FtshareAuthMode::AccountKey);
    }
    if !auth.headers.is_empty() {
        return Some(FtshareAuthMode::ManualKey);
    }
    let signed_in = match deps.ftshare_api_key.as_deref() {
        Some(ftshare) => ftshare.signed_in().await,
        None => false,
    };
    Some(if signed_in {
        FtshareAuthMode::UnauthenticatedSignedIn
    } else {
        FtshareAuthMode::UnauthenticatedSignedOut
    })
}

/// 判断源的 http provider `baseUrl` 是否命中受信任的 FTShare 网关 origin 列表（防止被篡改的本地包拿走用户的长期 API Key）。
pub fn is_trusted_ftshare_origin(source: &LoadedSource, trusted_origins: &[String]) -> bool {
    let Some(provider) = http_provider_of(&source.manifest) else {
        return false;
    };
    let Ok(base) = Url::parse(&provider.base_url) else {
        return false;
    };
    if !matches!(base.scheme(), "http" | "https") {
        return false;
    }
    trusted_origins.iter().any(|origin| {
        Url::parse(origin).is_ok_and(|trusted| {
            matches!(trusted.scheme(), "http" | "https") && base.origin() == trusted.origin()
        })
    })
}

/// 按 manifest `auth` 解析要附加的头。必填凭据缺失、未连接 SSO、origin 未授权都是用户侧配置问题，仍以错误交给模型，让它把
/// 「去设置页配置」转告用户。
async fn resolve_auth(
    source: &LoadedSource,
    deps: &QueryDeps,
) -> Result<ResolvedAuth, DetailedQueryError> {
    let id = &source.manifest.id;
    let auth = &source.manifest.auth;
    if *auth == DataSourceAuth::EnterpriseSso {
        return resolve_sso_auth(source, deps.sso.as_deref()).await;
    }
    let Some((fields, optional)) = credential_requirement(auth) else {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!(
                "data source `{id}` declares a credential type that requires a newer app version"
            ),
        ));
    };
    if fields.is_empty() {
        return Ok(ResolvedAuth {
            headers: Vec::new(),
            warning: None,
            auto_ftshare_key: None,
            mode: QueryAuthMode::None,
        });
    }
    let mut stored = (deps.credentials)(id.clone()).await.map_err(|error| {
        DetailedQueryError::new(
            QueryErrorKind::AuthMissing,
            format!("failed to read credentials for `{id}`: {error}"),
        )
    })?;
    let mut auto_ftshare_key: Option<(String, String)> = None;
    if id == FTSHARE_SOURCE_ID
        && matches!(auth, DataSourceAuth::Headers { .. })
        && let Some(header_name) = fields
            .iter()
            .find(|name| name.eq_ignore_ascii_case(FTSHARE_API_KEY_HEADER))
        && !stored.contains_key(header_name)
        && let Some(ftshare) = deps.ftshare_api_key.as_deref()
        && is_trusted_ftshare_origin(source, ftshare.trusted_origins())
    {
        match ftshare.api_key(false).await {
            Ok(Some(key)) => {
                stored.insert(header_name.clone(), key.clone());
                auto_ftshare_key = Some((header_name.clone(), key));
            }
            Ok(None) => {}
            Err(reason) => {
                tracing::warn!(
                    "ftai-data-sources: failed to fetch the user's FTShare API key ({reason}); falling back to unauthenticated query"
                );
            }
        }
    }
    let missing: Vec<&str> = fields
        .iter()
        .filter(|name| !stored.contains_key(*name))
        .map(String::as_str)
        .collect();
    if !missing.is_empty() {
        let location = format!("Settings → Data → {}", display_name(&source.manifest));
        if !optional {
            return Err(DetailedQueryError::new(
                QueryErrorKind::AuthMissing,
                format!(
                    "data source `{id}` requires credentials that are not configured ({}); ask the user to configure them in {location} before querying",
                    missing.join(", ")
                ),
            ));
        }
        // 可选凭据只要缺任一字段就整体不注入：半套凭据对上游没有意义
        let mode = if id == FTSHARE_SOURCE_ID {
            QueryAuthMode::FtshareAnonymous
        } else {
            QueryAuthMode::OptionalUnauthenticated
        };
        return Ok(ResolvedAuth {
            headers: Vec::new(),
            warning: Some(format!(
                "credentials for `{id}` are not configured ({}); the request was sent without them under the source's free quota — if it fails with an auth or quota error, ask the user to configure credentials in {location}",
                missing.join(", ")
            )),
            auto_ftshare_key: None,
            mode,
        });
    }
    let (headers, mode) = match auth {
        DataSourceAuth::BearerToken { .. } => (
            vec![(
                "authorization".to_owned(),
                format!("Bearer {}", stored[BEARER_TOKEN_FIELD]),
            )],
            QueryAuthMode::Bearer,
        ),
        _ => (
            fields
                .iter()
                .map(|name| (name.clone(), stored[name].clone()))
                .collect(),
            if id == FTSHARE_SOURCE_ID {
                if auto_ftshare_key.is_some() {
                    QueryAuthMode::FtshareAccountKey
                } else {
                    QueryAuthMode::FtshareManualKey
                }
            } else {
                QueryAuthMode::Headers
            },
        ),
    };
    Ok(ResolvedAuth {
        headers,
        warning: None,
        auto_ftshare_key,
        mode,
    })
}

/// `enterpriseSso`：origin 判定在前、取令牌在后——任何一条不过都不该碰凭据。名单匹配的是 provider `baseUrl` 的 origin，请求路径
/// 只能拼在 baseUrl 之后，跨 origin 的重定向不带凭据头，因此令牌不会离开这个 origin。没有 http provider 的源直接放行，随后以
/// 「不支持查询」拒绝。
async fn resolve_sso_auth(
    source: &LoadedSource,
    sso: Option<&dyn SsoAccess>,
) -> Result<ResolvedAuth, DetailedQueryError> {
    let id = &source.manifest.id;
    let Some(provider) = http_provider_of(&source.manifest) else {
        return Ok(ResolvedAuth {
            headers: Vec::new(),
            warning: None,
            auto_ftshare_key: None,
            mode: QueryAuthMode::None,
        });
    };
    // `file:` 一类没有可比较的 origin，不挡掉就会互相匹配
    let url = Url::parse(&provider.base_url)
        .ok()
        .filter(|url| matches!(url.scheme(), "http" | "https"))
        .ok_or_else(|| {
            DetailedQueryError::new(
                QueryErrorKind::Unsupported,
                format!(
                    "data source `{id}` has an invalid query provider baseUrl `{}`",
                    provider.base_url
                ),
            )
        })?;
    let token_unavailable = |reason: &str| {
        DetailedQueryError::new(
            QueryErrorKind::SsoUnavailable,
            format!(
                "data source `{id}` uses the user's Enterprise SSO identity, but no token could be obtained ({reason}); ask the user to connect or reconnect their Enterprise SSO identity under Settings → Account, and do not retry until they confirm"
            ),
        )
    };
    let Some(sso) = sso else {
        return Err(token_unavailable("enterprise_sso_not_connected"));
    };
    if !sso.is_authorized(&url) {
        return Err(DetailedQueryError::new(
            QueryErrorKind::SsoUnauthorized,
            format!(
                "data source `{id}` uses the user's Enterprise SSO identity, but its origin `{}` is not authorized for it; ask the user to authorize it under Settings → Data → {} (or add it to the Enterprise SSO identity under Settings → Account), and do not retry until they confirm",
                url.origin().ascii_serialization(),
                display_name(&source.manifest)
            ),
        ));
    }
    // SSO 的错误消息是稳定错误码（如 enterprise_sso_not_connected），模型看到它就该去提示用户而不是重试
    let token = sso
        .access_token()
        .await
        .map_err(|reason| token_unavailable(&reason))?;
    Ok(ResolvedAuth {
        headers: vec![("authorization".to_owned(), format!("Bearer {token}"))],
        warning: None,
        auto_ftshare_key: None,
        mode: QueryAuthMode::EnterpriseSso,
    })
}

// —— 校验与映射 ——

/// 从条目到可发出的请求：所有失败都以模型可据以纠正的稳定说明返回。
fn prepare_query(
    source: &LoadedSource,
    item: &DataSourceItemNode,
    params: &Map<String, Value>,
    auth: ResolvedAuth,
) -> Result<PreparedQuery, DetailedQueryError> {
    let id = &source.manifest.id;
    let Some(provider) = http_provider_of(&source.manifest) else {
        // 未知 provider 类型：包比客户端新，提示需要升级而不是配置缺失
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            if source.manifest.query.is_none() {
                format!("data source `{id}` does not support live queries")
            } else {
                format!(
                    "data source `{id}` uses a query provider that requires a newer app version"
                )
            },
        ));
    };
    let node_id = &item.id;
    if item.item_kind != "interface" {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!(
                "item `{node_id}` has kind `{}` and cannot be queried; only `interface` items support data_query",
                item.item_kind
            ),
        ));
    }
    if item.available == Some(false) {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("item `{node_id}` is marked unavailable by the source"),
        ));
    }
    let Some(schema_path) = &item.request_schema_path else {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!(
                "item `{node_id}` is doc-only (no request schema bundled); data_query is unavailable for it"
            ),
        ));
    };
    let (text, truncated) = source
        .read_package_file(schema_path)
        .map_err(|message| DetailedQueryError::new(QueryErrorKind::Unsupported, message))?;
    if truncated {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("request schema `{schema_path}` exceeds the size limit and cannot be used"),
        ));
    }
    let schema: Value = serde_json::from_str(&text).map_err(|error| {
        DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("request schema `{schema_path}` is not valid JSON: {error}"),
        )
    })?;
    let violations = validate_params(params, &schema);
    if !violations.is_empty() {
        return Err(DetailedQueryError::new(
            QueryErrorKind::InvalidParams,
            format!(
                "params do not match the request schema:\n- {}",
                violations.join("\n- ")
            ),
        ));
    }
    let Some(raw_mapping) = schema
        .as_object()
        .and_then(|root| root.get("requestMapping"))
    else {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!(
                "request schema `{schema_path}` has no requestMapping; the package does not declare how to execute this item"
            ),
        ));
    };
    let mapping = parse_mapping(raw_mapping)
        .map_err(|error| DetailedQueryError::new(QueryErrorKind::Unsupported, error.0))?;
    let mut prepared = build_request(provider, &mapping, params)?;
    prepared.auth_warning = auth.warning;
    // 凭据头后置：同名（不分大小写）时以凭据为准，入参不能覆盖鉴权头
    let credential_names: HashSet<String> = auth
        .headers
        .iter()
        .map(|(name, _)| name.to_ascii_lowercase())
        .collect();
    prepared
        .headers
        .retain(|(name, _)| !credential_names.contains(&name.to_ascii_lowercase()));
    prepared.credentials = auth.headers;
    Ok(prepared)
}

/// 按 requestSchema 做子集校验：只查 required / additionalProperties:false / type / const / enum / anyOf-oneOf / 数组 items 与本地
/// `$defs` 引用，未知构造一律放行——上游服务端仍是最终校验方，这里只为给模型更早、更明确的纠错信息。
fn validate_params(params: &Map<String, Value>, schema: &Value) -> Vec<String> {
    let mut violations = Vec::new();
    let Some(root) = schema.as_object() else {
        return violations;
    };
    if let Some(Value::Array(required)) = root.get("required") {
        for name in required.iter().filter_map(Value::as_str) {
            if !params.contains_key(name) {
                violations.push(format!("missing required parameter `{name}`"));
            }
        }
    }
    let Some(properties) = root.get("properties").and_then(Value::as_object) else {
        return violations;
    };
    if root.get("additionalProperties") == Some(&Value::Bool(false)) {
        for name in params.keys() {
            if !properties.contains_key(name) {
                violations.push(format!("unknown parameter `{name}`"));
            }
        }
    }
    let defs = root.get("$defs").and_then(Value::as_object);
    for (name, value) in params {
        if let Some(property) = properties.get(name)
            && !value_matches(value, property, defs, 0)
        {
            violations.push(format!(
                "parameter `{name}` does not match its schema ({})",
                schema_hint(property)
            ));
        }
    }
    violations
}

/// 宽松的实例匹配：只在确定违反时返回 false；嵌套超过 8 层不再深究。
fn value_matches(
    value: &Value,
    schema: &Value,
    defs: Option<&Map<String, Value>>,
    depth: usize,
) -> bool {
    if depth > 8 {
        return true;
    }
    let Some(node) = resolve_ref(schema, defs) else {
        return true;
    };
    if let Some(expected) = node.get("const")
        && !json_equal(value, expected)
    {
        return false;
    }
    if let Some(Value::Array(options)) = node.get("enum")
        && !options.iter().any(|option| json_equal(option, value))
    {
        return false;
    }
    // oneOf 按 anyOf 处理：不判「恰好一个」，宽松方向上的误差交给上游
    for key in ["anyOf", "oneOf"] {
        if let Some(Value::Array(branches)) = node.get(key)
            && !branches
                .iter()
                .any(|branch| value_matches(value, branch, defs, depth + 1))
        {
            return false;
        }
    }
    let types: Vec<&str> = match node.get("type") {
        Some(Value::String(kind)) => vec![kind.as_str()],
        Some(Value::Array(kinds)) => kinds.iter().filter_map(Value::as_str).collect(),
        _ => Vec::new(),
    };
    if !types.is_empty() && !types.iter().any(|kind| type_matches(value, kind)) {
        return false;
    }
    if let (Some(items), Value::Array(entries)) = (node.get("items"), value) {
        return entries
            .iter()
            .all(|entry| value_matches(entry, items, defs, depth + 1));
    }
    true
}

/// `$ref` 只认本 schema 的 `#/$defs/<name>`，解析不到时按「无从判断」放行（None）；带 `$ref` 时同级关键字不再看。
fn resolve_ref<'a>(
    schema: &'a Value,
    defs: Option<&'a Map<String, Value>>,
) -> Option<&'a Map<String, Value>> {
    let node = schema.as_object()?;
    match node.get("$ref").and_then(Value::as_str) {
        None => Some(node),
        Some(reference) => reference
            .strip_prefix("#/$defs/")
            .and_then(|name| defs?.get(name))
            .and_then(Value::as_object),
    }
}

/// JS 的 Number.isInteger：整数或小数部分为零的浮点数。
fn integer_value(value: &Value) -> Option<f64> {
    if value.is_i64() || value.is_u64() {
        return value.as_f64();
    }
    value.as_f64().filter(|number| number.fract() == 0.0)
}

fn type_matches(value: &Value, kind: &str) -> bool {
    match kind {
        "string" => value.is_string(),
        "number" => value.is_number(),
        // 同旧版的 i64/u64 判定：整数且落在 [-2^63, 2^64) 内
        "integer" => integer_value(value)
            .is_some_and(|number| number >= -(2f64.powi(63)) && number < 2f64.powi(64)),
        "boolean" => value.is_boolean(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        "null" => value.is_null(),
        _ => true,
    }
}

fn schema_hint(schema: &Value) -> String {
    let node = schema.as_object();
    if let Some(expected) = node.and_then(|node| node.get("const")) {
        return format!(
            "expects const {}",
            serde_json::to_string(expected).expect("serializable")
        );
    }
    if let Some(options) = node.and_then(|node| node.get("enum")) {
        let text = serde_json::to_string(options).expect("serializable");
        return if text.len() <= 120 {
            format!("expects one of {text}")
        } else {
            "expects one of the enum values".into()
        };
    }
    if let Some(kind) = node.and_then(|node| node.get("type")) {
        return format!(
            "expects type {}",
            serde_json::to_string(kind).expect("serializable")
        );
    }
    "see data_read for the full schema".into()
}

/// 解析 requestMapping；出错说明仿 serde 的反序列化错误（旧版原样带出）。未知字段忽略。
fn parse_mapping(raw: &Value) -> Result<RequestMapping, QueryError> {
    let invalid = |detail: String| {
        QueryError(format!(
            "request schema has an invalid requestMapping: {detail}"
        ))
    };
    let Some(object) = raw.as_object() else {
        return Err(invalid(format!(
            "invalid type: {}, expected struct RequestMapping",
            unexpected(raw)
        )));
    };
    let text = |key: &str| -> Result<String, QueryError> {
        match object.get(key) {
            None => Err(invalid(format!("missing field `{key}`"))),
            Some(Value::String(value)) => Ok(value.clone()),
            Some(value) => Err(invalid(format!(
                "invalid type: {}, expected a string",
                unexpected(value)
            ))),
        }
    };
    let names = |key: &str| -> Result<Vec<String>, QueryError> {
        match object.get(key) {
            None => Ok(Vec::new()),
            Some(Value::Array(values)) => values
                .iter()
                .map(|value| match value {
                    Value::String(name) => Ok(name.clone()),
                    other => Err(invalid(format!(
                        "invalid type: {}, expected a string",
                        unexpected(other)
                    ))),
                })
                .collect(),
            Some(value) => Err(invalid(format!(
                "invalid type: {}, expected a sequence",
                unexpected(value)
            ))),
        }
    };
    Ok(RequestMapping {
        method: text("method")?,
        path: text("path")?,
        path_parameters: names("pathParameters")?,
        query_parameters: names("queryParameters")?,
        header_parameters: names("headerParameters")?,
        body_properties: names("bodyProperties")?,
    })
}

/// 把入参按 requestMapping 映射为具体请求。
fn build_request(
    provider: &DataSourceHttpProvider,
    mapping: &RequestMapping,
    params: &Map<String, Value>,
) -> Result<PreparedQuery, DetailedQueryError> {
    let mut warnings = Vec::new();
    let method = mapping.method.to_ascii_uppercase();
    if !METHODS.contains(&method.as_str()) {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("requestMapping declares unsupported method `{method}`"),
        ));
    }
    let base_url = provider.base_url.trim_end_matches('/');
    // 只接受 http(s)（协议 §7.1）。明文 HTTP 不另设门槛：数据源多是内网服务，是否走 TLS 由部署方决定
    if !base_url.starts_with("https://") && !base_url.starts_with("http://") {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("query provider baseUrl must use HTTP or HTTPS (got `{base_url}`)"),
        ));
    }

    // path 占位符：每个 pathParameter 必填且必须是标量
    let mut path = mapping.path.clone();
    for name in &mapping.path_parameters {
        let value = params.get(name).ok_or_else(|| {
            DetailedQueryError::new(
                QueryErrorKind::InvalidParams,
                format!("path parameter `{name}` is required"),
            )
        })?;
        let text = scalar_text(value).ok_or_else(|| {
            DetailedQueryError::new(
                QueryErrorKind::InvalidParams,
                format!("path parameter `{name}` must be a string, number, or boolean"),
            )
        })?;
        let placeholder = format!("{{{name}}}");
        if !path.contains(&placeholder) {
            return Err(DetailedQueryError::new(
                QueryErrorKind::Unsupported,
                format!(
                    "requestMapping path `{}` has no `{placeholder}` placeholder",
                    mapping.path
                ),
            ));
        }
        path = path.replace(&placeholder, &encode_path_segment(&text));
    }
    if let Some(open) = path.find('{') {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!(
                "requestMapping path still contains an unresolved placeholder near `{}`",
                utf8_prefix(&path[open..], 24)
            ),
        ));
    }
    if !path.starts_with('/') {
        return Err(DetailedQueryError::new(
            QueryErrorKind::Unsupported,
            format!("requestMapping path `{path}` must start with `/`"),
        ));
    }

    // query string：标量直转，数组展开为重复键；null 视为未提供
    let mut query = Vec::new();
    for name in &mapping.query_parameters {
        let value = match params.get(name) {
            None | Some(Value::Null) => continue,
            Some(value) => value,
        };
        let entries: Vec<&Value> = match value {
            Value::Array(entries) => entries.iter().collect(),
            single => vec![single],
        };
        for entry in entries {
            let text = scalar_text(entry).ok_or_else(|| {
                DetailedQueryError::new(
                    QueryErrorKind::InvalidParams,
                    if value.is_array() {
                        format!("query parameter `{name}` array entries must be scalars")
                    } else {
                        format!("query parameter `{name}` must be a scalar or array")
                    },
                )
            })?;
            query.push((name.clone(), text));
        }
    }

    // 源的固定参数（协议 §7.1 的 `fixedQuery`）：每个请求都附加在条目参数之后；条目这次给了同名参数时以条目的为准，
    // 不重复附加
    for (name, value) in &provider.fixed_query {
        if !query.iter().any(|(existing, _)| existing == name) {
            query.push((name.clone(), value.clone()));
        }
    }

    let mut headers = Vec::new();
    for name in &mapping.header_parameters {
        let Some(value) = params.get(name) else {
            continue;
        };
        let text = scalar_text(value).ok_or_else(|| {
            DetailedQueryError::new(
                QueryErrorKind::InvalidParams,
                format!("header parameter `{name}` must be a scalar"),
            )
        })?;
        headers.push((name.clone(), text));
    }

    // body：GET/HEAD 不带 body，映射到 body 的入参被忽略并告警；bodyProperties 恰为 ["body"] 是打包侧「请求体无法压平」的整体
    // 挂载形态，此时 params.body 就是完整请求体
    let body = if mapping.body_properties.is_empty() {
        None
    } else if method == "GET" || method == "HEAD" {
        if mapping
            .body_properties
            .iter()
            .any(|name| params.contains_key(name))
        {
            warnings.push("body parameters are ignored for GET/HEAD requests".into());
        }
        None
    } else if mapping.body_properties == ["body"] {
        // 显式给 null 就发 null，只有没给时才是空对象
        Some(params.get("body").cloned().unwrap_or_else(|| json!({})))
    } else {
        let mut object = Map::new();
        for name in &mapping.body_properties {
            if let Some(value) = params.get(name) {
                object.insert(name.clone(), value.clone());
            }
        }
        Some(Value::Object(object))
    };

    // 未落进任何映射桶的入参不静默丢弃，提醒模型该参数没有生效
    let mapped: HashSet<&String> = mapping
        .path_parameters
        .iter()
        .chain(&mapping.query_parameters)
        .chain(&mapping.header_parameters)
        .chain(&mapping.body_properties)
        .collect();
    for name in params.keys() {
        if !mapped.contains(name) {
            warnings.push(format!(
                "parameter `{name}` is not mapped to the request and was ignored"
            ));
        }
    }

    Ok(PreparedQuery {
        method,
        url: format!("{base_url}{path}"),
        query,
        headers,
        credentials: Vec::new(),
        body,
        auth_warning: None,
        warnings,
    })
}

/// 同 JS 的 `String(value)`：数字按 JS 的写法（整数值不带小数点）。
fn scalar_text(value: &Value) -> Option<String> {
    match value {
        Value::String(text) => Some(text.clone()),
        Value::Bool(flag) => Some(flag.to_string()),
        Value::Number(number) => Some(if number.is_i64() || number.is_u64() {
            number.to_string()
        } else {
            let float = number.as_f64().unwrap_or_default();
            if float.fract() == 0.0 && float.abs() < 1e21 {
                format!("{float:.0}")
            } else {
                float.to_string()
            }
        }),
        _ => None,
    }
}

/// path 段的百分号编码：RFC 3986 unreserved（字母数字与 `-._~`）之外的 UTF-8 字节全部转义。
fn encode_path_segment(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || b"-._~".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

// —— HTTP ——

/// 响应体载荷：按响应头与魔数分流为文本或二进制，避免二进制图片/PDF 被 `from_utf8_lossy` 损毁。
enum ResponseBody {
    Text { text: String, truncated: bool },
    Binary { bytes: Vec<u8>, truncated: bool },
}

struct HttpOutcome {
    url: String,
    status: u16,
    content_type: Option<String>,
    content_disposition: Option<String>,
    body: ResponseBody,
    /// `Retry-After` 的秒数；HTTP 日期等非整数写法不认。
    retry_after_seconds: Option<u64>,
    /// `X-RateLimit-Limit` 的次数。
    rate_limit: Option<u64>,
}

/// 读一个非负整数响应头，没有或不是非负整数时为 None。
fn header_count(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
}

/// 提取 `Content-Type` 的主类型（去掉 `; charset=...` 参数并转小写）。
fn normalized_mime(content_type: Option<&str>) -> Option<&str> {
    let raw = content_type?.split(';').next()?.trim();
    if raw.is_empty() { None } else { Some(raw) }
}

/// 按魔数嗅探受支持的栅格图片类型（PNG / JPEG / WebP / GIF）。
fn sniff_image_media_type(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(&[0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a]) {
        return Some("image/png");
    }
    if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        return Some("image/jpeg");
    }
    if bytes.len() >= 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        return Some("image/gif");
    }
    None
}

/// 判定响应是否为受支持的栅格图片（优先看响应头，缺省或 `application/octet-stream` 时按魔数兜底）。
fn detect_image_media_type(content_type: Option<&str>, bytes: &[u8]) -> Option<&'static str> {
    if let Some(mime) = normalized_mime(content_type) {
        if mime.eq_ignore_ascii_case("image/png") {
            return Some("image/png");
        }
        if mime.eq_ignore_ascii_case("image/jpeg") || mime.eq_ignore_ascii_case("image/jpg") {
            return Some("image/jpeg");
        }
        if mime.eq_ignore_ascii_case("image/webp") {
            return Some("image/webp");
        }
        if mime.eq_ignore_ascii_case("image/gif") {
            return Some("image/gif");
        }
        if !mime.eq_ignore_ascii_case("application/octet-stream") {
            return None;
        }
    }
    sniff_image_media_type(bytes)
}

/// 判断 MIME 类型是否明确属于文本类（JSON / XML / 文本 / 表单 / SVG 等）。
fn is_explicit_text_mime(mime: &str) -> bool {
    let lowered = mime.to_ascii_lowercase();
    lowered.starts_with("text/")
        || lowered == "application/json"
        || lowered.ends_with("+json")
        || lowered == "application/xml"
        || lowered.ends_with("+xml")
        || lowered == "application/javascript"
        || lowered == "application/ecmascript"
        || lowered == "application/x-www-form-urlencoded"
        || lowered == "image/svg+xml"
}

/// 判断 MIME 类型是否明确属于二进制载荷（图片、音视频、字体、PDF、压缩包、通用二进制流等）。
fn is_explicit_binary_mime(mime: &str) -> bool {
    let lowered = mime.to_ascii_lowercase();
    if is_explicit_text_mime(&lowered) {
        return false;
    }
    lowered.starts_with("image/")
        || lowered.starts_with("audio/")
        || lowered.starts_with("video/")
        || lowered.starts_with("font/")
        || matches!(
            lowered.as_str(),
            "application/octet-stream"
                | "application/pdf"
                | "application/x-pdf"
                | "application/zip"
                | "application/x-zip-compressed"
                | "application/gzip"
                | "application/x-gzip"
                | "application/x-tar"
                | "application/wasm"
                | "application/msword"
                | "application/vnd.ms-excel"
                | "application/vnd.ms-powerpoint"
        )
        || lowered.starts_with("application/vnd.openxmlformats-")
}

/// `Content-Disposition` 是否显式声明了 `attachment`。
fn is_attachment_disposition(content_disposition: Option<&str>) -> bool {
    content_disposition
        .and_then(|value| value.split(';').next())
        .is_some_and(|kind| kind.trim().eq_ignore_ascii_case("attachment"))
}

/// 读响应体前先按响应头判断是否属于二进制下载（用于决定采用 20 MiB 还是 8 MiB 读取上限）。
fn is_binary_headers(content_type: Option<&str>, content_disposition: Option<&str>) -> bool {
    if let Some(mime) = normalized_mime(content_type) {
        if is_explicit_binary_mime(mime) {
            return true;
        }
        if is_explicit_text_mime(mime) {
            return false;
        }
    }
    is_attachment_disposition(content_disposition)
}

/// 读完响应字节后综合响应头与字节特征判定是否按二进制处理：
/// 明确文本头始终按文本；明确二进制头或带 `attachment` 非文本头按二进制；无类型头时按常见二进制魔数与 NUL 字节兜底。
fn is_binary_response(
    content_type: Option<&str>,
    content_disposition: Option<&str>,
    bytes: &[u8],
) -> bool {
    if let Some(mime) = normalized_mime(content_type) {
        if is_explicit_binary_mime(mime) {
            return true;
        }
        if is_explicit_text_mime(mime) {
            return false;
        }
    }
    if is_attachment_disposition(content_disposition) {
        return true;
    }
    if bytes.is_empty() {
        return false;
    }
    if sniff_image_media_type(bytes).is_some()
        || bytes.starts_with(b"%PDF-")
        || bytes.starts_with(&[0x50, 0x4b, 0x03, 0x04])
    {
        return true;
    }
    bytes[..bytes.len().min(BINARY_PROBE_BYTES)].contains(&0)
}

/// 按 RFC 6266 / RFC 5987 从 `Content-Disposition` 提取文件名；`filename*` 优先于 `filename`。
fn parse_content_disposition_filename(header: &str) -> Option<String> {
    let mut plain: Option<String> = None;
    let mut extended: Option<String> = None;
    for part in split_header_params(header).into_iter().skip(1) {
        let Some((raw_key, raw_value)) = part.split_once('=') else {
            continue;
        };
        let key = raw_key.trim().to_ascii_lowercase();
        let value = raw_value.trim();
        if key == "filename*" {
            // RFC 5987: charset'language'percent-encoded-value
            let unquoted = strip_quotes(value);
            let encoded = unquoted.splitn(3, '\'').nth(2).unwrap_or(unquoted.as_str());
            let decoded = percent_decode_utf8(encoded);
            if let Some(name) = sanitize_leaf_candidate(&decoded) {
                extended = Some(name);
            }
        } else if key == "filename" {
            let unquoted = strip_quotes(value);
            if let Some(name) = sanitize_leaf_candidate(&unquoted) {
                plain = Some(name);
            }
        }
    }
    extended.or(plain)
}

/// 按 `;` 切分响应头参数，忽略引号内的分号。
fn split_header_params(header: &str) -> Vec<&str> {
    let mut parts = Vec::new();
    let mut start = 0;
    let mut in_quotes = false;
    let mut escaped = false;
    for (idx, ch) in header.char_indices() {
        if escaped {
            escaped = false;
            continue;
        }
        match ch {
            '\\' if in_quotes => escaped = true,
            '"' => in_quotes = !in_quotes,
            ';' if !in_quotes => {
                parts.push(&header[start..idx]);
                start = idx + 1;
            }
            _ => {}
        }
    }
    parts.push(&header[start..]);
    parts
}

fn strip_quotes(value: &str) -> String {
    let trimmed = value.trim();
    let Some(inner) = trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')) else {
        return trimmed.to_owned();
    };
    let mut out = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\'
            && let Some(next) = chars.next()
        {
            out.push(next);
            continue;
        }
        out.push(ch);
    }
    out
}

fn percent_decode_utf8(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_nibble(bytes[i + 1]), hex_nibble(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn sanitize_leaf_candidate(raw: &str) -> Option<String> {
    let leaf = raw.rsplit(['/', '\\']).next()?.trim();
    if leaf.is_empty() || leaf == "." || leaf == ".." {
        return None;
    }
    Some(leaf.to_owned())
}

fn extension_for_mime(mime: Option<&str>) -> &'static str {
    match mime.map(str::to_ascii_lowercase).as_deref() {
        Some("image/png") => "png",
        Some("image/jpeg" | "image/jpg") => "jpg",
        Some("image/webp") => "webp",
        Some("image/gif") => "gif",
        Some("application/pdf" | "application/x-pdf") => "pdf",
        Some("application/zip" | "application/x-zip-compressed") => "zip",
        Some("application/gzip" | "application/x-gzip") => "gz",
        _ => "bin",
    }
}

/// 解析二进制响应的建议文件名：优先 `Content-Disposition`，其次 URL 末尾路径段，按需补齐与类型一致的扩展名。
fn resolve_binary_filename(
    content_disposition: Option<&str>,
    final_url: &str,
    mime: Option<&str>,
) -> String {
    let ext = extension_for_mime(mime);
    let candidate = content_disposition
        .and_then(parse_content_disposition_filename)
        .or_else(|| {
            Url::parse(final_url)
                .ok()
                .and_then(|url| {
                    url.path_segments()
                        .and_then(|mut segments| segments.rfind(|s| !s.is_empty()))
                        .map(percent_decode_utf8)
                })
                .and_then(|segment| sanitize_leaf_candidate(&segment))
        });
    match candidate {
        Some(name) if name.contains('.') && !name.ends_with('.') => name,
        Some(name) => format!("{name}.{ext}"),
        None => format!("download.{ext}"),
    }
}

/// 没收到任何 HTTP 响应的失败。点明这一点，让模型区分「上游返回了错误」与「根本没连上」：后者重试无益，应把原因转告用户。
fn transport_error(url: &str, stage: &str, detail: &str) -> QueryError {
    QueryError(format!(
        "data query to {url} failed before any HTTP response was received ({stage}): {detail}. This is a network, TLS, or upstream availability problem on the data source side, not a parameter error; report it to the user instead of retrying with different params."
    ))
}

/// reqwest 的顶层错误只说「发请求出错」，原因（连接被拒、DNS、证书）在 source 链里：拼出整条链。
fn detail_of(error: &reqwest::Error) -> String {
    let mut causes = Vec::new();
    let mut source = std::error::Error::source(error);
    while let Some(cause) = source {
        causes.push(cause.to_string());
        source = cause.source();
    }
    if causes.is_empty() {
        error.to_string()
    } else {
        causes.join(": ")
    }
}

/// 起始请求的 URL：查询串按 form-urlencoded 追加在 baseUrl + path 之后（同旧版 reqwest 的 `.query()`）。
fn start_url(prepared: &PreparedQuery) -> Result<Url, String> {
    let mut url = Url::parse(&prepared.url).map_err(|error| error.to_string())?;
    if !prepared.query.is_empty() {
        let pairs = url::form_urlencoded::Serializer::new(String::new())
            .extend_pairs(&prepared.query)
            .finish();
        let search = match url.query().filter(|query| !query.is_empty()) {
            Some(existing) => format!("{existing}&{pairs}"),
            None => pairs,
        };
        url.set_query(Some(&search));
    }
    Ok(url)
}

/// 一跳的请求头。头不合法时只报头名与原因：值可能就是令牌。
/// 默认 `Accept` 优先请求 JSON 同时接受任意二进制/图片响应（`application/json, */*;q=0.8`）；若入参显式传入 `Accept` 则覆盖默认值。
fn request_headers(
    prepared: &PreparedQuery,
    with_credentials: bool,
    payload_dropped: bool,
    has_body: bool,
) -> Result<HeaderMap, QueryError> {
    let mut headers = HeaderMap::new();
    let mut append = |name: &str, value: &str| -> Result<(), QueryError> {
        match (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_bytes(value.as_bytes()),
        ) {
            (Ok(parsed_name), Ok(parsed_value)) => {
                headers.append(parsed_name, parsed_value);
                Ok(())
            }
            (parsed_name, _) => {
                let reason = if parsed_name.is_ok() {
                    "failed to parse header value"
                } else {
                    "invalid HTTP header name"
                };
                if name.eq_ignore_ascii_case("authorization") {
                    return Err(QueryError(format!(
                        "invalid Authorization header: {reason}"
                    )));
                }
                Err(transport_error(&prepared.url, "transport error", reason))
            }
        }
    };
    for (name, value) in &prepared.headers {
        let lowered = name.to_ascii_lowercase();
        if !with_credentials && SENSITIVE_HEADERS.contains(&lowered.as_str()) {
            continue;
        }
        if payload_dropped && PAYLOAD_HEADERS.contains(&lowered.as_str()) {
            continue;
        }
        append(name, value)?;
    }
    if with_credentials {
        for (name, value) in &prepared.credentials {
            append(name, value)?;
        }
    }
    if !headers.contains_key(reqwest::header::ACCEPT) {
        headers.insert(
            reqwest::header::ACCEPT,
            HeaderValue::from_static("application/json, */*;q=0.8"),
        );
    }
    if has_body && !headers.contains_key(reqwest::header::CONTENT_TYPE) {
        headers.insert(
            reqwest::header::CONTENT_TYPE,
            HeaderValue::from_static("application/json"),
        );
    }
    Ok(headers)
}

/// 要跟随的重定向目标；不是重定向、没有 Location 或解析不了时为 None（3xx 原样返回）。服务端偶尔直接写 UTF-8，按 UTF-8
/// 还原后再解析，不是合法 UTF-8 的按解析不了处理（同旧版）。
fn redirect_target(response: &reqwest::Response, current: &Url) -> Option<Url> {
    if !REDIRECT_STATUSES.contains(&response.status().as_u16()) {
        return None;
    }
    let location = response.headers().get(reqwest::header::LOCATION)?;
    let location = std::str::from_utf8(location.as_bytes()).ok()?;
    current.join(location).ok()
}

/// 流式读取原始响应字节，超过 `max_bytes` 即停并标记截断。
async fn read_capped_bytes(
    response: &mut reqwest::Response,
    max_bytes: usize,
) -> Result<(Vec<u8>, bool), reqwest::Error> {
    let mut bytes = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = response.chunk().await? {
        if bytes.len() + chunk.len() > max_bytes {
            bytes.extend_from_slice(&chunk[..max_bytes - bytes.len()]);
            truncated = true;
            break;
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok((bytes, truncated))
}

/// 把文本响应字节转为 UTF-8 字符串：截断时退回完整 UTF-8 字符边界，不合法字节换成替换字符，BOM 原样保留（同旧版）。
fn decode_text_body(mut bytes: Vec<u8>, truncated: bool) -> String {
    if truncated {
        // 先退过尾部的续字节（10xxxxxx），再去掉那个可能不完整的多字节序列的首字节
        let mut end = bytes.len();
        while end > 0 && bytes[end - 1] & 0b1100_0000 == 0b1000_0000 {
            end -= 1;
        }
        if end > 0 && bytes[end - 1] >= 0b1100_0000 {
            end -= 1;
        }
        bytes.truncate(end);
    }
    String::from_utf8_lossy(&bytes).into_owned()
}

/// 发出请求并读取响应。非 2xx 不是错误（交给模型看状态码与响应体）。重定向手动跟随，策略同旧版：最多 5 次请求；起始是 HTTPS
/// 时之后每一跳都必须是 HTTPS；301/302 把 POST 改成 GET、303 把 HEAD 以外的方法改成 GET，改写后丢掉请求体，307/308 原样重发；
/// 凭据头只随发往起始 origin 的请求发出。
async fn send(
    prepared: &PreparedQuery,
    client: &reqwest::Client,
) -> Result<HttpOutcome, DetailedQueryError> {
    let transport = |error: QueryError| DetailedQueryError::new(QueryErrorKind::Transport, error.0);
    let mut url = start_url(prepared).map_err(|message| {
        transport(transport_error(&prepared.url, "transport error", &message))
    })?;
    let start = url.clone();
    let mut method = prepared.method.clone();
    let mut body = prepared
        .body
        .as_ref()
        .map(|body| serde_json::to_string(body).expect("serializable"));
    let mut payload_dropped = false;
    let deadline = tokio::time::Instant::now() + REQUEST_TIMEOUT;

    for sent in 1.. {
        let same_origin = url.origin() == start.origin();
        let headers = request_headers(prepared, same_origin, payload_dropped, body.is_some())
            .map_err(transport)?;
        let method_value = reqwest::Method::from_bytes(method.as_bytes()).expect("checked method");
        let mut request = client.request(method_value, url.clone()).headers(headers);
        if let Some(body) = &body {
            request = request.body(body.clone());
        }
        let mut response = match tokio::time::timeout_at(deadline, request.send()).await {
            Err(_) => {
                return Err(transport(transport_error(
                    &prepared.url,
                    "timed out",
                    "operation timed out",
                )));
            }
            Ok(Err(error)) => {
                let stage = if error.is_timeout() {
                    "timed out"
                } else if error.is_connect() {
                    "could not connect"
                } else {
                    "request could not be sent"
                };
                return Err(transport(transport_error(
                    &prepared.url,
                    stage,
                    &detail_of(&error),
                )));
            }
            Ok(Ok(response)) => response,
        };
        let Some(next) = redirect_target(&response, &url) else {
            let status = response.status().as_u16();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let content_disposition = response
                .headers()
                .get(reqwest::header::CONTENT_DISPOSITION)
                .and_then(|value| value.to_str().ok())
                .map(str::to_owned);
            let retry_after_seconds = header_count(response.headers(), "retry-after");
            let rate_limit = header_count(response.headers(), "x-ratelimit-limit");
            let cap = if is_binary_headers(content_type.as_deref(), content_disposition.as_deref())
            {
                MAX_BINARY_RESPONSE_BYTES
            } else {
                MAX_RESPONSE_BYTES
            };
            let (bytes, truncated) = match tokio::time::timeout_at(
                deadline,
                read_capped_bytes(&mut response, cap),
            )
            .await
            {
                Err(_) => {
                    return Err(DetailedQueryError::new(
                        QueryErrorKind::Transport,
                        "failed to read data query response: operation timed out",
                    ));
                }
                Ok(Err(error)) => {
                    return Err(DetailedQueryError::new(
                        QueryErrorKind::Transport,
                        format!("failed to read data query response: {}", detail_of(&error)),
                    ));
                }
                Ok(Ok(read)) => read,
            };
            let body = if is_binary_response(
                content_type.as_deref(),
                content_disposition.as_deref(),
                &bytes,
            ) {
                ResponseBody::Binary { bytes, truncated }
            } else {
                ResponseBody::Text {
                    text: decode_text_body(bytes, truncated),
                    truncated,
                }
            };
            return Ok(HttpOutcome {
                url: url.to_string(),
                status,
                content_type,
                content_disposition,
                body,
                retry_after_seconds,
                rate_limit,
            });
        };
        let status = response.status().as_u16();
        // 释放这一跳的连接
        drop(response);
        if sent >= MAX_REQUESTS {
            return Err(transport(transport_error(
                &prepared.url,
                "redirect rejected",
                "too many data query redirects",
            )));
        }
        if start.scheme() == "https" && next.scheme() != "https" {
            return Err(transport(transport_error(
                &prepared.url,
                "redirect rejected",
                "data query redirect must remain on HTTPS",
            )));
        }
        if next.scheme() != "http" && next.scheme() != "https" {
            return Err(transport(transport_error(
                &prepared.url,
                "transport error",
                "URL scheme is not allowed",
            )));
        }
        if status == 303 || ((status == 301 || status == 302) && method == "POST") {
            if method != "HEAD" {
                method = "GET".into();
            }
            body = None;
            payload_dropped = true;
        }
        url = next;
    }
    unreachable!("the redirect loop returns before running out")
}

// —— JSON 工具 ——

fn json_equal(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Array(a), Value::Array(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| json_equal(a, b))
        }
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| b.get(key).is_some_and(|other| json_equal(value, other)))
        }
        _ => left == right,
    }
}

/// serde 错误里对实际值的描述（如 `integer \`1\``、`sequence`）。
fn unexpected(value: &Value) -> String {
    match value {
        Value::Null => "null".into(),
        Value::Bool(flag) => format!("boolean `{flag}`"),
        Value::Number(_) => match integer_value(value) {
            Some(_) => format!("integer `{}`", scalar_text(value).unwrap_or_default()),
            None => format!(
                "floating point `{}`",
                scalar_text(value).unwrap_or_default()
            ),
        },
        Value::String(text) => format!(
            "string {}",
            serde_json::to_string(text).expect("serializable")
        ),
        Value::Array(_) => "sequence".into(),
        Value::Object(_) => "map".into(),
    }
}

/// 不超过 `max_bytes` 字节（UTF-8）的最长前缀，在字符边界截断。
pub(crate) fn utf8_prefix(text: &str, max_bytes: usize) -> &str {
    if text.len() <= max_bytes {
        return text;
    }
    let mut end = max_bytes;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    &text[..end]
}

/// 美化时的节点：标量是原文，对象保持键的原顺序（重复键保留首次位置、取末次值）。
enum PrettyNode {
    Literal(String),
    Array(Vec<PrettyNode>),
    Object(Vec<(String, PrettyNode)>),
}

struct PrettyParser<'a> {
    text: &'a str,
    at: usize,
}

impl PrettyParser<'_> {
    fn skip_whitespace(&mut self) {
        while self
            .text
            .as_bytes()
            .get(self.at)
            .is_some_and(|byte| b" \t\n\r".contains(byte))
        {
            self.at += 1;
        }
    }

    fn peek(&self) -> Option<u8> {
        self.text.as_bytes().get(self.at).copied()
    }

    /// 一个字符串字面量：严格语法，解码后不能有孤立代理项。返回解码后的值。
    fn string(&mut self) -> Option<String> {
        let bytes = self.text.as_bytes();
        if bytes.get(self.at) != Some(&b'"') {
            return None;
        }
        let start = self.at;
        let mut cursor = start + 1;
        loop {
            match *bytes.get(cursor)? {
                b'"' => break,
                b'\\' => match *bytes.get(cursor + 1)? {
                    b'"' | b'\\' | b'/' | b'b' | b'f' | b'n' | b'r' | b't' => cursor += 2,
                    b'u' => {
                        let hex = bytes.get(cursor + 2..cursor + 6)?;
                        if !hex.iter().all(u8::is_ascii_hexdigit) {
                            return None;
                        }
                        cursor += 6;
                    }
                    _ => return None,
                },
                byte if byte < 0x20 => return None,
                _ => cursor += 1,
            }
        }
        self.at = cursor + 1;
        // serde 解码时拒绝孤立代理项，正合 isWellFormed
        serde_json::from_str::<String>(&self.text[start..self.at]).ok()
    }

    fn literal(&mut self) -> Option<String> {
        let rest = &self.text[self.at..];
        for keyword in ["true", "false", "null"] {
            if rest.starts_with(keyword) {
                self.at += keyword.len();
                return Some(keyword.to_owned());
            }
        }
        let bytes = rest.as_bytes();
        let mut end = 0;
        if bytes.first() == Some(&b'-') {
            end += 1;
        }
        match bytes.get(end) {
            Some(b'0') => end += 1,
            Some(b'1'..=b'9') => {
                while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                    end += 1;
                }
            }
            _ => return None,
        }
        if bytes.get(end) == Some(&b'.') {
            let digits = end + 1;
            end = digits;
            while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end += 1;
            }
            if end == digits {
                return None;
            }
        }
        if matches!(bytes.get(end), Some(b'e' | b'E')) {
            end += 1;
            if matches!(bytes.get(end), Some(b'+' | b'-')) {
                end += 1;
            }
            let digits = end;
            while bytes.get(end).is_some_and(u8::is_ascii_digit) {
                end += 1;
            }
            if end == digits {
                return None;
            }
        }
        self.at += end;
        Some(rest[..end].to_owned())
    }

    fn value(&mut self, depth: usize) -> Option<PrettyNode> {
        self.skip_whitespace();
        match self.peek()? {
            b'"' => {
                let decoded = self.string()?;
                Some(PrettyNode::Literal(serde_json::to_string(&decoded).ok()?))
            }
            open @ (b'[' | b'{') => {
                if depth >= 127 {
                    return None;
                }
                self.at += 1;
                self.skip_whitespace();
                let close = if open == b'[' { b']' } else { b'}' };
                let mut items = Vec::new();
                let mut entries: Vec<(String, PrettyNode)> = Vec::new();
                if self.peek() == Some(close) {
                    self.at += 1;
                } else {
                    loop {
                        if open == b'[' {
                            items.push(self.value(depth + 1)?);
                        } else {
                            self.skip_whitespace();
                            let key = self.string()?;
                            self.skip_whitespace();
                            if self.peek() != Some(b':') {
                                return None;
                            }
                            self.at += 1;
                            let value = self.value(depth + 1)?;
                            match entries.iter_mut().find(|(existing, _)| *existing == key) {
                                Some(entry) => entry.1 = value,
                                None => entries.push((key, value)),
                            }
                        }
                        self.skip_whitespace();
                        match self.peek()? {
                            b',' => self.at += 1,
                            byte if byte == close => {
                                self.at += 1;
                                break;
                            }
                            _ => return None,
                        }
                    }
                }
                Some(if open == b'[' {
                    PrettyNode::Array(items)
                } else {
                    PrettyNode::Object(entries)
                })
            }
            _ => self.literal().map(PrettyNode::Literal),
        }
    }
}

fn print_pretty(node: &PrettyNode, indent: &str, out: &mut String) {
    let inner = format!("{indent}  ");
    match node {
        PrettyNode::Literal(text) => out.push_str(text),
        PrettyNode::Array(items) if items.is_empty() => out.push_str("[]"),
        PrettyNode::Object(entries) if entries.is_empty() => out.push_str("{}"),
        PrettyNode::Array(items) => {
            out.push_str("[\n");
            for (index, item) in items.iter().enumerate() {
                if index > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&inner);
                print_pretty(item, &inner, out);
            }
            out.push('\n');
            out.push_str(indent);
            out.push(']');
        }
        PrettyNode::Object(entries) => {
            out.push_str("{\n");
            for (index, (key, value)) in entries.iter().enumerate() {
                if index > 0 {
                    out.push_str(",\n");
                }
                out.push_str(&inner);
                out.push_str(&serde_json::to_string(key).expect("serializable"));
                out.push_str(": ");
                print_pretty(value, &inner, out);
            }
            out.push('\n');
            out.push_str(indent);
            out.push('}');
        }
    }
}

/// 展示用 JSON：能解析就按 2 空格缩进重排，否则原样返回（上游偶有非 JSON 响应）。数字按原文、键按原顺序输出（同旧版开着
/// arbitrary_precision 与 preserve_order 的 serde_json：证券代码、订单号一类大整数不被改写）；严格语法、嵌套超过 127 层或含孤立
/// 代理项时视为解析失败。
pub fn pretty_json_text(text: &str) -> String {
    let mut parser = PrettyParser { text, at: 0 };
    let Some(root) = parser.value(0) else {
        return text.to_owned();
    };
    parser.skip_whitespace();
    if parser.at != text.len() {
        return text.to_owned();
    }
    let mut out = String::new();
    print_pretty(&root, "", &mut out);
    out
}
