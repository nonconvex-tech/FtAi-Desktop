//! 生效代理的推导：绕过列表、系统设置的解析、三种模式（由 0.12 的 `packages/plugins/network/tests/resolve.test.ts` 翻译，
//! 用例出自旧版 `effective.rs`、`system.rs` 的测试）。

use std::collections::HashMap;
use std::sync::Arc;

use ftai_plugin_network::config::ProxyConfig;
use ftai_plugin_network::no_proxy::{bypasses_proxy, parse_no_proxy};
use ftai_plugin_network::resolve::{
    EnvReader, ProxyAuth, ProxyEntry, display_address, needs_system_proxy, plan_summary,
    resolve_proxy_plan, route_for, route_summary,
};
use ftai_plugin_network::system::{
    SystemProxy, SystemProxyEntry, parse_scutil_proxy, parse_windows_internet_settings,
};
use ftai_plugin_network::types::{ProxyMode, ProxyScope, ProxySource};
use url::Url;

fn bypass(list: &str, url: &str) -> bool {
    bypasses_proxy(&parse_no_proxy(&[list]), &Url::parse(url).unwrap())
}

mod no_proxy {
    use super::*;

    #[test]
    fn domains_match_themselves_and_subdomains_with_dot_and_star_dot_as_synonyms() {
        assert!(bypass("example.com", "https://example.com/"));
        assert!(bypass("example.com", "https://api.example.com/"));
        assert!(!bypass("example.com", "https://badexample.com/"));
        assert!(bypass(".example.com", "https://example.com/"));
        assert!(bypass("*.example.com", "https://a.b.example.com/"));
        assert!(bypass("*", "https://anything.test/"));
    }

    #[test]
    fn wildcards_cidrs_ports_and_local() {
        assert!(bypass("10.*", "http://10.1.2.3/"));
        assert!(!bypass("10.*", "http://110.1.2.3/"));
        assert!(bypass("10.0.0.0/8", "http://10.9.9.9/"));
        assert!(bypass("169.254/16", "http://169.254.169.254/"));
        assert!(!bypass("10.0.0.0/8", "http://ten.example/"));
        assert!(bypass("fd00::/8", "http://[fd12::1]/"));
        assert!(bypass("internal.corp:8080", "http://internal.corp:8080/"));
        assert!(!bypass("internal.corp:8080", "http://internal.corp/"));
        assert!(bypass("<local>", "http://intranet/"));
        assert!(!bypass("<local>", "http://intranet.corp/"));
        // Windows 用分号，NO_PROXY 用逗号
        assert!(bypass("a.com;b.com", "http://b.com/"));
    }

    #[test]
    fn loopback_is_always_direct() {
        for url in [
            "http://localhost:3000/",
            "http://app.localhost/",
            "http://127.0.0.2/",
            "http://[::1]/",
        ] {
            assert!(bypass("", url), "{url}");
        }
    }
}

const SCUTIL_CLASH: &str = "<dictionary> {
  ExceptionsList : <array> {
    0 : 127.0.0.1
    1 : *.local
    2 : 169.254/16
  }
  ExcludeSimpleHostnames : 1
  HTTPEnable : 1
  HTTPPort : 7890
  HTTPProxy : 127.0.0.1
  HTTPSEnable : 1
  HTTPSPort : 7890
  HTTPSProxy : 127.0.0.1
  ProxyAutoConfigEnable : 0
  SOCKSEnable : 1
  SOCKSPort : 7891
  SOCKSProxy : 127.0.0.1
}
";

fn system_entry(url: &str, scope: ProxyScope) -> SystemProxyEntry {
    SystemProxyEntry {
        url: url.into(),
        scope,
    }
}

mod macos {
    use super::*;

    #[test]
    fn http_wins_over_socks_and_one_address_merges_with_exceptions_and_simple_hostnames() {
        assert_eq!(
            parse_scutil_proxy(SCUTIL_CLASH),
            SystemProxy {
                entries: vec![system_entry("http://127.0.0.1:7890", ProxyScope::Both)],
                exceptions: vec![
                    "127.0.0.1".into(),
                    "*.local".into(),
                    "169.254/16".into(),
                    "<local>".into()
                ],
                pac: false,
                socks_only: false,
            }
        );
    }

    #[test]
    fn split_protocols_socks_only_and_pac() {
        let split = parse_scutil_proxy(
            "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 3128\n  HTTPProxy : proxy.corp\n  HTTPSEnable : 1\n  HTTPSPort : 3129\n  HTTPSProxy : proxy.corp\n}\n",
        );
        assert_eq!(
            split.entries,
            [
                system_entry("http://proxy.corp:3128", ProxyScope::Http),
                system_entry("http://proxy.corp:3129", ProxyScope::Https)
            ]
        );
        assert_eq!(
            parse_scutil_proxy(
                "<dictionary> {\n  SOCKSEnable : 1\n  SOCKSPort : 1080\n  SOCKSProxy : 127.0.0.1\n}\n"
            ),
            SystemProxy {
                socks_only: true,
                ..SystemProxy::default()
            }
        );
        assert_eq!(
            parse_scutil_proxy(
                "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7890\n  HTTPProxy : 127.0.0.1\n  ProxyAutoConfigEnable : 1\n}\n"
            ),
            SystemProxy {
                pac: true,
                ..SystemProxy::default()
            }
        );
        assert_eq!(
            parse_scutil_proxy("<dictionary> {\n  HTTPEnable : 0\n}\n"),
            SystemProxy::default()
        );
    }

