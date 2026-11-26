//! 界面切换会话的工作目录（`ftaiSessions.setWorkingDirectory`，由 0.12 的 `setWorkingDirectory` 翻译）：换到已有的目录、
//! 记进会话；会话不存在或写不了（另一个宿主正开着它）时 `not-live`；目录不对时 `invalid-directory`，说明放进 data。

mod common;

use std::path::Path;

use common::{call, host, session};
use ftai_agent::remote::ENGINE;
use serde_json::json;

#[tokio::test]
async fn switching_records_the_canonical_directory_and_refuses_missing_sessions_and_directories() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    let (project, worktree) = (home.join("project"), home.join("worktree"));
    std::fs::create_dir(&project).unwrap();
    std::fs::create_dir(&worktree).unwrap();
    drop(session(&home, "s1", &project));
    let (app, remote) = host(&home).await;
    let set = |session_id: &str, path: &Path| json!({ "sessionId": session_id, "path": path.to_string_lossy() });

    // 换到已有的目录：返回规范化的路径，记进会话（还没发送过的会话也能换）
    assert_eq!(
        call(
            &remote,
            "ftaiSessions.setWorkingDirectory",
            set("s1", &worktree.join("."))
        )
        .await,
        Ok(json!(worktree))
    );
    let engine = app.context().get(ENGINE).unwrap();
    let live = engine.session("s1").unwrap().unwrap();
    assert_eq!(engine.working_directory(&live), worktree);

    // 目录不对：说明放进 data
    let missing = home.join("missing");
    let error = call(
        &remote,
        "ftaiSessions.setWorkingDirectory",
        set("s1", &missing),
    )
    .await
    .unwrap_err();
    assert_eq!(error["code"], "ftai-sessions/invalid-directory");
    assert_eq!(error["details"]["message"], error["message"]);
    assert!(
        error["message"]
            .as_str()
            .unwrap()
            .contains("does not exist")
    );
    assert_eq!(engine.working_directory(&live), worktree);

    // 会话不存在
    let error = call(
        &remote,
        "ftaiSessions.setWorkingDirectory",
        set("nobody", &project),
    )
    .await
    .unwrap_err();
    assert_eq!(error["code"], "ftai-sessions/not-live");
}

#[tokio::test]
async fn a_session_another_host_holds_open_is_not_live() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    let project = home.join("project");
    std::fs::create_dir(&project).unwrap();
    // 写句柄留着：另一个宿主（0.12）正开着这个会话
    let _held = session(&home, "held", &project);
    let (_app, remote) = host(&home).await;
    let error = call(
        &remote,
        "ftaiSessions.setWorkingDirectory",
        json!({ "sessionId": "held", "path": home }),
    )
    .await
    .unwrap_err();
    assert_eq!(error["code"], "ftai-sessions/not-live");
}
