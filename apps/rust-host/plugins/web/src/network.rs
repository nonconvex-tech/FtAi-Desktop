//! 公网地址的解析与校验，照 0.12 web-fetch-http 的 network.ts：一次解析的整组结果都校验过才用，连接只连这组地址
//! （钉住），连接时不会再解析一次、拿到内网地址。地址分类照 ipaddr.js 2.5 的 `range() === 'unicast'`。

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::sync::Arc;

use futures::FutureExt;
use futures::future::BoxFuture;

use crate::policy::{PRIVATE_URL_CODE, WebError};

/// 解析一个主机名（不带方括号），结果按系统给的顺序。测试里换成固定的应答。
pub type Lookup =
    Arc<dyn Fn(String) -> BoxFuture<'static, std::io::Result<Vec<IpAddr>>> + Send + Sync>;

/// 系统的解析。
pub fn system_lookup() -> Lookup {
    Arc::new(|host: String| {
        async move {
            Ok(tokio::net::lookup_host((host.as_str(), 0))
                .await?
                .map(|address| address.ip())
                .collect())
        }
        .boxed()
    })
}

/// ipaddr.js 的 IPv4 特殊段（unicast 以外的全部）。
const IPV4_SPECIAL: &[([u8; 4], u8)] = &[
    ([0, 0, 0, 0], 8),
    ([255, 255, 255, 255], 32),
    ([224, 0, 0, 0], 4),
    ([169, 254, 0, 0], 16),
    ([127, 0, 0, 0], 8),
    ([100, 64, 0, 0], 10),
    ([10, 0, 0, 0], 8),
    ([172, 16, 0, 0], 12),
    ([192, 168, 0, 0], 16),
    ([192, 0, 0, 0], 24),
    ([192, 0, 2, 0], 24),
    ([192, 88, 99, 0], 24),
    ([198, 18, 0, 0], 15),
    ([198, 51, 100, 0], 24),
    ([203, 0, 113, 0], 24),
    ([240, 0, 0, 0], 4),
    ([192, 175, 48, 0], 24),
    ([192, 31, 196, 0], 24),
    ([192, 52, 193, 0], 24),
];

/// ipaddr.js 的 IPv6 特殊段（IPv4 映射段单独处理）。
const IPV6_SPECIAL: &[([u16; 8], u8)] = &[
    ([0, 0, 0, 0, 0, 0, 0, 0], 128),
    ([0xfe80, 0, 0, 0, 0, 0, 0, 0], 10),
    ([0xff00, 0, 0, 0, 0, 0, 0, 0], 8),
    ([0, 0, 0, 0, 0, 0, 0, 1], 128),
    ([0xfc00, 0, 0, 0, 0, 0, 0, 0], 7),
    ([0, 0, 0, 0, 0, 0xffff, 0, 0], 96),
    ([0xfec0, 0, 0, 0, 0, 0, 0, 0], 10),
    ([0x100, 0, 0, 0, 0, 0, 0, 0], 64),
    ([0, 0, 0, 0, 0xffff, 0, 0, 0], 96),
    ([0x64, 0xff9b, 0, 0, 0, 0, 0, 0], 96),
    ([0x64, 0xff9b, 0x1, 0, 0, 0, 0, 0], 48),
    ([0x2002, 0, 0, 0, 0, 0, 0, 0], 16),
    ([0x2001, 0, 0, 0, 0, 0, 0, 0], 32),
    ([0x2001, 0x2, 0, 0, 0, 0, 0, 0], 48),
    ([0x2001, 0x3, 0, 0, 0, 0, 0, 0], 32),
    ([0x2001, 0x4, 0x112, 0, 0, 0, 0, 0], 48),
    ([0x2620, 0x4f, 0x8000, 0, 0, 0, 0, 0], 48),
    ([0x2001, 0x10, 0, 0, 0, 0, 0, 0], 28),
    ([0x2001, 0x20, 0, 0, 0, 0, 0, 0], 28),
    ([0x2001, 0x30, 0, 0, 0, 0, 0, 0], 28),
    ([0x5f00, 0, 0, 0, 0, 0, 0, 0], 16),
    ([0x2001, 0, 0, 0, 0, 0, 0, 0], 23),
    ([0x2001, 0xdb8, 0, 0, 0, 0, 0, 0], 32),
    ([0x3fff, 0, 0, 0, 0, 0, 0, 0], 20),
];

fn prefix_matches(address: &[u8], network: &[u8], bits: u8) -> bool {
    let bits = usize::from(bits);
    let (whole, rest) = (bits / 8, bits % 8);
    if address[..whole] != network[..whole] {
        return false;
    }
    rest == 0 || {
        let mask = 0xffu8 << (8 - rest);
        address[whole] & mask == network[whole] & mask
    }
}

fn v6_bytes(parts: [u16; 8]) -> [u8; 16] {
    Ipv6Addr::from(parts).octets()
}

fn is_public_v4(address: Ipv4Addr) -> bool {
    let octets = address.octets();
    !IPV4_SPECIAL
        .iter()
        .any(|(network, bits)| prefix_matches(&octets, network, *bits))
}

/// 是公网可达的单播地址。IPv4 映射的 IPv6 按其中的 IPv4 判断；其余过渡与转换段一律拒绝（最终的 IPv4 目的地钉不住）。
pub fn is_public_ip(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(v4) => is_public_v4(v4),
        IpAddr::V6(v6) => {
            if let Some(v4) = v6.to_ipv4_mapped() {
                return is_public_v4(v4);
            }
            let octets = v6.octets();
            !IPV6_SPECIAL
                .iter()
                .any(|(network, bits)| prefix_matches(&octets, &v6_bytes(*network), *bits))
        }
    }
}

