//! 文件凭据提供方（开发版）：格式与 0.12 的 credentials-local 相同、严格校验且报错不带值、写入与 0.12 经同一把锁互斥、
//! 改写不动其他条目。

use std::collections::{BTreeMap, HashMap};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ftai_framework::App;
use ftai_plugin_credentials_keyring::file::{Config, FileProvider, PLUGIN_SPACE_FILENAME};
use ftai_plugin_credentials_keyring::{
    CredentialInfo, CredentialKey, CredentialProvider, CredentialRecord, CredentialRecordEntry,
    CredentialRef, PluginSpaceUpdated, RecordKind, RecordUpdated, ReferenceUpdated,
    ResolvedCredential,
};
use futures::FutureExt;
use serde_json::json;

struct Fixture {
    home: tempfile::TempDir,
    app: App,
    env: Arc<Mutex<HashMap<String, String>>>,
}

impl Fixture {
    fn new() -> Fixture {
        Fixture {
            home: tempfile::tempdir().unwrap(),
            app: App::new(),
            env: Arc::default(),
        }
    }

    fn path(&self) -> PathBuf {
        self.home.path().join(".credentials.yaml")
    }

    fn provider(&self) -> FileProvider {
        let env = self.env.clone();
        FileProvider::new(
            self.app.context().clone(),
            Config {
                home: self.home.path().into(),
                path: None,
            },
            Arc::new(move |name| env.lock().unwrap().get(name).cloned()),
        )
    }

    /// 以 0600 写一份文件，同 0.12 写下的。
    fn write(&self, text: &str) {
        std::fs::write(self.path(), text).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(self.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
        }
    }

    fn document(&self) -> serde_yaml_ng::Value {
        serde_yaml_ng::from_str(&std::fs::read_to_string(self.path()).unwrap()).unwrap()
    }

    fn events(&self) -> Arc<Mutex<Vec<String>>> {
        let seen: Arc<Mutex<Vec<String>>> = Arc::default();
        let refs = seen.clone();
        self.app
            .context()
            .on::<ReferenceUpdated, _, _>(move |reference| {
                refs.lock().unwrap().push(format!("ref {reference}"));
                async {}
            });
        let records = seen.clone();
        self.app.context().on::<RecordUpdated, _, _>(move |key| {
            records.lock().unwrap().push(format!("record {key}"));
            async {}
        });
        seen
    }
}

fn token() -> CredentialRef {
    CredentialRef::new("FTAI_USER_TOKEN").unwrap()
}

fn yaml(text: &str) -> serde_yaml_ng::Value {
    serde_yaml_ng::from_str(text).unwrap()
}

