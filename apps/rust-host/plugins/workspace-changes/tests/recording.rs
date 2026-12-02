//! 记录器（由 0.12 的 `recording.test.ts` 翻译）：经真实的扩展点驱动——`agent/pre-step` 开始一轮、`tools/pre-execute`
//! 派发工具（同时是等排队工作的屏障，同 0.12 的 `settle`）、`fs/write-intent` 与 `fs/edit-intent` 存副本、
//! `session/event` 的 `turn/end` 收尾；记录从 Agent 核心的会话日志读，两侧内容经服务读。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use common::temp_dir;
use ftai_agent::engine::Engine;
use ftai_agent::fs::{FS, FileSystem};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AgentRef, FsEditIntentPoint, FsIntent, FsWriteIntentPoint, PreStep, PreStepDecision,
    PreStepPoint, PreToolDecision, SessionEventNotice, SessionEventPoint, ToolExecution,
    ToolsPreExecute,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_workspace_changes::types::{WORKSPACE_CHANGES_RECORD, WorkspaceFileContentsParams};
use ftai_plugin_workspace_changes::{WORKSPACE_CHANGES, WorkspaceChanges};
use ftai_remote::{REMOTE, Remote};
use ftai_session::{Header, SessionStore, now_millis};
use serde_json::{Value, json};

struct Harness {
    _dir: tempfile::TempDir,
    home: PathBuf,
    root: PathBuf,
    app: App,
    engine: Arc<Engine>,
    fs: Arc<FileSystem>,
}

/// Agent 核心、文件服务与本插件；`limits` 覆盖缺省的上限。
async fn harness(limits: Value) -> Harness {
    let (dir, path) = temp_dir();
    let (home, root) = (path.join("home"), path.join("store"));
    let app = App::new();
    app.context()
        .provide(REMOTE, Arc::new(Remote::default()))
        .unwrap();
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))
        .unwrap();
    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.clone(),
        agents_home: home.join("agents-home"),
        default_cwd: home.clone(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.register(ftai_agent::fs::plugin()).unwrap();
    app.register(ftai_plugin_workspace_changes::plugin())
        .unwrap();
    let mut config = json!({ "home": home, "root": root });
    config
        .as_object_mut()
        .unwrap()
        .extend(limits.as_object().cloned().unwrap_or_default());
    app.compose(&[
        ("agent", Value::Null),
        ("fs", Value::Null),
        ("workspace-changes", config),
    ])
    .unwrap();
    for plugin in ["agent", "fs", "workspace-changes"] {
        assert_eq!(
            app.settled(plugin).await.unwrap(),
            PluginStatus::Active,
            "{plugin}"
        );
    }
    let engine = app.context().get(ENGINE).unwrap();
    let fs = app.context().get(FS).unwrap();
    Harness {
        _dir: dir,
        home,
        root,
        app,
        engine,
        fs,
    }
}

fn agent(id: &str) -> AgentRef {
    AgentRef {
        id: id.into(),
        cwd: None,
    }
}

fn exec(id: &str) -> ToolExecution {
    ToolExecution {
        root_call_id: None,
        token: "token".into(),
        call_id: "call".into(),
        name: "tool".into(),
        arguments: "{}".into(),
        agent: agent(id),
        model: None,
    }
}

impl Harness {
    /// 写出会话头（同 Agent 核心记下第一条事件后的样子）。
    fn create(&self, header: Header) {
        let store = SessionStore::new(&self.home);
        let mut writer = store.create_writer(header).unwrap();
        writer
            .append(vec![ftai_session::Event::new(
                "session/title",
                json!({ "title": "t" }),
            )])
            .unwrap();
    }

    fn open(&self, id: &str, cwd: &Path) {
        self.create(Header::new(id, now_millis(), Some(&cwd.to_string_lossy())));
    }

