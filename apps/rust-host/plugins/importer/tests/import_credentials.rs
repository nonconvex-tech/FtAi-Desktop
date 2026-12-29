//! 凭据与 MCP 令牌，由 0.12 的 `import-credentials.test.ts` 翻译：登录令牌、可选扩展凭据、数据源凭据的回退文件、新版不导入的
//! 几样，以及 MCP 的 OAuth 令牌。

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use common::targets::{FakeHost, MemoryDataSources, legacy_home, run_fresh, run_round};
use ftai_plugin_ftai_account::types::LegacyTokenImport;
use ftai_plugin_importer::import_credentials::{
    CredentialTarget, McpOAuthTarget, credential_step, mcp_oauth_step,
};
use ftai_plugin_importer::ledger::Ledger;
use ftai_plugin_importer::legacy::credential_files::{LegacyMcpToken, usable_mcp_token};
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::runner::{ImportUnit, UnitOutcome};
use ftai_plugin_importer::targets::{DataSources, LegacyImportExtension, Mcp};
use ftai_plugin_mcp::oauth::{LegacyOAuthGrant, LegacyOAuthImport};
use ftai_remote::RemoteError;
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

/// 旧数据：`models.json` 的提供方（不给时没有这个文件）、`FTAI_HOME` 下另写的文件与偏好。
fn legacy(
    root: &std::path::Path,
    providers: Option<Value>,
    files: &[(&str, Value)],
    prefs: Option<Value>,
) -> Arc<LegacyFiles> {
    let mut all: Vec<(&str, Value)> = files.to_vec();
    if let Some(providers) = providers {
        all.push(("models.json", json!({ "providers": providers })));
    }
    let (ftai_home, preferences) = legacy_home(root, &all, prefs);
    Arc::new(LegacyFiles::new(&ftai_home, preferences.as_deref()))
}

fn target(host: &FakeHost, data_sources: Option<Arc<MemoryDataSources>>) -> CredentialTarget {
    CredentialTarget {
        account: host.account.clone(),
        desktop: host.desktop.clone(),
        data_sources: Arc::new(move || {
            data_sources
                .clone()
                .map(|service| service as Arc<dyn DataSources>)
        }),
        extra: None,
    }
}

/// 跑 `credential` 一类；登录令牌那一项另有用例，结果里不列它。
async fn run_all(
    legacy: &Arc<LegacyFiles>,
    host: &FakeHost,
    data_sources: Option<Arc<MemoryDataSources>>,
) -> Vec<Value> {
    let round = run_fresh(&[credential_step(legacy.clone(), target(host, data_sources))]).await;
    assert_eq!(round.failures, Vec::<String>::new());
    round
        .outcomes()
        .into_iter()
        .filter(|outcome| outcome[0] != "login-token")
        .collect()
}

async fn login(legacy: &Arc<LegacyFiles>, host: &FakeHost) -> Value {
    run_fresh(&[credential_step(legacy.clone(), target(host, None))])
        .await
        .outcomes()[0]
        .clone()
}

#[tokio::test]
async fn the_legacy_token_is_verified_by_the_account_unless_already_signed_in() {
    // 旧令牌交给 ftai-account 校验登录；已经登录的不读；没有令牌、服务端不认的跳过
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(root.path(), None, &[], None);
    let host = FakeHost::default();
    assert_eq!(
        login(&legacy, &host).await,
        json!(["login-token", { "status": "skipped", "reason": "legacy-token-missing" }])
    );
    *host.desktop.token.lock() = Some(" legacy-token ".into());
    assert_eq!(
        login(&legacy, &host).await,
        json!(["login-token", { "status": "done" }])
    );
    assert_eq!(*host.account.tokens.lock(), ["legacy-token"]);
    *host.account.token_answer.lock() = LegacyTokenImport::Rejected;
    assert_eq!(
        login(&legacy, &host).await,
        json!(["login-token", { "status": "skipped", "reason": "legacy-token-rejected" }])
    );
    *host.account.token_answer.lock() = LegacyTokenImport::Exists;
    assert_eq!(
        login(&legacy, &host).await,
        json!(["login-token", { "status": "skipped", "reason": "signed-in" }])
    );
    let reads = host.desktop.reads.load(Ordering::SeqCst);
    *host.account.user_id.lock() = Some("u1".into());
    assert_eq!(
        login(&legacy, &host).await,
        json!(["login-token", { "status": "skipped", "reason": "signed-in" }])
    );
    assert_eq!(host.desktop.reads.load(Ordering::SeqCst), reads);
}