    #[test]
    fn invalid_ports_are_dropped_and_ipv6_hosts_get_brackets() {
        assert!(
            parse_scutil_proxy(
                "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 0\n  HTTPProxy : 127.0.0.1\n}\n"
            )
            .entries
            .is_empty()
        );
        assert_eq!(
            parse_scutil_proxy(
                "<dictionary> {\n  HTTPSEnable : 1\n  HTTPSPort : 8080\n  HTTPSProxy : ::1\n}\n"
            )
            .entries,
            [system_entry("http://[::1]:8080", ProxyScope::Https)]
        );
    }
}

fn reg(lines: &str) -> String {
    format!(
        "\r\nHKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\r\n{lines}\r\n"
    )
}

mod windows {
    use super::*;

    #[test]
    fn single_address_covers_all_protocols_with_semicolon_exceptions() {
        assert_eq!(
            parse_windows_internet_settings(&reg(
                "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890\r\n    ProxyOverride    REG_SZ    localhost;127.*;<local>"
            )),
            SystemProxy {
                entries: vec![system_entry("http://127.0.0.1:7890", ProxyScope::Both)],
                exceptions: vec!["localhost".into(), "127.*".into(), "<local>".into()],
                pac: false,
                socks_only: false,
            }
        );
    }

    #[test]
    fn per_protocol_socks_only_disabled_and_pac() {
        assert_eq!(
            parse_windows_internet_settings(&reg(
                "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    http=proxy:80;https=proxy:443;socks=proxy:1080"
            ))
            .entries,
            [
                system_entry("http://proxy:80", ProxyScope::Http),
                system_entry("http://proxy:443", ProxyScope::Https)
            ]
        );
        assert_eq!(
            parse_windows_internet_settings(&reg(
                "    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    socks=127.0.0.1:1080"
            )),
            SystemProxy {
                socks_only: true,
                ..SystemProxy::default()
            }
        );
        assert_eq!(
            parse_windows_internet_settings(&reg(
                "    ProxyEnable    REG_DWORD    0x0\r\n    ProxyServer    REG_SZ    127.0.0.1:7890"
            )),
            SystemProxy::default()
        );
        assert!(
            parse_windows_internet_settings(&reg(
                "    AutoConfigURL    REG_SZ    http://wpad/proxy.pac\r\n    ProxyEnable    REG_DWORD    0x1\r\n    ProxyServer    REG_SZ    127.0.0.1:7890"
            ))
            .pac
        );
    }
}

fn config(mode: ProxyMode) -> ProxyConfig {
    ProxyConfig {
        mode,
        url: None,
        username: None,
        no_proxy: String::new(),
    }
}

fn env(values: &[(&str, &str)]) -> EnvReader {
    let values: HashMap<String, String> = values
        .iter()
        .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
        .collect();
    Arc::new(move |name| values.get(name).cloned())
}

fn system() -> SystemProxy {
    SystemProxy {
        entries: vec![system_entry("http://127.0.0.1:7890", ProxyScope::Both)],
        exceptions: vec!["*.local".into()],
        pac: false,
        socks_only: false,
    }
}

fn proxied(plan: &ftai_plugin_network::resolve::ProxyPlan, url: &str) -> bool {
    route_for(plan, &Url::parse(url).unwrap()).is_some()
}

mod modes {
    use super::*;

    #[test]
    fn off_looks_at_nothing_and_goes_direct() {
        let plan = resolve_proxy_plan(
            &config(ProxyMode::Off),
            &env(&[("HTTPS_PROXY", "http://env:1")]),
            &system(),
            None,
        );
        assert!(plan.entries.is_empty());
        assert!(!needs_system_proxy(&config(ProxyMode::Off), &env(&[])));
    }

    #[test]
    fn manual_uses_only_the_given_address_with_credentials_and_skips_socks() {
        assert!(
            resolve_proxy_plan(&config(ProxyMode::Manual), &env(&[]), &system(), None)
                .entries
                .is_empty()
        );
        let manual = ProxyConfig {
            mode: ProxyMode::Manual,
            url: Some("http://proxy:3128/".into()),
            username: Some("alice".into()),
            no_proxy: "a.com".into(),
        };
        let plan = resolve_proxy_plan(&manual, &env(&[]), &system(), Some("secret"));
        assert_eq!(
            plan.entries,
            [ProxyEntry {
                url: "http://proxy:3128/".into(),
                scope: ProxyScope::Both,
                source: ProxySource::Manual,
                auth: Some(ProxyAuth {
                    username: "alice".into(),
                    password: "secret".into()
                }),
            }]
        );
        assert!(!proxied(&plan, "https://a.com/"));
        assert!(proxied(&plan, "https://b.com/"));
        let socks = ProxyConfig {
            mode: ProxyMode::Manual,
            url: Some("socks5://127.0.0.1:1080/".into()),
            username: None,
            no_proxy: String::new(),
        };
        let plan = resolve_proxy_plan(&socks, &env(&[]), &system(), None);
        assert!(plan.entries.is_empty() && plan.socks);
    }

