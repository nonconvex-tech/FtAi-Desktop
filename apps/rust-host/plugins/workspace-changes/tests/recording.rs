//! 记录器（由 0.12 的 `recording.test.ts` 翻译）：经真实的扩展点驱动——`agent/pre-step` 开始一轮、`tools/pre-execute`
//! 派发工具（同时是等排队工作的屏障，同 0.12 的 `settle`）、`fs/write-intent` 与 `fs/edit-intent` 存副本、
//! `agent/turn-stopping` 与 `session/event` 的 `turn/end` 收尾；记录从 Agent 核心的会话日志读，两侧内容经服务读。
//!
//! 没有翻译的：git 不在与 macOS 开发者工具桩（要替换 git 的查找）、读取被取消、
//! 分叉出的会话与格式不对的记录（读取一侧的用例在 `contents.rs`）；告警的条数不核对。另加 Rust 特有的一例：上一轮的
//! `turn/end` 晚于下一轮开始到达。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;

use common::{git, temp_dir};
use ftai_agent::engine::Engine;
use ftai_agent::fs::{FS, FileSystem};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_ext::{
    AgentRef, FsEditIntentPoint, FsIntent, FsWriteIntentPoint, PreStep, PreStepDecision,
    PreStepPoint, PreToolDecision, SessionDisposed, SessionEventNotice, SessionEventPoint,
    ToolExecution, ToolsPreExecute, TurnStopping, TurnStoppingPoint,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_workspace_changes::types::{WORKSPACE_CHANGES_RECORD, WorkspaceFileContentsParams};
use ftai_plugin_workspace_changes::{Config, WORKSPACE_CHANGES, WorkspaceChanges};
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

    async fn stopping(&self, id: &str, turn: u64) {
        self.app
            .context()
            .serial::<TurnStoppingPoint, ftai_remote::RemoteError>(TurnStopping {
                agent: agent(id),
                turn,
            })
            .await
            .unwrap();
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

fn text(before: &str, after: &str) -> Value {
    json!({ "before": { "kind": "text", "text": before }, "after": { "kind": "text", "text": after } })
}

fn write(path: &Path, content: impl AsRef<[u8]>) {
    std::fs::write(path, content).unwrap();
}

/// 一个有三个已提交文件、忽略 `.env*` 的仓库。
fn repository() -> (tempfile::TempDir, PathBuf) {
    let (dir, cwd) = temp_dir();
    git(&cwd, &["init", "-q", "-b", "main"]);
    write(&cwd.join("a.txt"), "l1\nl2\nl3\n");
    write(&cwd.join("b.txt"), "x\n");
    write(&cwd.join("same.txt"), "same\n");
    write(&cwd.join(".gitignore"), ".env*\n");
    git(&cwd, &["add", "-A"]);
    git(&cwd, &["commit", "-q", "-m", "init"]);
    (dir, cwd)
}

/// 仓库自己的松散对象数。
fn loose_objects(cwd: &Path) -> String {
    git(cwd, &["count-objects"])
        .split(' ')
        .next()
        .unwrap()
        .to_owned()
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

fn displays(record: &Value) -> Vec<String> {
    record["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|file| file["display"].as_str().unwrap().to_owned())
        .collect()
}

/// 家目录下的临时目录，显示为 `~/…`。
fn home_scratch() -> (tempfile::TempDir, PathBuf, String) {
    let home = std::env::home_dir().unwrap();
    let dir = tempfile::Builder::new()
        .prefix(".ftai-workspace-changes-test-")
        .tempdir_in(&home)
        .unwrap();
    let path = dunce::canonicalize(dir.path()).unwrap();
    let shown = format!(
        "~/{}",
        dir.path().strip_prefix(&home).unwrap().to_string_lossy()
    );
    (dir, path, shown)
}

mod in_a_repository {
    use super::*;

    #[tokio::test]
    async fn records_the_turns_own_changes_and_excludes_the_users_prior_uncommitted_work() {
        let (_repo, cwd) = repository();
        write(&cwd.join("b.txt"), "x user\n");
        write(&cwd.join("u.txt"), "user untracked\n");
        let h = harness(json!({})).await;
        let objects = loose_objects(&cwd);
        h.open("repo", &cwd);
        h.start("repo", 1).await;
        h.tool("repo").await;

        h.mutate("repo", &cwd, "a.txt", true, || {
            write(&cwd.join("a.txt"), "l1\nl2 model\nl3\nl4\n")
        })
        .await;
        std::fs::create_dir_all(cwd.join("sub/dir")).unwrap();
        write(&cwd.join("sub/dir/c.txt"), "c\n");
        write(&cwd.join("new.txt"), "n1\nn2\n");
        write(&cwd.join("bin.dat"), [0u8, 1, 2, 255]);
        h.tool("repo").await;
        // 被忽略的文件在第一次改动前存下、结束时再读；改两次只算一次
        h.mutate("repo", &cwd, ".env", false, || {
            write(&cwd.join(".env"), "A=1\n")
        })
        .await;
        h.mutate("repo", &cwd, ".env", true, || {
            write(&cwd.join(".env"), "A=1\nB=2\n")
        })
        .await;
        let scratch = std::env::temp_dir().join("ftai-workspace-changes-scratch.txt");
        h.mutate("repo", &cwd, &scratch.to_string_lossy(), false, || {})
            .await;
        h.mutate("repo", &cwd, "failed.txt", false, || {}).await;
        // 新建后到结束时又不在的被忽略文件不算改动
        h.mutate("repo", &cwd, ".env.gone", false, || {}).await;
        h.mutate("repo", &cwd, "same.txt", true, || {}).await;
        h.end("repo", 1).await;

        let records = h.record_events("repo");
        assert_eq!(records.len(), 1);
        let (seq, recorded) = &records[0];
        assert_eq!(recorded["turn"], 1);
        assert_eq!(recorded["cwd"], cwd.to_string_lossy().as_ref());
        assert_eq!(recorded["repositoryPrefix"], "");
        assert_eq!(
            (&recorded["total"], &recorded["added"], &recorded["deleted"]),
            (&json!(5), &json!(7), &json!(1))
        );
        assert_eq!(recorded["store"]["session"], "repo");
        assert_eq!(
            dunce::canonicalize(recorded["store"]["objects"].as_str().unwrap()).unwrap(),
            cwd.join(".git/objects")
        );
        assert_eq!(
            listing(recorded),
            [
                json!({ "path": ".env", "display": ".env", "status": "added", "added": 2, "deleted": 0 }),
                json!({ "path": "a.txt", "display": "a.txt", "status": "modified", "added": 2, "deleted": 1 }),
                json!({ "path": "bin.dat", "display": "bin.dat", "status": "added", "added": 0, "deleted": 0, "binary": true }),
                json!({ "path": "new.txt", "display": "new.txt", "status": "added", "added": 2, "deleted": 0 }),
                json!({ "path": "sub/dir/c.txt", "display": "sub/dir/c.txt", "status": "added", "added": 1, "deleted": 0 }),
            ]
        );
        assert_eq!(recorded["files"][0]["before"], json!({ "kind": "absent" }));
        assert_eq!(recorded["files"][0]["after"]["kind"], "capture");
        assert_eq!(recorded["files"][0]["after"]["binary"], false);
        assert_eq!(recorded["files"][1]["before"]["kind"], "snapshot");
        assert_eq!(recorded["files"][1]["after"]["path"], "a.txt");
        let mut status: Vec<String> = git(&cwd, &["status", "--porcelain"])
            .lines()
            .map(str::to_owned)
            .collect();
        status.sort();
        assert_eq!(
            status,
            [
                " M a.txt",
                " M b.txt",
                "?? bin.dat",
                "?? new.txt",
                "?? sub/",
                "?? u.txt"
            ]
        );
        // 快照对象在会话存储里，仓库自己的对象库不变
        assert_eq!(loose_objects(&cwd), objects);
        assert_eq!(
            h.contents("repo", *seq, 1).await,
            Some(text("l1\nl2\nl3\n", "l1\nl2 model\nl3\nl4\n"))
        );
    }

    #[tokio::test]
    async fn serves_each_listed_files_contents_from_the_snapshots_or_the_captured_copies() {
        let (_repo, cwd) = repository();
        write(
            &cwd.join("long.txt"),
            format!("{}\n", "0123456789".repeat(10)),
        );
        git(&cwd, &["add", "-A"]);
        git(&cwd, &["commit", "-q", "-m", "long"]);
        let h = harness(json!({ "maxFileBytes": 64 })).await;
        h.open("compare", &cwd);
        h.start("compare", 1).await;
        h.tool("compare").await;
        write(&cwd.join("a.txt"), "l1\nl2 model\nl3\n");
        write(&cwd.join("new.txt"), "n1\n");
        std::fs::remove_file(cwd.join("b.txt")).unwrap();
        std::fs::rename(cwd.join("same.txt"), cwd.join("moved.txt")).unwrap();
        write(
            &cwd.join("long.txt"),
            format!("{}\nmore\n", "0123456789".repeat(10)),
        );
        write(&cwd.join("bin.dat"), [0u8, 1, 2, 255]);
        h.tool("compare").await;
        h.mutate("compare", &cwd, ".env", false, || {
            write(&cwd.join(".env"), "A=1\nB=2\n")
        })
        .await;
        h.end("compare", 1).await;
        let (seq, recorded) = h.record_events("compare").remove(0);
        let statuses: Vec<(String, String)> = recorded["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                (
                    file["display"].as_str().unwrap().to_owned(),
                    file["status"].as_str().unwrap().to_owned(),
                )
            })
            .collect();
        assert_eq!(
            statuses,
            [
                (".env", "added"),
                ("a.txt", "modified"),
                ("b.txt", "deleted"),
                ("bin.dat", "added"),
                ("long.txt", "modified"),
                ("moved.txt", "renamed"),
                ("new.txt", "added")
            ]
            .map(|(display, status)| (display.to_owned(), status.to_owned()))
        );
        assert_eq!(recorded["files"][5]["path"], "moved.txt");
        assert_eq!(recorded["files"][5]["oldPath"], "same.txt");
        let read = |index| h.contents("compare", seq, index);
        assert_eq!(
            read(0).await,
            Some(
                json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "A=1\nB=2\n" } })
            )
        );
        assert_eq!(
            read(1).await,
            Some(text("l1\nl2\nl3\n", "l1\nl2 model\nl3\n"))
        );
        assert_eq!(
            read(2).await,
            Some(
                json!({ "before": { "kind": "text", "text": "x\n" }, "after": { "kind": "absent" } })
            )
        );
        assert_eq!(
            read(3).await,
            Some(json!({ "before": { "kind": "absent" }, "after": { "kind": "binary" } }))
        );
        // 超过上限的快照 blob 保留 git 的行数，但不给内容
        assert_eq!(
            (
                &recorded["files"][4]["added"],
                &recorded["files"][4]["deleted"]
            ),
            (&json!(1), &json!(0))
        );
        assert_eq!(
            read(4).await,
            Some(json!({ "before": { "kind": "oversized" }, "after": { "kind": "oversized" } }))
        );
        // 改名对比原路径开始时的内容与新路径结束时的内容
        assert_eq!(read(5).await, Some(text("same\n", "same\n")));
        assert_eq!(
            read(6).await,
            Some(
                json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "n1\n" } })
            )
        );
        assert_eq!(read(7).await, None);
        assert_eq!(read(-1).await, None);
    }

    #[tokio::test]
    async fn drops_a_disposed_sessions_recorder_and_starts_afresh_on_its_next_turn() {
        let (_repo, cwd) = repository();
        let h = harness(json!({})).await;
        h.open("disposed", &cwd);
        h.start("disposed", 1).await;
        h.tool("disposed").await;
        h.app
            .context()
            .emit::<SessionDisposed>("disposed".to_owned())
            .await;
        write(&cwd.join("one.txt"), "1\n");
        h.tool("disposed").await;
        h.end("disposed", 1).await;
        assert_eq!(h.records("disposed"), Vec::<Value>::new());

        h.start("disposed", 2).await;
        h.tool("disposed").await;
        write(&cwd.join("two.txt"), "2\n");
        h.tool("disposed").await;
        h.end("disposed", 2).await;
        let displays: Vec<Vec<Value>> = h
            .records("disposed")
            .iter()
            .map(|record| {
                record["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|file| file["display"].clone())
                    .collect()
            })
            .collect();
        assert_eq!(displays, [vec![json!("two.txt")]]);
    }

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

    #[tokio::test]
    async fn places_files_above_the_working_directory_and_outside_the_repository_by_their_display_rule()
     {
        let (_repo, root) = repository();
        let cwd = root.join("pkg");
        std::fs::create_dir(&cwd).unwrap();
        let (_outside, outside, shown) = home_scratch();
        let h = harness(json!({})).await;
        h.open("nested", &cwd);
        h.start("nested", 1).await;
        h.tool("nested").await;
        write(&root.join("a.txt"), "changed\n");
        write(&cwd.join("inner.txt"), "inner\n");
        let note = outside.join("note.txt");
        h.mutate("nested", &cwd, &note.to_string_lossy(), false, || {
            write(&note, "one\ntwo\nthree\n")
        })
        .await;
        h.end("nested", 1).await;
        let (seq, recorded) = h.record_events("nested").remove(0);
        // 工作目录在仓库的子目录里：界面据此把相对路径换成仓库路径
        assert_eq!(recorded["repositoryPrefix"], "pkg/");
        assert_eq!(
            listing(&recorded),
            [
                json!({ "path": root.join("a.txt"), "display": "../a.txt", "status": "modified", "added": 1, "deleted": 3 }),
                json!({ "path": "inner.txt", "display": "inner.txt", "status": "added", "added": 1, "deleted": 0 }),
                json!({ "path": note, "display": format!("{shown}/note.txt"), "status": "added", "added": 3, "deleted": 0 }),
            ]
        );
        assert_eq!(
            h.contents("nested", seq, 2).await,
            Some(
                json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "one\ntwo\nthree\n" } })
            )
        );
    }

    #[tokio::test]
    async fn records_inside_the_turn_when_the_agent_stops_and_again_after_turn_end_only_when_tools_ran_later()
     {
        let (_repo, cwd) = repository();
        let h = harness(json!({})).await;
        h.open("stopping", &cwd);
        h.start("stopping", 1).await;
        // 没跑过工具的一轮不记
        h.stopping("stopping", 1).await;
        assert_eq!(h.records("stopping"), Vec::<Value>::new());
        write(&cwd.join("one.txt"), "1\n");
        h.tool("stopping").await;
        h.stopping("stopping", 7).await;
        h.stopping("stopping", 1).await;
        let records = h.records("stopping");
        assert_eq!(records.len(), 1);
        assert_eq!(
            (&records[0]["turn"], &records[0]["total"]),
            (&json!(1), &json!(1))
        );
        h.end("stopping", 1).await;
        assert_eq!(h.records("stopping").len(), 1);

        h.start("stopping", 2).await;
        h.tool("stopping").await;
        write(&cwd.join("two.txt"), "2\n");
        h.tool("stopping").await;
        h.stopping("stopping", 2).await;
        std::fs::remove_file(cwd.join("two.txt")).unwrap();
        // 停止后插话又跑了工具：turn/end 后再记一次，空的结果取代前一条
        h.tool("stopping").await;
        h.end("stopping", 2).await;
        let second: Vec<Vec<String>> = h
            .records("stopping")
            .iter()
            .filter(|record| record["turn"] == 2)
            .map(displays)
            .collect();
        assert_eq!(second, [vec!["two.txt".to_owned()], vec![]]);

        h.start("stopping", 3).await;
        h.tool("stopping").await;
        h.end("stopping", 3).await;
        assert!(
            h.records("stopping")
                .iter()
                .all(|record| record["turn"] != 3)
        );
    }

    #[tokio::test]
    async fn a_turn_whose_end_arrives_after_the_next_turn_started_is_recorded_first() {
        let (_repo, cwd) = repository();
        let h = harness(json!({})).await;
        h.open("late", &cwd);
        h.start("late", 1).await;
        h.tool("late").await;
        write(&cwd.join("one.txt"), "1\n");
        h.tool("late").await;
        // 第 1 轮取消结束，turn/end 还没到第 2 轮就开始了
        h.start("late", 2).await;
        h.tool("late").await;
        write(&cwd.join("two.txt"), "2\n");
        h.tool("late").await;
        h.end("late", 1).await;
        h.end("late", 2).await;
        let records: Vec<(Value, Vec<String>)> = h
            .records("late")
            .iter()
            .map(|record| (record["turn"].clone(), displays(record)))
            .collect();
        assert_eq!(
            records,
            [
                (json!(1), vec!["one.txt".to_owned()]),
                (json!(2), vec!["two.txt".to_owned()])
            ]
        );
    }

    #[tokio::test]
    async fn caps_the_file_list_while_reporting_the_complete_count() {
        let (_repo, cwd) = repository();
        let h = harness(json!({ "maxFiles": 2 })).await;
        h.open("capped", &cwd);
        h.start("capped", 1).await;
        h.tool("capped").await;
        for name in ["c.txt", "d.txt", "e.txt"] {
            write(&cwd.join(name), format!("{name}\n"));
        }
        h.tool("capped").await;
        h.mutate("capped", &cwd, "a.txt", true, || {}).await;
        h.end("capped", 1).await;
        let (seq, recorded) = h.record_events("capped").remove(0);
        assert_eq!(recorded["total"], 3);
        assert_eq!(displays(&recorded), ["c.txt", "d.txt"]);
        assert_eq!(h.contents("capped", seq, 2).await, None);
    }

    #[tokio::test]
    async fn skips_the_turn_when_its_snapshot_fails() {
        let (_repo, cwd) = repository();
        // 仓库的 index 坏了：找得到仓库，快照失败
        write(&cwd.join(".git/index"), "not an index");
        let h = harness(json!({})).await;
        h.open("broken", &cwd);
        h.start("broken", 1).await;
        h.tool("broken").await;
        write(&cwd.join("x.txt"), "x\n");
        h.tool("broken").await;
        // 快照失败的仓库不能当作没有仓库、只按副本汇总
        h.mutate("broken", &cwd, "y.txt", false, || {
            write(&cwd.join("y.txt"), "y\n")
        })
        .await;
        h.end("broken", 1).await;
        assert_eq!(h.records("broken"), Vec::<Value>::new());
    }

    #[tokio::test]
    async fn leaves_nested_repositories_out_even_when_a_file_tool_edits_inside_them() {
        let (_repo, cwd) = repository();
        let sub = cwd.join("sub");
        std::fs::create_dir(&sub).unwrap();
        git(&sub, &["init", "-q", "-b", "main"]);
        write(&sub.join("inner.txt"), "inner\n");
        git(&sub, &["add", "-A"]);
        git(&sub, &["commit", "-q", "-m", "inner"]);
        git(&cwd, &["add", "sub"]);
        git(&cwd, &["commit", "-q", "-m", "gitlink"]);
        let h = harness(json!({})).await;
        h.open("gitlink", &cwd);
        h.start("gitlink", 1).await;
        h.tool("gitlink").await;
        h.mutate("gitlink", &cwd, "sub/inner.txt", true, || {
            write(&sub.join("inner.txt"), "inner\nedited\n")
        })
        .await;
        h.mutate("gitlink", &cwd, "top.txt", false, || {
            write(&cwd.join("top.txt"), "top\n")
        })
        .await;
        h.mutate("gitlink", &cwd, "same.txt", false, || {
            write(&cwd.join("same.txt"), "same\n")
        })
        .await;
        h.end("gitlink", 1).await;
        let records: Vec<Vec<String>> = h.records("gitlink").iter().map(displays).collect();
        assert_eq!(records, [vec!["top.txt".to_owned()]]);
    }

    #[tokio::test]
    async fn follows_the_current_working_directory_into_a_linked_worktree_and_reads_both_sides_after_it_is_removed()
     {
        let (_repo, project) = repository();
        let (_wt, base) = temp_dir();
        let worktree = base.join("wt");
        git(
            &project,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "task",
                &worktree.to_string_lossy(),
            ],
        );
        let h = harness(json!({})).await;
        h.open("worktree", &project);
        let session = h.engine.session("worktree").unwrap().unwrap();
        // 换目录要会话已打开写（发送时打开）；插件记录也会打开它
        h.engine
            .append_plugin_record("worktree", "plugin:test/open", json!({}))
            .unwrap();
        h.engine
            .change_working_directory(&session, &worktree.to_string_lossy())
            .await
            .unwrap();
        h.start("worktree", 1).await;
        h.tool("worktree").await;
        write(&worktree.join("a.txt"), "l1\nl2 task\nl3\n");
        write(&worktree.join("task.txt"), "task\n");
        h.tool("worktree").await;
        h.end("worktree", 1).await;
        // 项目目录不受影响，改动记在 worktree 上，路径相对 worktree
        assert_eq!(git(&project, &["status", "--porcelain"]), "");
        let (seq, recorded) = h.record_events("worktree").remove(0);
        assert_eq!(recorded["cwd"], worktree.to_string_lossy().as_ref());
        assert_eq!(recorded["total"], 2);
        let files: Vec<(&str, &str)> = recorded["files"]
            .as_array()
            .unwrap()
            .iter()
            .map(|file| {
                (
                    file["path"].as_str().unwrap(),
                    file["status"].as_str().unwrap(),
                )
            })
            .collect();
        assert_eq!(files, [("a.txt", "modified"), ("task.txt", "added")]);

        // 工作目录切回项目：下一轮跟着走
        h.engine
            .change_working_directory(&session, &project.to_string_lossy())
            .await
            .unwrap();
        h.start("worktree", 2).await;
        h.tool("worktree").await;
        write(&project.join("b.txt"), "x\ny\n");
        h.tool("worktree").await;
        h.end("worktree", 2).await;
        let second = h.records("worktree").remove(1);
        assert_eq!(second["cwd"], project.to_string_lossy().as_ref());
        assert_eq!(listing(&second)[0]["path"], "b.txt");
        assert_eq!(listing(&second)[0]["status"], "modified");

        // worktree 删掉、换一个服务实例（同宿主重启）读同一个存储，两侧内容照样读得出
        git(
            &project,
            &["worktree", "remove", "--force", &worktree.to_string_lossy()],
        );
        let restarted = WorkspaceChanges::new(
            &serde_json::from_value::<Config>(json!({ "home": h.home, "root": h.root })).unwrap(),
        );
        assert_eq!(
            read(&restarted, "worktree", seq, 0).await,
            Some(text("l1\nl2\nl3\n", "l1\nl2 task\nl3\n"))
        );
        assert_eq!(
            read(&restarted, "worktree", seq, 1).await,
            Some(
                json!({ "before": { "kind": "absent" }, "after": { "kind": "text", "text": "task\n" } })
            )
        );
    }
}

