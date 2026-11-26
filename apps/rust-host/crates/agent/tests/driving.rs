//! 给 TS 插件驱动 agent 的服务（`agents`、`turn`）在宿主一侧的语义：持有与卸下、`agent/created` 的时机、状态与收件箱的通知。
//! 跨进程的全流程在 plugin-host 的 conformance.rs（外部插件经公开 SDK 驱动）。

use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_agent::catalog::{APP_RECORD, SessionApp};
use ftai_agent::engine::{Engine, IDLE_UNLOAD};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AGENT_DEFAULT_MODEL_API, AGENTS_API, AgentCreated, AgentCreatedPoint, AgentInboxChange,
    AgentInboxClaimed, AgentInboxClaimedPoint, AgentInboxDiscarded, AgentInboxInserted,
    AgentOptions, AgentSource, AgentStatus, AgentStatusChange, AgentStatusPoint, ApiError, Caller,
    CancelOptions, CreateAgent, InboxTarget, MaintenanceSignal, PreStep, PreStepDecision,
    PreStepPoint, ResumeAgent, SessionEventNotice, SessionEventPoint, TURN_API, UserContent,
    UserMessage, UserRole,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::{Event, Header, SessionStore, now_millis};
use futures::StreamExt;
use serde_json::{Value, json};

/// 只有 Agent 核心的宿主：没有模型路由，发出的消息这一轮以错误结束，这里不关心回复。
async fn engine(home: &Path) -> (App, Arc<Engine>) {
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: home.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.compose(&[("agent", Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

fn caller() -> Caller {
    Caller {
        plugin: Some("probe".to_owned()),
        first_party: false,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
    }
}

fn message(id: &str) -> UserMessage {
    UserMessage {
        content: vec![UserContent::Text {
            text: id.to_owned(),
        }],
        source: json!({ "kind": "probe" }),
        role: UserRole::User,
        id: id.to_owned(),
    }
}

fn code(error: anyhow::Error) -> &'static str {
    error.downcast::<ApiError>().unwrap().code
}

async fn create(app: &App, id: &str, parent: Option<&str>) -> anyhow::Result<ftai_ext::AgentRef> {
    let agents = app.context().get(AGENTS_API).unwrap();
    agents
        .create(
            &caller(),
            CreateAgent {
                session_id: Some(id.to_owned()),
                parent_agent: parent.map(str::to_owned),
                ..CreateAgent::default()
            },
        )
        .await
}

/// 等分发任务把通知发完：同一个会话的通知按顺序，后面这个到了前面的都到了。
async fn settle() {
    tokio::time::sleep(Duration::from_millis(50)).await;
}

#[tokio::test]
async fn held_agents_are_not_unloaded_until_disposed() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    create(&app, "session-held", None).await.unwrap();
    let later = Instant::now() + IDLE_UNLOAD * 2;
    assert!(engine.unload_idle(later).is_empty());
    assert!(engine.live("session-held").is_some());
    // 放手之后不等空闲时长，下一次核对就卸下
    let agents = app.context().get(AGENTS_API).unwrap();
    agents
        .dispose(&caller(), "session-held".to_owned())
        .await
        .unwrap();
    assert_eq!(engine.unload_idle(later), ["session-held"]);
    assert!(engine.live("session-held").is_none());
}

#[tokio::test]
async fn plugin_process_exit_releases_held_agents() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    create(&app, "session-held", None).await.unwrap();
    engine.release_plugin_agents();
    assert_eq!(
        engine.unload_idle(Instant::now() + IDLE_UNLOAD * 2),
        ["session-held"]
    );
}

#[tokio::test]
async fn create_refuses_existing_ids_and_rolls_back_a_refused_agent() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    create(&app, "session-one", None).await.unwrap();
    assert_eq!(
        code(create(&app, "session-one", None).await.unwrap_err()),
        "agent/session-exists"
    );

    // agent/created 拒绝：不建，不再持有
    let listener = app.context().child("refuse");
    listener.on::<AgentCreatedPoint, _, _>(|_: AgentCreated| async {
        Err(RemoteError::new("probe/refused", "no"))
    });
    assert!(create(&app, "session-two", None).await.is_err());
    assert!(engine.live("session-two").is_none());
    assert!(!engine.plugin_agents_held("session-two"));
}

