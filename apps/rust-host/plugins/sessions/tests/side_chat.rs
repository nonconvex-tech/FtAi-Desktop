//! 侧聊（照 0.12 sessions.test.ts 的 side chats，并跑真的轮次）：分叉并记下起点、从侧聊再分叉沿用起点、清掉继承的 Goal、
//! 列出与 0.12 同格式的记录、侧聊里多一段说明，以及侧聊里 `send_file` 与 `chat_create` 被拒绝。新会话的 `agent/created`
//! 里已经查得到它是侧聊，被拒绝时撤掉记录。主对话自己是分叉出来的（编辑重发、从这里分叉）时，起点是这次分叉的标记。

mod turns;

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use ftai_agent::goal::GOALS;
use ftai_ext::{AgentCreated, AgentCreatedPoint};
use ftai_plugin_sessions::side_chat::{SIDE_CHAT_CONTEXT, SideChat};
use ftai_plugin_sessions::{FTAI_SESSIONS, SideChats};
use ftai_remote::RemoteError;
use serde_json::{Value, json};
use turns::{harness, request_text, tool_call, tool_results};

/// 会话里各次分叉写下的继承标记的 seq，从早到晚。
fn inherited_markers(events: &[Value]) -> Vec<u64> {
    events
        .iter()
        .filter(|event| event["type"] == "session/end-seed" && event["data"]["inherited"] == true)
        .map(|event| event["seq"].as_u64().unwrap())
        .collect()
}

/// 用户发来的消息的文字（不含运行环境等注入），只取 seq 在 `after` 之后的。
fn texts_after(events: &[Value], after: u64) -> Vec<String> {
    events
        .iter()
        .filter(|event| {
            event["seq"].as_u64().unwrap() > after
                && event["type"] == "user/message"
                && event["data"]["source"]["kind"] == "user"
        })
        .map(|event| {
            event["data"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        })
        .collect()
}

/// 最后一轮开始之前的位置：界面编辑重发最后一条消息时的分叉点。
fn before_last_turn(events: &[Value]) -> u64 {
    let start = events
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/start")
        .unwrap();
    start["seq"].as_u64().unwrap() - 1
}

/// 编辑重发主对话的最后一条消息：在那一轮开始之前分叉（核心的 `session.fork`），再在新会话里发改过的消息。
async fn edit_and_resend(h: &turns::Harness, session_id: &str, text: &str) -> String {
    let at = before_last_turn(&h.events(session_id));
    let forked = h
        .call(
            "session.fork",
            json!({ "sessionId": session_id, "atSeq": at }),
        )
        .await
        .unwrap();
    let id = forked["sessionId"].as_str().unwrap().to_owned();
    h.turn(&id, text, None).await;
    id
}

async fn fork_side_chat(h: &turns::Harness, params: Value) -> (String, u64) {
    let side = h.call("ftaiSessions.forkSideChat", params).await.unwrap();
    (
        side["sessionId"].as_str().unwrap().to_owned(),
        side["startSeq"].as_u64().unwrap(),
    )
}

/// 宿主重启后读出的侧聊记录（插件启动时同样打开这份存储）。
fn listed_after_restart(h: &turns::Harness) -> Vec<SideChat> {
    let mut listed = SideChats::open(&h.root).unwrap().list().unwrap();
    listed.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    listed
}

#[tokio::test]
async fn a_side_chat_is_forked_after_the_latest_turn_and_recorded_with_where_it_starts() {
    let h = harness().await;
    h.turn("main", "hello", Some("workspace-write")).await;
    let goals = h.app.context().get(GOALS).unwrap();
    let main = h.engine.session("main").unwrap().unwrap();
    goals.create(&main, "finish the report", None).unwrap();
    let sessions = h.app.context().get(FTAI_SESSIONS).unwrap();
    assert!(!sessions.is_side_chat("main"));

    let side = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "main" }))
        .await
        .unwrap();
    let side_id = side["sessionId"].as_str().unwrap().to_owned();
    let start_seq = inherited_markers(&h.events(&side_id))[0];
    assert_eq!(side, json!({ "sessionId": side_id, "startSeq": start_seq }));
    assert!(sessions.is_side_chat(&side_id));
    // 与 0.12 同一个文件、同样的格式
    let stored: Value = serde_json::from_str(
        &std::fs::read_to_string(h.root.join("storages").join("ftai_sessions.json")).unwrap(),
    )
    .unwrap();
    assert_eq!(
        stored["unit"],
        json!({ "name": "ftai_sessions", "version": 1 })
    );
    assert_eq!(
        stored["tables"]["side_chats"][&side_id],
        json!({ "startSeq": start_seq })
    );

    // 继承的 Goal 清掉了，主对话的还在
    let side = h.engine.session(&side_id).unwrap().unwrap();
    assert!(goals.get(&side).unwrap().is_none());
    assert!(goals.get(&main).unwrap().is_some());

    // 侧聊再分叉（编辑重发）：新会话仍是侧聊，起点沿用
    let at = h.events(&side_id).len() as u64 - 1;
    let again = h
        .call(
            "ftaiSessions.forkSideChat",
            json!({ "sessionId": side_id, "atSeq": at }),
        )
        .await
        .unwrap();
    assert_eq!(again["startSeq"], start_seq);
    assert!(sessions.is_side_chat(again["sessionId"].as_str().unwrap()));

    let listed = h
        .call("ftaiSessions.listSideChats", Value::Null)
        .await
        .unwrap();
    let mut ids: Vec<&str> = listed
        .as_array()
        .unwrap()
        .iter()
        .map(|chat| chat["sessionId"].as_str().unwrap())
        .collect();
    ids.sort();
    let mut expected = vec![side_id.as_str(), again["sessionId"].as_str().unwrap()];
    expected.sort();
    assert_eq!(ids, expected);
}

