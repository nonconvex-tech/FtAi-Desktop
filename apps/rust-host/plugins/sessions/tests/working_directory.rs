//! 界面切换会话的工作目录（`ftaiSessions.setWorkingDirectory`，由 0.12 的 `setWorkingDirectory` 翻译）：
//! 会话写不了（另一个宿主正开着它）时 `not-live`。

mod common;

use common::{call, host, session};
use serde_json::json;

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
