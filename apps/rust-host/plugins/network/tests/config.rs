//! 设置的读写与保存规则（由 0.12 的 `packages/plugins/network/tests/config.test.ts` 翻译，用例出自旧版
//! `core/fetch-proxy/src/config.rs` 与 `fetch_proxy_processor.rs` 的测试）。

use ftai_plugin_network::config::{
    CanonicalProxyUrl, ConfigError, PasswordAction, ProxyConfig, canonical_proxy_url,
    prepare_config, read_proxy_config, username_may_carry_password, write_proxy_config,
};
use ftai_plugin_network::types::{ProxyConfigInput, ProxyMode};

fn file(dir: &tempfile::TempDir, content: Option<&str>) -> std::path::PathBuf {
    let path = dir.path().join("desktop").join("fetch-proxy.json");
    if let Some(content) = content {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(&path, content).unwrap();
    }
    path
}

fn config(
    mode: ProxyMode,
    url: Option<&str>,
    username: Option<&str>,
    no_proxy: &str,
) -> ProxyConfig {
    ProxyConfig {
        mode,
        url: url.map(str::to_owned),
        username: username.map(str::to_owned),
        no_proxy: no_proxy.to_owned(),
    }
}

fn input(mode: ProxyMode, url: &str) -> ProxyConfigInput {
    ProxyConfigInput {
        mode,
        url: Some(url.to_owned()),
        username: None,
        no_proxy: String::new(),
        password: None,
    }
}

fn reject_code(input: &ProxyConfigInput) -> Option<ConfigError> {
    prepare_config(input).err()
}

