//! 插件读会话的只读方式：只取内存里的（[`Engine::live`]），与只读地读日志（[`Engine::read_session`]）。都不把会话读进内存、
//! 不取写锁：并存期 0.12 可能正开着这个会话。

use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};

use ftai_agent::engine::{Engine, IDLE_UNLOAD, ReadError};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Event, Header, SessionStore, now_millis};
use serde_json::json;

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
    app.compose(&[("agent", serde_json::Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine)
}

/// 别的进程（0.12）写下的会话：写完放掉写锁。
fn write_elsewhere(home: &Path, header: Header, events: Vec<Event>) {
    let mut writer = SessionStore::new(home).create_writer(header).unwrap();
    writer.append(events).unwrap();
}

fn turn(text: &str) -> Vec<Event> {
    vec![
        Event::new("turn/start", json!({ "turn": 1 })),
        Event::new(
            "turn/end",
            json!({ "turn": 1, "reason": { "kind": "completed" }, "text": text }),
        ),
    ]
}

/// 磁盘上的会话读进来之后才在内存里；只取内存里的不读盘、不取写锁，也不算一次取用。
#[tokio::test]
async fn only_sessions_in_memory_are_live() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine) = engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy();
    write_elsewhere(
        home.path(),
        Header::new("session-a", now_millis(), Some(&cwd)),
        turn("a"),
    );
    let other_writer = || {
        SessionStore::new(home.path())
            .open_writer("session-a")
            .unwrap()
            .unwrap()
    };

    assert!(engine.live("session-a").is_none(), "not read from disk");
    assert!(engine.live_sessions().is_empty());

    let loaded = engine.session("session-a").unwrap().unwrap();
    let t = Instant::now();
    let created = engine.create("session-b", None).await.unwrap();
    let live = engine.live("session-a").unwrap();
    assert!(Arc::ptr_eq(&live, &loaded));
    let mut ids: Vec<String> = engine
        .live_sessions()
        .iter()
        .map(|session| session.id.clone())
        .collect();
    ids.sort();
    assert_eq!(ids, ["session-a", "session-b"]);
    // 取内存里的不加写锁：0.12 照样打得开
    drop(other_writer());

    // 只取内存里的不重算空闲时长：过一会儿再取一次，卸下仍从读进来的那一刻算
    drop((live, loaded, created));
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(engine.live("session-a"));
    let mut unloaded = engine.unload_idle(t + IDLE_UNLOAD + Duration::from_millis(100));
    unloaded.sort();
    assert_eq!(unloaded, ["session-a", "session-b"]);
    assert!(engine.live("session-a").is_none());
    assert!(engine.live_sessions().is_empty());
}

/// 只读地读别的进程写下的会话：给出会话头、全部事件（`sourceEventSeqs` 展开）与继承前缀的长度，不读进内存、不加写锁。
#[tokio::test]
async fn reading_a_session_leaves_it_on_disk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine) = engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy();
    let mut events = turn("a");
    // 连续三个以上的 seq 在存储里写成 [起, 止]
    events.push(Event::new("compaction/end", json!({})).citing(vec![0, 1, 2, 3]));
    write_elsewhere(home.path(), Header::new("session-a", 7, Some(&cwd)), events);

    let read = engine.read_session("session-a").unwrap();
    assert_eq!(
        (read.header.id.as_str(), read.header.created_at),
        ("session-a", 7)
    );
    let kinds: Vec<&str> = read
        .events
        .iter()
        .map(|event| event.kind.as_str())
        .collect();
    assert_eq!(kinds, ["turn/start", "turn/end", "compaction/end"]);
    assert_eq!(read.events[2].source_event_seqs, [0, 1, 2, 3]);
    assert_eq!(read.inherited, 0);
    assert!(engine.live("session-a").is_none(), "not read into memory");
    drop(
        SessionStore::new(home.path())
            .open_writer("session-a")
            .unwrap()
            .unwrap(),
    );
    assert!(matches!(
        engine.read_session("session-missing"),
        Err(ReadError::NotFound)
    ));
}

/// 分叉出的会话：继承的前缀到最后一个继承标记为止，之后续上时补的标记不算。
#[tokio::test]
async fn forked_sessions_report_their_inherited_prefix() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine) = engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy();
    let mut header = Header::new("session-fork", now_millis(), Some(&cwd));
    header.parent_session = Some("session-a".into());
    header.is_seeded = true;
    let mut events = turn("inherited");
    events.push(Event::new("session/end-seed", json!({ "inherited": true })));
    events.extend(turn("own"));
    events.push(Event::new("session/end-seed", json!({})));
    write_elsewhere(home.path(), header, events);

    let read = engine.read_session("session-fork").unwrap();
    assert_eq!(read.inherited, 2);
    assert_eq!(read.events.len(), 6);
}

