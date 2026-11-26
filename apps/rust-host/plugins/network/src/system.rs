//! 读系统代理设置，照 0.12 的 `system.ts`：macOS 解析 `scutil --proxy`，Windows 解析 `reg query` 读到的「Internet 设置」，
//! 其他平台没有系统代理（只看环境变量）。PAC / WPAD 不解析：按没有系统代理处理，并标出来让设置页提示。
//! 两个平台都起系统自带的命令读，与 0.12 读到的是同一份数据、走同一个解析器。

use std::collections::HashMap;
use std::time::Duration;

use crate::types::ProxyScope;

/// 系统设置里的一条代理（地址不带凭据：系统设置不给凭据）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemProxyEntry {
    pub url: String,
    pub scope: ProxyScope,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SystemProxy {
    pub entries: Vec<SystemProxyEntry>,
    /// 例外列表，交给绕过列表按同一规则匹配。
    pub exceptions: Vec<String>,
    /// 系统用了 PAC 或自动发现。
    pub pac: bool,
    /// 系统只开了 SOCKS 代理（不支持，按没有系统代理处理）。
    pub socks_only: bool,
}

const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);

/// IPv6 主机加方括号；端口须在 1..65535。
fn host_port(host: Option<&String>, port: Option<&String>) -> Option<String> {
    let host = host?.trim();
    let port: u32 = port?.trim().parse().ok()?;
    if host.is_empty() || !(1..=65535).contains(&port) {
        return None;
    }
    Some(if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    })
}

/// 同一地址同时管 http 与 https 时并成一条 `both`，设置页据此说「全部经 X」。
fn merge_scopes(http: Option<String>, https: Option<String>) -> Vec<SystemProxyEntry> {
    if http.is_some() && http == https {
        return vec![SystemProxyEntry {
            url: http.unwrap(),
            scope: ProxyScope::Both,
        }];
    }
    http.map(|url| SystemProxyEntry {
        url,
        scope: ProxyScope::Http,
    })
    .into_iter()
    .chain(https.map(|url| SystemProxyEntry {
        url,
        scope: ProxyScope::Https,
    }))
    .collect()
}

/// 解析 `scutil --proxy` 的输出：顶层是 `键 : 值`，`ExceptionsList : <array> { 0 : … }` 是例外列表。
///
/// HTTP / HTTPS 与 SOCKS 同时开着时（Clash 的「设置为系统代理」就是三个都开）用 HTTP 那组；只开了 SOCKS 时标出 `socks_only`。
pub fn parse_scutil_proxy(output: &str) -> SystemProxy {
    let mut values: HashMap<String, String> = HashMap::new();
    let mut exceptions = Vec::new();
    let mut in_exceptions = false;
    for raw in output.split('\n') {
        let line = raw.trim();
        if in_exceptions {
            if line == "}" {
                in_exceptions = false;
            } else if let Some((index, item)) = line.split_once(':')
                && !index.trim().is_empty()
                && index.trim().bytes().all(|b| b.is_ascii_digit())
                && !item.trim().is_empty()
            {
                exceptions.push(item.trim().to_owned());
            }
            continue;
        }
        if let Some((key, value)) = line.split_once(':') {
            let key = key.trim();
            if key == "ExceptionsList"
                && value.trim().starts_with("<array>")
                && value.trim().ends_with('{')
            {
                in_exceptions = true;
                continue;
            }
            if !key.is_empty() && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
                values.insert(key.to_owned(), value.trim().to_owned());
            }
        }
    }
    let enabled = |key: &str| values.get(key).map(String::as_str) == Some("1");
    if enabled("ProxyAutoConfigEnable") || enabled("ProxyAutoDiscoveryEnable") {
        return SystemProxy {
            pac: true,
            ..SystemProxy::default()
        };
    }
    let http = enabled("HTTPEnable")
        .then(|| host_port(values.get("HTTPProxy"), values.get("HTTPPort")))
        .flatten();
    let https = enabled("HTTPSEnable")
        .then(|| host_port(values.get("HTTPSProxy"), values.get("HTTPSPort")))
        .flatten();
    let entries = merge_scopes(
        http.map(|address| format!("http://{address}")),
        https.map(|address| format!("http://{address}")),
    );
    let socks = enabled("SOCKSEnable")
        && host_port(values.get("SOCKSProxy"), values.get("SOCKSPort")).is_some();
    if enabled("ExcludeSimpleHostnames") {
        exceptions.push("<local>".to_owned());
    }
    let empty = entries.is_empty();
    SystemProxy {
        entries,
        exceptions: if empty { Vec::new() } else { exceptions },
        pac: false,
        socks_only: empty && socks,
    }
}

