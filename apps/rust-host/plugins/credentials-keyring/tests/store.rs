//! 存放处用不了时的临时凭据，与旧钥匙串条目的搬迁。存放处与旧钥匙串都换成内存替身，经插件整条走：断言读写的结果、存放处与旧条目里
//! 剩下什么。

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::Arc;

use ftai_framework::App;
use ftai_plugin_credentials_keyring::keyring::{HostKeyring, KeyringEntry, default_service};
use ftai_plugin_credentials_keyring::migrate::LegacyKeyring;
use ftai_plugin_credentials_keyring::store::{Outcome, StoreUnusable, Unusable};
use ftai_plugin_credentials_keyring::{
    CREDENTIAL_STORE, CREDENTIALS, CredentialKey, CredentialProvider, CredentialRecord,
    CredentialRef, CredentialStore, HOST_KEYRING, LEGACY_KEYRING, PLUGIN_CREDENTIALS, StoreState,
};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde_json::{Value, json};

const TEMPORARY: StoreState = StoreState::Temporary {
    why: Unusable::Locked,
};

/// 主进程的加密文件：键是 `<空间>/<条目>`，`unusable` 时每个操作都报整个用不了。
#[derive(Default)]
struct Vault {
    entries: Mutex<BTreeMap<String, String>>,
    unusable: Mutex<Option<Unusable>>,
}

impl Vault {
    fn run<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut BTreeMap<String, String>) -> T,
    ) -> BoxFuture<'static, anyhow::Result<T>> {
        let result = match *self.unusable.lock() {
            Some(why) => Err(anyhow::Error::new(StoreUnusable {
                why,
                detail: "test".into(),
            })),
            None => Ok(operation(&mut self.entries.lock())),
        };
        async move { result }.boxed()
    }

    fn keys(&self) -> Vec<String> {
        self.entries.lock().keys().cloned().collect()
    }

    fn value(&self, key: &str) -> Option<String> {
        self.entries.lock().get(key).cloned()
    }
}

impl HostKeyring for Vault {
    fn get(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        self.run(|entries| entries.get(&entry.key()).cloned())
    }

    fn set(&self, entry: KeyringEntry, value: String) -> BoxFuture<'static, anyhow::Result<()>> {
        self.run(|entries| {
            entries.insert(entry.key(), value);
        })
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.run(|entries| entries.remove(&entry.key()).is_some())
    }

    fn start_over(&self) -> BoxFuture<'static, anyhow::Result<()>> {
        *self.unusable.lock() = None;
        self.entries.lock().clear();
        async { Ok(()) }.boxed()
    }
}

/// 旧钥匙串。`denied` 里的条目列得出、读不出。
#[derive(Default)]
struct Legacy {
    entries: Mutex<BTreeMap<(String, String), String>>,
    denied: Mutex<BTreeSet<String>>,
}

impl Legacy {
    fn put(&self, service: &str, account: &str, value: &str) {
        self.entries
            .lock()
            .insert((service.into(), account.into()), value.into());
    }

    fn accounts_left(&self) -> Vec<String> {
        let entries = self.entries.lock();
        entries.keys().map(|(_, account)| account.clone()).collect()
    }
}

impl LegacyKeyring for Legacy {
    fn accounts(&self, service: String) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        let entries = self.entries.lock();
        let found = entries
            .keys()
            .filter(|(of, _)| *of == service)
            .map(|(_, account)| account.clone())
            .collect();
        async move { Ok(found) }.boxed()
    }

    fn read(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<Option<String>>> {
        let result = if self.denied.lock().contains(&entry.account) {
            Err(anyhow::anyhow!("access denied"))
        } else {
            let entries = self.entries.lock();
            Ok(entries.get(&(entry.service, entry.account)).cloned())
        };
        async move { result }.boxed()
    }

    fn delete(&self, entry: KeyringEntry) -> BoxFuture<'static, anyhow::Result<bool>> {
        let mut entries = self.entries.lock();
        let deleted = entries.remove(&(entry.service, entry.account)).is_some();
        async move { Ok(deleted) }.boxed()
    }
}

