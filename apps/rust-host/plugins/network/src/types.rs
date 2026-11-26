//! remote 边界上的类型（设置页「网络」与宿主共用），形状与 0.12 的 `@ftai/plugin-network/types` 相同。界面的类型由它们生成
//! （tests/typescript.rs）。

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// 三种模式互不渗透：关闭时连环境变量都不认，跟随系统只看环境变量与系统设置，手动只看用户填的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ProxyMode {
    Off,
    System,
    Manual,
}

/// 生效代理的来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ProxySource {
    Manual,
    Env,
    System,
}

/// 代理管哪个协议的目标。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum ProxyScope {
    Http,
    Https,
    Both,
}

/// 界面提交的整份设置（不与已存的合并）。`password` 为 null 表示保留已存密码，空串表示清除。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfigInput {
    pub mode: ProxyMode,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub url: Option<String>,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub username: Option<String>,
    pub no_proxy: String,
    #[serde(default)]
    #[ts(optional = nullable)]
    pub password: Option<String>,
}

/// 当前生效的一条代理，给设置页看（地址不带凭据）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct ResolvedProxyView {
    /// `host:port`；地址解析不了时为 null。
    pub address: Option<String>,
    pub source: ProxySource,
    pub scope: ProxyScope,
}

/// 设置页读到的设置。密码只写不读，只说有没有存。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfigView {
    pub mode: ProxyMode,
    pub url: Option<String>,
    pub username: Option<String>,
    pub no_proxy: String,
    pub has_password: bool,
    /// 系统用了 PAC 或自动发现，按没有系统代理处理。
    pub system_uses_pac: bool,
    /// 设置或系统里的代理是 SOCKS，没有用上。
    pub socks_unsupported: bool,
    /// 按已保存的设置推导出的 0～2 条代理。
    pub resolved: Vec<ResolvedProxyView>,
}

/// 测试连接的结论码（同旧版）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProbeVerdict {
    Reachable,
    ProxyUnreachable,
    ProxyAuthFailed,
    TargetUnreachable,
    Timeout,
    Undetermined,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ProbeResult {
    pub verdict: ProbeVerdict,
    /// 经过的代理（`host:port`，不带凭据）；直连时为 null。
    pub proxy: Option<String>,
    pub source: Option<ProxySource>,
    /// 结论与代理有关，界面据此引导用户去改代理设置。
    pub proxy_related: bool,
}
