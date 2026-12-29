//! 按推导出的代理建 HTTP 客户端，对应 0.12 装成全局 dispatcher 的那一份（`dispatcher.ts`）。
//!
//! Rust 里没有「全局 dispatcher」：宿主里要出网的插件从 `ftaiNetwork` 服务取当前的客户端（[`crate::FtaiNetwork::client`]），
//! 每次请求现取，设置变了下一次请求就用新的。每个目标地址按 [`route_for`] 决定经哪条代理或直连；凭据只进
//! `Proxy-Authorization` 请求头，不写进环境变量，命令行子进程照旧用用户自己的环境变量（同 0.12）。

use std::sync::Arc;
use std::time::Duration;

use reqwest::redirect::Policy;

use crate::resolve::{ProxyPlan, route_for};

/// HTTP/2 连接这么久没收到数据就问一声对方还在不在。
const KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(20);
/// 问了之后这么久没有回音，连接按已断开处理。
const KEEP_ALIVE_TIMEOUT: Duration = Duration::from_secs(15);

/// 按代理配好的客户端构造器；调用方再按需加别的设置（如测试连接不跟随跳转）。
///
/// 同一个服务端的 HTTP/2 请求共用一条连接。网络切换、代理重启之后它可能已经不通，却没有断开的通知：不主动去问，后面的请求与
/// 重连都排在这条连接上等超时。空闲时也问，用户回来后的第一个请求才不会撞上。
pub fn client_builder(plan: &ProxyPlan) -> reqwest::ClientBuilder {
    let builder = ftai_tls::http_client()
        .http2_keep_alive_interval(KEEP_ALIVE_INTERVAL)
        .http2_keep_alive_timeout(KEEP_ALIVE_TIMEOUT)
        .http2_keep_alive_while_idle(true);
    if plan.entries.is_empty() {
        // 不加代理时 reqwest 默认会自己读环境变量与系统设置，与「关闭」「直连」的意思相反，显式关掉
        return builder.no_proxy();
    }
    let routes = Arc::new(plan.clone());
    let mut proxy =
        reqwest::Proxy::custom(move |url| route_for(&routes, url).map(|entry| entry.url.clone()));
    // 手动设置只有一条代理，用户名与密码随它；环境变量地址里带的凭据由 reqwest 从地址里取
    if let Some(auth) = plan.entries.iter().find_map(|entry| entry.auth.as_ref()) {
        proxy = proxy.basic_auth(&auth.username, &auth.password);
    }
    builder.proxy(proxy)
}

/// 宿主里普通出网用的客户端：跟随跳转（同 Node 的 fetch 默认）。
pub fn build_client(plan: &ProxyPlan) -> anyhow::Result<reqwest::Client> {
    Ok(client_builder(plan).build()?)
}

/// 不跟随跳转的客户端：测试连接拿到任何响应就有结论；带登录令牌的请求不把令牌带到跳转后的别处。
pub fn build_probe_client(plan: &ProxyPlan) -> anyhow::Result<reqwest::Client> {
    Ok(client_builder(plan).redirect(Policy::none()).build()?)
}
