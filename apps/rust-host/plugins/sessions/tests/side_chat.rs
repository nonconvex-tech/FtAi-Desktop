//! 侧聊（照 0.12 sessions.test.ts 的 side chats）：分叉失败时带上核心的错误码，什么都不记。

mod turns;

use serde_json::{Value, json};
use turns::harness;

#[tokio::test]
async fn forking_errors_carry_the_cores_codes() {
    let h = harness().await;
    let missing = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "nope" }))
        .await
        .unwrap_err();
    assert_eq!(missing["code"], "session/not-found");
    h.engine.create("blank", None).await.unwrap();
    let unavailable = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "blank" }))
        .await
        .unwrap_err();
    assert_eq!(unavailable["code"], "session/fork-unavailable");
    let bad = h
        .call(
            "ftaiSessions.forkSideChat",
            json!({ "sessionId": "blank", "atSeq": -1 }),
        )
        .await
        .unwrap_err();
    assert_eq!(bad["code"], "gateway/bad-request");
    // 失败的分叉什么都不记
    let listed = h
        .call("ftaiSessions.listSideChats", Value::Null)
        .await
        .unwrap();
    assert_eq!(listed, json!([]));
}
