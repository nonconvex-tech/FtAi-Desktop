//! 钥匙串凭据提供方（由 0.12 的 `packages/plugins/credentials-keyring/tests/provider.test.ts` 翻译）：系统钥匙串换成内存替身，
//! 按条目地址（service / account）断言写到了哪里。覆盖引用的读写与启动环境遮蔽、映射到旧版本条目的引用与记录、
//! 记录索引（不含机密、悬空索引的清理），以及索引或条目损坏时报错而不是当作「没有」。另加插件层：等到主进程钥匙串才提供服务。

use std::collections::{BTreeMap, HashMap};
use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_framework::{App, Context, PluginStatus};
use ftai_plugin_credentials_keyring::keyring::{
    Config, HostKeyring, KeyringEntry, KeyringProvider, LegacyRecordScope, PLUGIN_SPACE_SUFFIX,
    decode_legacy_account, default_service,
};
use ftai_plugin_credentials_keyring::{
    CREDENTIALS, CredentialInfo, CredentialKey, CredentialProvider, CredentialRecord,
    CredentialRecordEntry, CredentialRecordInfo, CredentialRef, Environment, HOST_KEYRING,
    PLUGIN_CREDENTIALS, PluginSpaceUpdated, RecordKind, RecordUpdated, ReferenceUpdated,
    ResolvedCredential,
};
use futures::future::BoxFuture;
use serde_json::json;

/// 内存里的钥匙串。
#[derive(Default)]
struct MemoryKeyring {
    entries: Mutex<HashMap<(String, String), String>>,
}

impl MemoryKeyring {
    fn get(&self, service: &str, account: &str) -> Option<String> {
        self.entries
            .lock()
            .unwrap()
            .get(&(service.into(), account.into()))
            .cloned()
    }

    fn put(&self, service: &str, account: &str, value: &str) {
        self.entries
            .lock()
            .unwrap()
            .insert((service.into(), account.into()), value.into());
    }

    fn remove(&self, service: &str, account: &str) {
        self.entries
            .lock()
            .unwrap()
            .remove(&(service.into(), account.into()));
    }
}

impl HostKeyring for MemoryKeyring {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let value = MemoryKeyring::get(self, &entry.service, &entry.account);
        Box::pin(async move { Ok(value) })
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        self.put(&entry.service, &entry.account, &value);
        Box::pin(async { Ok(()) })
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        let removed = self
            .entries
            .lock()
            .unwrap()
            .remove(&(entry.service, entry.account))
            .is_some();
        Box::pin(async move { Ok(removed) })
    }
}

const SERVICE: &str = "ftai-harness:test";

fn token() -> CredentialRef {
    CredentialRef::new("FTAI_TEST_TOKEN").unwrap()
}

struct Fixture {
    home: tempfile::TempDir,
    app: App,
    keyring: Arc<MemoryKeyring>,
    env: Arc<Mutex<HashMap<String, String>>>,
}

impl Fixture {
    fn new() -> Fixture {
        Fixture {
            home: tempfile::tempdir().unwrap(),
            app: App::new(),
            keyring: Arc::new(MemoryKeyring::default()),
            env: Arc::default(),
        }
    }

    fn config(&self) -> Config {
        Config {
            home: self.home.path().to_path_buf(),
            service: Some(SERVICE.into()),
            ..Config::default()
        }
    }

    fn environment(&self) -> Environment {
        let env = self.env.clone();
        Arc::new(move |name| env.lock().unwrap().get(name).cloned())
    }

    fn provider(&self, config: Config) -> anyhow::Result<KeyringProvider> {
        KeyringProvider::new(
            self.app.context().clone(),
            self.keyring.clone(),
            config,
            self.environment(),
        )
    }

    fn index(&self) -> String {
        std::fs::read_to_string(self.home.path().join("credentials-index.json")).unwrap()
    }
}

/// 记下发出的更新事件。
#[derive(Clone, Default)]
struct Updates {
    refs: Arc<Mutex<Vec<CredentialRef>>>,
    records: Arc<Mutex<Vec<CredentialKey>>>,
}

fn updates(ctx: &Context) -> Updates {
    let seen = Updates::default();
    let refs = seen.refs.clone();
    ctx.on::<ReferenceUpdated, _, _>(move |reference| {
        refs.lock().unwrap().push(reference);
        async {}
    });
    let records = seen.records.clone();
    ctx.on::<RecordUpdated, _, _>(move |key| {
        records.lock().unwrap().push(key);
        async {}
    });
    seen
}

