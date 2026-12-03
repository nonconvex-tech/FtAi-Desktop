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

/// 删除主对话时，挂在它名下的全部侧聊（含侧聊再分叉出的多级侧聊）一并从磁盘和侧聊表永久删除；
/// 而用户独立分叉出的普通对话及其自己的侧聊保持完好。
#[tokio::test]
async fn deleting_main_session_cascades_to_side_chats_only() {
    let h = harness().await;
    h.reply("first reply".into());
    h.turn("main", "hello", Some("workspace-write")).await;

    // 主对话分叉出一个侧聊 s1，再从 s1 跑一轮并分叉出二级侧聊 s2
    let side1 = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "main" }))
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    h.reply("side1 reply".into());
    h.turn(&side1, "side q", None).await;
    let side2 = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": side1 }))
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    // 从主对话分叉出一条独立用户对话 user_fork，并给 user_fork 开一条自己的侧聊 keep_side
    let user_fork = h
        .call("session.fork", json!({ "sessionId": "main" }))
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();
    let keep_side = h
        .call(
            "ftaiSessions.forkSideChat",
            json!({ "sessionId": user_fork }),
        )
        .await
        .unwrap()["sessionId"]
        .as_str()
        .unwrap()
        .to_owned();

    h.engine.delete_session("main", true).await.unwrap();

    let store = ftai_session::SessionStore::new(h.engine.data_home());
    assert!(store.find("main").is_none());
    assert!(
        store.find(&side1).is_none(),
        "direct side chat must be deleted"
    );
    assert!(
        store.find(&side2).is_none(),
        "nested side chat must be deleted"
    );
    assert!(
        store.find(&user_fork).is_some(),
        "independent user fork must remain intact"
    );
    assert!(
        store.find(&keep_side).is_some(),
        "side chat of independent user fork must remain intact"
    );

    let remaining = h
        .call("ftaiSessions.listSideChats", Value::Null)
        .await
        .unwrap();
    let ids: Vec<&str> = remaining
        .as_array()
        .unwrap()
        .iter()
        .map(|row| row["sessionId"].as_str().unwrap())
        .collect();
    assert_eq!(ids, vec![keep_side.as_str()]);
}