#[test]
fn missing_partial_or_broken_files_fall_back_to_following_the_system() {
    let dir = tempfile::tempdir().unwrap();
    let default = config(ProxyMode::System, None, None, "");
    assert_eq!(read_proxy_config(&file(&dir, None)), default);
    assert_eq!(
        read_proxy_config(&file(&dir, Some(r#"{"mode":"manual"}"#))),
        config(ProxyMode::Manual, None, None, "")
    );
    assert_eq!(read_proxy_config(&file(&dir, Some("{not json"))), default);
    assert_eq!(
        read_proxy_config(&file(&dir, Some(r#"{"mode":"pac"}"#))).mode,
        ProxyMode::System
    );
    assert_eq!(
        read_proxy_config(&file(&dir, Some(r#"{"mode":"off"}"#))).mode,
        ProxyMode::Off
    );
}

#[test]
fn writes_the_same_format_as_before_and_reads_it_back() {
    let dir = tempfile::tempdir().unwrap();
    let path = file(&dir, None);
    let saved = config(
        ProxyMode::Manual,
        Some("http://127.0.0.1:3128/"),
        Some("alice"),
        "localhost",
    );
    write_proxy_config(&path, &saved).unwrap();
    // 与 JSON.stringify(config, null, 2) 逐字一致，没有结尾换行
    assert_eq!(
        std::fs::read_to_string(&path).unwrap(),
        "{\n  \"mode\": \"manual\",\n  \"url\": \"http://127.0.0.1:3128/\",\n  \"username\": \"alice\",\n  \"noProxy\": \"localhost\"\n}"
    );
    assert_eq!(read_proxy_config(&path), saved);
}

#[test]
fn canonical_url_adds_scheme_and_slash_and_splits_credentials() {
    assert_eq!(
        canonical_proxy_url("127.0.0.1:3128"),
        Some(CanonicalProxyUrl {
            url: "http://127.0.0.1:3128/".into(),
            username: None,
            password: None
        })
    );
    assert_eq!(
        canonical_proxy_url("http://al%40ce:p%3Ass@proxy.corp:8080"),
        Some(CanonicalProxyUrl {
            url: "http://proxy.corp:8080/".into(),
            username: Some("al@ce".into()),
            password: Some("p:ss".into())
        })
    );
    assert_eq!(
        canonical_proxy_url("socks5://127.0.0.1:1080").unwrap().url,
        "socks5://127.0.0.1:1080/"
    );
}

#[test]
fn canonical_url_rejects_ntlm_paths_queries_and_ipv6_zones() {
    assert_eq!(canonical_proxy_url(r"http://DOMAIN\user@proxy:8080"), None);
    assert_eq!(canonical_proxy_url("http://proxy:8080/path"), None);
    assert_eq!(canonical_proxy_url("http://proxy:8080/?a=1"), None);
    assert_eq!(canonical_proxy_url("http://[fe80::1%25en0]:8080"), None);
}

#[test]
fn manual_mode_rejects_missing_or_invalid_urls_socks_and_suspicious_usernames() {
    assert_eq!(
        reject_code(&input(ProxyMode::Manual, "")),
        Some(ConfigError::InvalidUrl)
    );
    assert_eq!(
        reject_code(&input(ProxyMode::Manual, "http://proxy:8080/x")),
        Some(ConfigError::InvalidUrl)
    );
    assert_eq!(
        reject_code(&input(ProxyMode::Manual, "socks5://127.0.0.1:1080")),
        Some(ConfigError::UnsupportedScheme)
    );
    for username in ["user:pass", "user%3Apass"] {
        let mut manual = input(ProxyMode::Manual, "http://proxy:8080");
        manual.username = Some(username.into());
        assert_eq!(reject_code(&manual), Some(ConfigError::InvalidUsername));
    }
}

#[test]
fn other_modes_keep_the_manual_fields_and_silently_drop_invalid_ones() {
    let mut system = input(ProxyMode::System, "http://proxy:8080");
    system.username = Some("alice".into());
    system.no_proxy = " a.com ".into();
    assert_eq!(
        prepare_config(&system).unwrap().0,
        config(
            ProxyMode::System,
            Some("http://proxy:8080/"),
            Some("alice"),
            "a.com"
        )
    );
    let mut off = input(ProxyMode::Off, "http://proxy:8080/x");
    off.username = Some("u:p".into());
    assert_eq!(
        prepare_config(&off).unwrap().0,
        config(ProxyMode::Off, None, None, "")
    );
}

#[test]
fn password_null_keeps_empty_clears_value_sets_and_embedded_wins() {
    let base = || {
        let mut base = input(ProxyMode::Manual, "http://proxy:8080");
        base.username = Some("alice".into());
        base
    };
    assert_eq!(prepare_config(&base()).unwrap().1, PasswordAction::Keep);
    let mut clear = base();
    clear.password = Some(String::new());
    assert_eq!(prepare_config(&clear).unwrap().1, PasswordAction::Clear);
    let mut set = base();
    set.password = Some("secret".into());
    assert_eq!(
        prepare_config(&set).unwrap().1,
        PasswordAction::Set("secret".into())
    );
    let mut embedded = base();
    embedded.url = Some("http://bob:fromurl@proxy:8080".into());
    embedded.password = Some("fromform".into());
    let (saved, password) = prepare_config(&embedded).unwrap();
    assert_eq!(password, PasswordAction::Set("fromurl".into()));
    assert_eq!(saved.url.as_deref(), Some("http://proxy:8080/"));
    assert_eq!(saved.username.as_deref(), Some("bob"));
}

#[test]
fn usernames_are_decoded_until_stable_before_looking_for_a_colon() {
    assert!(!username_may_carry_password("alice"));
    assert!(username_may_carry_password("a%253Ab"));
    assert!(username_may_carry_password("a：b"));
    assert!(username_may_carry_password("%E0%A4%A"));
}

/// 输入的 JSON 形状与 0.12 的 `ProxyConfigInput` 相同：`url`、`username`、`password` 可省略或为 null。
#[test]
fn input_accepts_the_typescript_shape() {
    let parsed: ProxyConfigInput = serde_json::from_str(
        r#"{"mode":"manual","url":"http://p:1","noProxy":"","password":null}"#,
    )
    .unwrap();
    assert_eq!(parsed.username, None);
    assert_eq!(parsed.password, None);
}