fn unconfigured() -> CredentialInfo {
    CredentialInfo {
        configured: false,
        source: None,
        writable: true,
    }
}

fn grant(payload: serde_json::Value) -> CredentialRecord {
    CredentialRecord::Grant { payload }
}

fn api_key(key: &str) -> CredentialRecord {
    CredentialRecord::ApiKey {
        key: Some(key.into()),
        env: None,
    }
}

/// 返回固定结果的变更函数。
fn replace_with(record: Option<CredentialRecord>) -> ftai_plugin_credentials_keyring::Mutate {
    Box::new(move |_| Box::pin(async move { Ok(record) }))
}

mod refs {
    use super::*;

    #[tokio::test]
    async fn stored_as_ref_entry_and_round_trips_with_update_events() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        let seen = updates(fixture.app.context());
        assert_eq!(credentials.resolve(&token()).await.unwrap(), None);
        assert_eq!(
            credentials.describe(&token()).await.unwrap(),
            unconfigured()
        );

        credentials.set(&token(), "secret-1").await.unwrap();
        assert_eq!(
            fixture
                .keyring
                .get(SERVICE, "ref:FTAI_TEST_TOKEN")
                .as_deref(),
            Some("secret-1")
        );
        assert_eq!(
            credentials.resolve(&token()).await.unwrap(),
            Some(ResolvedCredential {
                value: "secret-1".into(),
                source: "keyring".into()
            })
        );
        assert_eq!(
            credentials.describe(&token()).await.unwrap(),
            CredentialInfo {
                configured: true,
                source: Some("keyring".into()),
                writable: true
            }
        );

        credentials.unset(&token()).await.unwrap();
        assert_eq!(fixture.keyring.get(SERVICE, "ref:FTAI_TEST_TOKEN"), None);
        // 条目已不存在时再删不算变化，不发事件
        credentials.unset(&token()).await.unwrap();
        assert_eq!(*seen.refs.lock().unwrap(), [token(), token()]);
    }

    #[tokio::test]
    async fn empty_values_are_refused_and_empty_entries_read_as_absent() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        let error = credentials.set(&token(), "").await.unwrap_err();
        assert!(error.to_string().contains("use unset"), "{error}");
        fixture.keyring.put(SERVICE, "ref:FTAI_TEST_TOKEN", "");
        assert_eq!(credentials.resolve(&token()).await.unwrap(), None);
    }

    #[tokio::test]
    async fn launch_environment_wins_read_only_and_shadowed_writes_are_refused() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        fixture
            .keyring
            .put(SERVICE, "ref:FTAI_TEST_TOKEN", "stored");
        fixture
            .env
            .lock()
            .unwrap()
            .insert("FTAI_TEST_TOKEN".into(), "from-env".into());
        assert_eq!(
            credentials.resolve(&token()).await.unwrap(),
            Some(ResolvedCredential {
                value: "from-env".into(),
                source: "env".into()
            })
        );
        assert_eq!(
            credentials.describe(&token()).await.unwrap(),
            CredentialInfo {
                configured: true,
                source: Some("env".into()),
                writable: false
            }
        );
        for error in [
            credentials.set(&token(), "x").await.unwrap_err(),
            credentials.unset(&token()).await.unwrap_err(),
        ] {
            assert!(error.to_string().contains("shadowed"), "{error}");
        }
        assert_eq!(
            fixture
                .keyring
                .get(SERVICE, "ref:FTAI_TEST_TOKEN")
                .as_deref(),
            Some("stored")
        );
    }

    #[tokio::test]
    async fn legacy_refs_read_and_write_the_older_entry() {
        let fixture = Fixture::new();
        let mut config = fixture.config();
        config.legacy_refs.insert(
            "LEGACY_SSO_REFRESH_TOKEN".into(),
            KeyringEntry {
                service: "ftai".into(),
                account: "legacy-sso".into(),
            },
        );
        let credentials = fixture.provider(config).unwrap();
        let reference = CredentialRef::new("LEGACY_SSO_REFRESH_TOKEN").unwrap();
        fixture
            .keyring
            .put("ftai", "legacy-sso", "written-by-old-version");
        assert_eq!(
            credentials.resolve(&reference).await.unwrap(),
            Some(ResolvedCredential {
                value: "written-by-old-version".into(),
                source: "keyring".into()
            })
        );

        credentials.set(&reference, "rotated").await.unwrap();
        assert_eq!(
            fixture.keyring.get("ftai", "legacy-sso").as_deref(),
            Some("rotated")
        );
        assert_eq!(
            fixture.keyring.get(SERVICE, "ref:LEGACY_SSO_REFRESH_TOKEN"),
            None
        );
    }

    #[tokio::test]
    async fn invalid_legacy_ref_config_fails_at_start() {
        let fixture = Fixture::new();
        let mut config = fixture.config();
        config.legacy_refs.insert(
            "not-a-ref".into(),
            KeyringEntry {
                service: "s".into(),
                account: "a".into(),
            },
        );
        assert!(fixture.provider(config).is_err());

        let mut config = fixture.config();
        config.legacy_refs.insert(
            "GOOD".into(),
            KeyringEntry {
                service: String::new(),
                account: "a".into(),
            },
        );
        let error = fixture.provider(config).err().unwrap();
        assert!(error.to_string().contains("non-empty"), "{error}");
    }

    #[tokio::test]
    async fn default_service_is_per_data_home() {
        let fixture = Fixture::new();
        let other = tempfile::tempdir().unwrap();
        let first = fixture
            .provider(Config {
                home: fixture.home.path().into(),
                ..Config::default()
            })
            .unwrap();
        first.set(&token(), "home-a").await.unwrap();
        let second = fixture
            .provider(Config {
                home: other.path().into(),
                ..Config::default()
            })
            .unwrap();
        assert_eq!(second.resolve(&token()).await.unwrap(), None);
        second.set(&token(), "home-b").await.unwrap();
        let mut values: Vec<String> = fixture
            .keyring
            .entries
            .lock()
            .unwrap()
            .iter()
            .filter(|((_, account), _)| account == "ref:FTAI_TEST_TOKEN")
            .map(|(_, value)| value.clone())
            .collect();
        values.sort();
        assert_eq!(values, ["home-a", "home-b"]);
    }
}

