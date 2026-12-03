//! 永久删除会话契约测试：删除磁盘目录与派生子 agent，保留独立分叉会话，校验活跃门禁与停下通知，并发出 `session/deleted`。

use std::path::Path;
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    SessionActivity, SessionActivityRequest, SessionDeleted, WorkspaceSessionActivity,
    WorkspaceSessionStop,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore};
use serde_json::json;

async fn setup_engine(home: &Path, workspace: &Path) -> (App, Arc<Engine>) {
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
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    }))
    .unwrap();
    app.compose(&[("agent", serde_json::Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

fn write_session(home: &Path, header: Header) {
    let mut writer = SessionStore::new(home).create_writer(header).unwrap();
    writer
        .append(vec![Event::new("turn/start", json!({ "turn": 1 }))])
        .unwrap();
}

#[tokio::test]
async fn delete_removes_session_and_subagent_descendants_but_keeps_user_fork() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = setup_engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy().into_owned();

    write_session(home.path(), Header::new("parent", 1, Some(&cwd)));

    let mut subagent = Header::new("sub-1", 2, Some(&cwd));
    subagent.parent_session = Some("parent".into());
    subagent.origin = Some("subagent".into());
    subagent.delegation_depth = 1;
    write_session(home.path(), subagent);

    let mut nested = Header::new("sub-2", 3, Some(&cwd));
    nested.parent_session = Some("sub-1".into());
    nested.origin = Some("subagent".into());
    nested.delegation_depth = 2;
    write_session(home.path(), nested);

    let mut user_fork = Header::new("user-fork", 4, Some(&cwd));
    user_fork.parent_session = Some("parent".into());
    user_fork.is_seeded = true;
    write_session(home.path(), user_fork);

    // 直接删除子 agent 会话必须被拒绝
    let sub_err = engine.delete_session("sub-1", true).await.unwrap_err();
    assert_eq!(sub_err.code, "gateway/bad-request");

    // 读进内存确保删除前持有的内存态与跟随者也能被正确清理
    let live_parent = engine.session("parent").unwrap().unwrap();
    let mut follower = live_parent.follow(-1);
    let deleted_events: Arc<Mutex<Vec<Vec<String>>>> = Arc::default();
    let recorded = deleted_events.clone();
    app.context()
        .on::<SessionDeleted, _, _>(move |ids: Vec<String>| {
            recorded.lock().unwrap().push(ids);
            async {}
        });

    engine.delete_session("parent", true).await.unwrap();

    // 跟随流被关闭、内存表清空、目录剔除、磁盘删除
    while follower.recv().await.is_some() {}
    assert!(engine.live("parent").is_none());
    assert!(engine.session("parent").unwrap().is_none());
    let store = SessionStore::new(home.path());
    assert!(store.find("parent").is_none());
    assert!(store.find("sub-1").is_none());
    assert!(store.find("sub-2").is_none());
    assert!(
        store.find("user-fork").is_some(),
        "user-forked conversation must remain intact"
    );

    let catalog_ids: Vec<String> = engine.catalog().into_iter().map(|row| row.id).collect();
    assert_eq!(catalog_ids, vec!["user-fork"]);

    let emitted = deleted_events.lock().unwrap();
    assert_eq!(emitted.len(), 1);
    let mut ids = emitted[0].clone();
    ids.sort();
    assert_eq!(ids, vec!["parent", "sub-1", "sub-2"]);

    // 再次删除已不存在的会话返回 session_not_found
    let missing = engine.delete_session("parent", true).await.unwrap_err();
    assert_eq!(missing.code, "session_not_found");
}

#[tokio::test]
async fn delete_respects_activity_gate_and_triggers_session_stop() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = setup_engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy().into_owned();
    write_session(home.path(), Header::new("busy-chat", 1, Some(&cwd)));

    let engine_during_check = engine.clone();
    app.context()
        .on_waterfall::<WorkspaceSessionActivity, _, _>(
            move |request: SessionActivityRequest, next| {
                let engine = engine_during_check.clone();
                async move {
                    // 检查活跃阶段尚未挂 deleting 锁，读取会话不能被提前拦成 None
                    assert!(
                        engine.session(&request.session_id).unwrap().is_some(),
                        "session must remain readable while checking activity"
                    );
                    let mut items = next.run(request).await;
                    items.push(SessionActivity {
                        kind: "schedule".into(),
                        items: None,
                    });
                    items
                }
            },
        );
    let stopped = Arc::new(Mutex::new(Vec::<String>::new()));
    let stopped_ref = stopped.clone();
    app.context()
        .on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
            stopped_ref.lock().unwrap().push(request.session_id);
            async { Ok(()) }
        });

    let err = engine.delete_session("busy-chat", false).await.unwrap_err();
    assert_eq!(err.code, "session/active");
    assert!(SessionStore::new(home.path()).find("busy-chat").is_some());

    engine.delete_session("busy-chat", true).await.unwrap();
    assert_eq!(*stopped.lock().unwrap(), vec!["busy-chat"]);
    assert!(SessionStore::new(home.path()).find("busy-chat").is_none());
}
