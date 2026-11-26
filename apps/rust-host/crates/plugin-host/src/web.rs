//! 插件的 HTTP（0.12 的 `ctx.webServer`）在宿主这一侧的去处。
//!
//! 插件注册的路由由 TS 插件进程里的一台 `node:http` 分派（packages/plugin-runtime/src/web-server.ts），它只听本机回环上的
//! 随机端口。对外只有宿主协议的那个端口：宿主协议之外的路径由 `crates/host` 的服务转发到这里记下的去处（[`Upstream`]），
//! 插件看到的 `ctx.webServer.port` 就是对外的端口（拉起插件进程时经 `FTAI_WEB_PORT` 交给它）。
//!
//! 插件进程起来、开始监听后报 `web.listening`（端口与暗号），进程退出时清空，转发在重启期间答 503。暗号是插件进程每次启动
//! 随机生成的：内部端口在本机上谁都连得到，没有暗号的请求插件进程一律拒绝，绕不过宿主这一层的处理。
//!
//! 对外端口只听本机回环，但网页能经 DNS 重绑定把自己的域名指到 127.0.0.1 来读写插件的路由：宿主转发之前按 Host 拦下
//! （crates/host 的 server.rs）。Host 不是本机回环时只收用户配置的可信 Host（[`HostPattern`]，设置「功能与插件」页，
//! 存取见 crate::trust），给经隧道收 webhook 之类要从外部访问的插件。

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use ftai_framework::ServiceKey;

/// 插件进程里那台 `node:http` 的地址与暗号。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Upstream {
    pub addr: SocketAddr,
    pub secret: Arc<str>,
}

/// 用户配置的一条可信 Host：`host`、`host:port`，或 `*.example.com`（可带端口，只配它的子域名，不配它自己）。只收 ASCII 的
/// 域名与 IP 地址，小写；不带端口时任何端口都算。通配要至少两段（`*.com` 不收），也不能配 IP 地址。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostPattern {
    wildcard: bool,
    /// 主机名；IPv6 带方括号（同 Host 头的写法）。
    host: String,
    port: Option<u16>,
}

impl HostPattern {
    /// 解析用户写的一条；写法不对时为 None。
    pub fn parse(text: &str) -> Option<HostPattern> {
        let text = text.trim().to_ascii_lowercase();
        let (wildcard, rest) = match text.strip_prefix("*.") {
            Some(rest) => (true, rest),
            None => (false, text.as_str()),
        };
        let (host, port) = split_authority(rest)?;
        let ip = host.starts_with('[') || host.parse::<std::net::Ipv4Addr>().is_ok();
        if !ip && !is_domain(&host) {
            return None;
        }
        if wildcard && (ip || !host.contains('.')) {
            return None;
        }
        Some(HostPattern {
            wildcard,
            host,
            port,
        })
    }

    /// 这个 Host（主机名已小写，IPv6 带方括号）是否配得上。
    pub fn matches(&self, host: &str, port: Option<u16>) -> bool {
        let name = if self.wildcard {
            host.strip_suffix(self.host.as_str())
                .is_some_and(|prefix| prefix.len() > 1 && prefix.ends_with('.'))
        } else {
            host == self.host
        };
        name && self.port.is_none_or(|expected| port == Some(expected))
    }
}

impl std::fmt::Display for HostPattern {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.wildcard {
            f.write_str("*.")?;
        }
        f.write_str(&self.host)?;
        match self.port {
            Some(port) => write!(f, ":{port}"),
            None => Ok(()),
        }
    }
}

/// `host` 或 `host:port`（IPv6 写成 `[::1]:port`）拆成小写的主机名与端口；写法不对（带协议、路径、用户名，端口不是 1～65535）
/// 时为 None。Host 头与用户写的可信 Host 共用。
pub fn split_authority(text: &str) -> Option<(String, Option<u16>)> {
    let text = text.to_ascii_lowercase();
    let (host, port) = if let Some(rest) = text.strip_prefix('[') {
        let (inside, after) = rest.split_once(']')?;
        inside.parse::<std::net::Ipv6Addr>().ok()?;
        let port = match after {
            "" => None,
            after => Some(after.strip_prefix(':')?),
        };
        (format!("[{inside}]"), port)
    } else {
        match text.split_once(':') {
            Some((host, port)) => (host.to_owned(), Some(port)),
            None => (text.clone(), None),
        }
    };
    let port = match port {
        None => None,
        Some(port) => Some(port.parse::<u16>().ok().filter(|port| *port != 0)?),
    };
    // 方括号里的 IPv6 地址上面已经核对过
    let plain = host.starts_with('[') || !host.contains([':', '/', '@', '?', '#', '\\', '[', ']']);
    (!host.is_empty() && plain).then_some((host, port))
}