/// 默认 service 与 0.12 的 TS 插件逐字一致：`ftai-harness:` 加 Node `path.resolve` 结果的 sha256 前 16 位。
/// 期望值由 Node 算出：`createHash('sha256').update(path.resolve(home)).digest('hex').slice(0, 16)`。
#[test]
fn default_service_matches_the_typescript_plugin() {
    #[cfg(unix)]
    let (home, messy, expected) = (
        "/Users/me/.ftai/harness",
        "/Users/me/.ftai/./x/../harness/",
        "ftai-harness:b5e3fa64571d4962",
    );
    #[cfg(windows)]
    let (home, messy, expected) = (
        r"C:\Users\me\.ftai\harness",
        r"C:\Users\me\.ftai\.\x\..\harness\",
        "ftai-harness:d6090310281446a5",
    );
    assert_eq!(default_service(Path::new(home)).unwrap(), expected);
    // 末尾的分隔符、`.` 与 `..` 按 path.resolve 消去，结果相同
    assert_eq!(default_service(Path::new(messy)).unwrap(), expected);
}

mod records {
    use super::*;

    fn key() -> CredentialKey {
        CredentialKey::new("ftai-account", "session").unwrap()
    }

    #[tokio::test]
    async fn value_in_keyring_index_holds_only_key_and_kind() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        let seen = updates(fixture.app.context());
        let record =
            grant(json!({"accessToken": "secret-access", "refreshToken": "secret-refresh"}));
        assert_eq!(
            credentials
                .modify_record(&key(), replace_with(Some(record.clone())))
                .await
                .unwrap(),
            Some(record.clone())
        );