#[tokio::test]
async fn refs_round_trip_in_the_0_12_layout() {
    let fixture = Fixture::new();
    let credentials = fixture.provider();
    let seen = fixture.events();
    // 本来就没有的引用：不建文件、不发事件
    credentials.unset(&token()).await.unwrap();
    assert!(!fixture.path().exists());

    credentials.set(&token(), "secret-1").await.unwrap();
    assert_eq!(
        fixture.document(),
        yaml("version: 1\nrefs:\n  FTAI_USER_TOKEN: secret-1\n")
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(fixture.path())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    assert_eq!(
        credentials.resolve(&token()).await.unwrap(),
        Some(ResolvedCredential {
            value: "secret-1".into(),
            source: "file".into()
        })
    );
    assert_eq!(
        credentials.describe(&token()).await.unwrap(),
        CredentialInfo {
            configured: true,
            source: Some("file".into()),
            writable: true
        }
    );

    credentials.unset(&token()).await.unwrap();
    assert_eq!(credentials.resolve(&token()).await.unwrap(), None);
    assert_eq!(
        *seen.lock().unwrap(),
        ["ref FTAI_USER_TOKEN", "ref FTAI_USER_TOKEN"]
    );
    let error = credentials.set(&token(), "").await.unwrap_err();
    assert!(error.to_string().contains("use unset"), "{error}");
}

#[tokio::test]
async fn reads_a_document_written_by_0_12_and_keeps_its_other_entries() {
    let fixture = Fixture::new();
    // 与开发版写下的文件同形（值换成了假的）
    fixture.write(
        "version: 1\n# 注释\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: \"0123\"\nrefs:\n  FTAI_USER_TOKEN: old-token\n  FTAI_SECONDARY_KEY: 'secondary-key'\n",
    );
    let credentials = fixture.provider();
    assert_eq!(
        credentials.list_records().await.unwrap(),
        [CredentialRecordEntry {
            key: CredentialKey::parse("client-connection/browser-session").unwrap(),
            kind: RecordKind::Grant
        }]
    );
    credentials.set(&token(), "new-token").await.unwrap();
    assert_eq!(
        fixture.document(),
        yaml(
            "version: 1\nrecords:\n  client-connection/browser-session:\n    kind: grant\n    payload:\n      version: 1\n      secret: \"0123\"\nrefs:\n  FTAI_USER_TOKEN: new-token\n  FTAI_SECONDARY_KEY: secondary-key\n"
        )
    );
    // 条目顺序不变：被改的引用留在原位
    let text = std::fs::read_to_string(fixture.path()).unwrap();
    assert!(text.find("records:").unwrap() < text.find("refs:").unwrap());
    assert!(text.find("FTAI_USER_TOKEN").unwrap() < text.find("FTAI_SECONDARY_KEY").unwrap());
}

#[tokio::test]
async fn launch_environment_wins_read_only() {
    let fixture = Fixture::new();
    fixture.write("version: 1\nrefs:\n  FTAI_USER_TOKEN: stored\n");
    fixture
        .env
        .lock()
        .unwrap()
        .insert("FTAI_USER_TOKEN".into(), "from-env".into());
    let credentials = fixture.provider();
    assert_eq!(
        credentials.resolve(&token()).await.unwrap(),
        Some(ResolvedCredential {
            value: "from-env".into(),
            source: "env".into()
        })
    );
    assert!(!credentials.describe(&token()).await.unwrap().writable);
    let error = credentials.set(&token(), "x").await.unwrap_err();
    assert!(error.to_string().contains("shadowed"), "{error}");
}

#[tokio::test]
async fn records_round_trip_with_payloads_and_provider_env() {
    let fixture = Fixture::new();
    let credentials = fixture.provider();
    let seen = fixture.events();
    let session = CredentialKey::new("ftai-account", "session").unwrap();
    let route = CredentialKey::new("llm-pi-ai", "openai").unwrap();
    let payload = json!({"accessToken": "a", "expiresAt": 1730000000000u64, "scopes": ["x", "y"], "nested": {"ok": true, "ratio": 0.5}});
    credentials
        .modify_record(
            &session,
            Box::new({
                let payload = payload.clone();
                move |current| {
                    assert_eq!(current, None);
                    Box::pin(async move { Ok(Some(CredentialRecord::Grant { payload })) })
                }
            }),
        )
        .await
        .unwrap();
    let api_key = CredentialRecord::ApiKey {
        key: Some("sk-1".into()),
        env: Some(BTreeMap::from([("OPENAI_ORG".into(), "org".into())])),
    };
    credentials
        .modify_record(
            &route,
            Box::new({
                let api_key = api_key.clone();
                move |_| Box::pin(async move { Ok(Some(api_key)) })
            }),
        )
        .await
        .unwrap();

    assert_eq!(
        credentials.read_record(&session).await.unwrap(),
        Some(CredentialRecord::Grant { payload })
    );
    assert_eq!(
        credentials.read_record(&route).await.unwrap(),
        Some(api_key)
    );
    assert_eq!(credentials.list_records().await.unwrap().len(), 2);

    credentials.delete_record(&session).await.unwrap();
    credentials.delete_record(&session).await.unwrap();
    assert_eq!(credentials.read_record(&session).await.unwrap(), None);
    assert_eq!(
        *seen.lock().unwrap(),
        [
            "record ftai-account/session",
            "record llm-pi-ai/openai",
            "record ftai-account/session"
        ]
    );

    // 读取时会拒绝的记录，写之前就拒绝，不落盘
    let error = credentials
        .modify_record(
            &route,
            Box::new(|_| {
                Box::pin(async {
                    Ok(Some(CredentialRecord::ApiKey {
                        key: Some(String::new()),
                        env: None,
                    }))
                })
            }),
        )
        .await
        .unwrap_err();
    assert!(error.to_string().contains("empty key"), "{error}");
}

#[tokio::test]
async fn invalid_documents_are_rejected_without_quoting_values() {
    let cases = [
        ("FTAI_USER_TOKEN: top-secret\n", "pre-release flat layout"),
        ("version: 2\nrefs: {}\n", "unsupported version"),
        (
            "version: 1\nextra: top-secret\n",
            "unknown top-level key \"extra\"",
        ),
        ("version: 1\nrefs:\n  not-a-ref: top-secret\n", "must match"),
        ("version: 1\nrefs:\n  TOKEN: ''\n", "is empty"),
        (
            "version: 1\nrefs:\n  TOKEN: [top-secret]\n",
            "must be a string",
        ),
        (
            "version: 1\nrecords:\n  a/b:\n    kind: other\n",
            "unknown kind",
        ),
        (
            "version: 1\nrecords:\n  a/b:\n    kind: grant\n    payload: {}\n    extra: top-secret\n",
            "unknown field \"extra\"",
        ),
        (
            "version: 1\nrecords:\n  a/b:\n    kind: grant\n",
            "has no payload",
        ),
        (
            "version: 1\nrefs:\n  TOKEN: top-secret\n  TOKEN: top-secret\n",
            "invalid document",
        ),
        ("version: 1\nrefs: [top-secret\n", "invalid document"),
    ];
    for (text, expected) in cases {
        let fixture = Fixture::new();
        fixture.write(text);
        let error = fixture
            .provider()
            .resolve(&token())
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains(expected), "{text:?}: {error}");
        assert!(!error.contains("top-secret"), "{text:?}: {error}");
    }
}