/// 要的模型路由没有：插件拿到的错误码与原因同宿主协议上的，不是笼统的 `failed`；会话不建。
#[tokio::test]
async fn create_reports_a_missing_route_with_its_reason() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    app.context()
        .get(LLM)
        .unwrap()
        .set_missing("absent", Some("signed-out"));
    let agents = app.context().get(AGENTS_API).unwrap();
    let refused = agents
        .create(
            &caller(),
            CreateAgent {
                session_id: Some("session-absent".to_owned()),
                agent_options: Some(AgentOptions {
                    provider: Some("absent".to_owned()),
                    model: Some("m".to_owned()),
                    ..AgentOptions::default()
                }),
                ..CreateAgent::default()
            },
        )
        .await
        .unwrap_err()
        .downcast::<ApiError>()
        .unwrap();
    assert_eq!(refused.code, "llm/provider-unavailable");
    assert_eq!(
        refused.details,
        Some(json!({ "provider": "absent", "reason": "signed-out" }))
    );
    assert!(engine.live("session-absent").is_none());
}

#[tokio::test]
async fn resume_announces_once_and_reports_a_refusal() {
    let home = tempfile::tempdir().unwrap();
    // 磁盘上有一个之前留下的会话
    let store = SessionStore::new(home.path());
    let header = Header::new("session-old", now_millis(), Some("/tmp"));
    let mut writer = store.create_writer(header).unwrap();
    writer
        .append(vec![Event::new("session/start-marker", json!({}))])
        .unwrap();
    drop(writer);

    let (app, engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    let missing = agents
        .resume(
            &caller(),
            ResumeAgent {
                resume_session_id: "session-missing".to_owned(),
                ..ResumeAgent::default()
            },
        )
        .await;
    assert_eq!(code(missing.unwrap_err()), "agent/session-not-found");

    let seen = Arc::new(Mutex::new(Vec::new()));
    let refuse = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let listener = app.context().child("seen");
    let (noted, refusing) = (seen.clone(), refuse.clone());
    listener.on::<AgentCreatedPoint, _, _>(move |created: AgentCreated| {
        noted.lock().unwrap().push(created.source);
        let refused = refusing.load(std::sync::atomic::Ordering::Relaxed);
        async move {
            if refused {
                Err(RemoteError::new("probe/refused", "no"))
            } else {
                Ok(())
            }
        }
    });
    let options = || ResumeAgent {
        resume_session_id: "session-old".to_owned(),
        ..ResumeAgent::default()
    };
    assert!(agents.resume(&caller(), options()).await.is_err());
    assert!(!engine.plugin_agents_held("session-old"));
    // 拒绝之后下一次再发；发过之后不再发
    refuse.store(false, std::sync::atomic::Ordering::Relaxed);
    agents.resume(&caller(), options()).await.unwrap();
    agents.resume(&caller(), options()).await.unwrap();
    assert_eq!(
        *seen.lock().unwrap(),
        [AgentSource::Resume, AgentSource::Resume]
    );
    assert!(engine.plugin_agents_held("session-old"));
}

#[tokio::test]
async fn ownership_decides_roots_and_cascades_on_dispose() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    create(&app, "session-parent", None).await.unwrap();
    create(&app, "session-child", Some("session-parent"))
        .await
        .unwrap();
    let ids = |refs: Vec<ftai_ext::AgentRef>| -> Vec<String> {
        refs.into_iter().map(|agent| agent.id).collect()
    };
    assert_eq!(
        ids(agents.list(&caller()).await.unwrap()).len(),
        2,
        "both are live"
    );
    assert_eq!(
        ids(agents.roots(&caller()).await.unwrap()),
        ["session-parent"]
    );
    let owned = |child: &str, owner: &str| {
        agents.is_owned_by(&caller(), child.to_owned(), owner.to_owned())
    };
    assert!(owned("session-child", "session-parent").await.unwrap());
    assert!(!owned("session-parent", "session-child").await.unwrap());
    agents
        .dispose(&caller(), "session-parent".to_owned())
        .await
        .unwrap();
    assert!(!engine.plugin_agents_held("session-child"));
}

