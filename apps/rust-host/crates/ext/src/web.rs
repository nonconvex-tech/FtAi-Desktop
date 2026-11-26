//! 联网（0.12 的 `web`）：搜索与抓取的请求与结果，字段同 0.12。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WebSearchRequest {
    pub query: String,
    /// 来源条数的上限，多出的截掉并标记 `truncated`。服务端单次最多给 10 条。不给时按服务端的默认。
    #[serde(
        default,
        rename = "maxResults",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub max_results: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WebSearchSource {
    pub url: String,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub snippet: Option<String>,
    #[serde(
        default,
        rename = "publishedAt",
        skip_serializing_if = "Option::is_none"
    )]
    #[ts(optional)]
    pub published_at: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WebSearchResult {
    /// 服务给的总结。
    #[ts(optional)]
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    pub sources: Vec<WebSearchSource>,
    pub truncated: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WebFetchRequest {
    pub url: String,
}

/// 解码后的正文，按类型分。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum WebFetchBody {
    Html { content: String },
    Text { content: String },
}

/// 抓取的结果。非 2xx 也是结果，不是失败。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct WebFetchResult {
    /// 最后一跳的地址。
    pub url: String,
    #[serde(rename = "statusCode")]
    pub status_code: u16,
    pub body: WebFetchBody,
    /// 正文被上限截断过。
    pub truncated: bool,
}