/// 侧聊在交出之前记下：新会话的 `agent/created` 里查得到它是侧聊（ACN 据此只读）；被拒绝时错误原样交回，记录撤掉。
#[tokio::test]
async fn side_chats_are_recorded_before_they_are_announced() {
    let h = harness().await;
    h.turn("main", "hello", Some("workspace-write")).await;
    let sessions = h.app.context().get(FTAI_SESSIONS).unwrap();
    let refuse = Arc::new(AtomicBool::new(true));
    let seen: Arc<Mutex<Vec<(String, bool)>>> = Arc::default();
    let (record, check, refusing) = (seen.clone(), sessions.clone(), refuse.clone());
    h.app
        .context()
        .on::<AgentCreatedPoint, _, _>(move |input: AgentCreated| {
            let id = input.agent.id;
            record
                .lock()
                .unwrap()
                .push((id.clone(), check.is_side_chat(&id)));
            let refused = refusing
                .load(Ordering::SeqCst)
                .then(|| RemoteError::new("team_inbox_pending", "the team draft is not ready"));
            async move { refused.map_or(Ok(()), Err) }
        });

    let refused = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "main" }))
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "team_inbox_pending");
    let (refused_id, was_side_chat) = seen.lock().unwrap()[0].clone();
    assert!(was_side_chat);
    assert!(!sessions.is_side_chat(&refused_id));
    assert!(h.engine.live(&refused_id).is_none());
    let listed = h
        .call("ftaiSessions.listSideChats", Value::Null)
        .await
        .unwrap();
    assert_eq!(listed, json!([]));

    refuse.store(false, Ordering::SeqCst);
    let side = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "main" }))
        .await
        .unwrap();
    let side_id = side["sessionId"].as_str().unwrap().to_owned();
    assert_eq!(seen.lock().unwrap()[1], (side_id.clone(), true));
    assert!(sessions.is_side_chat(&side_id));
}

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

#[tokio::test]
async fn the_side_chat_gets_its_note_and_cannot_send_files_or_create_chats() {
    let h = harness().await;
    h.turn("main", "hello", Some("workspace-write")).await;
    let side = h
        .call("ftaiSessions.forkSideChat", json!({ "sessionId": "main" }))
        .await
        .unwrap();
    let side_id = side["sessionId"].as_str().unwrap();

    h.reply(tool_call(
        "c1",
        "send_file",
        json!({ "paths": [h.root.join("storages").join("ftai_sessions.json")] }),
    ));
    h.reply(tool_call(
        "c2",
        "chat_create",
        json!({ "prompt": "start over" }),
    ));
    h.reply(tool_call(
        "c3",
        "present",
        json!({ "files": [{ "path": h.root.join("storages").join("ftai_sessions.json") }] }),
    ));
    let events = h.turn(side_id, "in the side chat", None).await;
    let results = tool_results(&events);
    assert_eq!(
        results[0]["message"]["content"][0]["text"],
        "Error: send_file is not available in a side chat"
    );
    assert_eq!(
        results[1]["message"]["content"][0]["text"],
        "Error: chat_create is not available in a side chat"
    );
    assert_eq!(
        results[2]["message"]["content"][0]["text"],
        "Error: present is not available in a side chat"
    );
    assert!(
        results
            .iter()
            .all(|result| result["message"]["isError"] == true)
    );

    // 说明只在侧聊的请求里
    let requests = h.gateway.requests.lock().unwrap().clone();
    let first_line = SIDE_CHAT_CONTEXT.lines().next().unwrap();
    assert!(!request_text(&requests[0]).contains(first_line));
    assert!(request_text(requests.last().unwrap()).contains(first_line));
    h.turn("main", "back in main", None).await;
    let requests = h.gateway.requests.lock().unwrap().clone();
    assert!(!request_text(requests.last().unwrap()).contains(first_line));
}