#[tokio::test]
async fn inbox_changes_are_recorded_and_announced() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    let inserted = Arc::new(Mutex::new(Vec::new()));
    let discarded = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("inbox");
    let noted = inserted.clone();
    listener.on::<AgentInboxInserted, _, _>(move |change: AgentInboxChange| {
        noted.lock().unwrap().push(change.message["id"].clone());
        async {}
    });
    let noted = discarded.clone();
    listener.on::<AgentInboxDiscarded, _, _>(move |change: AgentInboxChange| {
        noted.lock().unwrap().push(change.message["id"].clone());
        async {}
    });
    listener.on::<AgentInboxClaimedPoint, _, _>(|_: AgentInboxClaimed| async {
        panic!("nothing is claimed here")
    });
    create(&app, "session-inbox", None).await.unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    let id = || "session-inbox".to_owned();

    // 不唤醒：只进清单，不开始运行
    turn.send(&caller(), id(), message("a"), InboxTarget::NextStep, false)
        .await
        .unwrap();
    assert_eq!(
        turn.status(&caller(), id()).await.unwrap(),
        AgentStatus::Idle
    );
    assert_eq!(
        turn.inbox(&caller(), id()).await.unwrap().next_step.len(),
        1
    );
    // 同数组的 splice：负的 start 从末尾算
    turn.splice_inbox(
        &caller(),
        id(),
        InboxTarget::NextTurn,
        0,
        0,
        vec![message("b"), message("c")],
    )
    .await
    .unwrap();
    let removed = turn
        .splice_inbox(&caller(), id(), InboxTarget::NextTurn, -1, 1, Vec::new())
        .await
        .unwrap();
    assert_eq!(removed[0]["id"], "c");
    // 原地替换不算丢弃也不算认领
    assert!(
        turn.replace_in_inbox(&caller(), id(), "b".to_owned(), message("d"))
            .await
            .unwrap()
    );
    assert!(
        !turn
            .replace_in_inbox(&caller(), id(), "b".to_owned(), message("e"))
            .await
            .unwrap()
    );
    assert!(
        turn.remove_from_inbox(&caller(), id(), "a".to_owned())
            .await
            .unwrap()
    );
    turn.clear_inbox(&caller(), id()).await.unwrap();
    let inbox = turn.inbox(&caller(), id()).await.unwrap();
    assert!(inbox.next_turn.is_empty() && inbox.next_step.is_empty());
    settle().await;
    assert_eq!(*inserted.lock().unwrap(), ["a", "b", "c", "d"]);
    assert_eq!(*discarded.lock().unwrap(), ["c", "a", "d"]);

    // 附带不存在的附件的消息不进清单：写进去之后的请求都读不出来
    let forged = UserMessage {
        content: vec![UserContent::File {
            attachment: ftai_ext::FileRef {
                attachment_id: "sha256:0000".to_owned(),
                name: "x".to_owned(),
                bytes: 1,
            },
        }],
        ..message("forged")
    };
    let refused = turn
        .send(&caller(), id(), forged, InboxTarget::NextTurn, false)
        .await;
    assert!(refused.is_err());
    assert!(
        turn.inbox(&caller(), id())
            .await
            .unwrap()
            .next_turn
            .is_empty()
    );
    assert!(engine.live("session-inbox").is_some());
}

