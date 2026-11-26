//! 插件存储域与 0.12 的格式互通：读 0.12 写下的文件、写出的文件逐字同 0.12 的序列化、版本不同与内容损坏时报错、写失败时回滚。

use ftai_storage::{Domain, DomainSpec};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Global {
    managed_key_owner: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
struct Workspace {
    path: String,
}

const ACCOUNT: DomainSpec = DomainSpec {
    name: "ftai_account",
    version: 1,
    tables: &[],
};

const WORKSPACE: DomainSpec = DomainSpec {
    name: "workspace",
    version: 1,
    tables: &["workspaces"],
};

fn initial() -> Global {
    Global {
        managed_key_owner: String::new(),
    }
}

#[test]
fn reads_a_file_written_by_0_12_and_writes_the_same_layout() {
    let dir = tempfile::tempdir().unwrap();
    let written_by_0_12 = "{\n  \"unit\": {\n    \"name\": \"ftai_account\",\n    \"version\": 1\n  },\n  \"global\": {\n    \"managedKeyOwner\": \"1\"\n  },\n  \"tables\": {}\n}\n";
    std::fs::write(dir.path().join("ftai_account.json"), written_by_0_12).unwrap();
    let domain = Domain::open(dir.path(), ACCOUNT, initial()).unwrap();
    assert_eq!(domain.global().unwrap().managed_key_owner, "1");

    domain
        .set_global(&Global {
            managed_key_owner: "1".into(),
        })
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(dir.path().join("ftai_account.json")).unwrap(),
        written_by_0_12
    );
}

#[test]
fn a_missing_file_is_an_empty_domain_until_the_first_write() {
    let dir = tempfile::tempdir().unwrap();
    let storages = dir.path().join("storages");
    let domain = Domain::open(&storages, WORKSPACE, ()).unwrap();
    assert!(
        domain
            .records::<Workspace>("workspaces")
            .unwrap()
            .is_empty()
    );
    assert!(!storages.exists());
    domain
        .put("workspaces", "w1", &Workspace { path: "/a".into() })
        .unwrap();
    domain
        .put("workspaces", "w2", &Workspace { path: "/b".into() })
        .unwrap();
    domain.delete("workspaces", "w1").unwrap();
    // 本来就没有的记录不写盘也不报错
    domain.delete("workspaces", "w1").unwrap();
    let reopened = Domain::open(&storages, WORKSPACE, ()).unwrap();
    assert_eq!(
        reopened.records::<Workspace>("workspaces").unwrap(),
        [("w2".to_owned(), Workspace { path: "/b".into() })]
    );
    assert_eq!(
        reopened.record::<Workspace>("workspaces", "w2").unwrap(),
        Some(Workspace { path: "/b".into() })
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(storages.join("workspace.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn foreign_versioned_or_corrupt_files_are_errors_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("ftai_account.json");
    for (text, expected) in [
        ("{not json", "not valid JSON"),
        (
            "{\"unit\":{\"name\":\"other\",\"version\":1},\"tables\":{}}",
            "foreign unit header",
        ),
        (
            "{\"unit\":{\"name\":\"ftai_account\",\"version\":2},\"tables\":{}}",
            "stored version 2 != expected 1",
        ),
        (
            "{\"unit\":{\"name\":\"ftai_account\",\"version\":1},\"tables\":[]}",
            "tables is not an object",
        ),
        (
            "{\"unit\":{\"name\":\"ftai_account\",\"version\":1},\"global\":{\"managedKeyOwner\":3},\"tables\":{}}",
            "does not match its schema",
        ),
    ] {
        std::fs::write(&path, text).unwrap();
        let error = Domain::open(dir.path(), ACCOUNT, initial()).err().unwrap();
        assert!(error.to_string().contains(expected), "{text}: {error}");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), text);
    }
}

#[test]
fn records_that_do_not_match_their_type_are_errors() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("workspace.json"),
        "{\"unit\":{\"name\":\"workspace\",\"version\":1},\"global\":null,\"tables\":{\"workspaces\":{\"w1\":{\"path\":1}}}}",
    )
    .unwrap();
    let domain = Domain::open(dir.path(), WORKSPACE, ()).unwrap();
    let error = domain.record::<Workspace>("workspaces", "w1").unwrap_err();
    assert!(
        error.to_string().contains("does not match its schema"),
        "{error}"
    );
    assert!(domain.records::<Workspace>("undeclared").is_err());
}

#[cfg(unix)]
#[test]
fn a_failed_write_rolls_back_the_in_memory_state() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let domain = Domain::open(dir.path(), ACCOUNT, initial()).unwrap();
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o500)).unwrap();
    let failed = domain.set_global(&Global {
        managed_key_owner: "2".into(),
    });
    std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.is_err());
    assert_eq!(domain.global().unwrap(), initial());
}