/// 系统设置里的地址通常不写协议，按 http 代理处理（`https=` 那组指的是「https 目标走的代理」，代理本身仍是 http）。
fn with_scheme(address: &str) -> String {
    if address.contains("://") {
        address.to_owned()
    } else {
        format!("http://{address}")
    }
}

/// 解析 `reg query "HKCU\…\Internet Settings"` 的输出（每行 `名字    REG_类型    值`）。
///
/// - `ProxyEnable` 为 1 时才看 `ProxyServer`：单个 `host:port` 管全部协议；`http=…;https=…;socks=…` 按协议分开。
/// - `ProxyOverride` 是分号分隔的例外，`<local>` 表示不带点的主机名。
/// - `AutoConfigURL` 有值表示用了 PAC。自动检测（WPAD）存在二进制的 DefaultConnectionSettings 里，不读。
pub fn parse_windows_internet_settings(output: &str) -> SystemProxy {
    let mut values: HashMap<String, String> = HashMap::new();
    for raw in output.split('\n') {
        let raw = raw.trim_end_matches('\r');
        let mut fields = raw.split_whitespace();
        let (Some(name), Some(kind)) = (fields.next(), fields.next()) else {
            continue;
        };
        if !kind.starts_with("REG_")
            || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            continue;
        }
        // 值是类型之后的全部（可能含空格）
        let name_end = raw.find(name).expect("token of this line") + name.len();
        let kind_end =
            name_end + raw[name_end..].find(kind).expect("token of this line") + kind.len();
        let after_kind = &raw[kind_end..];
        values.insert(name.to_lowercase(), after_kind.trim().to_owned());
    }
    if values
        .get("autoconfigurl")
        .is_some_and(|url| !url.is_empty())
    {
        return SystemProxy {
            pac: true,
            ..SystemProxy::default()
        };
    }
    let enabled = values
        .get("proxyenable")
        .and_then(|value| parse_reg_number(value))
        == Some(1);
    if !enabled {
        return SystemProxy::default();
    }
    let server = values.get("proxyserver").cloned().unwrap_or_default();
    let (mut http, mut https, mut socks) = (None, None, false);
    if server.contains('=') {
        for part in server.split(';') {
            let Some((protocol, address)) = part.split_once('=') else {
                continue;
            };
            let address = address.trim();
            if address.is_empty() {
                continue;
            }
            match protocol.trim().to_lowercase().as_str() {
                "http" => http = Some(with_scheme(address)),
                "https" => https = Some(with_scheme(address)),
                "socks" => socks = true,
                _ => {}
            }
        }
    } else if !server.is_empty() {
        http = Some(with_scheme(&server));
        https = http.clone();
    }
    let entries = merge_scopes(http, https);
    let exceptions = if entries.is_empty() {
        Vec::new()
    } else {
        values
            .get("proxyoverride")
            .map(|list| {
                list.split(';')
                    .filter(|item| !item.is_empty())
                    .map(str::to_owned)
                    .collect()
            })
            .unwrap_or_default()
    };
    let empty = entries.is_empty();
    SystemProxy {
        entries,
        exceptions,
        pac: false,
        socks_only: empty && socks,
    }
}

/// `reg query` 的 DWORD 写成 `0x1`；同 JS 的 `Number()`，十进制也认。
fn parse_reg_number(value: &str) -> Option<u64> {
    match value
        .strip_prefix("0x")
        .or_else(|| value.strip_prefix("0X"))
    {
        Some(hex) => u64::from_str_radix(hex, 16).ok(),
        None => value.parse().ok(),
    }
}

async fn run(command: &str, args: &[&str]) -> anyhow::Result<String> {
    let mut process = tokio::process::Command::new(command);
    process.args(args).kill_on_drop(true);
    #[cfg(windows)]
    {
        // 不弹出控制台窗口（同 Node 的 windowsHide）
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        process.creation_flags(CREATE_NO_WINDOW);
    }
    let output = tokio::time::timeout(COMMAND_TIMEOUT, process.output())
        .await
        .map_err(|_| anyhow::anyhow!("{command} timed out"))??;
    if !output.status.success() {
        anyhow::bail!("{command} exited with {}", output.status);
    }
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

const WINDOWS_INTERNET_SETTINGS: &str =
    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";

/// 读当前平台的系统代理；读不了时报错，由调用方按没有系统代理处理并记日志。
pub async fn read_system_proxy() -> anyhow::Result<SystemProxy> {
    if cfg!(target_os = "macos") {
        Ok(parse_scutil_proxy(
            &run("/usr/sbin/scutil", &["--proxy"]).await?,
        ))
    } else if cfg!(windows) {
        Ok(parse_windows_internet_settings(
            &run("reg", &["query", WINDOWS_INTERNET_SETTINGS]).await?,
        ))
    } else {
        Ok(SystemProxy::default())
    }
}