#[tokio::test]
async fn maintenance_holds_the_agent_without_reporting_it_running() {
    let home = tempfile::tempdir().unwrap();
    let (app, _engine) = engine(home.path()).await;
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("status");
    let noted = statuses.clone();
    listener.on::<AgentStatusPoint, _, _>(move |change: AgentStatusChange| {
        noted.lock().unwrap().push(change.status);
        async {}
    });
    create(&app, "session-kept", None).await.unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    let id = || "session-kept".to_owned();
    let mut held = turn.maintain(&caller(), id());
    assert_eq!(
        held.next().await.unwrap().unwrap(),
        MaintenanceSignal::Started
    );
    // 再占报错；状态仍是空闲
    let mut second = turn.maintain(&caller(), id());
    assert_eq!(
        code(second.next().await.unwrap().unwrap_err()),
        "agent/busy"
    );
    assert!(second.next().await.is_none());
    assert_eq!(
        turn.status(&caller(), id()).await.unwrap(),
        AgentStatus::Idle
    );
    // 取消：流给出一条 cancelled，继续占着，直到丢掉流
    turn.cancel(
        &caller(),
        id(),
        ftai_ext::AgentCancelCause::User,
        Some(ftai_ext::CancelOptions {
            keep_inbox: Some(true),
        }),
    )
    .await
    .unwrap();
    assert_eq!(
        held.next().await.unwrap().unwrap(),
        MaintenanceSignal::Cancelled
    );
    let mut third = turn.maintain(&caller(), id());
    assert_eq!(code(third.next().await.unwrap().unwrap_err()), "agent/busy");
    drop(held);
    let mut fourth = turn.maintain(&caller(), id());
    assert_eq!(
        fourth.next().await.unwrap().unwrap(),
        MaintenanceSignal::Started
    );
    settle().await;
    assert!(statuses.lock().unwrap().is_empty());
}

#[tokio::test]
async fn when_idle_and_status_follow_a_turn() {
    let home = tempfile::tempdir().unwrap();
    let (app, _engine) = engine(home.path()).await;
    let statuses = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("status");
    let noted = statuses.clone();
    listener.on::<AgentStatusPoint, _, _>(move |change: AgentStatusChange| {
        noted.lock().unwrap().push(change.status);
        async {}
    });
    create(&app, "session-run", None).await.unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    let id = || "session-run".to_owned();
    // 没有路由：这一轮以错误结束，但照样跑起来、回到空闲
    turn.send(&caller(), id(), message("go"), InboxTarget::NextTurn, true)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), turn.when_idle(&caller(), id()))
        .await
        .unwrap()
        .unwrap();
    settle().await;
    assert_eq!(
        *statuses.lock().unwrap(),
        [AgentStatus::Running, AgentStatus::Idle]
    );
}

/// 外部驱动等到空闲后就读这一轮的结局：答复不能抢在 `turn/end` 的通知前面（事件走分发任务，不在会话锁里发）。
#[tokio::test]
async fn when_idle_answers_after_the_turn_end_notice() {
    let home = tempfile::tempdir().unwrap();
    let (app, _engine) = engine(home.path()).await;
    let kinds = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("events");
    let noted = kinds.clone();
    listener.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
        let kind = notice.event["type"].as_str().unwrap_or_default().to_owned();
        let noted = noted.clone();
        async move {
            // 监听者慢一点时也一样
            tokio::time::sleep(Duration::from_millis(5)).await;
            noted.lock().unwrap().push(kind);
        }
    });
    create(&app, "session-order", None).await.unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    let id = || "session-order".to_owned();
    turn.send(&caller(), id(), message("go"), InboxTarget::NextTurn, true)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), turn.when_idle(&caller(), id()))
        .await
        .unwrap()
        .unwrap();
    assert!(kinds.lock().unwrap().iter().any(|kind| kind == "turn/end"));
}

