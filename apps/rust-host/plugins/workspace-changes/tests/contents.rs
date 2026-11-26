//! 按日志里的记录读两侧全文与给数据导入的存副本（由 0.12 的 `remote.test.ts` 翻译）：记录从查看的会话的日志读，
//! 内容从记录所属会话的存储读。

use std::path::Path;

use ftai_plugin_workspace_changes::types::{WorkspaceContentSource, WorkspaceFileContentsParams};
use ftai_plugin_workspace_changes::{Config, WorkspaceChanges};
use ftai_session::{Event, Header, SessionStore};
use serde_json::{Value, json};

const CAPTURE: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn service(home: &Path, max_file_bytes: usize) -> WorkspaceChanges {
    WorkspaceChanges::new(
        &serde_json::from_value::<Config>(json!({ "home": home, "maxFileBytes": max_file_bytes }))
            .unwrap(),
    )
}

fn record(after: Value) -> Value {
    json!({
        "turn": 1, "cwd": "/w", "total": 1, "added": 1, "deleted": 0, "store": { "session": "owner" },
        "files": [{ "path": "a.txt", "display": "a.txt", "status": "added", "added": 1, "deleted": 0, "before": { "kind": "absent" }, "after": after }],
    })
}

/// 在查看的会话 `viewer` 的日志里写一条事件，返回它的序号。
fn log(home: &Path, kind: &str, ignorable: bool, data: Value) -> u64 {
    let store = SessionStore::new(home);
    let mut writer = store
        .create_writer(Header::new("viewer", 1, Some("/w")))
        .unwrap();
    let mut event = Event::new(kind, data);
    event.ignorable = ignorable;
    let written = writer
        .append(vec![
            Event::new(
                "session/title",
                json!({ "title": "viewer", "messageSeqs": [], "source": { "kind": "user" } }),
            ),
            event,
        ])
        .unwrap();
    written[1].seq
}

fn params(seq: u64) -> WorkspaceFileContentsParams {
    WorkspaceFileContentsParams {
        session_id: "viewer".into(),
        seq,
        index: 0,
    }
}

#[tokio::test]
async fn the_record_is_read_from_the_viewed_session_and_the_content_from_the_recording_sessions_storage()
 {
    let home = tempfile::tempdir().unwrap();
    let captures = home
        .path()
        .join("workspace-changes")
        .join("owner")
        .join("captures");
    std::fs::create_dir_all(&captures).unwrap();
    std::fs::write(captures.join(CAPTURE), "hello\n").unwrap();
    let seq = log(
        home.path(),
        "plugin:ftai/workspace-changes",
        true,
        record(json!({ "kind": "capture", "id": CAPTURE, "binary": false })),
    );
    let contents = service(home.path(), 1024)
        .contents(&params(seq))
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        serde_json::to_value(contents).unwrap(),
        json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "hello\n" } })
    );
}

#[tokio::test]
async fn other_events_unmarked_records_and_missing_sessions_or_events_read_as_none() {
    let home = tempfile::tempdir().unwrap();
    let capture = json!({ "kind": "capture", "id": CAPTURE, "binary": false });
    let other = log(
        home.path(),
        "plugin:other/record",
        true,
        record(capture.clone()),
    );
    let changes = service(home.path(), 1024);
    assert_eq!(changes.contents(&params(other)).await.unwrap(), None);
    assert_eq!(changes.contents(&params(other + 10)).await.unwrap(), None);
    let missing = WorkspaceFileContentsParams {
        session_id: "nobody".into(),
        seq: 1,
        index: 0,
    };
    assert_eq!(changes.contents(&missing).await.unwrap(), None);

    let home = tempfile::tempdir().unwrap();
    let unmarked = log(
        home.path(),
        "plugin:ftai/workspace-changes",
        false,
        record(capture),
    );
    assert_eq!(
        service(home.path(), 1024)
            .contents(&params(unmarked))
            .await
            .unwrap(),
        None
    );
}

#[tokio::test]
async fn saved_content_is_stored_once_by_sha1_and_read_back_through_a_record() {
    let home = tempfile::tempdir().unwrap();
    let changes = service(home.path(), 8);
    let stored = changes.save_content("owner", b"hello\n").unwrap();
    assert_eq!(
        stored,
        WorkspaceContentSource::Capture {
            id: "f572d396fae9206628714fb2ce00f72e94f2258f".into(),
            binary: false
        }
    );
    assert_eq!(changes.save_content("owner", b"hello\n").unwrap(), stored);
    let captures = home
        .path()
        .join("workspace-changes")
        .join("owner")
        .join("captures");
    assert_eq!(std::fs::read_dir(&captures).unwrap().count(), 1);
    let seq = log(
        home.path(),
        "plugin:ftai/workspace-changes",
        true,
        record(serde_json::to_value(&stored).unwrap()),
    );
    let contents = changes.contents(&params(seq)).await.unwrap().unwrap();
    assert_eq!(
        serde_json::to_value(contents).unwrap(),
        json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "hello\n" } })
    );
}

#[tokio::test]
async fn oversized_and_binary_content_is_flagged_bad_ids_are_refused_and_unavailable_sides_read_as_none()
 {
    let home = tempfile::tempdir().unwrap();
    let changes = service(home.path(), 8);
    assert_eq!(
        changes.save_content("owner", b"xxxxxxxxx").unwrap(),
        WorkspaceContentSource::Oversized
    );
    assert!(matches!(
        changes.save_content("owner", &[65, 0, 66]).unwrap(),
        WorkspaceContentSource::Capture { binary: true, .. }
    ));
    let error = changes.save_content("../escape", b"a").unwrap_err();
    assert!(
        error
            .to_string()
            .contains("cannot name a storage directory")
    );
    let seq = log(
        home.path(),
        "plugin:ftai/workspace-changes",
        true,
        record(json!({ "kind": "unavailable" })),
    );
    assert_eq!(changes.contents(&params(seq)).await.unwrap(), None);
}
