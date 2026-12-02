//! 新会话交出之前的 `agent/created`：建会话、发送新会话的第一条消息与分叉时先发，按顺序等监听者，第一个失败的错误原样
//! 交回调用方；被拒绝时会话不建，内存、目录与磁盘上都不留下，监听者按它注册的也撤下。监听者看得到内存里的新会话
//! （分叉带着继承的前缀），它还没落盘。续上已有会话时的那次在轮次的用例里（turn.rs）。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentCreated, AgentCreatedPoint, AgentSource, ToolExecution, ToolSchema};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::SessionStore;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

/// 只有 Agent 核心的宿主：这里不跑轮次，不要模型路由。
async fn engine(home: &Path, workspace: &Path) -> (App, Arc<Engine>) {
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
    app.compose(&[("agent", Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

async fn remote_call(app: &App, method: &str, params: Value) -> Result<Value, Value> {
    let remote = app.context().get(REMOTE).unwrap();
    let (to_host, incoming) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (outgoing, mut from_host) = tokio::sync::mpsc::unbounded_channel();
    let incoming = Box::pin(futures::stream::unfold(
        incoming,
        |mut incoming| async move { incoming.recv().await.map(|frame| (frame, incoming)) },
    ));
    tokio::spawn(ftai_remote::serve_connection(remote, incoming, outgoing));
    to_host
        .send(json!({ "id": 1, "method": method, "params": params }).to_string())
        .unwrap();
    let frame = tokio::time::timeout(Duration::from_secs(10), from_host.recv())
        .await
        .expect("remote call timed out")
        .unwrap();
    let frame: Value = serde_json::from_str(&frame).unwrap();
    match frame.get("error") {
        Some(error) => Err(error.clone()),
        None => Ok(frame["result"].clone()),
    }
}

struct Probe;

impl ToolExecutor for Probe {
    fn execute(
        &self,
        _exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        async { ToolResult::ok("probe") }.boxed()
    }
}

/// 监听者在 `agent/created` 里看到的：会话、来源、那时有没有落盘、只读地读出的事件数与继承前缀的长度。
#[derive(Debug, Clone, PartialEq)]
struct Seen {
    id: String,
    source: AgentSource,
    on_disk: bool,
    events: usize,
    inherited: usize,
}

/// 两个监听者：先按会话注册一个工具，再记下看到的，`refuse` 打开时拒绝（像 ACN 草稿没就绪时那样带着错误码与参数）。
fn listen(
    app: &App,
    engine: &Arc<Engine>,
    home: &Path,
    refuse: Arc<AtomicBool>,
) -> Arc<Mutex<Vec<Seen>>> {
    let ctx = app.context().child("probe");
    let registering: Weak<Engine> = Arc::downgrade(engine);
    let scope = ctx.clone();
    ctx.on::<AgentCreatedPoint, _, _>(move |input: AgentCreated| {
        let engine = registering.upgrade().unwrap();
        let tool = Tool {
            schema: ToolSchema {
                name: "probe".into(),
                description: "probe".into(),
                parameters: json!({ "type": "object" }),
            },
            executor: Arc::new(Probe),
            needs_approval: false,
        };
        let registered = engine
            .registry()
            .register(&scope, Some(&input.agent.id), tool)
            .map(drop)
            .map_err(RemoteError::internal);
        async move { registered }
    });
    let seen: Arc<Mutex<Vec<Seen>>> = Arc::default();
    let (record, reading, store) = (
        seen.clone(),
        Arc::downgrade(engine),
        SessionStore::new(home),
    );
    ctx.on::<AgentCreatedPoint, _, _>(move |input: AgentCreated| {
        let engine = reading.upgrade().unwrap();
        let read = engine.read_session(&input.agent.id).unwrap();
        record.lock().unwrap().push(Seen {
            id: input.agent.id.clone(),
            source: input.source,
            on_disk: store.find(&input.agent.id).is_some(),
            events: read.events.len(),
            inherited: read.inherited,
        });
        let refused = refuse.load(Ordering::SeqCst).then(|| {
            RemoteError::new("team_inbox_pending", "the team draft is not ready")
                .with_details(json!({ "sessionId": input.agent.id }))
        });
        async move { refused.map_or(Ok(()), Err) }
    });
    seen
}

fn has_probe(engine: &Engine, id: &str) -> bool {
    engine
        .registry()
        .view(id)
        .iter()
        .any(|tool| tool.schema.name == "probe")
}

#[tokio::test]
async fn a_refused_new_session_is_not_created() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path(), workspace.path()).await;
    let refuse = Arc::new(AtomicBool::new(true));
    let seen = listen(&app, &engine, home.path(), refuse.clone());
    let id = "session-new";

    let refused = remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap_err();
    assert_eq!(refused["code"], "team_inbox_pending");
    assert_eq!(refused["details"], json!({ "sessionId": id }));
    let expected = Seen {
        id: id.into(),
        source: AgentSource::Startup,
        on_disk: false,
        events: 0,
        inherited: 0,
    };
    assert_eq!(*seen.lock().unwrap(), [expected.clone()]);
    assert!(engine.live(id).is_none());
    assert!(!engine.catalog().iter().any(|row| row.id == id));
    assert!(SessionStore::new(home.path()).find(id).is_none());
    assert!(
        !has_probe(&engine, id),
        "registrations of the refused session are gone"
    );

    // 再建一次：通过了，在内存与目录里，第一次记事件时才落盘；已有时沿用，不再发
    refuse.store(false, Ordering::SeqCst);
    remote_call(&app, "session.create", json!({ "sessionId": id }))
        .await
        .unwrap();
    let created = engine.live(id).unwrap();
    assert!(has_probe(&engine, id));
    assert!(engine.catalog().iter().any(|row| row.id == id));
    assert!(SessionStore::new(home.path()).find(id).is_none());
    let again = engine.create(id, None).await.unwrap();
    assert!(Arc::ptr_eq(&again, &created));
    assert_eq!(*seen.lock().unwrap(), [expected.clone(), expected]);
}

/// 发送新会话的第一条消息：被拒绝时输入没有排进队列，错误原样交回。
#[tokio::test]
async fn a_refused_first_message_is_handed_back() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path(), workspace.path()).await;
    let seen = listen(&app, &engine, home.path(), Arc::new(AtomicBool::new(true)));

    let refused = remote_call(
        &app,
        "session.prompt",
        json!({ "sessionId": "session-new", "requestId": "r1", "texts": ["hi"] }),
    )
    .await
    .unwrap_err();
    assert_eq!(refused["code"], "team_inbox_pending");
    assert_eq!(seen.lock().unwrap().len(), 1);
    assert!(engine.live("session-new").is_none());
    assert!(SessionStore::new(home.path()).find("session-new").is_none());
}