/// 读哪一份：写方读内存里的；只是读进来查看的从磁盘现读（别的进程刚写过的也读得到）；还没落盘的新会话只有会话头；
/// 读进来之后磁盘上没了的报读不出来，不拿内存里的冒充。
#[tokio::test]
async fn reading_follows_who_writes_the_log() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine) = engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy();
    write_elsewhere(
        home.path(),
        Header::new("session-a", now_millis(), Some(&cwd)),
        turn("a"),
    );

    // 只是查看：0.12 之后又写了一条，读到的是磁盘上的
    let viewed = engine.session("session-a").unwrap().unwrap();
    let (mut writer, _) = SessionStore::new(home.path())
        .open_writer("session-a")
        .unwrap()
        .unwrap();
    writer
        .append(vec![Event::new("turn/start", json!({ "turn": 2 }))])
        .unwrap();
    drop(writer);
    assert_eq!(viewed.events_json().len(), 2);
    assert_eq!(engine.read_session("session-a").unwrap().events.len(), 3);

    // 这个宿主写了之后读内存里的，与磁盘上的一致
    let seq = engine
        .append_plugin_record("session-a", "plugin:test/note", json!({}))
        .unwrap();
    let read = engine.read_session("session-a").unwrap();
    assert_eq!(read.events.last().unwrap().seq, seq);
    let on_disk = SessionStore::new(home.path())
        .read("session-a")
        .unwrap()
        .unwrap();
    assert_eq!(read.events, on_disk.events);

    // 还没落盘的新会话
    let created = engine.create("session-new", None).await.unwrap();
    let read = engine.read_session("session-new").unwrap();
    assert_eq!(read.header, created.header());
    assert!(read.events.is_empty());

    // 只是查看的会话磁盘上没了
    write_elsewhere(
        home.path(),
        Header::new("session-b", now_millis(), Some(&cwd)),
        turn("b"),
    );
    drop(engine.session("session-b").unwrap().unwrap());
    let dir = SessionStore::new(home.path())
        .find("session-b")
        .unwrap()
        .dir;
    std::fs::remove_dir_all(dir).unwrap();
    assert!(matches!(
        engine.read_session("session-b"),
        Err(ReadError::Unreadable(_))
    ));
}

/// 插件读历史会话（`sessionPersistence`）：列出存着的全部会话（含子 agent 的、不读进内存），还没落盘的新会话不在其中；
/// 日志追加后戳就变，读的时候带的是读之前的戳。
#[tokio::test]
async fn stored_sessions_list_every_log_on_disk() {
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine) = engine(home.path(), workspace.path()).await;
    let cwd = workspace.path().to_string_lossy();
    write_elsewhere(
        home.path(),
        Header::new("session-a", now_millis(), Some(&cwd)),
        turn("a"),
    );
    let mut child = Header::new("session-child", now_millis(), Some(&cwd));
    child.parent_session = Some("session-a".into());
    child.delegation_depth = 1;
    write_elsewhere(home.path(), child, turn("child"));
    drop(engine.create("session-new", None).await.unwrap());

    let mut ids: Vec<String> = engine
        .stored_sessions()
        .into_iter()
        .map(|stored| stored.header.id)
        .collect();
    ids.sort();
    assert_eq!(ids, ["session-a", "session-child"]);
    assert!(engine.live("session-a").is_none(), "not read into memory");
    assert!(engine.stored_session("session-new").is_none());
    assert!(engine.read_stored("session-new").unwrap().is_none());
    assert!(engine.read_stored("session-missing").unwrap().is_none());

    let before = engine.stored_session("session-a").unwrap();
    let (stored, read) = engine.read_stored("session-a").unwrap().unwrap();
    assert_eq!(stored.stamp, before.stamp);
    assert_eq!(read.events.len(), 2);
    assert!(engine.live("session-a").is_none(), "not read into memory");

    let (mut writer, _) = SessionStore::new(home.path())
        .open_writer("session-a")
        .unwrap()
        .unwrap();
    writer
        .append(vec![Event::new("turn/start", json!({ "turn": 2 }))])
        .unwrap();
    drop(writer);
    let after = engine.stored_session("session-a").unwrap();
    assert!(after.stamp.len > before.stamp.len);
}