#[tokio::test]
async fn agent_options_stay_process_local_and_default_model_is_explicit() {
    let home = tempfile::tempdir().unwrap();
    let (app, _engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    // 没有这条路由时不建
    let unavailable = agents
        .create(
            &caller(),
            CreateAgent {
                agent_options: Some(AgentOptions {
                    provider: Some("nope".to_owned()),
                    model: Some("nope".to_owned()),
                    ..AgentOptions::default()
                }),
                ..CreateAgent::default()
            },
        )
        .await;
    assert!(unavailable.is_err());
    let half = agents
        .create(
            &caller(),
            CreateAgent {
                agent_options: Some(AgentOptions {
                    provider: Some("nope".to_owned()),
                    ..AgentOptions::default()
                }),
                ..CreateAgent::default()
            },
        )
        .await;
    assert_eq!(code(half.unwrap_err()), "invalid_params");
    let created = agents
        .create(
            &caller(),
            CreateAgent {
                agent_options: Some(AgentOptions {
                    max_tokens: Some(100),
                    ..AgentOptions::default()
                }),
                ..CreateAgent::default()
            },
        )
        .await
        .unwrap();
    assert_eq!(
        turn.options(&caller(), created.id)
            .await
            .unwrap()
            .max_tokens,
        Some(100)
    );
    let model = app.context().get(AGENT_DEFAULT_MODEL_API).unwrap();
    assert_eq!(model.current_selection(&caller()).await.unwrap(), None);
}

#[tokio::test]
async fn when_idle_waits_through_a_driver_restart() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    create(&app, "session-restart", None).await.unwrap();
    let turn = app.context().get(TURN_API).unwrap();
    let id = || "session-restart".to_owned();
    // 维护期间发送：放开后驱动接着跑。放开的通知与接着跑之间，等待方不能把它当成空闲
    let mut held = turn.maintain(&caller(), id());
    held.next().await.unwrap().unwrap();
    turn.send(&caller(), id(), message("go"), InboxTarget::NextTurn, true)
        .await
        .unwrap();
    drop(held);
    tokio::time::timeout(Duration::from_secs(10), turn.when_idle(&caller(), id()))
        .await
        .unwrap()
        .unwrap();
    let session = engine.live("session-restart").unwrap();
    assert!(!session.running());
    assert!(
        session
            .events_json()
            .iter()
            .any(|event| event["type"] == "turn/end"),
        "the queued input ran before when_idle returned"
    );
}

#[tokio::test]
async fn ownership_cannot_form_a_cycle() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    assert_eq!(
        code(
            create(&app, "session-self", Some("session-self"))
                .await
                .unwrap_err()
        ),
        "invalid_params"
    );
    create(&app, "session-a", None).await.unwrap();
    create(&app, "session-b", Some("session-a")).await.unwrap();
    let cycle = agents
        .resume(
            &caller(),
            ResumeAgent {
                resume_session_id: "session-a".to_owned(),
                parent_agent: Some("session-b".to_owned()),
                ..ResumeAgent::default()
            },
        )
        .await;
    assert_eq!(code(cycle.unwrap_err()), "invalid_params");
    // 失败不影响原来的持有；放手沿持有关系走完
    assert!(engine.plugin_agents_held("session-a"));
    agents
        .dispose(&caller(), "session-a".to_owned())
        .await
        .unwrap();
    assert!(!engine.plugin_agents_held("session-b"));
}

#[tokio::test]
async fn a_cancelled_resume_announces_again() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    let header = Header::new("session-old", now_millis(), Some("/tmp"));
    let mut writer = store.create_writer(header).unwrap();
    writer
        .append(vec![Event::new("session/start-marker", json!({}))])
        .unwrap();
    drop(writer);
    let (app, engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    let calls = Arc::new(Mutex::new(0));
    let listener = app.context().child("slow");
    let counted = calls.clone();
    listener.on::<AgentCreatedPoint, _, _>(move |_: AgentCreated| {
        let first = {
            let mut calls = counted.lock().unwrap();
            *calls += 1;
            *calls == 1
        };
        async move {
            if first {
                std::future::pending::<()>().await;
            }
            Ok(())
        }
    });
    let options = || ResumeAgent {
        resume_session_id: "session-old".to_owned(),
        ..ResumeAgent::default()
    };
    // 第一次在等监听者时被取消（插件的 signal 让宿主丢掉这次调用）
    let cancelled = tokio::time::timeout(
        Duration::from_millis(50),
        agents.resume(&caller(), options()),
    );
    assert!(cancelled.await.is_err());
    assert!(!engine.plugin_agents_held("session-old"));
    agents.resume(&caller(), options()).await.unwrap();
    assert_eq!(*calls.lock().unwrap(), 2);
}

