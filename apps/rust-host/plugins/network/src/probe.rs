//! 设置页「测试连接」：按当前生效的代理请求一次目标地址，给出结论，照 0.12 的 `probe.ts`。结论码与旧版
//! `core/fetch-proxy/src/probe.rs` 相同（界面文案不变）：
//!
//! - 拿到任何 HTTP 响应都算连通（401、403、5xx 也是），只有代理回 407 算代理认证失败；
//! - 经代理失败时，先看是不是 407，再试连代理端口：连不上是代理不可达；连得上时，超时算超时，其余判断不了；
//! - 直连失败时，超时算超时，其余算目标不可达。

use std::error::Error as _;
use std::time::Duration;

use tokio::net::TcpStream;
use url::Url;

use crate::resolve::{ProxyEntry, display_address};
use crate::types::{ProbeResult, ProbeVerdict};

pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
const PROXY_PORT_TIMEOUT: Duration = Duration::from_secs(5);

fn result(verdict: ProbeVerdict, route: Option<&ProxyEntry>) -> ProbeResult {
    ProbeResult {
        verdict,
        proxy: route.and_then(|entry| display_address(&entry.url)),
        source: route.map(|entry| entry.source),
        proxy_related: matches!(
            verdict,
            ProbeVerdict::ProxyUnreachable
                | ProbeVerdict::ProxyAuthFailed
                | ProbeVerdict::Undetermined
        ),
    }
}

/// 错误链上所有消息拼在一起：真正的原因在 `source` 里。
fn error_chain_text(error: &reqwest::Error) -> String {
    let mut parts = vec![error.to_string()];
    let mut current = error.source();
    while let Some(cause) = current {
        parts.push(cause.to_string());
        current = cause.source();
    }
    parts.join(" | ")
}

/// https 目标经 CONNECT 隧道，代理回 407 时报「proxy authorization required」；也认带 407 的其他写法。
fn mentions_proxy_auth(text: &str) -> bool {
    let lower = text.to_lowercase();
    lower.contains("proxy authorization required")
        || lower.contains("proxy authentication required")
        || lower.contains("(407)")
}

/// 代理端口能不能连上（只建 TCP 连接，不发请求）。
pub async fn can_connect(proxy_url: &str, timeout: Duration) -> bool {
    let Ok(parsed) = Url::parse(proxy_url) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let port = parsed
        .port()
        .unwrap_or(if parsed.scheme() == "https" { 443 } else { 80 });
    matches!(
        tokio::time::timeout(timeout, TcpStream::connect((host, port))).await,
        Ok(Ok(_))
    )
}

/// `client` 按当前代理配好、不跟随跳转；`route` 是这个地址按当前设置该走的代理（直连时为 None），用来归因与显示。
pub async fn probe(
    target: &Url,
    client: &reqwest::Client,
    route: Option<&ProxyEntry>,
    timeout: Duration,
) -> ProbeResult {
    let outcome = tokio::time::timeout(timeout, client.get(target.clone()).send()).await;
    let error = match outcome {
        Ok(Ok(response)) => {
            let auth_failed = route.is_some() && response.status().as_u16() == 407;
            return result(
                if auth_failed {
                    ProbeVerdict::ProxyAuthFailed
                } else {
                    ProbeVerdict::Reachable
                },
                route,
            );
        }
        Ok(Err(error)) => Some(error),
        Err(_) => None,
    };
    let timed_out = error.as_ref().is_none_or(reqwest::Error::is_timeout);
    let Some(entry) = route else {
        return result(
            if timed_out {
                ProbeVerdict::Timeout
            } else {
                ProbeVerdict::TargetUnreachable
            },
            route,
        );
    };
    if error
        .as_ref()
        .is_some_and(|error| mentions_proxy_auth(&error_chain_text(error)))
    {
        return result(ProbeVerdict::ProxyAuthFailed, route);
    }
    if !can_connect(&entry.url, PROXY_PORT_TIMEOUT).await {
        return result(ProbeVerdict::ProxyUnreachable, route);
    }
    result(
        if timed_out {
            ProbeVerdict::Timeout
        } else {
            ProbeVerdict::Undetermined
        },
        route,
    )
}
