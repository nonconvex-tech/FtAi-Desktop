//! 文件凭据提供方（开发版）：格式与 0.12 的 credentials-local 相同、写入与 0.12 经同一把锁互斥、改写不动其他条目。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ftai_framework::App;
use ftai_plugin_credentials_keyring::file::{Config, FileProvider, PLUGIN_SPACE_FILENAME};
use ftai_plugin_credentials_keyring::{
    CredentialKey, CredentialProvider, CredentialRecord, CredentialRecordEntry, CredentialRef,
    PluginSpaceUpdated, RecordKind, RecordUpdated, ReferenceUpdated,
};
use futures::FutureExt;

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