/// TUN 代理 fake-ip 模式用的地址段（RFC 2544 的测试网段，Clash、sing-box 等默认用它）。只在 DNS 解析结果里放行：
/// 这一段在 fake-ip 模式下由代理接管，直接写成这一段 IP 的地址仍然拒绝。
fn is_fake_ip(address: IpAddr) -> bool {
    matches!(address, IpAddr::V4(v4) if prefix_matches(&v4.octets(), &[198, 18, 0, 0], 15))
}

fn strip_brackets(hostname: &str) -> &str {
    hostname
        .strip_prefix('[')
        .and_then(|rest| rest.strip_suffix(']'))
        .unwrap_or(hostname)
}

/// 主机名是一个不许连的 IP 字面量。经代理的请求跳过地址校验（由代理解析源站），但字面量不用解析：交给本机的代理，
/// 就把校验要挡住的回环或内网服务交给了它，所以字面量一律走校验的那条路。
pub fn is_non_public_ip_literal(hostname: &str) -> bool {
    strip_brackets(hostname)
        .parse::<IpAddr>()
        .is_ok_and(|address| !is_public_ip(address))
}

/// RFC 6052 里能嵌 IPv4 的前缀长度。
const RFC6052_PREFIX_LENGTHS: [usize; 6] = [32, 40, 48, 56, 64, 96];
const IPV4ONLY_DISCOVERY_HOST: &str = "ipv4only.arpa";
const IPV4ONLY_SENTINELS: [[u8; 4]; 2] = [[192, 0, 0, 170], [192, 0, 0, 171]];

#[derive(Debug, Clone, PartialEq, Eq)]
struct Nat64Prefix {
    bytes: Vec<u8>,
    length: usize,
}

/// 按 RFC 6052 的布局取出嵌在 IPv6 里的 IPv4。
fn embedded_ipv4(bytes: &[u8; 16], prefix_length: usize) -> Option<[u8; 4]> {
    if prefix_length == 96 {
        return Some([bytes[12], bytes[13], bytes[14], bytes[15]]);
    }
    if bytes[8] != 0 {
        return None;
    }
    let prefix_bytes = prefix_length / 8;
    let before_reserved = 8 - prefix_bytes;
    let mut ipv4 = Vec::with_capacity(4);
    ipv4.extend_from_slice(&bytes[prefix_bytes..prefix_bytes + before_reserved]);
    ipv4.extend_from_slice(&bytes[9..9 + 4 - before_reserved]);
    ipv4.try_into().ok()
}

/// 用 RFC 7050 的保留主机名找出当前生效的 DNS64 前缀。
async fn discover_nat64_prefixes(lookup: &Lookup) -> std::io::Result<Vec<Nat64Prefix>> {
    let mut prefixes: Vec<Nat64Prefix> = Vec::new();
    for address in lookup(IPV4ONLY_DISCOVERY_HOST.to_owned()).await? {
        let IpAddr::V6(v6) = address else { continue };
        let bytes = v6.octets();
        for length in RFC6052_PREFIX_LENGTHS {
            let Some(embedded) = embedded_ipv4(&bytes, length) else {
                continue;
            };
            if !IPV4ONLY_SENTINELS.contains(&embedded) {
                continue;
            }
            let prefix = Nat64Prefix {
                bytes: bytes[..length / 8].to_vec(),
                length,
            };
            if !prefixes.contains(&prefix) {
                prefixes.push(prefix);
            }
        }
    }
    Ok(prefixes)
}

/// IPv6 地址命中发现的前缀时，经 NAT64 转换后的 IPv4。
fn translated_ipv4(address: IpAddr, prefixes: &[Nat64Prefix]) -> Option<Ipv4Addr> {
    let IpAddr::V6(v6) = address else {
        return None;
    };
    let bytes = v6.octets();
    prefixes
        .iter()
        .filter(|prefix| bytes.starts_with(&prefix.bytes))
        .find_map(|prefix| embedded_ipv4(&bytes, prefix.length))
        .map(Ipv4Addr::from)
}

fn lookup_failed(error: std::io::Error) -> WebError {
    WebError::new(format!("web fetch failed: {error}"), "WEB_PROVIDER_ERROR")
}

/// 解析一次主机名，整组结果里有一个不是公网地址就整组拒绝；返回的地址是连接唯一能用的。
pub async fn resolve_public_addresses(
    hostname: &str,
    lookup: &Lookup,
) -> Result<Vec<IpAddr>, WebError> {
    let unbracketed = strip_brackets(hostname);
    let literal = unbracketed.parse::<IpAddr>().ok();
    let resolved = match literal {
        Some(address) => vec![address],
        None => lookup(unbracketed.to_owned())
            .await
            .map_err(lookup_failed)?,
    };
    if resolved.is_empty() {
        return Err(WebError::new(
            format!("hostname \"{hostname}\" resolved to no addresses"),
            "WEB_PROVIDER_ERROR",
        ));
    }
    let nat64_prefixes = if resolved.iter().any(IpAddr::is_ipv6) {
        discover_nat64_prefixes(lookup)
            .await
            .map_err(lookup_failed)?
    } else {
        Vec::new()
    };
    for &address in &resolved {
        if !is_public_ip(address) && (literal.is_some() || !is_fake_ip(address)) {
            return Err(WebError::new(
                format!("URL hostname \"{hostname}\" resolves to a non-public IP address"),
                PRIVATE_URL_CODE,
            ));
        }
        if translated_ipv4(address, &nat64_prefixes).is_some_and(|v4| !is_public_ip(IpAddr::V4(v4)))
        {
            return Err(WebError::new(
                format!(
                    "URL hostname \"{hostname}\" resolves through NAT64 to a non-public IPv4 address"
                ),
                PRIVATE_URL_CODE,
            ));
        }
    }
    Ok(resolved)
}