#[tokio::test]
async fn cancelling_without_keeping_the_inbox_drops_claimed_input_too() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    let started = Arc::new(tokio::sync::Notify::new());
    let listener = app.context().child("stuck");
    let notify = started.clone();
    listener.on_waterfall::<PreStepPoint, _, _>(move |_: PreStep, _next| {
        let notify = notify.clone();
        async move {
            notify.notify_one();
            std::future::pending::<PreStepDecision>().await
        }
    });
    let turn = app.context().get(TURN_API).unwrap();
    for (id, keep) in [("session-keep", true), ("session-drop", false)] {
        create(&app, id, None).await.unwrap();
        turn.send(
            &caller(),
            id.to_owned(),
            message("input"),
            InboxTarget::NextTurn,
            true,
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), started.notified())
            .await
            .unwrap();
        turn.cancel(
            &caller(),
            id.to_owned(),
            ftai_ext::AgentCancelCause::User,
            Some(CancelOptions {
                keep_inbox: Some(keep),
            }),
        )
        .await
        .unwrap();
        tokio::time::timeout(
            Duration::from_secs(10),
            turn.when_idle(&caller(), id.to_owned()),
        )
        .await
        .unwrap()
        .unwrap();
        let session = engine.live(id).unwrap();
        // 留着收件箱时认领的输入放回队列；不留时不放回
        assert_eq!(session.inbox().next_turn.len(), usize::from(keep), "{id}");
    }
}

#[tokio::test]
async fn inherited_input_is_not_announced_as_this_agents_inbox() {
    let home = tempfile::tempdir().unwrap();
    let cwd = home.path().to_string_lossy().into_owned();
    // 来源会话排过一条、这一轮认领了，又排着一条：分叉继承这些记录，撤掉还排着的
    let mut writer = SessionStore::new(home.path())
        .create_writer(Header::new("source", now_millis(), Some(&cwd)))
        .unwrap();
    let queued = |id: &str| serde_json::to_value(message(id)).unwrap();
    writer
        .append(vec![
            Event::new(
                "agent/inbox/spliced",
                json!({ "target": "next-turn", "start": 0, "inserted": [queued("old-claimed")] }),
            ),
            Event::new("turn/start", json!({ "turn": 1 })),
            Event::new(
                "agent/inbox/spliced",
                json!({ "target": "next-turn", "start": 0, "removedCount": 1, "inserted": [] }),
            ),
            Event::new(
                "turn/end",
                json!({ "turn": 1, "reason": { "kind": "completed" } }),
            ),
            Event::new(
                "agent/inbox/spliced",
                json!({ "target": "next-turn", "start": 0, "inserted": [queued("old-pending")] }),
            ),
        ])
        .unwrap();
    drop(writer);

    let (app, engine) = engine(home.path()).await;
    let notices = Arc::new(Mutex::new(Vec::new()));
    let listener = app.context().child("inbox");
    let noted = notices.clone();
    listener.on::<AgentInboxInserted, _, _>(move |change: AgentInboxChange| {
        noted.lock().unwrap().push(format!(
            "{} inserted {}",
            change.agent.id,
            change.message["id"].as_str().unwrap()
        ));
        async {}
    });
    let noted = notices.clone();
    listener.on::<AgentInboxDiscarded, _, _>(move |change: AgentInboxChange| {
        noted.lock().unwrap().push(format!(
            "{} discarded {}",
            change.agent.id,
            change.message["id"].as_str().unwrap()
        ));
        async {}
    });
    let noted = notices.clone();
    listener.on::<AgentInboxClaimedPoint, _, _>(move |change: AgentInboxClaimed| {
        noted.lock().unwrap().push(format!(
            "{} claimed {}",
            change.agent.id,
            change.message["id"].as_str().unwrap()
        ));
        async {}
    });

    let forked = ftai_agent::fork::fork(&engine, "source", None)
        .await
        .unwrap();
    // 第一次写时种子才落盘，与这次放进去的消息前后记下：通知只有后者
    let turn = app.context().get(TURN_API).unwrap();
    turn.send(
        &caller(),
        forked.id.clone(),
        message("new"),
        InboxTarget::NextStep,
        false,
    )
    .await
    .unwrap();
    assert!(
        turn.remove_from_inbox(&caller(), forked.id.clone(), "new".to_owned())
            .await
            .unwrap()
    );
    settle().await;
    assert_eq!(
        *notices.lock().unwrap(),
        [
            format!("{} inserted new", forked.id),
            format!("{} discarded new", forked.id),
        ]
    );
}