struct Fixture {
    home: tempfile::TempDir,
    vault: Arc<Vault>,
    legacy: Arc<Legacy>,
    service: String,
}

/// 一次运行中的宿主。
struct Host {
    app: App,
}

impl Fixture {
    fn new() -> Fixture {
        let home = tempfile::tempdir().unwrap();
        let service = default_service(home.path()).unwrap();
        Fixture {
            vault: Arc::default(),
            legacy: Arc::default(),
            service,
            home,
        }
    }

    fn archive(&self) -> std::path::PathBuf {
        self.home.path().join("archive")
    }

    async fn start(&self) -> Host {
        self.start_with(true).await
    }

    async fn start_with(&self, owns_shared: bool) -> Host {
        let app = App::new();
        let ctx = app.context();
        ctx.provide(HOST_KEYRING, self.vault.clone() as Arc<dyn HostKeyring>)
            .unwrap();
        ctx.provide(
            LEGACY_KEYRING,
            self.legacy.clone() as Arc<dyn LegacyKeyring>,
        )
        .unwrap();
        app.register(ftai_plugin_credentials_keyring::keyring_plugin())
            .unwrap();
        let config = json!({
            "home": self.home.path(),
            "legacyRefs": { "PROXY_PASSWORD": { "service": "old-proxy", "account": "password" } },
            "legacyRecordScopes": { "data-source": { "service": "Old Sources" } },
            "irreplaceable": [{
                "key": "archiver/archive-key",
                "name": { "en": "Archive", "zh": "归档" },
                "path": self.archive(),
            }],
            "protected": ["ref:DEVICE_IDENTITY"],
            "ownsSharedEntries": owns_shared,
        });
        app.compose(&[("credentials-keyring", config)]).unwrap();
        while app.context().get(PLUGIN_CREDENTIALS).is_none() {
            tokio::task::yield_now().await;
        }
        Host { app }
    }

    fn log(&self) -> Value {
        let text =
            std::fs::read_to_string(self.home.path().join("credentials-migration.json")).unwrap();
        serde_json::from_str(&text).unwrap()
    }
}

impl Host {
    fn credentials(&self) -> Arc<dyn CredentialProvider> {
        self.app.context().get(CREDENTIALS).unwrap()
    }

    fn store(&self) -> Arc<CredentialStore> {
        self.app.context().get(CREDENTIAL_STORE).unwrap()
    }

    async fn resolve(&self, name: &str) -> anyhow::Result<Option<String>> {
        let found = self.credentials().resolve(&reference(name)).await?;
        Ok(found.map(|found| found.value))
    }

    async fn set(&self, name: &str, value: &str) {
        self.credentials()
            .set(&reference(name), value)
            .await
            .unwrap();
    }

    async fn write(&self, key: &str, record: CredentialRecord) -> anyhow::Result<()> {
        let key = CredentialKey::parse(key).unwrap();
        let mutate = Box::new(move |_| async move { Ok(Some(record)) }.boxed());
        self.credentials().modify_record(&key, mutate).await?;
        Ok(())
    }

    async fn record(&self, key: &str) -> anyhow::Result<Option<Value>> {
        let key = CredentialKey::parse(key).unwrap();
        let record = self.credentials().read_record(&key).await?;
        Ok(record.map(|record| serde_json::to_value(record).unwrap()))
    }
}

fn reference(name: &str) -> CredentialRef {
    CredentialRef::new(name).unwrap()
}

fn grant(payload: Value) -> CredentialRecord {
    CredentialRecord::Grant { payload }
}

fn write_index(path: &Path, key: &str) {
    let index = json!({ "version": 1, "records": { key: "grant" } });
    std::fs::write(path, index.to_string()).unwrap();
}

mod migration {
    use super::*;