        let stored: serde_json::Value = serde_json::from_str(
            &fixture
                .keyring
                .get(SERVICE, "record:ftai-account/session")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(
            stored,
            json!({"kind": "grant", "payload": {"accessToken": "secret-access", "refreshToken": "secret-refresh"}})
        );
        let index = fixture.index();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&index).unwrap(),
            json!({"version": 1, "records": {"ftai-account/session": "grant"}})
        );
        assert!(!index.contains("secret"));
        assert_eq!(
            credentials.list_records().await.unwrap(),
            [CredentialRecordEntry {
                key: key(),
                kind: RecordKind::Grant
            }]
        );
        assert_eq!(
            credentials.describe_record(&key()).await.unwrap(),
            CredentialRecordInfo {
                configured: true,
                kind: Some(RecordKind::Grant),
                writable: true
            }
        );

        credentials.delete_record(&key()).await.unwrap();
        assert_eq!(
            fixture.keyring.get(SERVICE, "record:ftai-account/session"),
            None
        );
        assert_eq!(credentials.list_records().await.unwrap(), []);
        assert_eq!(*seen.records.lock().unwrap(), [key(), key()]);
    }

    #[tokio::test]
    async fn mutate_sees_the_latest_value_and_none_leaves_it() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        credentials
            .modify_record(&key(), replace_with(Some(api_key("v1"))))
            .await
            .unwrap();
        let seen = updates(fixture.app.context());
        let observed = Arc::new(Mutex::new(None));
        let recorder = observed.clone();
        let result = credentials
            .modify_record(
                &key(),
                Box::new(move |current| {
                    *recorder.lock().unwrap() = current;
                    Box::pin(async { Ok(None) })
                }),
            )
            .await
            .unwrap();
        assert_eq!(*observed.lock().unwrap(), Some(api_key("v1")));
        assert_eq!(result, Some(api_key("v1")));
        assert!(seen.records.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn delete_clears_a_dangling_index_entry_and_is_quiet_when_nothing_is_left() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        credentials
            .modify_record(&key(), replace_with(Some(api_key("v1"))))
            .await
            .unwrap();
        fixture
            .keyring
            .remove(SERVICE, "record:ftai-account/session");
        let seen = updates(fixture.app.context());
        credentials.delete_record(&key()).await.unwrap();
        assert_eq!(credentials.list_records().await.unwrap(), []);
        credentials.delete_record(&key()).await.unwrap();
        assert_eq!(*seen.records.lock().unwrap(), [key()]);
    }

    #[tokio::test]
    async fn corrupt_index_or_entry_is_an_error_not_an_absence() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(fixture.config()).unwrap();
        std::fs::write(
            fixture.home.path().join("credentials-index.json"),
            r#"{"version":2,"records":{}}"#,
        )
        .unwrap();
        let error = credentials.list_records().await.unwrap_err();
        assert!(error.to_string().contains("record index"), "{error}");
        // 写入同样要读索引，损坏时不会用空索引覆盖已有记录
        let error = credentials
            .modify_record(&key(), replace_with(Some(api_key("v"))))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("record index"), "{error}");

        fixture.keyring.put(
            SERVICE,
            "record:ftai-account/session",
            r#"{"kind":"other"}"#,
        );
        let error = credentials.read_record(&key()).await.unwrap_err();
        assert!(error.to_string().contains("unreadable"), "{error}");
    }
}

mod legacy_records {
    use super::*;

    const LEGACY_SERVICE: &str = "ftai-data-source-credentials";
    const ACCOUNT: &str = "FTShare_v2";

    fn key() -> CredentialKey {
        CredentialKey::new("ftai-data-sources", &format!("x{}", hex(ACCOUNT))).unwrap()
    }

    fn hex(text: &str) -> String {
        text.bytes().map(|byte| format!("{byte:02x}")).collect()
    }

    fn config(fixture: &Fixture) -> Config {
        let mut config = fixture.config();
        config.legacy_record_scopes = BTreeMap::from([(
            "ftai-data-sources".into(),
            LegacyRecordScope {
                service: LEGACY_SERVICE.into(),
            },
        )]);
        config
    }

    #[test]
    fn record_id_is_the_hex_encoded_entry_name() {
        assert_eq!(
            decode_legacy_account(&format!("x{}", hex(ACCOUNT))).as_deref(),
            Some(ACCOUNT)
        );
        assert_eq!(decode_legacy_account("plain"), None);
        assert_eq!(decode_legacy_account("xabc"), None);
    }

    #[tokio::test]
    async fn reads_and_writes_the_older_entry_holding_only_the_payload() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(config(&fixture)).unwrap();
        fixture
            .keyring
            .put(LEGACY_SERVICE, ACCOUNT, r#"{"apiKey":"old"}"#);
        assert_eq!(
            credentials.read_record(&key()).await.unwrap(),
            Some(grant(json!({"apiKey": "old"})))
        );

        credentials
            .modify_record(&key(), replace_with(Some(grant(json!({"apiKey": "new"})))))
            .await
            .unwrap();
        assert_eq!(
            fixture.keyring.get(LEGACY_SERVICE, ACCOUNT).as_deref(),
            Some(r#"{"apiKey":"new"}"#)
        );
        assert_eq!(
            credentials.list_records().await.unwrap(),
            [CredentialRecordEntry {
                key: key(),
                kind: RecordKind::Grant
            }]
        );

        credentials.delete_record(&key()).await.unwrap();
        assert_eq!(fixture.keyring.get(LEGACY_SERVICE, ACCOUNT), None);
    }

    #[tokio::test]
    async fn older_entries_only_hold_grants() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(config(&fixture)).unwrap();
        let error = credentials
            .modify_record(&key(), replace_with(Some(api_key("k"))))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("only holds grant"), "{error}");
        assert_eq!(fixture.keyring.get(LEGACY_SERVICE, ACCOUNT), None);
        assert_eq!(credentials.list_records().await.unwrap(), []);
    }

    #[tokio::test]
    async fn ids_that_are_not_hex_are_stored_as_new_entries() {
        let fixture = Fixture::new();
        let credentials = fixture.provider(config(&fixture)).unwrap();
        let key = CredentialKey::new("ftai-data-sources", "plain").unwrap();
        credentials
            .modify_record(&key, replace_with(Some(api_key("k"))))
            .await
            .unwrap();
        let stored: serde_json::Value = serde_json::from_str(
            &fixture
                .keyring
                .get(SERVICE, "record:ftai-data-sources/plain")
                .unwrap(),
        )
        .unwrap();
        assert_eq!(stored, json!({"kind": "api-key", "key": "k"}));
    }
}

