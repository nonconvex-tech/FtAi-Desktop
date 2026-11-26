//! 新会话交出之前的 `agent/created`：建会话、发送新会话的第一条消息与分叉时先发，按顺序等监听者，第一个失败的错误原样
//! 交回调用方；被拒绝时会话不建，内存、目录与磁盘上都不留下，监听者按它注册的也撤下。监听者看得到内存里的新会话
//! （分叉带着继承的前缀），它还没落盘。续上已有会话时的那次在轮次的用例里（turn.rs）。

use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::fork::{ForkError, fork};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{AgentCreated, AgentCreatedPoint, AgentSource, ToolExecution, ToolSchema};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::{Event, Header, SessionStore, now_millis};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use tokio::sync::Notify;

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

/// 分叉：监听者看到的是内存里带着继承前缀的新会话，还没落盘；通过后原样写下，被拒绝时什么都不留下。
#[tokio::test]
async fn forks_are_announced_with_their_seed_before_they_are_written() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path(), workspace.path()).await;
    let refuse = Arc::new(AtomicBool::new(true));
    let seen = listen(&app, &engine, home.path(), refuse.clone());
    let cwd = workspace.path().to_string_lossy();
    let mut writer = SessionStore::new(home.path())
        .create_writer(Header::new("source", now_millis(), Some(&cwd)))
        .unwrap();
    writer
        .append(vec![
            Event::new("turn/start", json!({ "turn": 1 })),
            Event::new(
                "turn/end",
                json!({ "turn": 1, "reason": { "kind": "completed" } }),
            ),
        ])
        .unwrap();
    drop(writer);

    let Err(ForkError::Rejected(error)) = fork(&engine, "source", None).await else {
        panic!("the fork is refused");
    };
    assert_eq!(error.code, "team_inbox_pending");
    let refused = seen.lock().unwrap()[0].clone();
    // 种子：继承的两条与查看来源时补上的 `session/end-seed {}`，再是继承标记
    assert_eq!(
        (
            refused.source,
            refused.on_disk,
            refused.events,
            refused.inherited
        ),
        (AgentSource::Startup, false, 4, 3)
    );
    assert!(engine.live(&refused.id).is_none());
    assert!(!has_probe(&engine, &refused.id));
    assert_eq!(
        SessionStore::new(home.path()).list().len(),
        1,
        "only the source is on disk"
    );
    assert!(!engine.catalog().iter().any(|row| row.id == refused.id));

    refuse.store(false, Ordering::SeqCst);
    let forked = fork(&engine, "source", None).await.unwrap();
    let accepted = seen.lock().unwrap()[1].clone();
    assert_eq!(accepted.id, forked.id);
    assert_eq!(
        (accepted.on_disk, accepted.events, accepted.inherited),
        (false, 4, 3)
    );
    let on_disk = SessionStore::new(home.path())
        .read(&forked.id)
        .unwrap()
        .unwrap();
    assert_eq!(on_disk.events.len(), 4);
    assert_eq!(
        on_disk.events,
        engine.read_session(&forked.id).unwrap().events
    );
    assert!(engine.catalog().iter().any(|row| row.id == forked.id));
    assert!(has_probe(&engine, &forked.id));
}

/// 并发建同一个会话只发一次，后到的等先到的结论，拿到的是同一个会话。
#[tokio::test]
async fn concurrent_creates_announce_once() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine) = engine(home.path(), workspace.path()).await;
    let release = Arc::new(Notify::new());
    let calls = Arc::new(Mutex::new(0));
    let (waiting, counted) = (release.clone(), calls.clone());
    app.context()
        .on::<AgentCreatedPoint, _, _>(move |_: AgentCreated| {
            *counted.lock().unwrap() += 1;
            let waiting = waiting.clone();
            async move {
                waiting.notified().await;
                Ok(())
            }
        });

    let first = tokio::spawn({
        let engine = engine.clone();
        async move { engine.create("session-new", None).await.unwrap() }
    });
    let second = tokio::spawn({
        let engine = engine.clone();
        async move {
            // 先到的已经在发 agent/created 了再来
            while engine.live("session-new").is_none() {
                tokio::task::yield_now().await;
            }
            engine.create("session-new", None).await.unwrap()
        }
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!second.is_finished(), "the second waits for the first");
    release.notify_one();
    let (first, second) = (first.await.unwrap(), second.await.unwrap());
    assert!(Arc::ptr_eq(&first, &second));
    assert_eq!(*calls.lock().unwrap(), 1);
}
