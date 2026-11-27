//! 内置 FTShare 数据源的限额、短时限流与套餐受限：识别 `data_query` 收到的网关拒绝，给模型分场景的英文指令，给界面一份
//! 结构化的提示（`tool/result.meta.ftshareLimit`）。提示只有机器可读的字段，不进模型上下文，文案由界面一半按当前语言翻译，
//! 实时与历史回放都能随语言切换。
//!
//! 只认 2026-11-27 对网关实测确认的协议，不按关键词猜，也不对 HTTP 200 兜底：
//! - 限额：HTTP 429，带 JSON 错误壳 `{ code, msg, data: { reason } }`，或带标准限流头 `Retry-After` / `X-RateLimit-Limit`；
//! - 短时并发限流：HTTP 429，空响应体且没有上述限流头（数秒后自行恢复）；
//! - 套餐无权访问该接口：HTTP 403 且 `msg == "route_not_allowed"`。
//!
//! 其余状态码（200、400、401、404、5xx）一律不认，照常把原始响应交给模型。

use serde::Serialize;
use serde_json::Value;
use ts_rs::TS;

use crate::query::utf8_prefix;

/// FtAi 官网的 FTShare 页面：注册、获取 API Key、查看额度与升级套餐都在这里。
pub const FTSHARE_WEBSITE: &str = "https://ftai.chat/ftshare";
/// 网关错误码写进 meta 前的长度上限（字节）：它是机器码，超长的只可能是异常响应。
const MAX_GATEWAY_CODE_BYTES: usize = 64;

/// 这次 FTShare 查询实际用的鉴权来源：界面据此决定说明、引导与按钮，模型据此决定让用户做什么。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FtshareAuthMode {
    /// 已登录，自动带上了当前 FtAi 账号的 FTShare API Key。
    AccountKey,
    /// 带的是用户在「设置 → 数据源 → FTShare」手填的 Key。
    ManualKey,
    /// 未登录且没有手填 Key，按匿名免费额度请求。
    UnauthenticatedSignedOut,
    /// 已登录但没拿到账号 Key（账号侧未开通或拉取失败），也没有手填 Key，按匿名免费额度请求。
    UnauthenticatedSignedIn,
}

/// 网关拒绝的类型。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub enum FtshareLimitKind {
    /// 额度用完（匿名日限额或账号套餐额度）。
    QuotaLimit,
    /// 短时并发限流，稍后自行恢复。
    BurstRateLimit,
    /// 当前套餐无权访问该接口。
    RouteNotAllowed,
}

/// FTShare 网关拒绝这次查询的原因，写进 `tool/result.meta.ftshareLimit` 给界面。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct FtshareLimitNotice {
    pub kind: FtshareLimitKind,
    pub auth_mode: FtshareAuthMode,
    /// HTTP 状态码（429 或 403）。
    pub status: u16,
    /// 网关 JSON 错误壳顶层的 `msg`（如 `anonymous_rate_limited`），截断到 64 字节。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub gateway_code: Option<String>,
    /// `Retry-After` 响应头的秒数。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub retry_after_seconds: Option<u64>,
    /// `X-RateLimit-Limit` 响应头的限额次数。
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub rate_limit: Option<u64>,
}

/// 按实测协议识别网关拒绝；不是限额、限流或套餐受限时为 None。`body` 是网关原始响应体，限流头已解析成非负整数（非法值为 None）。
pub(crate) fn detect(
    auth_mode: FtshareAuthMode,
    status: u16,
    body: &str,
    retry_after_seconds: Option<u64>,
    rate_limit: Option<u64>,
) -> Option<FtshareLimitNotice> {
    let (gateway_code, has_reason) = gateway_rejection(body);
    let kind = match status {
        // 带错误壳或限流头的 429 是限额；什么都不带的空 429 是边缘的短时并发限流
        429 if gateway_code.is_some()
            || has_reason
            || retry_after_seconds.is_some()
            || rate_limit.is_some() =>
        {
            FtshareLimitKind::QuotaLimit
        }
        429 => FtshareLimitKind::BurstRateLimit,
        403 if gateway_code.as_deref() == Some("route_not_allowed") => {
            FtshareLimitKind::RouteNotAllowed
        }
        _ => return None,
    };
    Some(FtshareLimitNotice {
        kind,
        auth_mode,
        status,
        gateway_code: gateway_code
            .map(|code| utf8_prefix(&code, MAX_GATEWAY_CODE_BYTES).to_owned()),
        retry_after_seconds,
        rate_limit,
    })
}

/// 网关 JSON 错误壳里的 `msg` 与有没有 `data.reason`；不是 JSON 对象时两者都没有。空字符串按没有处理。
fn gateway_rejection(body: &str) -> (Option<String>, bool) {
    let Ok(Value::Object(root)) = serde_json::from_str::<Value>(body) else {
        return (None, false);
    };
    let code = root
        .get("msg")
        .and_then(Value::as_str)
        .filter(|code| !code.is_empty())
        .map(str::to_owned);
    let has_reason = root
        .get("data")
        .and_then(|data| data.get("reason"))
        .and_then(Value::as_str)
        .is_some_and(|reason| !reason.is_empty());
    (code, has_reason)
}