/// 插件层：主进程钥匙串就绪才提供凭据服务，它撤销时凭据服务随之撤销。
#[tokio::test]
async fn plugin_provides_credentials_once_the_host_keyring_is_ready() {
    let fixture = Fixture::new();
    let app = &fixture.app;
    app.register(ftai_plugin_credentials_keyring::keyring_plugin())
        .unwrap();
    app.compose(&[(
        "credentials-keyring",
        json!({"home": fixture.home.path(), "service": SERVICE}),
    )])
    .unwrap();
    assert_eq!(
        app.settled("credentials-keyring").await.unwrap(),
        PluginStatus::Waiting
    );
    assert!(app.context().get(CREDENTIALS).is_none());

    let host = app.context().child("host");
    host.provide(
        HOST_KEYRING,
        fixture.keyring.clone() as Arc<dyn HostKeyring>,
    )
    .unwrap();
    assert_eq!(
        app.settled("credentials-keyring").await.unwrap(),
        PluginStatus::Active
    );
    let credentials = app.context().get(CREDENTIALS).unwrap();
    assert!(app.context().get(PLUGIN_CREDENTIALS).is_some());
    credentials.set(&token(), "via-plugin").await.unwrap();
    assert_eq!(
        fixture
            .keyring
            .get(SERVICE, "ref:FTAI_TEST_TOKEN")
            .as_deref(),
        Some("via-plugin")
    );

    host.dispose();
    assert!(app.context().get(CREDENTIALS).is_none());
    assert!(app.context().get(PLUGIN_CREDENTIALS).is_none());
}

/// 配置里多出的键在组合时就被拒绝。
#[test]
fn unknown_config_keys_are_rejected_at_composition() {
    let app = App::new();
    app.register(ftai_plugin_credentials_keyring::keyring_plugin())
        .unwrap();
    let error = app
        .compose(&[(
            "credentials-keyring",
            json!({"home": "/tmp", "servcie": "typo"}),
        )])
        .unwrap_err();
    assert!(error.to_string().contains("invalid config"), "{error}");
}

/// TS 插件的凭据空间：钥匙串里另一个 service、另一份索引，FtAi 的条目与索引不动；写入只发 `PluginSpaceUpdated`。
#[tokio::test]
async fn the_plugin_space_is_a_separate_service_and_index() {
    let fixture = Fixture::new();
    let shared = updates(fixture.app.context());
    let space_events = Arc::new(Mutex::new(Vec::new()));
    let seen = space_events.clone();
    fixture
        .app
        .context()
        .on::<PluginSpaceUpdated, _, _>(move |key| {
            seen.lock().unwrap().push(key);
            async {}
        });
    let space = KeyringProvider::plugin_space(
        fixture.app.context().clone(),
        fixture.keyring.clone(),
        fixture.home.path(),
        Some(SERVICE.into()),
    )
    .unwrap();
    let key = CredentialKey::new("pabc", "r41").unwrap();
    space
        .modify_record(&key, replace_with(Some(api_key("v"))))
        .await
        .unwrap();
    let plugins_service = format!("{SERVICE}{PLUGIN_SPACE_SUFFIX}");
    assert!(
        fixture
            .keyring
            .get(&plugins_service, "record:pabc/r41")
            .is_some()
    );
    assert!(fixture.keyring.get(SERVICE, "record:pabc/r41").is_none());
    assert!(
        fixture
            .home
            .path()
            .join("plugin-credentials-index.json")
            .is_file()
    );
    assert!(!fixture.home.path().join("credentials-index.json").exists());
    space.delete_record(&key).await.unwrap();
    assert_eq!(*space_events.lock().unwrap(), [key.clone(), key]);
    assert!(shared.records.lock().unwrap().is_empty());
}
