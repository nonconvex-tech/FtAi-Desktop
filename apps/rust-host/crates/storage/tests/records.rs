//! 按记录存的存储域与 0.12 的 `per-record` 布局互通：读 0.12 写下的记录、写出的文件逐字同 0.12、认不出的文件当作没有。

use ftai_storage::records::{RecordDomain, RecordDomainSpec};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

const LEDGER: RecordDomainSpec = RecordDomainSpec {
    name: "ftai_import",
    version: 3,
    compatible_versions: &[1, 2],
    tables: &["units", "ids"],
};

#[derive(Debug, PartialEq, Serialize, Deserialize)]
struct Unit {
    kind: String,
    key: String,
    status: String,
}

fn unit(key: &str) -> Unit {
    Unit {
        kind: "credential".into(),
        key: key.into(),
        status: "done".into(),
    }
}

#[test]
fn records_written_by_0_12_are_read_and_written_back_byte_for_byte() {
    let storages = tempfile::tempdir().unwrap();
    let units = storages.path().join("ftai_import/units");
    std::fs::create_dir_all(&units).unwrap();
    // 0.12 写下的：两空格缩进加结尾换行；兼容版本的照读
    let written = "{\n  \"version\": 3,\n  \"record\": {\n    \"kind\": \"credential\",\n    \"key\": \"login-token\",\n    \"status\": \"done\"\n  }\n}\n";
    std::fs::write(units.join("credential-a.json"), written).unwrap();
    std::fs::write(
        units.join("credential-b.json"),
        json!({ "version": 1, "record": unit("old") }).to_string(),
    )
    .unwrap();

    let domain = RecordDomain::open(storages.path(), LEDGER).unwrap();
    assert_eq!(
        domain.record::<Unit>("units", "credential-a").unwrap(),
        Some(unit("login-token"))
    );
    assert_eq!(
        domain.record::<Unit>("units", "credential-b").unwrap(),
        Some(unit("old"))
    );
    assert_eq!(domain.record::<Unit>("ids", "missing").unwrap(), None);

    // 写回：逐字同 0.12，标当前版本；新表的目录随第一次写入建出
    domain
        .put("units", "credential-a", &unit("login-token"))
        .unwrap();
    assert_eq!(
        std::fs::read_to_string(units.join("credential-a.json")).unwrap(),
        written
    );
    domain
        .put(
            "ids",
            "session-x",
            &json!({ "kind": "session", "oldId": "s-1", "newId": "import-s-1" }),
        )
        .unwrap();
    let reopened = RecordDomain::open(storages.path(), LEDGER).unwrap();
    assert_eq!(
        reopened.record::<Value>("ids", "session-x").unwrap(),
        Some(json!({ "kind": "session", "oldId": "s-1", "newId": "import-s-1" }))
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(storages.path().join("ftai_import/ids/session-x.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}

#[test]
fn files_the_domain_does_not_recognize_read_as_absent() {
    let storages = tempfile::tempdir().unwrap();
    let units = storages.path().join("ftai_import/units");
    std::fs::create_dir_all(&units).unwrap();
    let record = |version: Value| json!({ "version": version, "record": unit("k") }).to_string();
    std::fs::write(units.join("future.json"), record(json!(4))).unwrap();
    std::fs::write(
        units.join("unversioned.json"),
        json!({ "record": unit("k") }).to_string(),
    )
    .unwrap();
    std::fs::write(units.join("broken.json"), "{").unwrap();
    std::fs::write(
        units.join("no-record.json"),
        json!({ "version": 3 }).to_string(),
    )
    .unwrap();
    std::fs::write(units.join("bad key.json"), record(json!(3))).unwrap();
    std::fs::write(units.join("backup.json.bak.202610261200"), record(json!(3))).unwrap();
    // 声明之外的表不读
    std::fs::create_dir_all(storages.path().join("ftai_import/other")).unwrap();
    std::fs::write(
        storages.path().join("ftai_import/other/x.json"),
        record(json!(3)),
    )
    .unwrap();

    let domain = RecordDomain::open(storages.path(), LEDGER).unwrap();
    for key in ["future", "unversioned", "broken", "no-record", "bad key"] {
        assert_eq!(domain.record::<Value>("units", key).unwrap(), None, "{key}");
    }
    assert!(domain.record::<Value>("other", "x").is_err());
    // 认不出的文件可以被同名的新记录覆盖
    domain.put("units", "future", &unit("k")).unwrap();
    assert_eq!(
        RecordDomain::open(storages.path(), LEDGER)
            .unwrap()
            .record::<Unit>("units", "future")
            .unwrap(),
        Some(unit("k"))
    );
}

#[test]
fn unsafe_keys_and_mistyped_records_are_refused() {
    let storages = tempfile::tempdir().unwrap();
    let domain = RecordDomain::open(storages.path(), LEDGER).unwrap();
    assert!(domain.put("units", "../escape", &unit("k")).is_err());
    assert!(domain.put("units", "", &unit("k")).is_err());
    assert!(domain.put("missing", "k", &unit("k")).is_err());
    assert!(!storages.path().join("ftai_import").exists());

    domain.put("units", "k", &json!({ "kind": 1 })).unwrap();
    assert!(domain.record::<Unit>("units", "k").is_err());
}

#[cfg(unix)]
#[test]
fn a_failed_write_leaves_memory_unchanged() {
    use std::os::unix::fs::PermissionsExt;
    let storages = tempfile::tempdir().unwrap();
    let domain = RecordDomain::open(storages.path(), LEDGER).unwrap();
    domain.put("units", "k", &unit("first")).unwrap();
    let dir = storages.path().join("ftai_import/units");
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o500)).unwrap();
    let failed = domain.put("units", "k", &unit("second"));
    std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    assert!(failed.is_err());
    assert_eq!(
        domain.record::<Unit>("units", "k").unwrap(),
        Some(unit("first"))
    );
}