/// 用户自己配过的数据源，清空之后旧凭据也不补进来。
#[tokio::test]
async fn a_data_source_configured_by_the_user_stays_cleared() {
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(
        root.path(),
        None,
        &[(
            ".data-source-credentials.json",
            json!({ "source": { "token": "old" } }),
        )],
        None,
    );
    let host = FakeHost::default();
    let data_sources = Arc::new(MemoryDataSources::default());
    let steps = [credential_step(
        legacy,
        target(&host, Some(data_sources.clone())),
    )];
    let ledger = Arc::new(Ledger::open(&root.path().join("ledger")).unwrap());
    let set = json!(["data-source:source", { "status": "skipped", "reason": "data-source-credential-set" }]);

    data_sources
        .configured
        .lock()
        .insert("source".into(), vec!["X-Key".into()]);
    assert_eq!(run_round(&steps, &ledger).await.outcomes()[1], set);
    data_sources.configured.lock().clear();
    assert_eq!(run_round(&steps, &ledger).await.outcomes()[1], set);
    assert!(data_sources.saved.lock().is_empty());
}

/// 新版里登录着时跳过的旧令牌就此了结：退出登录、重启之后不会又把旧账号登回来。没有登录过的照旧每次重新判断。
#[tokio::test]
async fn a_token_skipped_while_signed_in_stays_out_after_signing_out() {
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(root.path(), None, &[], None);
    let host = FakeHost::default();
    let steps = [credential_step(legacy, target(&host, None))];
    let dir = tempfile::tempdir().unwrap();
    let ledger = Arc::new(Ledger::open(dir.path()).unwrap());

    assert_eq!(
        run_round(&steps, &ledger).await.outcomes()[0],
        json!(["login-token", { "status": "skipped", "reason": "legacy-token-missing" }])
    );
    *host.desktop.token.lock() = Some("legacy-token".into());
    *host.account.user_id.lock() = Some("u1".into());
    let signed_in = json!(["login-token", { "status": "skipped", "reason": "signed-in" }]);
    assert_eq!(run_round(&steps, &ledger).await.outcomes()[0], signed_in);

    *host.account.user_id.lock() = None;
    let round = run_round(&steps, &ledger).await;
    assert_eq!(round.outcomes()[0], signed_in);
    assert_eq!(round.status.steps[0].skipped, 1);
    assert!(host.account.tokens.lock().is_empty());
}

#[tokio::test]
async fn the_login_token_comes_before_extra_credential_units() {
    struct Extra;
    impl LegacyImportExtension for Extra {
        fn credential_units(
            &self,
            _legacy: Arc<LegacyFiles>,
        ) -> BoxFuture<'static, Result<Vec<ImportUnit>, ftai_plugin_importer::errors::ImportError>>
        {
            async {
                Ok(vec![ImportUnit::new("extra-key", |_| async {
                    Ok(UnitOutcome::done())
                })])
            }
            .boxed()
        }
    }
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(root.path(), None, &[], None);
    let host = FakeHost::default();
    *host.desktop.token.lock() = Some("legacy-token".into());
    let mut cred_target = target(&host, None);
    cred_target.extra = Some(Arc::new(Extra));
    let round = run_fresh(&[credential_step(legacy, cred_target)]).await;
    let keys: Vec<&str> = round
        .results
        .iter()
        .map(|(_, key, _, _)| key.as_str())
        .collect();
    assert_eq!(keys, ["login-token", "extra-key"]);
}