mod without_a_repository {
    use super::*;

    #[tokio::test]
    async fn summarizes_file_tool_edits_only_for_a_working_directory_outside_any_git_repository() {
        let (_dir, cwd) = temp_dir();
        write(&cwd.join("existing.txt"), "before\n");
        write(&cwd.join("shell.txt"), "shell\n");
        let (_outside, outside, shown) = home_scratch();
        let h = harness(json!({})).await;
        h.open("plain", &cwd);
        h.start("plain", 1).await;
        h.tool("plain").await;
        h.mutate("plain", &cwd, "existing.txt", false, || {
            write(&cwd.join("existing.txt"), "after\nmore\n")
        })
        .await;
        h.mutate("plain", &cwd, "existing.txt", true, || {
            write(&cwd.join("existing.txt"), "after\nmore\nagain\n")
        })
        .await;
        // 命令改的文件与临时目录下的草稿不算；工作区外别处的文件算
        write(&cwd.join("shell.txt"), "shell\nedited\n");
        h.tool("plain").await;
        let scratch = std::env::temp_dir().join("ftai-workspace-changes-plain-scratch.txt");
        h.mutate("plain", &cwd, &scratch.to_string_lossy(), false, || {})
            .await;
        let note = outside.join("note.txt");
        h.mutate("plain", &cwd, &note.to_string_lossy(), false, || {
            write(&note, "one\ntwo\n")
        })
        .await;
        // 文件工具改过、之后又被命令改的文件按最终内容比较
        h.mutate("plain", &cwd, "mixed.txt", false, || {
            write(&cwd.join("mixed.txt"), "tool\n")
        })
        .await;
        write(&cwd.join("mixed.txt"), "tool\nshell\n");
        h.tool("plain").await;
        h.end("plain", 1).await;
        let records = h.record_events("plain");
        assert_eq!(records.len(), 1);
        let (seq, recorded) = &records[0];
        assert_eq!(recorded["cwd"], cwd.to_string_lossy().as_ref());
        assert_eq!(
            (&recorded["total"], &recorded["added"], &recorded["deleted"]),
            (&json!(3), &json!(7), &json!(1))
        );
        assert_eq!(recorded["store"], json!({ "session": "plain" }));
        assert!(recorded.get("repositoryPrefix").is_none());
        assert_eq!(
            listing(recorded),
            [
                json!({ "path": "existing.txt", "display": "existing.txt", "status": "modified", "added": 3, "deleted": 1 }),
                json!({ "path": "mixed.txt", "display": "mixed.txt", "status": "added", "added": 2, "deleted": 0 }),
                json!({ "path": note, "display": format!("{shown}/note.txt"), "status": "added", "added": 2, "deleted": 0 }),
            ]
        );
        assert_eq!(
            h.contents("plain", *seq, 0).await,
            Some(text("before\n", "after\nmore\nagain\n"))
        );
        assert!(!cwd.join(".git").exists());
    }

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