    /// 四种旧位置都搬到新的键下，单独映射的记录补成完整的一条；旧条目等下一次正常启动才清，无法再生成的一直留着。
    #[tokio::test]
    async fn every_kind_of_entry_moves_and_old_ones_go_after_the_next_start() {
        let fixture = Fixture::new();
        let service = &fixture.service;
        let legacy = &fixture.legacy;
        legacy.put(service, "ref:TOKEN", "t");
        legacy.put(
            service,
            "record:mcp/a",
            r#"{"kind":"grant","payload":{"x":1}}"#,
        );
        legacy.put(
            service,
            "record:archiver/archive-key",
            r#"{"kind":"grant","payload":{"secret":"s"}}"#,
        );
        let plugins = format!("{service}:plugins");
        legacy.put(&plugins, "record:p/b", r#"{"kind":"api-key","key":"k"}"#);
        legacy.put("old-proxy", "password", "p");
        legacy.put("Old Sources", "a中", r#"{"user":"u"}"#);
        // 别的应用在同一个 service 下的条目不碰
        legacy.put("old-proxy", "other", "o");

        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("t"));
        assert_eq!(
            host.resolve("PROXY_PASSWORD").await.unwrap().as_deref(),
            Some("p")
        );
        assert_eq!(
            host.record("data-source/x61e4b8ad").await.unwrap(),
            Some(json!({ "kind": "grant", "payload": { "user": "u" } }))
        );
        assert_eq!(
            fixture.vault.keys(),
            [
                "plugins/record:p/b",
                "shared/record:archiver/archive-key",
                "shared/record:data-source/x61e4b8ad",
                "shared/record:mcp/a",
                "shared/ref:PROXY_PASSWORD",
                "shared/ref:TOKEN",
            ]
        );
        assert_eq!(fixture.log()["complete"], true);
        host.store().started_normally().await;
        assert_eq!(legacy.accounts_left().len(), 7);

        let host = fixture.start().await;
        host.store().started_normally().await;
        assert_eq!(
            legacy.accounts_left(),
            ["record:archiver/archive-key", "other"]
        );
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("t"));
    }

    /// 读不出不等于没有：这一条照旧从钥匙串读，不算搬完、什么都不清；能读了再搬。
    #[tokio::test]
    async fn an_unreadable_entry_keeps_the_migration_open() {
        let fixture = Fixture::new();
        fixture.legacy.put(&fixture.service, "ref:GOOD", "g");
        fixture.legacy.put(&fixture.service, "ref:DENIED", "d");
        fixture.legacy.denied.lock().insert("ref:DENIED".into());
        for _ in 0..2 {
            let host = fixture.start().await;
            assert_eq!(host.resolve("GOOD").await.unwrap().as_deref(), Some("g"));
            assert!(host.resolve("DENIED").await.is_err());
            host.store().started_normally().await;
            assert_eq!(fixture.log()["entries"]["shared/ref:DENIED"], "failed");
            assert_eq!(fixture.legacy.accounts_left().len(), 2);
        }
        fixture.legacy.denied.lock().clear();
        let host = fixture.start().await;
        assert_eq!(host.resolve("DENIED").await.unwrap().as_deref(), Some("d"));
        assert_eq!(fixture.log()["complete"], true);
    }