#[tokio::test]
async fn data_source_fallback_credentials_go_to_the_keyring_through_the_plugin() {
    // 钥匙串里已有的不导，已有这几个字段的算导过；源 id 不合规的跳过；插件不在时跳过
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(
        root.path(),
        None,
        &[(
            ".data-source-credentials.json",
            json!({
                "fresh": { "token": "t1", "empty": "" },
                "keyring": { "token": "t2" },
                "rewritten": { "X-Key": "k" },
                "bad id": { "token": "t3" },
                "blank": { "token": "" },
                "broken": "x",
            }),
        )],
        None,
    );
    let host = FakeHost::default();
    let data_sources = Arc::new(MemoryDataSources::default());
    data_sources
        .configured
        .lock()
        .insert("keyring".into(), vec!["other".into()]);
    data_sources
        .configured
        .lock()
        .insert("rewritten".into(), vec!["X-Key".into()]);
    assert_eq!(
        run_all(&legacy, &host, Some(data_sources.clone())).await,
        [
            json!(["data-source:fresh", { "status": "done" }]),
            json!(["data-source:keyring", { "status": "skipped", "reason": "data-source-credential-set" }]),
            json!(["data-source:rewritten", { "status": "done" }]),
            json!(["data-source:bad id", { "status": "skipped", "reason": "data-source-id-invalid" }]),
        ]
    );
    let saved = data_sources.saved.lock().clone();
    assert_eq!(saved.len(), 1);
    assert_eq!(saved[0].0, "fresh");
    assert_eq!(saved[0].1, [("token".to_owned(), "t1".to_owned())].into());
    assert!(run_all(&legacy, &host, None).await.contains(
        &json!(["data-source:fresh", { "status": "skipped", "reason": "plugin-unavailable" }])
    ));
}

#[tokio::test]
async fn what_the_new_version_does_not_read_is_listed_once_each() {
    // 存在时各记一项跳过，供报告列出：有内容的 auth.json（读不了也算）、age 文件、Tauri 版的快照
    let root = tempfile::tempdir().unwrap();
    let host = FakeHost::default();
    let skipped = |key: &str, reason: &str| json!([key, { "status": "skipped", "reason": reason }]);
    let present = legacy(
        &root.path().join("present"),
        None,
        &[
            (
                "auth.json",
                json!({ "auth_mode": "apikey", "OPENAI_API_KEY": "sk" }),
            ),
            ("secrets/mcp_oauth.age", json!("x")),
            ("desktop/tauri-local-storage-migration-v1.json", json!({})),
        ],
        None,
    );
    assert_eq!(
        run_all(&present, &host, None).await,
        [
            skipped("auth-json", "auth-json-unsupported"),
            skipped("secrets", "secrets-unsupported"),
            skipped("tauri-snapshot", "tauri-snapshot-unsupported"),
        ]
    );
    let unreadable = legacy(
        &root.path().join("unreadable"),
        None,
        &[("auth.json", json!("not json"))],
        None,
    );
    assert_eq!(
        run_all(&unreadable, &host, None).await,
        [skipped("auth-json", "auth-json-unsupported")]
    );
    // 没有凭据的 auth.json、别的文件、回放完留下的完成标记都不算
    let absent = legacy(
        &root.path().join("absent"),
        None,
        &[
            (
                "auth.json",
                json!({ "auth_mode": null, "OPENAI_API_KEY": null, "last_refresh": "2026-01-01" }),
            ),
            ("secrets/readme.txt", json!("x")),
            (
                "desktop/tauri-local-storage-migration-v1.completed.json",
                json!({}),
            ),
        ],
        None,
    );
    assert_eq!(run_all(&absent, &host, None).await, Vec::<Value>::new());
}

const NOW: f64 = 1_800_000_000_000.0;

#[test]
fn usable_mcp_tokens_follow_the_legacy_rules() {
    // 要有客户端 id；快过期的要有刷新令牌，否则要有访问令牌
    let base = LegacyMcpToken {
        server: "s".into(),
        url: "u".into(),
        client_id: "c".into(),
        access_token: "a".into(),
        refresh_token: None,
        expires_at: None,
        scopes: Vec::new(),
    };
    assert!(usable_mcp_token(&base, NOW));
    assert!(!usable_mcp_token(
        &LegacyMcpToken {
            client_id: " ".into(),
            ..base.clone()
        },
        NOW
    ));
    assert!(!usable_mcp_token(
        &LegacyMcpToken {
            access_token: String::new(),
            ..base.clone()
        },
        NOW
    ));
    assert!(!usable_mcp_token(
        &LegacyMcpToken {
            expires_at: Some(NOW + 10_000.0),
            ..base.clone()
        },
        NOW
    ));
    assert!(usable_mcp_token(
        &LegacyMcpToken {
            access_token: String::new(),
            expires_at: Some(NOW - 1.0),
            refresh_token: Some("r".into()),
            ..base
        },
        NOW
    ));
}