    #[tokio::test]
    async fn ignores_subagent_sessions_and_sessions_without_a_working_directory() {
        let (_repo, cwd) = repository();
        let h = harness(json!({})).await;
        let path = cwd.to_string_lossy().into_owned();
        let mut child = Header::new("child", now_millis(), Some(&path));
        child.delegation_depth = 1;
        let mut origin = Header::new("origin", now_millis(), Some(&path));
        origin.origin = Some("subagent".into());
        let nowhere = Header::new("nowhere", now_millis(), None);
        for header in [child, origin, nowhere] {
            let id = header.id.clone();
            h.create(header);
            h.start(&id, 1).await;
            h.tool(&id).await;
            h.mutate(&id, &cwd, "w.txt", false, || {
                write(&cwd.join("w.txt"), "w\n")
            })
            .await;
            h.end(&id, 1).await;
            assert_eq!(h.records(&id), Vec::<Value>::new(), "{id}");
            std::fs::remove_file(cwd.join("w.txt")).unwrap();
        }
        // 不是工具调用发起的改动不记，也不报错
        h.tool("unknown").await;
    }

    #[tokio::test]
    async fn stops_recording_when_the_plugin_is_disabled() {
        let (_repo, cwd) = repository();
        let h = harness(json!({})).await;
        h.open("disabled", &cwd);
        h.start("disabled", 1).await;
        h.tool("disabled").await;
        h.app.disable("workspace-changes").unwrap();
        write(&cwd.join("three.txt"), "3\n");
        h.tool("disabled").await;
        h.stopping("disabled", 1).await;
        h.end("disabled", 1).await;
        assert_eq!(h.records("disabled"), Vec::<Value>::new());
    }
}
