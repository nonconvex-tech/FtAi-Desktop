//! 绕过列表的匹配，照 0.12 的 `no-proxy.ts`。条目来自三处：手动设置的绕过列表、环境变量 `NO_PROXY`（逗号分隔）、
//! 系统设置的例外（macOS 的 ExceptionsList、Windows 的 ProxyOverride，分号分隔），按同一套规则匹配：
//!
//! - `*`：全部直连；
//! - `example.com`、`.example.com`、`*.example.com`：这个域名及其子域名（同 curl / reqwest）；
//! - 含 `*` 的其他写法（`10.*`、`*.corp.*`）：按通配符匹配整个主机名；
//! - IP 与 CIDR（`10.0.0.0/8`，macOS 的简写 `169.254/16` 补全后）：只对 IP 字面量的目标生效；
//! - `host:port`：主机与端口都对上才算；
//! - `<local>`（Windows）与 macOS 的「排除简单主机名」：不带点的主机名。
//!
//! 本机回环（`localhost`、`*.localhost`、`127.0.0.0/8`、`::1`）永远直连，不必写进列表。

use std::net::IpAddr;

use url::Url;

#[derive(Debug, Clone, PartialEq, Eq)]
enum Rule {
    All,
    Domain {
        domain: String,
        port: Option<String>,
    },
    /// 以 `*` 切开的各段，依次出现在主机名里（首段在开头、末段在结尾）。
    Glob {
        parts: Vec<String>,
        port: Option<String>,
    },
    Cidr {
        network: IpAddr,
        prefix: u8,
    },
    Simple,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct NoProxy {
    rules: Vec<Rule>,
}

/// 把 macOS 例外列表里的 IPv4 简写（`169.254/16`、`10/8`）补全成 `169.254.0.0/16`。
fn expand_short_ipv4_cidr(entry: &str) -> String {
    let Some((address, prefix)) = entry.split_once('/') else {
        return entry.to_owned();
    };
    let octets: Vec<&str> = address.split('.').collect();
    let short = octets.len() <= 4
        && octets.iter().all(|octet| {
            (1..=3).contains(&octet.len()) && octet.bytes().all(|b| b.is_ascii_digit())
        })
        && (1..=2).contains(&prefix.len())
        && prefix.bytes().all(|b| b.is_ascii_digit());
    if !short {
        return entry.to_owned();
    }
    let mut octets: Vec<String> = octets.into_iter().map(str::to_owned).collect();
    octets.resize(4, "0".to_owned());
    format!("{}/{prefix}", octets.join("."))
}

fn strip_brackets(host: &str) -> &str {
    host.strip_prefix('[')
        .and_then(|host| host.strip_suffix(']'))
        .unwrap_or(host)
}

fn split_port(entry: &str) -> (String, Option<String>) {
    // IPv6 字面量本身带冒号，只认带方括号的写法 `[::1]:8080`
    if let Some(rest) = entry.strip_prefix('[')
        && let Some(close) = rest.find(']')
    {
        let host = &rest[..close];
        let tail = &rest[close + 1..];
        if tail.is_empty() {
            return (host.to_owned(), None);
        }
        if let Some(port) = tail.strip_prefix(':')
            && !port.is_empty()
            && port.bytes().all(|b| b.is_ascii_digit())
        {
            return (host.to_owned(), Some(port.to_owned()));
        }
    }
    if let Some(colon) = entry.rfind(':')
        && colon > 0
        && entry.find(':') == Some(colon)
    {
        let port = &entry[colon + 1..];
        if !port.is_empty() && port.bytes().all(|b| b.is_ascii_digit()) {
            return (entry[..colon].to_owned(), Some(port.to_owned()));
        }
    }
    (entry.to_owned(), None)
}

/// IP 字面量；IPv4 映射的 IPv6 地址按 IPv4 处理（同 ipaddr.js 的 `process`）。
fn ip_literal(host: &str) -> Option<IpAddr> {
    let address: IpAddr = strip_brackets(host).parse().ok()?;
    Some(match address {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(address, IpAddr::V4),
        v4 => v4,
    })
}

fn parse_cidr(entry: &str) -> Option<Rule> {
    let (address, prefix) = entry.split_once('/')?;
    let network: IpAddr = address.parse().ok()?;
    let prefix: u8 = prefix.parse().ok()?;
    let max = if network.is_ipv4() { 32 } else { 128 };
    (prefix <= max).then_some(Rule::Cidr { network, prefix })
}

fn parse_rule(raw: &str) -> Option<Rule> {
    let entry = raw.trim().to_lowercase();
    match entry.as_str() {
        "" => return None,
        "*" => return Some(Rule::All),
        "<local>" => return Some(Rule::Simple),
        _ => {}
    }
    if entry.contains('/') {
        return parse_cidr(&expand_short_ipv4_cidr(&entry));
    }
    let (host, port) = split_port(&entry);
    // `*.example.com` 与 `.example.com` 都按「这个域名及其子域名」处理
    let domain = host
        .strip_prefix("*.")
        .or_else(|| host.strip_prefix('.'))
        .unwrap_or(&host);
    if domain.contains('*') {
        return Some(Rule::Glob {
            parts: domain.split('*').map(str::to_owned).collect(),
            port,
        });
    }
    if domain.is_empty() {
        return None;
    }
    Some(Rule::Domain {
        domain: strip_brackets(domain).to_owned(),
        port,
    })
}

/// 解析绕过列表；逗号、分号与空白都算分隔符（`NO_PROXY` 用逗号，Windows 用分号）。认不出的条目跳过：
/// 多一条直连规则比整张列表作废更符合用户意图。
pub fn parse_no_proxy(lists: &[&str]) -> NoProxy {
    let rules = lists
        .iter()
        .flat_map(|list| list.split(|c: char| c == ',' || c == ';' || c.is_whitespace()))
        .filter_map(parse_rule)
        .collect();
    NoProxy { rules }
}

/// 本机回环永远直连：代理到不了用户本机的服务。
pub fn is_loopback_host(hostname: &str) -> bool {
    let host = strip_brackets(hostname).to_lowercase();
    if host == "localhost" || host.ends_with(".localhost") {
        return true;
    }
    ip_literal(&host).is_some_and(|address| address.is_loopback())
}

fn glob_matches(parts: &[String], host: &str) -> bool {
    let (Some(first), Some(last)) = (parts.first(), parts.last()) else {
        return false;
    };
    if parts.len() == 1 {
        return host == first;
    }
    if !host.starts_with(first.as_str()) || host.len() < first.len() + last.len() {
        return false;
    }
    let mut rest = &host[first.len()..host.len() - last.len()];
    if !host.ends_with(last.as_str()) {
        return false;
    }
    for part in &parts[1..parts.len() - 1] {
        match rest.find(part.as_str()) {
            Some(at) => rest = &rest[at + part.len()..],
            None => return false,
        }
    }
    true
}

fn in_network(address: IpAddr, network: IpAddr, prefix: u8) -> bool {
    match (address, network) {
        (IpAddr::V4(address), IpAddr::V4(network)) => {
            let mask = u32::MAX.checked_shl(32 - u32::from(prefix)).unwrap_or(0);
            u32::from(address) & mask == u32::from(network) & mask
        }
        (IpAddr::V6(address), IpAddr::V6(network)) => {
            let mask = u128::MAX.checked_shl(128 - u32::from(prefix)).unwrap_or(0);
            u128::from(address) & mask == u128::from(network) & mask
        }
        _ => false,
    }
}

/// 端口：显式写了的，或按协议的默认端口。
pub(crate) fn effective_port(url: &Url) -> u16 {
    url.port()
        .unwrap_or(if url.scheme() == "https" { 443 } else { 80 })
}

/// 这个地址是否直连（回环或命中绕过列表）。
pub fn bypasses_proxy(no_proxy: &NoProxy, url: &Url) -> bool {
    let hostname = url.host_str().unwrap_or_default();
    if is_loopback_host(hostname) {
        return true;
    }
    let host = strip_brackets(hostname).to_lowercase();
    let literal = ip_literal(&host);
    let port = effective_port(url).to_string();
    let port_matches = |rule_port: &Option<String>| rule_port.as_ref().is_none_or(|p| *p == port);
    no_proxy.rules.iter().any(|rule| match rule {
        Rule::All => true,
        Rule::Simple => literal.is_none() && !host.contains('.'),
        Rule::Cidr { network, prefix } => {
            literal.is_some_and(|address| in_network(address, *network, *prefix))
        }
        Rule::Glob { parts, port } => port_matches(port) && glob_matches(parts, &host),
        Rule::Domain { domain, port } => {
            port_matches(port)
                && (host == *domain || (literal.is_none() && host.ends_with(&format!(".{domain}"))))
        }
    })
}