    /// 读不出的那条，用户存了新的就用新的，不再去读旧的。
    #[tokio::test]
    async fn a_new_value_replaces_an_unreadable_old_one() {
        let fixture = Fixture::new();
        fixture.legacy.put(&fixture.service, "ref:TOKEN", "old");
        fixture.legacy.denied.lock().insert("ref:TOKEN".into());
        let host = fixture.start().await;
        assert!(host.resolve("TOKEN").await.is_err());
        host.set("TOKEN", "new").await;
        fixture.legacy.denied.lock().clear();
        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("new"));
        assert_eq!(fixture.log()["complete"], true);
    }

    /// 退出登录时旧条目一起删，搬迁记录丢了也不会把它搬回来。
    #[tokio::test]
    async fn a_deleted_credential_does_not_come_back() {
        let fixture = Fixture::new();
        fixture.legacy.put(&fixture.service, "ref:TOKEN", "t");
        let host = fixture.start().await;
        host.credentials().unset(&reference("TOKEN")).await.unwrap();
        assert!(fixture.legacy.accounts_left().is_empty());
        std::fs::remove_file(fixture.home.path().join("credentials-migration.json")).unwrap();
        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap(), None);
    }

    /// 写进新的存放处之后没来得及记下来就中断了：下次以新的为准，不拿旧的盖。
    #[tokio::test]
    async fn an_interrupted_migration_keeps_the_newer_value() {
        let fixture = Fixture::new();
        fixture.legacy.put(&fixture.service, "ref:TOKEN", "old");
        fixture
            .vault
            .entries
            .lock()
            .insert("shared/ref:TOKEN".into(), "new".into());
        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("new"));
        assert_eq!(fixture.log()["entries"]["shared/ref:TOKEN"], "copied");
    }

    /// 索引里有、钥匙串里列不出来的，读过确认没有才算没有。
    #[tokio::test]
    async fn indexed_records_are_checked_one_by_one() {
        let fixture = Fixture::new();
        write_index(
            &fixture.home.path().join("credentials-index.json"),
            "mcp/gone",
        );
        let host = fixture.start().await;
        assert_eq!(host.record("mcp/gone").await.unwrap(), None);
        assert_eq!(fixture.log()["entries"]["shared/record:mcp/gone"], "absent");
    }

    /// 不是默认的数据目录：单独映射的那些同机共用，搬过来但不删。
    #[tokio::test]
    async fn shared_entries_are_only_removed_by_the_default_home() {
        let fixture = Fixture::new();
        fixture.legacy.put("old-proxy", "password", "p");
        fixture.legacy.put(&fixture.service, "ref:TOKEN", "t");
        for _ in 0..2 {
            let host = fixture.start_with(false).await;
            assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("t"));
            host.store().started_normally().await;
        }
        assert_eq!(fixture.legacy.accounts_left(), ["password"]);
    }
}

mod temporary {
    use super::*;