/// mcp 插件：`remote` 只有新地址的那份能导，`other` 已有令牌（退出授权后没有），其余没有这个服务器；记下交来的令牌。
#[derive(Default)]
struct OAuthMcp {
    calls: Mutex<Vec<(String, LegacyOAuthGrant)>>,
    other_signed_out: AtomicBool,
}

impl Mcp for OAuthMcp {
    fn list(&self) -> BoxFuture<'_, Result<Vec<Value>, RemoteError>> {
        unreachable!()
    }

    fn add<'a>(
        &'a self,
        _name: &'a str,
        _config: &'a Value,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        unreachable!()
    }

    fn import_legacy_oauth<'a>(
        &'a self,
        name: &'a str,
        grant: &'a LegacyOAuthGrant,
    ) -> BoxFuture<'a, Result<LegacyOAuthImport, RemoteError>> {
        self.calls.lock().push((name.to_owned(), grant.clone()));
        let result = if name == "other" {
            if self.other_signed_out.load(Ordering::SeqCst) {
                LegacyOAuthImport::Imported
            } else {
                LegacyOAuthImport::Exists
            }
        } else if name == "remote" && grant.url == "https://mcp.example/v1" {
            LegacyOAuthImport::Imported
        } else {
            LegacyOAuthImport::NoServer
        };
        async move { Ok(result) }.boxed()
    }
}

#[tokio::test]
async fn mcp_tokens_are_matched_by_the_current_server_address() {
    // 同名的几份按服务器现在的地址认，交给 mcp 插件；旧版不用的、已有令牌的、没有这个服务器的跳过
    let token = |fields: Value| {
        let mut token = json!({
            "server_name": "remote", "server_url": "https://mcp.example/v1", "client_id": "client", "access_token": "access",
            "refresh_token": "refresh", "expires_at": NOW + 3_600_000.0, "scopes": ["read", 1],
        });
        for (key, value) in fields.as_object().unwrap() {
            token[key] = value.clone();
        }
        token
    };
    let root = tempfile::tempdir().unwrap();
    let legacy = legacy(
        root.path(),
        None,
        &[(
            ".credentials.json",
            json!({
                "a": token(json!({ "server_url": "https://mcp.example/old" })),
                "b": token(json!({})),
                "c": token(json!({ "server_name": "expired", "refresh_token": null, "expires_at": NOW - 1.0 })),
                "d": token(json!({ "server_name": "other" })),
                "e": token(json!({ "server_name": "gone" })),
                "f": { "server_name": "malformed" },
            }),
        )],
        None,
    );
    let mcp = Arc::new(OAuthMcp::default());
    let steps = [mcp_oauth_step(
        legacy,
        McpOAuthTarget {
            mcp: mcp.clone(),
            now: || NOW,
        },
    )];
    let ledger = Arc::new(Ledger::open(&root.path().join("ledger")).unwrap());
    let expected = [
        json!(["remote", { "status": "done" }]),
        json!(["expired", { "status": "skipped", "reason": "mcp-oauth-unusable" }]),
        json!(["other", { "status": "skipped", "reason": "mcp-oauth-exists" }]),
        json!(["gone", { "status": "skipped", "reason": "mcp-oauth-server-missing" }]),
    ];
    assert_eq!(run_round(&steps, &ledger).await.outcomes(), expected);
    // 不是字符串的范围丢掉；旧版不存令牌类型与回调地址，由 mcp 插件补上
    assert_eq!(
        mcp.calls.lock()[1],
        (
            "remote".to_owned(),
            LegacyOAuthGrant {
                url: "https://mcp.example/v1".into(),
                client_id: "client".into(),
                access_token: "access".into(),
                refresh_token: Some("refresh".into()),
                scopes: vec!["read".into()],
            }
        )
    );

    // 用户退出这个服务器的授权之后，旧令牌也不补进来
    mcp.other_signed_out.store(true, Ordering::SeqCst);
    assert_eq!(run_round(&steps, &ledger).await.outcomes(), expected);
}