    #[test]
    fn system_mode_prefers_environment_with_per_protocol_variables_and_lowercase_first() {
        let plan = resolve_proxy_plan(
            &config(ProxyMode::System),
            &env(&[
                ("HTTPS_PROXY", "http://secure:1"),
                ("all_proxy", "http://all:2"),
                ("NO_PROXY", "corp"),
            ]),
            &system(),
            None,
        );
        let env_entry = |url: &str, scope| ProxyEntry {
            url: url.into(),
            scope,
            source: ProxySource::Env,
            auth: None,
        };
        assert_eq!(
            plan.entries,
            [
                env_entry("http://all:2", ProxyScope::Http),
                env_entry("http://secure:1", ProxyScope::Https)
            ]
        );
        assert!(!proxied(&plan, "http://x.corp/"));
        let lower = resolve_proxy_plan(
            &config(ProxyMode::System),
            &env(&[
                ("https_proxy", "http://lower:1"),
                ("HTTPS_PROXY", "http://upper:2"),
            ]),
            &system(),
            None,
        );
        assert_eq!(lower.entries[0].url, "http://lower:1");
        assert!(!needs_system_proxy(
            &config(ProxyMode::System),
            &env(&[("HTTP_PROXY", "http://x:1")])
        ));
    }

    #[test]
    fn system_mode_falls_back_to_system_settings_with_exceptions_and_flags_socks_variables() {
        assert!(needs_system_proxy(&config(ProxyMode::System), &env(&[])));
        let plan = resolve_proxy_plan(
            &config(ProxyMode::System),
            &env(&[("NO_PROXY", "corp")]),
            &system(),
            None,
        );
        assert_eq!(
            plan.entries,
            [ProxyEntry {
                url: "http://127.0.0.1:7890".into(),
                scope: ProxyScope::Both,
                source: ProxySource::System,
                auth: None
            }]
        );
        assert!(!proxied(&plan, "http://printer.local/"));
        assert!(!proxied(&plan, "http://git.corp/"));
        assert!(proxied(&plan, "https://example.com/"));
        let socks = resolve_proxy_plan(
            &config(ProxyMode::System),
            &env(&[("ALL_PROXY", "socks5://127.0.0.1:1080")]),
            &system(),
            None,
        );
        assert!(socks.entries.is_empty() && socks.socks);
    }

    #[test]
    fn displayed_addresses_carry_no_credentials() {
        assert_eq!(
            display_address("http://user:pass@proxy.corp:3128/").as_deref(),
            Some("proxy.corp:3128")
        );
        assert_eq!(
            display_address("https://proxy.corp").as_deref(),
            Some("proxy.corp:443")
        );
        assert_eq!(display_address("not a url"), None);
    }

    // 给日志看的写法：模式、各条代理与来源、没用上的系统设置；地址不带凭据
    #[test]
    fn log_summaries_name_the_proxies_without_credentials() {
        let off = resolve_proxy_plan(&config(ProxyMode::Off), &env(&[]), &system(), None);
        assert_eq!(plan_summary(ProxyMode::Off, &off), "mode=off, direct");
        let followed = resolve_proxy_plan(&config(ProxyMode::System), &env(&[]), &system(), None);
        assert_eq!(
            plan_summary(ProxyMode::System, &followed),
            "mode=system, both via 127.0.0.1:7890 (system)"
        );
        let target = |url: &str| Url::parse(url).unwrap();
        assert_eq!(
            route_summary(&followed, &target("http://team.corp:8072/")),
            "proxy 127.0.0.1:7890 (system)"
        );
        assert_eq!(
            route_summary(&followed, &target("http://printer.local/")),
            "direct"
        );
        let variables = resolve_proxy_plan(
            &config(ProxyMode::System),
            &env(&[
                ("HTTP_PROXY", "http://user:pass@proxy.corp:3128"),
                ("HTTPS_PROXY", "socks5://127.0.0.1:1080"),
            ]),
            &system(),
            None,
        );
        assert_eq!(
            plan_summary(ProxyMode::System, &variables),
            "mode=system, http via proxy.corp:3128 (env), SOCKS proxy is not used"
        );
        assert_eq!(
            route_summary(&variables, &target("http://team.corp:8072/")),
            "proxy proxy.corp:3128 (env)"
        );
        let pac = SystemProxy {
            pac: true,
            ..SystemProxy::default()
        };
        assert_eq!(
            plan_summary(
                ProxyMode::System,
                &resolve_proxy_plan(&config(ProxyMode::System), &env(&[]), &pac, None)
            ),
            "mode=system, direct, system PAC is not used"
        );
    }
}