    /// 解不开：存着的当作没有，新登录只在内存里，什么都不落盘；重启就没了。
    #[tokio::test]
    async fn credentials_live_in_memory_while_the_store_is_locked() {
        let fixture = Fixture::new();
        let host = fixture.start().await;
        host.set("TOKEN", "old").await;
        *fixture.vault.unusable.lock() = Some(Unusable::Locked);
        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap(), None);
        assert_eq!(host.store().state(), TEMPORARY);
        host.set("TOKEN", "new").await;
        host.write("mcp/a", grant(json!({}))).await.unwrap();
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("new"));
        assert!(host.record("mcp/a").await.unwrap().is_some());
        assert_eq!(
            fixture.vault.value("shared/ref:TOKEN").as_deref(),
            Some("old")
        );

        let host = fixture.start().await;
        assert_eq!(host.resolve("TOKEN").await.unwrap(), None);
    }

    /// 运行中才用不了的一样转过去，那一次写入不丢。
    #[tokio::test]
    async fn a_store_that_fails_midway_turns_temporary() {
        let fixture = Fixture::new();
        let host = fixture.start().await;
        host.set("A", "a").await;
        *fixture.vault.unusable.lock() = Some(Unusable::System);
        host.set("B", "b").await;
        assert_eq!(host.resolve("B").await.unwrap().as_deref(), Some("b"));
        assert_eq!(
            host.store().state(),
            StoreState::Temporary {
                why: Unusable::System
            }
        );
    }

    /// 无法再生成的那几条：读是「用不了」而不是「没有」，也不许新建。旧钥匙串里有的照常读得到。
    #[tokio::test]
    async fn irreplaceable_credentials_are_neither_missing_nor_created() {
        let fixture = Fixture::new();
        *fixture.vault.unusable.lock() = Some(Unusable::Locked);
        let host = fixture.start().await;
        let key = "archiver/archive-key";
        assert!(host.record(key).await.is_err());
        assert!(host.write(key, grant(json!({}))).await.is_err());

        fixture.legacy.put(
            &fixture.service,
            "record:archiver/archive-key",
            r#"{"kind":"grant","payload":{"secret":"s"}}"#,
        );
        assert!(host.record(key).await.unwrap().is_some());
    }

    /// 插件自己生成的密钥：不说「没有」、不许新建，恢复之后还是原来那把。
    #[tokio::test]
    async fn generated_keys_are_not_replaced_while_temporary() {
        let fixture = Fixture::new();
        let host = fixture.start().await;
        host.set("DEVICE_IDENTITY", "original").await;
        *fixture.vault.unusable.lock() = Some(Unusable::Locked);
        let host = fixture.start().await;
        assert!(host.resolve("DEVICE_IDENTITY").await.is_err());
        let identity = reference("DEVICE_IDENTITY");
        assert!(host.credentials().set(&identity, "new").await.is_err());
        *fixture.vault.unusable.lock() = None;
        host.store().retry().await.unwrap();
        assert_eq!(
            host.resolve("DEVICE_IDENTITY").await.unwrap().as_deref(),
            Some("original")
        );
    }

    /// 恢复之后以前的都读得到；临时存的引用比以前的新，记录则以原来的为准。
    #[tokio::test]
    async fn retrying_brings_the_saved_ones_back() {
        let fixture = Fixture::new();
        let host = fixture.start().await;
        host.set("KEPT", "k").await;
        host.set("TOKEN", "old").await;
        host.write("mcp/a", grant(json!({ "a": 1, "b": 2 })))
            .await
            .unwrap();
        *fixture.vault.unusable.lock() = Some(Unusable::Locked);
        let host = fixture.start().await;
        assert_eq!(host.store().retry().await.unwrap(), TEMPORARY);
        host.set("TOKEN", "new").await;
        host.write("mcp/a", grant(json!({ "a": 3 }))).await.unwrap();
        host.write("mcp/b", grant(json!({}))).await.unwrap();
        *fixture.vault.unusable.lock() = None;
        assert_eq!(host.store().retry().await.unwrap(), StoreState::Saved);
        assert_eq!(host.resolve("KEPT").await.unwrap().as_deref(), Some("k"));
        assert_eq!(
            host.record("mcp/a").await.unwrap().unwrap()["payload"],
            json!({ "a": 1, "b": 2 })
        );
        assert!(host.record("mcp/b").await.unwrap().is_some());
        assert_eq!(
            fixture.vault.value("shared/ref:TOKEN").as_deref(),
            Some("new")
        );
    }

    /// 从空的开始：临时登录随即存下，不用再登录一次；归档受不受影响如实说。
    #[tokio::test]
    async fn starting_over_saves_the_temporary_ones_and_reports_the_impact() {
        let fixture = Fixture::new();
        let host = fixture.start().await;
        host.set("GONE", "g").await;
        *fixture.vault.unusable.lock() = Some(Unusable::Locked);
        let host = fixture.start().await;
        host.set("TOKEN", "new").await;
        assert!(host.store().impact().await.is_empty());
        std::fs::create_dir(fixture.archive()).unwrap();
        let outcome = async || host.store().impact().await[0].outcome;
        assert_eq!(outcome().await, Outcome::Lost);
        let account = "record:archiver/archive-key";
        fixture.legacy.denied.lock().insert(account.into());
        assert_eq!(outcome().await, Outcome::Unknown);
        fixture.legacy.denied.lock().clear();
        fixture.legacy.put(
            &fixture.service,
            account,
            r#"{"kind":"grant","payload":{}}"#,
        );
        assert_eq!(outcome().await, Outcome::Kept);

        host.store().start_over().await.unwrap();
        assert_eq!(host.store().state(), StoreState::Saved);
        assert_eq!(host.resolve("TOKEN").await.unwrap().as_deref(), Some("new"));
        assert_eq!(host.resolve("GONE").await.unwrap(), None);
        assert!(host.record("archiver/archive-key").await.unwrap().is_some());
    }
}
