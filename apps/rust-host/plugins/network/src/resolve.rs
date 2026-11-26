//! 生效代理的推导，照 0.12 的 `resolve.ts`（翻译自旧版 `core/fetch-proxy/src/effective.rs`）：由设置、启动时的环境变量
//! 与系统设置得出 0～2 条代理（按目标协议分）和绕过列表。

use std::sync::Arc;

use url::Url;

use crate::config::{ProxyConfig, is_supported_proxy_scheme, normalize_proxy_url};
use crate::no_proxy::{NoProxy, bypasses_proxy, effective_port, parse_no_proxy};
use crate::system::SystemProxy;
use crate::types::{ProxyMode, ProxyScope, ProxySource};

/// 手动设置的用户名与密码；只放进请求头，不拼进地址，免得地址被打进日志或交给子进程。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyAuth {
    pub username: String,
    pub password: String,
}

/// 一条生效的代理。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProxyEntry {
    /// 代理地址（http 或 https）。环境变量里的地址可能带凭据，按用户写的原样用。
    pub url: String,
    pub scope: ProxyScope,
    pub source: ProxySource,
    pub auth: Option<ProxyAuth>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProxyPlan {
    pub entries: Vec<ProxyEntry>,
    pub no_proxy: NoProxy,
    /// 设置或系统里的代理是 SOCKS，没有用上（设置页提示）。
    pub socks: bool,
    /// 系统用了 PAC 或自动发现（设置页提示）。
    pub pac: bool,
}

/// 按名字读启动时的环境变量。
pub type EnvReader = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// 小写写法优先，其次大写；空串等于没设。
fn env_value(env: &EnvReader, name: &str) -> Option<String> {
    env(&name.to_lowercase())
        .or_else(|| env(&name.to_uppercase()))
        .map(|value| value.trim().to_owned())
        .filter(|value| !value.is_empty())
}

/// 环境变量里的代理：`HTTPS_PROXY` 只管 https 目标，`HTTP_PROXY` 只管 http 目标，`ALL_PROXY` 只补两者缺的那个。
/// None 表示环境变量里没有任何代理（跟随系统时再去读系统设置）。
fn from_environment(env: &EnvReader) -> Option<ProxyPlan> {
    let all = env_value(env, "ALL_PROXY");
    let http = env_value(env, "HTTP_PROXY").or_else(|| all.clone());
    let https = env_value(env, "HTTPS_PROXY").or(all);
    if http.is_none() && https.is_none() {
        return None;
    }
    let usable = |value: &Option<String>| {
        value
            .as_deref()
            .map(normalize_proxy_url)
            .filter(|url| is_supported_proxy_scheme(url))
    };
    let http_url = usable(&http);
    let https_url = usable(&https);
    let entry = |url: &str, scope| ProxyEntry {
        url: url.to_owned(),
        scope,
        source: ProxySource::Env,
        auth: None,
    };
    let entries = match (&http_url, &https_url) {
        (Some(http), Some(https)) if http == https => vec![entry(http, ProxyScope::Both)],
        _ => http_url
            .iter()
            .map(|url| entry(url, ProxyScope::Http))
            .chain(https_url.iter().map(|url| entry(url, ProxyScope::Https)))
            .collect(),
    };
    Some(ProxyPlan {
        entries,
        no_proxy: parse_no_proxy(&[&env_value(env, "NO_PROXY").unwrap_or_default()]),
        socks: (http.is_some() && http_url.is_none()) || (https.is_some() && https_url.is_none()),
        pac: false,
    })
}