/// 给模型的指令（放进结果的 `warnings`）：先说网关为什么拒绝（带上限额与等待时长，便于准确转达），匿名请求再说明为什么没带
/// Key，然后按鉴权来源说让用户做什么，最后禁止重试与绕过 data_query。
pub(crate) fn model_warning(notice: &FtshareLimitNotice) -> String {
    use FtshareAuthMode::*;
    use FtshareLimitKind::*;
    let anonymous = matches!(
        notice.auth_mode,
        UnauthenticatedSignedOut | UnauthenticatedSignedIn
    );
    // 带 Key 的请求说清是哪把 Key 受限：账号自动带的，还是用户手填的
    let (subject, quota) = match notice.auth_mode {
        AccountKey => ("the user's FtAi account", "its FTShare quota"),
        ManualKey => ("the FTShare API key the user configured", "its quota"),
        UnauthenticatedSignedOut | UnauthenticatedSignedIn => ("", ""),
    };
    let mut sentences = vec![match (notice.kind, anonymous) {
        (QuotaLimit, true) => format!(
            "FTShare rejected this query because the anonymous free quota is used up{}.",
            limit_details(notice)
        ),
        (QuotaLimit, false) => format!(
            "FTShare rejected this query because {subject} has used up {quota}{}.",
            limit_details(notice)
        ),
        (BurstRateLimit, true) => {
            "FTShare rejected this query because too many anonymous requests were sent in a short time.".to_owned()
        }
        (BurstRateLimit, false) => format!(
            "FTShare rejected this query because {subject} sent too many requests in a short time."
        ),
        (RouteNotAllowed, true) => {
            "FTShare rejected this query because anonymous access does not include this endpoint.".to_owned()
        }
        (RouteNotAllowed, false) => format!(
            "FTShare rejected this query because the plan of {subject} does not include this endpoint."
        ),
    }];
    match notice.auth_mode {
        UnauthenticatedSignedOut => sentences.push(
            "The query was sent without an API key because the user is not signed in to FtAi and has not configured one.".to_owned(),
        ),
        UnauthenticatedSignedIn => sentences.push(
            "The query was sent without an API key because no FtAi account key was available and the user has not configured one.".to_owned(),
        ),
        AccountKey | ManualKey => {}
    }
    if anonymous && notice.kind == BurstRateLimit {
        sentences.push("Tell the user to try again in a moment.".to_owned());
    }
    sentences.push(match (notice.auth_mode, notice.kind) {
        (UnauthenticatedSignedOut, _) => format!(
            "Tell the user to add their own FTShare API key under Settings → Data sources → FTShare (register at {FTSHARE_WEBSITE}), or to sign in to FtAi so the account key is linked automatically."
        ),
        (UnauthenticatedSignedIn, _) => format!(
            "Tell the user to get an FTShare API key at {FTSHARE_WEBSITE} and add it under Settings → Data sources → FTShare."
        ),
        (AccountKey, QuotaLimit) => {
            format!("Tell the user to check usage or upgrade the plan at {FTSHARE_WEBSITE}.")
        }
        (AccountKey, BurstRateLimit) => format!(
            "Tell the user to try again in a moment, or to see plans with higher rate limits at {FTSHARE_WEBSITE}."
        ),
        (AccountKey, RouteNotAllowed) => {
            format!("Tell the user to view or upgrade plans at {FTSHARE_WEBSITE}.")
        }
        (ManualKey, BurstRateLimit) => format!(
            "Tell the user to try again in a moment, or to upgrade the plan at {FTSHARE_WEBSITE} for higher rate limits."
        ),
        (ManualKey, QuotaLimit | RouteNotAllowed) => format!(
            "Tell the user to upgrade the plan at {FTSHARE_WEBSITE}, or to switch to another key under Settings → Data sources → FTShare."
        ),
    });
    sentences.push(
        if notice.kind == BurstRateLimit {
            "Do not burst-retry or bypass data_query with shell commands or scripts."
        } else {
            "Do not retry the same request or bypass data_query with shell commands or scripts."
        }
        .to_owned(),
    );
    sentences.join(" ")
}

/// 「（limit: 500 requests; retry after about 23h 55m）」；两项都没有时为空串。
fn limit_details(notice: &FtshareLimitNotice) -> String {
    let parts: Vec<String> = [
        notice
            .rate_limit
            .map(|limit| format!("limit: {limit} requests")),
        notice
            .retry_after_seconds
            .filter(|seconds| *seconds > 0)
            .map(|seconds| format!("retry after about {}", approximate_duration(seconds))),
    ]
    .into_iter()
    .flatten()
    .collect();
    if parts.is_empty() {
        String::new()
    } else {
        format!(" ({})", parts.join("; "))
    }
}

/// 与界面同一个取整规则：不足 1 分钟按秒，否则向上取整到分钟，满 60 分钟写成小时加分钟。
fn approximate_duration(seconds: u64) -> String {
    if seconds < 60 {
        return format!("{seconds}s");
    }
    let minutes = seconds.div_ceil(60);
    match (minutes / 60, minutes % 60) {
        (0, minutes) => format!("{minutes}m"),
        (hours, 0) => format!("{hours}h"),
        (hours, minutes) => format!("{hours}h {minutes}m"),
    }
}
