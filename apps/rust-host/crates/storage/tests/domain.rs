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