/// 推导生效的代理。
///
/// - 关闭：直连，不看环境变量也不看系统设置。
/// - 手动：只用填的地址，没填时直连（不回落到系统代理）；有用户名时带上密码。
/// - 跟随系统：先看环境变量，都没有时才看系统设置；系统的例外列表与 `NO_PROXY` 一并生效。
///
/// `system` 只有跟随系统且环境变量里没有代理时才用到，由调用方按需读取。
pub fn resolve_proxy_plan(
    config: &ProxyConfig,
    env: &EnvReader,
    system: &SystemProxy,
    password: Option<&str>,
) -> ProxyPlan {
    match config.mode {
        ProxyMode::Off => ProxyPlan::default(),
        ProxyMode::Manual => {
            let Some(url) = &config.url else {
                return ProxyPlan::default();
            };
            let url = normalize_proxy_url(url);
            if !is_supported_proxy_scheme(&url) {
                return ProxyPlan {
                    socks: true,
                    ..ProxyPlan::default()
                };
            }
            ProxyPlan {
                entries: vec![ProxyEntry {
                    url,
                    scope: ProxyScope::Both,
                    source: ProxySource::Manual,
                    auth: config.username.as_ref().map(|username| ProxyAuth {
                        username: username.clone(),
                        password: password.unwrap_or_default().to_owned(),
                    }),
                }],
                no_proxy: parse_no_proxy(&[&config.no_proxy]),
                socks: false,
                pac: false,
            }
        }
        ProxyMode::System => from_environment(env).unwrap_or_else(|| ProxyPlan {
            entries: system
                .entries
                .iter()
                .map(|entry| ProxyEntry {
                    url: entry.url.clone(),
                    scope: entry.scope,
                    source: ProxySource::System,
                    auth: None,
                })
                .collect(),
            no_proxy: parse_no_proxy(&[
                &system.exceptions.join(";"),
                &env_value(env, "NO_PROXY").unwrap_or_default(),
            ]),
            socks: system.socks_only,
            pac: system.pac,
        }),
    }
}

/// 跟随系统且环境变量里没有代理时才需要读系统设置。
pub fn needs_system_proxy(config: &ProxyConfig, env: &EnvReader) -> bool {
    config.mode == ProxyMode::System && from_environment(env).is_none()
}

/// 这个地址该走哪条代理；直连（回环、命中绕过列表、没有对应协议的代理）时为 None。
pub fn route_for<'a>(plan: &'a ProxyPlan, url: &Url) -> Option<&'a ProxyEntry> {
    if bypasses_proxy(&plan.no_proxy, url) {
        return None;
    }
    let scope = if url.scheme() == "https" {
        ProxyScope::Https
    } else {
        ProxyScope::Http
    };
    plan.entries
        .iter()
        .find(|entry| entry.scope == ProxyScope::Both || entry.scope == scope)
}

/// 一条代理给日志看的写法：`127.0.0.1:7890 (system)`。地址去掉凭据，解析不了的不写原文。
fn entry_summary(entry: &ProxyEntry) -> String {
    let address = display_address(&entry.url).unwrap_or_else(|| "unrecognized address".to_owned());
    format!("{address} ({})", lower(entry.source))
}

/// 枚举在日志里的写法，同它在宿主协议上的名字（小写）。
fn lower(value: impl std::fmt::Debug) -> String {
    format!("{value:?}").to_lowercase()
}

/// 这个地址怎么出网，给日志看：`direct`，或 `proxy 127.0.0.1:7890 (system)`。
pub fn route_summary(plan: &ProxyPlan, url: &Url) -> String {
    route_for(plan, url).map_or_else(
        || "direct".to_owned(),
        |entry| format!("proxy {}", entry_summary(entry)),
    )
}

/// 生效的代理给日志看的一行：模式、各条代理管的协议与来源，以及没用上的系统设置（PAC、SOCKS）。绕过列表不写：
/// 具体某个地址走不走代理由 [`route_summary`] 说。
pub fn plan_summary(mode: ProxyMode, plan: &ProxyPlan) -> String {
    let mut parts = vec![format!("mode={}", lower(mode))];
    if plan.entries.is_empty() {
        parts.push("direct".to_owned());
    }
    for entry in &plan.entries {
        parts.push(format!(
            "{} via {}",
            lower(entry.scope),
            entry_summary(entry)
        ));
    }
    if plan.pac {
        parts.push("system PAC is not used".to_owned());
    }
    if plan.socks {
        parts.push("SOCKS proxy is not used".to_owned());
    }
    parts.join(", ")
}

/// 给设置页看的地址：去掉凭据只留 `host:port`；解析不了时为 None（界面显示「地址无法识别」），
/// 宁可不显示也不把可能带密码的原文交出去。
pub fn display_address(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str().filter(|host| !host.is_empty())?;
    Some(format!("{host}:{}", effective_port(&parsed)))
}