#[tokio::test]
async fn empty_or_comment_only_document_is_an_empty_store() {
    for text in ["", "# nothing yet\n", "{}\n"] {
        let fixture = Fixture::new();
        fixture.write(text);
        let credentials = fixture.provider();
        assert_eq!(credentials.resolve(&token()).await.unwrap(), None);
        credentials.set(&token(), "v").await.unwrap();
        assert_eq!(
            fixture.document(),
            yaml("version: 1\nrefs:\n  FTAI_USER_TOKEN: v\n")
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn document_readable_beyond_its_owner_is_refused() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    fixture.write("version: 1\nrefs:\n  FTAI_USER_TOKEN: v\n");
    std::fs::set_permissions(fixture.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
    let error = fixture.provider().resolve(&token()).await.unwrap_err();
    assert!(error.to_string().contains("chmod 600"), "{error}");
}

/// 写入持 0.12 同一把锁：锁里记的进程已退出时接管，写完释放。
#[tokio::test]
async fn writes_take_the_writer_lock_shared_with_0_12() {
    let fixture = Fixture::new();
    let mut child = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("--list")
        .stdout(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let pid = child.id();
    child.wait().unwrap();
    let lock = fixture.home.path().join(".credentials.yaml.lock");
    std::fs::write(&lock, format!("{pid}\n")).unwrap();

    fixture.provider().set(&token(), "v").await.unwrap();
    assert!(!lock.exists());
    assert_eq!(
        fixture.document(),
        yaml("version: 1\nrefs:\n  FTAI_USER_TOKEN: v\n")
    );
}

/// TS 插件的凭据空间是同目录的另一个文件：凭据文件不动，写入只发 `PluginSpaceUpdated`。
#[tokio::test]
async fn the_plugin_space_is_a_separate_file() {
    let fixture = Fixture::new();
    let seen = fixture.events();
    let space_events: Arc<Mutex<Vec<CredentialKey>>> = Arc::default();
    let recorded = space_events.clone();
    fixture
        .app
        .context()
        .on::<PluginSpaceUpdated, _, _>(move |key| {
            recorded.lock().unwrap().push(key);
            async {}
        });
    let space = FileProvider::plugin_space(fixture.app.context().clone(), fixture.home.path());
    let key = CredentialKey::new("pabc", "r41").unwrap();
    space
        .modify_record(
            &key,
            Box::new(|_| {
                async {
                    Ok(Some(CredentialRecord::ApiKey {
                        key: Some("v".into()),
                        env: None,
                    }))
                }
                .boxed()
            }),
        )
        .await
        .unwrap();
    assert!(fixture.home.path().join(PLUGIN_SPACE_FILENAME).is_file());
    assert!(!fixture.path().exists());
    assert_eq!(*space_events.lock().unwrap(), [key]);
    assert!(seen.lock().unwrap().is_empty());
}