/// 编辑重发得到的主对话里已经有一个继承标记（那次分叉的），从它开的侧聊起点是自己这次分叉的标记，侧聊只
/// 显示自己的轮次，模型仍看得到继承的背景。
#[tokio::test]
async fn a_side_chat_of_an_edited_main_chat_starts_at_its_own_fork() {
    let h = harness().await;
    h.turn("main", "F55_BASE", Some("workspace-write")).await;
    let edited = edit_and_resend(&h, "main", "F55_EDIT").await;
    let (side_id, start_seq) = fork_side_chat(&h, json!({ "sessionId": edited })).await;

    let markers = inherited_markers(&h.events(&side_id));
    assert_eq!(markers.len(), 2, "the edit's marker and this fork's");
    assert_eq!(start_seq, markers[1]);
    h.turn(&side_id, "F55_SIDE", None).await;
    let events = h.events(&side_id);
    assert_eq!(texts_after(&events, start_seq), ["F55_SIDE"]);
    // 模型的上下文从会话日志重建，继承的那一轮仍在
    let requests = h.gateway.requests.lock().unwrap().clone();
    let last = request_text(requests.last().unwrap());
    assert!(last.contains("F55_EDIT") && last.contains("F55_SIDE"));
    assert!(!last.contains("F55_BASE"));

    assert_eq!(
        listed_after_restart(&h),
        [SideChat {
            session_id: side_id,
            start_seq,
        }]
    );
}

/// 「从这里分叉」连着分叉两次之后开侧聊：新会话里三个继承标记，起点是最后这次的。
#[tokio::test]
async fn a_side_chat_of_a_twice_forked_main_chat_starts_at_its_own_fork() {
    let h = harness().await;
    h.turn("main", "first", Some("workspace-write")).await;
    let mut source = "main".to_owned();
    for text in ["second", "third"] {
        let forked = h
            .call("session.fork", json!({ "sessionId": source }))
            .await
            .unwrap();
        source = forked["sessionId"].as_str().unwrap().to_owned();
        h.turn(&source, text, None).await;
    }
    let (side_id, start_seq) = fork_side_chat(&h, json!({ "sessionId": source })).await;
    let markers = inherited_markers(&h.events(&side_id));
    assert_eq!(markers.len(), 3);
    assert_eq!(start_seq, markers[2]);
    h.turn(&side_id, "in the side chat", None).await;
    let events = h.events(&side_id);
    assert_eq!(texts_after(&events, start_seq), ["in the side chat"]);
    assert_eq!(
        texts_after(&events, 0),
        ["first", "second", "third", "in the side chat"]
    );
}

/// 侧聊里编辑重发与再分叉：新会话里的标记更多了，起点仍沿用原侧聊的（不取第一个，也不取最后一个）；归档之后记录
/// 照旧，重启后读出的起点不变。
#[tokio::test]
async fn side_chats_forked_from_a_side_chat_keep_its_start() {
    let h = harness().await;
    h.turn("main", "F55_BASE", Some("workspace-write")).await;
    let edited = edit_and_resend(&h, "main", "F55_EDIT").await;
    let (side_id, start_seq) = fork_side_chat(&h, json!({ "sessionId": edited })).await;
    h.turn(&side_id, "F55_SIDE", None).await;

    // 编辑重发侧聊里的消息：在侧聊自己那一轮开始之前分叉
    let at = before_last_turn(&h.events(&side_id));
    let (resent, resent_start) =
        fork_side_chat(&h, json!({ "sessionId": side_id, "atSeq": at })).await;
    assert_eq!(resent_start, start_seq);
    assert_eq!(inherited_markers(&h.events(&resent)).len(), 3);
    h.turn(&resent, "F55_SIDE_EDIT", None).await;
    assert_eq!(
        texts_after(&h.events(&resent), start_seq),
        ["F55_SIDE_EDIT"]
    );

    // 侧聊里「从这里分叉」（最近一轮完成之后）
    let (again, again_start) = fork_side_chat(&h, json!({ "sessionId": resent })).await;
    assert_eq!(again_start, start_seq);
    assert_eq!(inherited_markers(&h.events(&again)).len(), 4);
    assert_eq!(texts_after(&h.events(&again), start_seq), ["F55_SIDE_EDIT"]);

    let archived = h
        .call(
            "workspace.archiveSession",
            json!({ "sessionId": side_id, "stopActivity": true }),
        )
        .await
        .unwrap();
    assert!(
        archived["archivedSessionIds"]
            .as_array()
            .unwrap()
            .contains(&json!(side_id))
    );
    let sessions = h.app.context().get(FTAI_SESSIONS).unwrap();
    assert!(sessions.is_side_chat(&side_id));
    let mut expected: Vec<SideChat> = [side_id, resent, again]
        .into_iter()
        .map(|session_id| SideChat {
            session_id,
            start_seq,
        })
        .collect();
    expected.sort_by(|a, b| a.session_id.cmp(&b.session_id));
    assert_eq!(listed_after_restart(&h), expected);
}
