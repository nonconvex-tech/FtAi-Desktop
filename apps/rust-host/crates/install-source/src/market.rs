//! 市场的下载：索引 JSON 与市场包（翻译自旧版 `plugin_processor.rs` 的 `fetch_market_index` 与 `plugin_source.rs` 的
//! `market_download`，0.12 的 market.ts），以及从服务端下发的配置里认出官方市场（[`official_market_choice`]）。
//! 能力包市场与数据源市场共用。
//! - 地址只收不含内嵌凭据的 https；用户手动添加的私有市场（内网自托管）可显式放行 http；不限制主机。
//! - 以市场 User-Agent 发 GET，整体限时，按上限边读边计；跳转跟随（调用方给跟跳转的客户端，同旧版 reqwest 默认）。

use std::time::Duration;

use ftai_remote::RemoteError;
use serde_json::{Value, json};
use url::Url;

const USER_AGENT: &str = "FtAi-Desktop-Marketplace/1.0";
const DEFAULT_INDEX_TIMEOUT_MS: u64 = 20_000;
const MIN_INDEX_TIMEOUT_MS: u64 = 1_000;
const MAX_INDEX_TIMEOUT_MS: u64 = 60_000;
/// 市场索引是纯 JSON 目录，8 MiB 足以容纳数千条记录。
const MAX_INDEX_BYTES: usize = 8 * 1024 * 1024;

/// 市场下载的失败分类，调用方各自映射成稳定错误码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MarketDownloadError {
    Status(u16),
    TooLarge(usize),
    Timeout(Duration),
    Network(String),
}

impl std::fmt::Display for MarketDownloadError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            MarketDownloadError::Status(status) => write!(formatter, "HTTP {status}"),
            MarketDownloadError::TooLarge(limit) => {
                write!(formatter, "response exceeds the {limit} byte limit")
            }
            MarketDownloadError::Timeout(timeout) => {
                write!(formatter, "timed out after {}ms", timeout.as_millis())
            }
            MarketDownloadError::Network(message) => formatter.write_str(message),
        }
    }
}

/// 解析市场地址：去掉首尾空白，只收 https（`allow_insecure` 时也收 http），不得带用户名或密码；不合规时为 None。
pub fn market_url(value: &str, allow_insecure: bool) -> Option<Url> {
    let url = Url::parse(value.trim()).ok()?;
    let scheme_allowed = url.scheme() == "https" || (allow_insecure && url.scheme() == "http");
    (scheme_allowed && url.username().is_empty() && url.password().is_none()).then_some(url)
}

/// 以市场 User-Agent 发 GET：整体限时（连接、等待与读取一并计时），声明长度或已读字节超过 `limit` 即停止。
pub async fn market_download(
    client: &reqwest::Client,
    url: Url,
    accept: Option<&str>,
    timeout: Duration,
    limit: usize,
) -> Result<Vec<u8>, MarketDownloadError> {
    let download = async {
        let mut request = client
            .get(url)
            .header(reqwest::header::USER_AGENT, USER_AGENT);
        if let Some(accept) = accept {
            request = request.header(reqwest::header::ACCEPT, accept);
        }
        let network = |error: reqwest::Error| MarketDownloadError::Network(error.to_string());
        let mut response = request.send().await.map_err(network)?;
        if !response.status().is_success() {
            return Err(MarketDownloadError::Status(response.status().as_u16()));
        }
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(MarketDownloadError::TooLarge(limit));
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.map_err(network)? {
            if bytes.len() + chunk.len() > limit {
                return Err(MarketDownloadError::TooLarge(limit));
            }
            bytes.extend_from_slice(&chunk);
        }
        Ok(bytes)
    };
    tokio::time::timeout(timeout, download)
        .await
        .unwrap_or(Err(MarketDownloadError::Timeout(timeout)))
}

fn market_error(code: &str, short: &str, message: String) -> RemoteError {
    RemoteError::new(code, short).with_details(json!({ "message": message }))
}

/// 拉取一份市场索引，原样返回解析后的 JSON（规范化由界面按各自市场的格式做）。`allow_insecure` 给私有市场放行 http；
/// `timeout_ms` 只作参考，夹紧到 1～60 秒，默认 20 秒。失败是 `ftai-market/*`。
pub async fn fetch_market_index(
    client: &reqwest::Client,
    url: &str,
    allow_insecure: bool,
    timeout_ms: Option<u64>,
) -> Result<Value, RemoteError> {
    let Some(target) = market_url(url, allow_insecure) else {
        return Err(market_error(
            "ftai-market/invalid-url",
            "invalid_url",
            "Marketplace URL must be a credential-free HTTPS address".into(),
        ));
    };
    let timeout = Duration::from_millis(
        timeout_ms
            .unwrap_or(DEFAULT_INDEX_TIMEOUT_MS)
            .clamp(MIN_INDEX_TIMEOUT_MS, MAX_INDEX_TIMEOUT_MS),
    );
    let href = target.to_string();
    let body = market_download(
        client,
        target,
        Some("application/json, text/plain, */*"),
        timeout,
        MAX_INDEX_BYTES,
    )
    .await
    .map_err(|error| {
        let message = format!("{error} for {href}");
        match error {
            MarketDownloadError::Status(_) => {
                market_error("ftai-market/http-error", "http_error", message)
            }
            MarketDownloadError::TooLarge(_) => {
                market_error("ftai-market/too-large", "too_large", message)
            }
            MarketDownloadError::Timeout(_) => {
                market_error("ftai-market/timeout", "timeout", message)
            }
            MarketDownloadError::Network(_) => {
                market_error("ftai-market/fetch-failed", "fetch_failed", message)
            }
        }
    })?;
    serde_json::from_slice(&body).map_err(|error| {
        market_error(
            "ftai-market/invalid-json",
            "invalid_json",
            error.to_string(),
        )
    })
}

/// 服务端下发的官方市场配置认出来是什么。
#[derive(Debug, Clone, PartialEq)]
pub enum MarketChoice {
    /// 配置本身就是索引（带 `list_key` 数组的对象）。
    Inline(Value),
    /// 索引的地址（去掉首尾空白），按 [`fetch_market_index`] 的规则拉取（只收 https）。
    Url(String),
}

/// 认官方市场的配置：带 `list_key` 数组的对象就是索引本身；是地址字符串，或在 `url_keys` 的某一项（按顺序）里给出地址的
/// 对象时是那份索引的地址。没有配置，或既不是索引也找不到地址时为 None（界面隐藏官方市场）。
pub fn official_market_choice(
    config: &Value,
    list_key: &str,
    url_keys: &[&str],
) -> Option<MarketChoice> {
    let url = match config {
        Value::Object(record) => {
            if record.get(list_key).is_some_and(Value::is_array) {
                return Some(MarketChoice::Inline(config.clone()));
            }
            url_keys
                .iter()
                .filter_map(|key| record.get(*key).and_then(Value::as_str))
                .find(|value| !value.trim().is_empty())
        }
        Value::String(url) => Some(url.as_str()),
        _ => None,
    }?;
    let url = url.trim();
    (!url.is_empty()).then(|| MarketChoice::Url(url.to_owned()))
}

/// 取不到服务端下发的官方市场配置（未登录也能取到公共市场，所以这是服务端或网络的问题）。
pub fn market_unavailable(message: &str) -> RemoteError {
    market_error("ftai-market/unavailable", "unavailable", message.to_owned())
}
