//! 代理设置的落盘形式与保存规则，照 0.12 的 `packages/plugins/network/src/config.ts`（其本身翻译自旧版
//! `core/fetch-proxy/src/config.rs` 与 `fetch_proxy_processor.rs`）。
//!
//! 文件与旧版共用（`$FTAI_HOME/desktop/fetch-proxy.json`，开发版 `fetch-proxy-dev.json`），格式不变：
//! `{ mode, url, username, noProxy }`，密码不落盘，另存凭据服务（映射到旧版的钥匙串条目）。

use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use unicode_normalization::UnicodeNormalization;

use crate::types::{ProxyConfigInput, ProxyMode};

/// 用户的设置。密码不在这里。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProxyConfig {
    pub mode: ProxyMode,
    /// 规范化后的代理地址（不带凭据与路径），如 `http://127.0.0.1:3128/`。
    pub url: Option<String>,
    pub username: Option<String>,
    /// 绕过列表，原样保存。
    pub no_proxy: String,
}

impl Default for ProxyConfig {
    fn default() -> ProxyConfig {
        ProxyConfig {
            mode: ProxyMode::System,
            url: None,
            username: None,
            no_proxy: String::new(),
        }
    }
}

/// 保存时拒绝的原因，界面按它翻译（错误码 `ftai-network/<code>`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfigError {
    InvalidUrl,
    InvalidUsername,
    UnsupportedScheme,
}

impl ConfigError {
    pub fn code(self) -> &'static str {
        match self {
            ConfigError::InvalidUrl => "invalid-url",
            ConfigError::InvalidUsername => "invalid-username",
            ConfigError::UnsupportedScheme => "unsupported-scheme",
        }
    }
}

/// 密码怎么处理：保留已存的、清除、或换成新的。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PasswordAction {
    Keep,
    Clear,
    Set(String),
}

/// 读设置。文件不存在、读不了或内容坏了都按默认（跟随系统）处理，同旧版：出网路径上没有能处理「读设置失败」的分支，
/// 宁可回落也不让用户卡在自己修不了的状态里。不认识的模式按跟随系统：文件可能由更新的版本写入。
pub fn read_proxy_config(path: &Path) -> ProxyConfig {
    let Some(Value::Object(value)) = std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
    else {
        return ProxyConfig::default();
    };
    let string = |key: &str| value.get(key).and_then(Value::as_str).map(str::to_owned);
    ProxyConfig {
        mode: match value.get("mode").and_then(Value::as_str) {
            Some("off") => ProxyMode::Off,
            Some("manual") => ProxyMode::Manual,
            _ => ProxyMode::System,
        },
        url: string("url"),
        username: string("username"),
        no_proxy: string("noProxy").unwrap_or_default(),
    }
}

/// 写设置，格式同旧版（两空格缩进的 JSON，结尾没有换行）；目录不在时建上。
pub fn write_proxy_config(path: &Path, config: &ProxyConfig) -> anyhow::Result<()> {
    let text = serde_json::to_string_pretty(config)?;
    write_file_atomic(
        path,
        text.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )?;
    Ok(())
}

/// 没写协议时按 http 处理（`127.0.0.1:3128`）。
pub fn normalize_proxy_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.contains("://") {
        trimmed.to_owned()
    } else {
        format!("http://{trimmed}")
    }
}

/// 只支持 http / https 代理（SOCKS 不支持，同 0.12）。
pub fn is_supported_proxy_scheme(url: &str) -> bool {
    url.starts_with("http://") || url.starts_with("https://")
}

/// 规范化后的代理地址与拆出的凭据。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CanonicalProxyUrl {
    pub url: String,
    pub username: Option<String>,
    pub password: Option<String>,
}