    /// 这一轮的一步开始。
    async fn start(&self, id: &str, turn: u64) {
        let input = PreStep {
            agent: agent(id),
            turn,
            step: 1,
            claimed: Vec::new(),
        };
        self.app
            .context()
            .waterfall::<PreStepPoint, _, _>(input, |_| async {
                PreStepDecision::Enter {
                    messages: Vec::new(),
                }
            })
            .await;
    }

    /// 派发一次工具调用（经 `tools/pre-execute`，等排队的工作做完）。
    async fn tool(&self, id: &str) {
        self.app
            .context()
            .waterfall::<ToolsPreExecute, _, _>(exec(id), |_| async { PreToolDecision::Allow })
            .await;
    }

    /// 文件工具改一个路径：派发、经改动意图存副本，再改。
    async fn mutate(&self, id: &str, cwd: &Path, path: &str, edit: bool, apply: impl FnOnce()) {
        self.tool(id).await;
        let target = self.fs.resolve(path, Some(cwd)).await.unwrap();
        let intent = FsIntent {
            target,
            execution: Some(exec(id)),
        };
        let context = self.app.context();
        if edit {
            context
                .waterfall::<FsEditIntentPoint, _, _>(intent, |_| async { Ok(None) })
                .await
                .unwrap();
        } else {
            context
                .waterfall::<FsWriteIntentPoint, _, _>(intent, |_| async { Ok(None) })
                .await
                .unwrap();
        }
        apply();
    }

    /// 轮次结束的事件到达，再等收尾的记录做完。
    async fn end(&self, id: &str, turn: u64) {
        self.app
            .context()
            .emit::<SessionEventPoint>(SessionEventNotice {
                session_id: id.into(),
                event: json!({ "type": "turn/end", "seq": 0, "data": { "turn": turn } }),
            })
            .await;
        self.tool(id).await;
    }

    /// 会话日志里的改动记录：序号与内容，按日志顺序。
    fn record_events(&self, id: &str) -> Vec<(u64, Value)> {
        let session = self.engine.session(id).unwrap().unwrap();
        session
            .events_json()
            .into_iter()
            .filter(|event| event["type"] == WORKSPACE_CHANGES_RECORD)
            .map(|event| {
                assert_eq!(event["ignorable"], true);
                (event["seq"].as_u64().unwrap(), event["data"].clone())
            })
            .collect()
    }

    fn records(&self, id: &str) -> Vec<Value> {
        self.record_events(id)
            .into_iter()
            .map(|(_, data)| data)
            .collect()
    }

    fn service(&self) -> Arc<WorkspaceChanges> {
        self.app.context().get(WORKSPACE_CHANGES).unwrap()
    }

    /// 读记录里一个文件的两侧内容（经服务，同界面）。
    async fn contents(&self, id: &str, seq: u64, index: i64) -> Option<Value> {
        read(&self.service(), id, seq, index).await
    }
}

async fn read(service: &WorkspaceChanges, id: &str, seq: u64, index: i64) -> Option<Value> {
    service
        .contents(&WorkspaceFileContentsParams {
            session_id: id.into(),
            seq,
            index,
        })
        .await
        .unwrap()
        .map(|contents| json!(contents))
}

fn write(path: &Path, content: impl AsRef<[u8]>) {
    std::fs::write(path, content).unwrap();
}

/// 只看列表里给界面的字段。
fn listing(record: &Value) -> Vec<Value> {
    record["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| {
            let mut file = file.as_object().unwrap().clone();
            file.remove("before");
            file.remove("after");
            Value::Object(file)
        })
        .collect()
}

mod in_a_repository {
    use super::*;

    #[tokio::test]
    async fn records_nothing_for_a_working_directory_that_no_longer_exists() {
        let (_dir, path) = temp_dir();
        let cwd = path.join("gone");
        let h = harness(json!({})).await;
        h.open("gone", &cwd);
        h.start("gone", 1).await;
        h.tool("gone").await;
        h.mutate("gone", &cwd, "w.txt", false, || {}).await;
        h.end("gone", 1).await;
        assert_eq!(h.records("gone"), Vec::<Value>::new());
    }
}