#[tokio::test]
async fn subagent_inbox_writes_and_empty_prepare_give_stable_codes() {
    let home = tempfile::tempdir().unwrap();
    let store = SessionStore::new(home.path());
    let mut header = Header::new("session-child", now_millis(), Some("/tmp"));
    header.origin = Some("subagent".to_owned());
    let mut writer = store.create_writer(header).unwrap();
    writer
        .append(vec![Event::new("session/start-marker", json!({}))])
        .unwrap();
    drop(writer);

    let (app, engine) = engine(home.path()).await;
    let turn = app.context().get(TURN_API).unwrap();
    let error = turn
        .send(
            &caller(),
            "session-child".to_owned(),
            message("m"),
            InboxTarget::NextStep,
            false,
        )
        .await
        .unwrap_err();
    // 子 agent 的收件箱只经父会话写：给稳定的错误码，不是没有码的自然语言错误
    assert_eq!(code(error), "agent/subagent-session");

    // 空 id 在 prepare 就拦下（同 agents.create），不留下活的会话
    let error = engine
        .prepare_session(Some(String::new()), None)
        .unwrap_err();
    assert_eq!(code(error), "invalid_params");
}

/// 外部应用建的会话（调用方带着 `Caller::app`）：随建立记下来源与 `listed`，目录里第一次出现就带着；不给 `listed` 时列出。
/// 用户的插件进程里给 `listed: false` 报 `invalid_params`，会话不建；给 true 或不给时不记来源。
#[tokio::test]
async fn sessions_an_app_creates_carry_the_app_and_whether_they_are_listed() {
    let home = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path()).await;
    let agents = app.context().get(AGENTS_API).unwrap();
    let from_app = Caller {
        app: Some("demo".to_owned()),
        capabilities: ftai_ext::Capabilities::ALL,
        ..caller()
    };
    let create = |caller: Caller, id: &str, listed: Option<bool>| {
        let agents = agents.clone();
        let options = CreateAgent {
            session_id: Some(id.to_owned()),
            listed,
            ..CreateAgent::default()
        };
        async move { agents.create(&caller, options).await }
    };
    create(from_app.clone(), "session-hidden", Some(false))
        .await
        .unwrap();
    create(from_app.clone(), "session-shown", None)
        .await
        .unwrap();
    create(caller(), "session-mine", Some(true)).await.unwrap();
    assert_eq!(
        code(
            create(caller(), "session-refused", Some(false))
                .await
                .unwrap_err()
        ),
        "invalid_params"
    );
    assert!(engine.live("session-refused").is_none());

    let hidden = engine.live("session-hidden").unwrap().viewed_events();
    assert_eq!(hidden[0].kind, APP_RECORD);
    assert!(hidden[0].ignorable);
    assert_eq!(
        hidden[0].data,
        json!({ "profile": "demo", "listed": false })
    );
    let rows = engine.catalog();
    let app_of = |id: &str| rows.iter().find(|row| row.id == id).unwrap().app.clone();
    assert_eq!(
        app_of("session-hidden"),
        Some(SessionApp {
            profile: "demo".to_owned(),
            listed: false
        })
    );
    assert_eq!(
        app_of("session-shown"),
        Some(SessionApp {
            profile: "demo".to_owned(),
            listed: true
        })
    );
    assert_eq!(app_of("session-mine"), None);
    assert!(
        engine
            .live("session-mine")
            .unwrap()
            .viewed_events()
            .is_empty()
    );
}