/// 规范化代理地址，拆出地址里内嵌的凭据。拒绝：NTLM 的 `域\用户` 写法、空主机、带 `%` 的主机（IPv6 zone）、
/// 带路径、查询或片段的地址。返回的地址不带凭据，形如 `http://host:port/`（同旧版存盘形态）。
pub fn canonical_proxy_url(raw: &str) -> Option<CanonicalProxyUrl> {
    let normalized = normalize_proxy_url(raw);
    let after_scheme = &normalized[normalized.find("://")? + 3..];
    let authority_end = after_scheme
        .find(['/', '?', '#'])
        .unwrap_or(after_scheme.len());
    if after_scheme[..authority_end].contains('\\') {
        return None;
    }
    let mut parsed = url::Url::parse(&normalized).ok()?;
    let host = parsed.host_str()?;
    if host.is_empty() || host.contains('%') {
        return None;
    }
    if !matches!(parsed.path(), "" | "/") || parsed.query().is_some() || parsed.fragment().is_some()
    {
        return None;
    }
    let username = match parsed.username() {
        "" => None,
        encoded => Some(decode_uri_component(encoded)?),
    };
    let password = match parsed.password() {
        None | Some("") => None,
        Some(encoded) => Some(decode_uri_component(encoded)?),
    };
    parsed.set_username("").ok()?;
    parsed.set_password(None).ok()?;
    // WHATWG URL 对 http(s) 以外的协议不补结尾斜杠；旧版存盘一律带斜杠，这里对齐
    let mut url = parsed.to_string();
    if !url.ends_with('/') {
        url.push('/');
    }
    Some(CanonicalProxyUrl {
        url,
        username,
        password,
    })
}

/// 同 JS 的 `decodeURIComponent`：`%` 后不是两位十六进制、或解出的字节不是合法 UTF-8 时失败。
pub fn decode_uri_component(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = text.get(at + 1..at + 3)?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// 用户名经多次解码、NFKC 折叠后含 `:`，说明它可能夹带了密码（`user:pass` 填进了用户名栏），存下来会把密码明文写进
/// 配置文件。解码到不再变化为止，最多 8 次；解不开或没稳定都按可疑处理。
pub fn username_may_carry_password(username: &str) -> bool {
    let mut current = username.to_owned();
    let mut settled = false;
    for _ in 0..8 {
        let Some(decoded) = decode_uri_component(&current) else {
            return true;
        };
        if decoded == current {
            settled = true;
            break;
        }
        current = decoded;
    }
    !settled || current.nfkc().any(|char| char == ':')
}

/// 去掉首尾空白后为空的输入当作没填。
fn filled(value: &Option<String>) -> Option<String> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
}

/// 把界面提交的整份设置变成要存的设置与密码的处理方式，规则同旧版 `set_config_inner`：手动模式下地址或用户名不合法时
/// 拒绝；其余模式下手动那组字段原样保留（用户切回手动时还在），不合法的静默丢掉。地址内嵌的密码优先于表单里的密码。
/// SOCKS 地址在手动模式下拒绝。
pub fn prepare_config(
    input: &ProxyConfigInput,
) -> Result<(ProxyConfig, PasswordAction), ConfigError> {
    let raw_url = filled(&input.url);
    let raw_username = filled(&input.username);
    let manual = input.mode == ProxyMode::Manual;
    let mut url = None;
    let mut username = raw_username.clone();
    let mut password_from_url = None;
    match raw_url {
        Some(raw_url) => match canonical_proxy_url(&raw_url) {
            None if manual => return Err(ConfigError::InvalidUrl),
            None => {}
            Some(canonical) if manual => {
                if !is_supported_proxy_scheme(&canonical.url) {
                    return Err(ConfigError::UnsupportedScheme);
                }
                url = Some(canonical.url);
                username = canonical.username.or(raw_username);
                password_from_url = canonical.password;
            }
            Some(canonical) => {
                url = Some(canonical.url);
                // 非手动模式不处理密码；地址里带了密码时，地址里的用户名也不采用，免得用户名与密码对不上
                if canonical.password.is_none() {
                    username = canonical.username.or(raw_username);
                }
            }
        },
        None if manual => return Err(ConfigError::InvalidUrl),
        None => {}
    }
    let suspect = username.as_deref().is_some_and(username_may_carry_password);
    if suspect && manual {
        return Err(ConfigError::InvalidUsername);
    }
    let config = ProxyConfig {
        mode: input.mode,
        url,
        username: if suspect { None } else { username },
        no_proxy: input.no_proxy.trim().to_owned(),
    };
    let password = match password_from_url.or_else(|| input.password.clone()) {
        None => PasswordAction::Keep,
        Some(password) if password.is_empty() => PasswordAction::Clear,
        Some(password) => PasswordAction::Set(password),
    };
    Ok((config, password))
}