mod without_a_repository {
    use super::*;

    #[tokio::test]
    async fn lists_oversized_and_binary_captured_files_without_counts_and_serves_no_lines_for_them()
    {
        let (_dir, cwd) = temp_dir();
        write(&cwd.join("grows.txt"), "small\n");
        write(&cwd.join("huge.txt"), "a".repeat(20));
        write(&cwd.join("mixed.dat"), [65u8, 0, 66]);
        std::fs::create_dir(cwd.join("already-dir")).unwrap();
        let h = harness(json!({ "maxFileBytes": 16 })).await;
        h.open("bounds", &cwd);
        h.start("bounds", 1).await;
        h.tool("bounds").await;
        h.mutate("bounds", &cwd, "grows.txt", false, || {
            write(&cwd.join("grows.txt"), "x".repeat(17))
        })
        .await;
        // 两侧都超限永远不能确定相同：列出，不丢掉
        h.mutate("bounds", &cwd, "huge.txt", false, || {
            write(&cwd.join("huge.txt"), "b".repeat(20))
        })
        .await;
        // 超限的一侧优先于二进制的一侧
        h.mutate("bounds", &cwd, "mixed.dat", false, || {
            write(&cwd.join("mixed.dat"), "x".repeat(17))
        })
        .await;
        h.mutate("bounds", &cwd, "shrinks.txt", false, || {
            write(&cwd.join("shrinks.txt"), "x")
        })
        .await;
        h.mutate("bounds", &cwd, "bin.dat", false, || {
            write(&cwd.join("bin.dat"), [65u8, 0, 66])
        })
        .await;
        // 调用前后路径上是目录的：既不是不存在也不是文件，不跟踪
        h.mutate("bounds", &cwd, "dir", false, || {
            std::fs::create_dir(cwd.join("dir")).unwrap()
        })
        .await;
        h.mutate("bounds", &cwd, "already-dir", false, || {}).await;
        h.end("bounds", 1).await;
        let (seq, recorded) = h.record_events("bounds").remove(0);
        assert_eq!(
            listing(&recorded),
            [
                json!({ "path": "bin.dat", "display": "bin.dat", "status": "added", "added": 0, "deleted": 0, "binary": true }),
                json!({ "path": "grows.txt", "display": "grows.txt", "status": "modified", "added": 0, "deleted": 0, "oversized": true }),
                json!({ "path": "huge.txt", "display": "huge.txt", "status": "modified", "added": 0, "deleted": 0, "oversized": true }),
                json!({ "path": "mixed.dat", "display": "mixed.dat", "status": "modified", "added": 0, "deleted": 0, "oversized": true }),
                json!({ "path": "shrinks.txt", "display": "shrinks.txt", "status": "added", "added": 1, "deleted": 0 }),
            ]
        );
        let read = |index| h.contents("bounds", seq, index);
        assert_eq!(
            read(0).await,
            Some(json!({ "before": { "kind": "absent" }, "after": { "kind": "binary" } }))
        );
        assert_eq!(
            read(1).await,
            Some(
                json!({ "before": { "kind": "text", "text": "small\n" }, "after": { "kind": "oversized" } })
            )
        );
        assert_eq!(
            read(2).await,
            Some(json!({ "before": { "kind": "oversized" }, "after": { "kind": "oversized" } }))
        );
        assert_eq!(
            read(3).await,
            Some(json!({ "before": { "kind": "binary" }, "after": { "kind": "oversized" } }))
        );
        assert_eq!(
            read(4).await,
            Some(
                json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "x" } })
            )
        );
        // 副本在会话存储里
        assert!(
            std::fs::read_dir(h.root.join("bounds/captures"))
                .unwrap()
                .next()
                .is_some()
        );
    }
}