/// 本机回环的主机名：localhost、127/8 的 IPv4 地址与 `[::1]`（同插件运行时的 `/api` 那道关）。
pub fn is_loopback_host(host: &str) -> bool {
    host == "localhost"
        || host == "[::1]"
        || host
            .parse::<std::net::Ipv4Addr>()
            .is_ok_and(|ip| ip.is_loopback())
}

/// 小写 ASCII 的域名：每段 1～63 个字母、数字或连字符，不以连字符开头或结尾，总长不超过 253。
fn is_domain(host: &str) -> bool {
    host.len() <= 253
        && host.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
}

/// 对外端口与当前插件进程的去处，由宿主可执行文件在组合之前提供。
#[derive(Debug)]
pub struct PluginWeb {
    port: u16,
    upstream: Mutex<Option<Upstream>>,
    /// 用户配置的可信 Host（crate::trust 读出、改了就换）。
    trusted: Mutex<Vec<HostPattern>>,
}

impl PluginWeb {
    pub fn new(port: u16) -> PluginWeb {
        PluginWeb {
            port,
            upstream: Mutex::new(None),
            trusted: Mutex::new(Vec::new()),
        }
    }

    /// 插件的路由收不收这个 Host：本机回环，或用户配置的可信 Host。主机名已小写（见 [`split_authority`]）。
    pub fn admits_host(&self, host: &str, port: Option<u16>) -> bool {
        is_loopback_host(host)
            || self
                .trusted
                .lock()
                .unwrap()
                .iter()
                .any(|pattern| pattern.matches(host, port))
    }

    /// 换上用户配置的可信 Host。
    pub fn set_trusted(&self, trusted: Vec<HostPattern>) {
        *self.trusted.lock().unwrap() = trusted;
    }

    /// 对外的端口（宿主协议的端口）。
    pub fn port(&self) -> u16 {
        self.port
    }

    /// 当前插件进程的去处；进程不在或还没开始监听时为 None。
    pub fn upstream(&self) -> Option<Upstream> {
        self.upstream.lock().unwrap().clone()
    }

    /// 由插件进程的监管者在 `web.listening` 时设置、进程退出时清空。
    pub fn set(&self, upstream: Option<Upstream>) {
        *self.upstream.lock().unwrap() = upstream;
    }
}

pub const PLUGIN_WEB: ServiceKey<PluginWeb> = ServiceKey::new("pluginWeb");

#[cfg(test)]
mod tests {
    use super::*;

    fn normalized(text: &str) -> Option<String> {
        HostPattern::parse(text).map(|pattern| pattern.to_string())
    }

    #[test]
    fn host_patterns_take_hosts_ports_and_subdomain_wildcards() {
        assert_eq!(
            normalized(" Hooks.Example.com ").as_deref(),
            Some("hooks.example.com")
        );
        assert_eq!(
            normalized("example.com:8443").as_deref(),
            Some("example.com:8443")
        );
        assert_eq!(
            normalized("*.trycloudflare.com").as_deref(),
            Some("*.trycloudflare.com")
        );
        assert_eq!(
            normalized("*.example.com:443").as_deref(),
            Some("*.example.com:443")
        );
        assert_eq!(normalized("192.168.1.20").as_deref(), Some("192.168.1.20"));
        assert_eq!(normalized("[::1]:8080").as_deref(), Some("[::1]:8080"));
        for invalid in [
            "",
            "https://example.com",
            "example.com/hook",
            "user@example.com",
            "example.com:0",
            "example.com:70000",
            "*.com",
            "*.10.0.0.1",
            "*.[::1]",
            "-bad.example.com",
            "例子.com",
            "a..b",
            "*",
            "::1",
        ] {
            assert_eq!(normalized(invalid), None, "{invalid}");
        }
    }

    #[test]
    fn wildcards_match_subdomains_only_and_ports_when_given() {
        let wildcard = HostPattern::parse("*.example.com").unwrap();
        assert!(wildcard.matches("a.example.com", None));
        assert!(wildcard.matches("a.b.example.com", Some(443)));
        assert!(!wildcard.matches("example.com", None));
        assert!(!wildcard.matches("badexample.com", None));
        let ported = HostPattern::parse("example.com:8443").unwrap();
        assert!(ported.matches("example.com", Some(8443)));
        assert!(!ported.matches("example.com", None));
        assert!(!ported.matches("example.com", Some(443)));
    }

    #[test]
    fn loopback_hosts() {
        for host in ["localhost", "127.0.0.1", "127.9.9.9", "[::1]"] {
            assert!(is_loopback_host(host), "{host}");
        }
        for host in ["localhost.example", "128.0.0.1", "0.0.0.0", "[::2]"] {
            assert!(!is_loopback_host(host), "{host}");
        }
    }
}
