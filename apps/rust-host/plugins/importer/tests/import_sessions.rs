//! 项目与会话，由 0.12 的 `import-sessions.test.ts` 翻译：会话归入项目、worktree 的目录切换、归档与置顶、本机状态、附件、改动记录
//! 过大与 goal 库损坏、只读一次大块旧数据、重跑与续写，以及匿名化样本与分叉出的会话。会话存储、附件与改动副本用真的，工作区登记
//! 用内存实现（它的挂接校验由 workspace 插件的单测覆盖）。
//!
//! 与 0.12 的不同：0.12 写投影缓存的地方这里通知会话目录变了。

mod common;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;

use common::targets::{FakeHost, Round, run_round};
use common::with_continued_turn;
use ftai_plugin_importer::import_local_state::imported_local_states;
use ftai_plugin_importer::import_projects::project_step;
use ftai_plugin_importer::import_sessions::{
    SessionStepOptions, SessionTarget, imported_session_id, session_step,
};
use ftai_plugin_importer::ledger::Ledger;
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::providers::route_of;
use ftai_plugin_importer::runner::ImportStep;
use ftai_plugin_importer::session_check::check_session_log;
use ftai_plugin_importer::types::UnitStatus;
use ftai_session::Event;
use serde_json::{Value, json};

fn samples() -> PathBuf {
    PathBuf::from(std::env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("tests/fixtures/samples")
}

fn ledger(host: &FakeHost) -> Arc<Ledger> {
    Arc::new(Ledger::open(&host.home().join("storages")).unwrap())
}

fn steps(host: &FakeHost, ftai_home: &Path, ledger: &Arc<Ledger>) -> Vec<ImportStep> {
    let legacy = Arc::new(LegacyFiles::new(ftai_home, None));
    let routes = ledger.clone();
    vec![
        project_step(legacy.clone(), host.workspaces.clone()),
        session_step(
            legacy,
            SessionTarget {
                store: host.sessions.clone(),
                workspaces: host.workspaces.clone(),
                attachments: host.attachments.clone(),
                changes: host.changes.clone(),
                default_directory: host.default_directory.clone(),
                catalog_changed: host.targets().catalog_changed,
            },
            SessionStepOptions {
                importer: 1,
                route_of: Arc::new(move |name, model| route_of(&routes, name, model)),
            },
        ),
    ]
}

async fn run(host: &FakeHost, ftai_home: &Path) -> Round {
    run_round(&steps(host, ftai_home, &ledger(host)), &ledger(host)).await
}

fn events(host: &FakeHost, id: &str) -> Vec<Event> {
    host.sessions.read(id).unwrap().unwrap().events
}

/// 这一类的进度：总数、完成、新导入、跳过、失败。
fn counts(round: &Round, kind: &str) -> (u64, u64, u64, u64, u64) {
    let step = round
        .status
        .steps
        .iter()
        .find(|step| step.kind == kind)
        .unwrap();
    (
        step.total,
        step.done,
        step.imported,
        step.skipped,
        step.failed,
    )
}

/// 1×1 的 PNG。
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn message(id: &str, role: &str, created_at: u64, content: &str) -> Value {
    let mut message = json!({ "id": id, "sessionId": "", "role": role, "content": content, "createdAt": created_at, "endedAt": created_at + 10, "status": "done" });
    if role == "assistant" {
        message["blocks"] = json!([{ "type": "text", "text": content }]);
    }
    message
}

struct Legacy {
    ftai_home: PathBuf,
    newer: PathBuf,
    root: PathBuf,
}

/// 一份小的旧数据：两个本地项目（一个目录已不在）、一个远程项目，以及各种归属与状态的会话。
fn legacy_home(root: &Path) -> Legacy {
    let ftai_home = root.join(".ftai");
    let (older, newer) = (root.join("older"), root.join("newer"));
    std::fs::create_dir_all(ftai_home.join("desktop/session-messages")).unwrap();
    std::fs::create_dir_all(&older).unwrap();
    std::fs::create_dir_all(&newer).unwrap();
    let projects = json!([
        { "id": "p-older", "name": "旧项目", "folderPath": older, "createdAt": 1, "updatedAt": 10, "pinned": true },
        { "id": "p-newer", "name": "新项目", "folderPath": newer, "createdAt": 1, "updatedAt": 20, "pinned": true },
        { "id": "p-gone", "name": "目录不在", "folderPath": root.join("gone"), "createdAt": 1, "updatedAt": 30, "pinned": true },
        { "id": "p-remote", "name": "远程", "remote": { "hostId": "h", "cwd": "/srv" }, "createdAt": 1, "updatedAt": 40 },
    ]);
    let session = |id: &str, fields: Value| {
        let mut session = json!({ "id": id, "title": id, "createdAt": 100, "updatedAt": 200, "selectedProviderName": "FTAI", "selectedModel": "m" });
        for (key, value) in fields.as_object().unwrap() {
            session[key] = value.clone();
        }
        session
    };
    let sessions = vec![
        session(
            "s-in-project",
            json!({ "projectId": "p-newer", "cwd": newer, "pinned": true, "remoteOrigin": true }),
        ),
        session(
            "s-worktree",
            json!({ "projectId": "p-newer", "cwd": newer.join(".worktrees/x") }),
        ),
        session(
            "s-gone-dir",
            json!({ "projectId": "p-gone", "cwd": root.join("gone") }),
        ),
        session(
            "s-deleted-project",
            json!({ "projectId": "p-deleted", "cwd": older }),
        ),
        session(
            "s-archived",
            json!({ "projectId": "p-older", "cwd": older, "archived": true, "pinned": true }),
        ),
        session(
            "s-chat",
            json!({
                "projectId": null,
                "draft": "草稿",
                "draftGoal": false,
                "draftAttachments": [{ "id": "a1", "kind": "file", "name": "a.txt", "path": "/a.txt", "createdAt": 1 }, "bad"],
                "promptHistory": ["问", "", 3],
                "unreadAfterStream": true,
                "scrollTop": 30,
                "worktree": { "path": "/w", "branch": "b" },
            }),
        ),
        session(
            "s-remote",
            json!({ "projectId": "p-remote", "draft": "远程" }),
        ),
        session("s-pending", json!({ "projectId": null, "pending": true })),
    ];
    std::fs::write(
        ftai_home.join("desktop/projects.json"),
        projects.to_string(),
    )
    .unwrap();
    // s-chat 带一个文件附件（旧版暂存的副本在 desktop/attachments 下）、一张浏览器截图与一个新界面不显示的审批块
    std::fs::create_dir_all(ftai_home.join("desktop/attachments/s-chat-u/0")).unwrap();
    std::fs::write(
        ftai_home.join("desktop/attachments/s-chat-u/0/a.txt"),
        "附件内容",
    )
    .unwrap();
    std::fs::write(
        ftai_home.join("desktop/sessions.json"),
        Value::Array(sessions.clone()).to_string(),
    )
    .unwrap();
    for session in &sessions {
        let id = session["id"].as_str().unwrap();
        let mut messages = vec![
            message(&format!("{id}-u"), "user", 110, "问"),
            message(&format!("{id}-a"), "assistant", 120, "答"),
        ];
        if id == "s-chat" {
            messages[0]["attachments"] = json!([{ "id": "f1", "kind": "file", "name": "a.txt", "path": "/Users/x/a.txt", "createdAt": 110 }]);
            messages[1]["blocks"] = json!([
                { "type": "approval", "requestId": "q1" },
                { "type": "tool", "item": { "type": "dynamicToolCall", "id": "b1", "namespace": "ftai_browser", "tool": "browser_screenshot", "arguments": {}, "contentItems": [{ "type": "inputImage", "imageUrl": format!("data:image/png;base64,{PNG}") }], "success": true, "status": "completed" } },
                { "type": "text", "text": "答" },
            ]);
        }
        std::fs::write(
            ftai_home.join(format!("desktop/session-messages/{id}.json")),
            Value::Array(messages).to_string(),
        )
        .unwrap();
    }
    Legacy {
        ftai_home,

        newer,
        root: root.to_path_buf(),
    }
}

fn sorted(mut ids: Vec<String>) -> Vec<String> {
    ids.sort();
    ids
}

#[tokio::test]
async fn projects_become_workspaces_and_sessions_join_them() {
    // 项目建成工作区（顺序同旧版），会话归入项目；worktree 会话记目录切换；项目已删除的归档；远程与未发出的跳过
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    let host = FakeHost::default();
    let round = run(&host, &legacy.ftai_home).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(counts(&round, "project"), (4, 2, 2, 2, 0));
    assert_eq!(counts(&round, "session"), (8, 6, 6, 2, 0));

    let workspaces = host.workspaces.list();
    let titles: Vec<&str> = workspaces.iter().map(|(title, _)| title.as_str()).collect();
    assert_eq!(titles, ["新项目", "旧项目"]);
    assert_eq!(
        sorted(workspaces[0].1.clone()),
        [
            imported_session_id("s-in-project"),
            imported_session_id("s-worktree")
        ]
    );
    assert_eq!(workspaces[1].1, [imported_session_id("s-archived")]);
    assert_eq!(
        sorted(host.workspaces.archived.lock().unwrap().clone()),
        [
            imported_session_id("s-archived"),
            imported_session_id("s-deleted-project")
        ]
    );
    assert_eq!(
        *host.workspaces.pinned.lock().unwrap(),
        [imported_session_id("s-in-project")]
    );

    let header = |id: &str| {
        host.sessions
            .read(&imported_session_id(id))
            .unwrap()
            .unwrap()
            .header
    };
    assert_eq!(
        header("s-worktree").cwd.as_deref(),
        Some(legacy.newer.to_str().unwrap())
    );
    assert_eq!(
        header("s-gone-dir").cwd.as_deref(),
        Some(legacy.root.join("gone").to_str().unwrap())
    );
    assert_eq!(
        header("s-chat").cwd.as_deref(),
        Some(host.default_directory.to_str().unwrap())
    );
    let change = events(&host, &imported_session_id("s-worktree"))
        .into_iter()
        .find(|event| event.kind == "working-directory/change")
        .unwrap();
    assert_eq!(
        change.data,
        json!({ "cwd": legacy.newer.join(".worktrees/x") })
    );
    // 每个会话写完通知一次会话目录变了
    assert_eq!(host.catalog_changes.load(Ordering::SeqCst), 6);
}

#[tokio::test]
async fn local_states_cover_imported_sessions_and_pinned_projects() {
    // 本机状态只给已导入的会话（按新 id），滚动位置与 worktree 不给；置顶项目按旧侧栏顺序换成工作区 id；手机端建的会话注明来源
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    let host = FakeHost::default();
    run(&host, &legacy.ftai_home).await;
    let ledger = ledger(&host);
    let states = imported_local_states(&LegacyFiles::new(&legacy.ftai_home, None), &ledger)
        .await
        .unwrap();
    assert_eq!(
        serde_json::to_value(&states.sessions).unwrap(),
        json!({
            imported_session_id("s-chat"): {
                "draft": "草稿",
                "draftAttachments": [{ "id": "a1", "kind": "file", "name": "a.txt", "path": "/a.txt", "createdAt": 1 }],
                "promptHistory": ["问"],
                "unreadAfterStream": true,
            },
        })
    );
    // 目录不在的项目没导入，不给
    let id_of = |title: &str| {
        let created = host.workspaces.created.lock().unwrap();
        created
            .iter()
            .find(|(_, name, _)| name.as_deref() == Some(title))
            .unwrap()
            .2
            .clone()
    };
    assert_eq!(
        states.pinned_project_ids,
        [id_of("新项目"), id_of("旧项目")]
    );
    assert_eq!(
        ledger
            .unit("session", "s-in-project")
            .unwrap()
            .unwrap()
            .notes,
        Some(vec!["remote-control-origin".to_owned()])
    );
}

#[tokio::test]
async fn files_and_screenshots_go_to_the_attachment_store_and_hidden_content_is_counted() {
    // 日志里写引用；新界面不显示的旧内容按种类记进台账
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    let host = FakeHost::default();
    run(&host, &legacy.ftai_home).await;
    let chat = events(&host, &imported_session_id("s-chat"));
    let user = chat
        .iter()
        .find(|event| event.kind == "user/message")
        .unwrap();
    let file = user.data["content"]
        .as_array()
        .unwrap()
        .iter()
        .find(|block| block["type"] == "file")
        .unwrap()["attachment"]
        .clone();
    assert_eq!(file["name"], "a.txt");
    assert_eq!(file["bytes"], "附件内容".len());
    let reference: ftai_agent::attachments::FileRef = serde_json::from_value(file).unwrap();
    assert!(
        host.attachments
            .file_host_path(&reference)
            .unwrap()
            .is_file()
    );
    let result = chat
        .iter()
        .find(|event| event.kind == "tool/result")
        .unwrap();
    let content = result.data["message"]["content"].as_array().unwrap();
    assert_eq!(content.len(), 1);
    assert_eq!(content[0]["type"], "image");
    let screenshot: ftai_agent::attachments::ImageRef =
        serde_json::from_value(content[0]["attachment"].clone()).unwrap();
    host.attachments.read_image(&screenshot).await.unwrap();
    let ledger = ledger(&host);
    let chat_record = ledger.unit("session", "s-chat").unwrap().unwrap();
    assert_eq!(chat_record.status, UnitStatus::Done);
    assert_eq!(
        chat_record
            .legacy
            .map(|legacy| legacy.into_iter().collect::<Vec<_>>()),
        Some(vec![("approval".to_owned(), 1)])
    );
    assert_eq!(
        ledger
            .unit("session", "s-in-project")
            .unwrap()
            .unwrap()
            .legacy,
        None
    );
}

/// 让 `desktop/local-changes.json` 大到 0.12 读不出（稀疏文件，不真的写 2GB）。
fn make_local_changes_too_large(ftai_home: &Path) {
    let file = std::fs::File::create(ftai_home.join("desktop/local-changes.json")).unwrap();
    file.set_len(1 << 31).unwrap();
}

#[tokio::test]
async fn local_changes_too_large_to_read_are_listed_and_sessions_still_import() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    make_local_changes_too_large(&legacy.ftai_home);
    let host = FakeHost::default();
    let round = run(&host, &legacy.ftai_home).await;
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(counts(&round, "session"), (9, 6, 6, 3, 0));
    let record = ledger(&host)
        .unit("session", "local-changes")
        .unwrap()
        .unwrap();
    assert_eq!(record.status, UnitStatus::Skipped);
    assert_eq!(record.reason.as_deref(), Some("local-changes-too-large"));
}

#[tokio::test]
async fn a_malformed_goal_database_is_listed_and_the_conclusion_carries_over() {
    // goal 库已损坏时会话照常导入、不带 goal；之后的每一轮沿用这个结论
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    std::fs::write(
        legacy.ftai_home.join("goals_1.sqlite"),
        "not a database ".repeat(400),
    )
    .unwrap();
    let host = FakeHost::default();
    for imported in [6, 0] {
        let round = run(&host, &legacy.ftai_home).await;
        assert_eq!(round.failures, Vec::<String>::new());
        assert_eq!(counts(&round, "session"), (9, 6, imported, 3, 0));
        let record = ledger(&host).unit("session", "goals").unwrap().unwrap();
        assert_eq!(record.reason.as_deref(), Some("goals-malformed"));
    }
}

#[tokio::test]
async fn once_everything_is_imported_the_large_legacy_data_is_not_read() {
    // 要导的会话都导完后，之后的每一轮不读改动记录、rollout 目录与 goal 库；改动记录过大那一项沿用上一轮的结论
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    make_local_changes_too_large(&legacy.ftai_home);
    let host = FakeHost::default();
    run(&host, &legacy.ftai_home).await;
    // 换成读了就报错的样子：真去读的话整类失败
    std::fs::remove_file(legacy.ftai_home.join("desktop/local-changes.json")).unwrap();
    std::fs::create_dir(legacy.ftai_home.join("desktop/local-changes.json")).unwrap();
    std::fs::create_dir(legacy.ftai_home.join("goals_1.sqlite")).unwrap();
    let round = run(&host, &legacy.ftai_home).await;
    // 按规则跳过的 2 个会话每轮重新判断，也不需要这些数据
    assert_eq!(round.failures, Vec::<String>::new());
    assert_eq!(counts(&round, "session"), (9, 6, 0, 3, 0));
    let record = ledger(&host)
        .unit("session", "local-changes")
        .unwrap()
        .unwrap();
    assert_eq!(record.reason.as_deref(), Some("local-changes-too-large"));
}

fn event_counts(host: &FakeHost) -> Vec<(String, usize)> {
    let mut counts: Vec<(String, usize)> = host
        .sessions
        .list()
        .into_iter()
        .map(|listed| {
            let id = listed.header.id;
            let count = events(host, &id).len();
            (id, count)
        })
        .collect();
    counts.sort();
    counts
}

#[tokio::test]
async fn rerunning_is_a_no_op_and_a_lost_ledger_only_verifies() {
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    let host = FakeHost::default();
    run(&host, &legacy.ftai_home).await;
    let before = event_counts(&host);
    let again = run(&host, &legacy.ftai_home).await;
    let done: Vec<u64> = again.status.steps.iter().map(|step| step.done).collect();
    assert_eq!(done, [2, 6]);

    // 模拟写完会话、还没记台账就退出：去掉台账再跑
    std::fs::remove_dir_all(host.home().join("storages/ftai_import")).unwrap();
    let rerun = run(&host, &legacy.ftai_home).await;
    assert_eq!(rerun.failures, Vec::<String>::new());
    assert_eq!(event_counts(&host), before);
}

#[tokio::test]
async fn half_written_sessions_continue_and_diverged_ones_fail_without_overwriting() {
    // 已有的是前一段就续写；用户已在新版里继续的不再写；内容不同的记为失败、不覆盖
    let dir = tempfile::tempdir().unwrap();
    let legacy = legacy_home(dir.path());
    let reference = FakeHost::default();
    run(&reference, &legacy.ftai_home).await;
    let full = |id: &str| {
        reference
            .sessions
            .read(&imported_session_id(id))
            .unwrap()
            .unwrap()
    };

    let host = FakeHost::default();
    let seed = |id: &str, list: Vec<Event>| {
        let mut writer = host.sessions.create_writer(full(id).header).unwrap();
        writer.append(list).unwrap();
    };
    // 头里的目录要两边相同：用有自己工作目录的会话（没有的取各自宿主的默认目录）
    let half = full("s-deleted-project").events;
    seed("s-deleted-project", half[..3].to_vec());
    let continued = full("s-in-project").events;
    let mut extended = continued.clone();
    extended.push(Event::new("turn/start", json!({ "turn": 2 })));
    seed("s-in-project", extended);
    let other = full("s-archived").events;
    let mut retitled = other[1].clone();
    retitled.data = json!({ "title": "别的", "messageSeqs": [], "source": { "kind": "user" } });
    seed("s-archived", vec![other[0].clone(), retitled]);

    let round = run(&host, &legacy.ftai_home).await;
    assert_eq!(round.failures, ["session s-archived: session-conflict"]);
    assert_eq!(
        events(&host, &imported_session_id("s-deleted-project")),
        half
    );
    assert_eq!(
        events(&host, &imported_session_id("s-in-project")).len(),
        continued.len() + 1
    );
    assert_eq!(events(&host, &imported_session_id("s-archived")).len(), 2);
}

#[tokio::test]
async fn sample_sessions_are_written_and_read_back() {
    for entry in std::fs::read_dir(samples()).unwrap() {
        let sample = entry.unwrap().path();
        let host = FakeHost::default();
        let round = run(&host, &sample.join("ftai")).await;
        assert_eq!(round.failures, Vec::<String>::new(), "{}", sample.display());
        let (total, done, _, skipped, _) = counts(&round, "session");
        assert_eq!(done + skipped, total);
        assert_eq!(host.catalog_changes.load(Ordering::SeqCst) as u64, done);
        let listed = host.sessions.list();
        // 子 agent 写成子会话：头指回父会话，父会话里记着它；子会话的权限只有委派时随父会话的那几条
        let children: Vec<_> = listed
            .iter()
            .filter(|item| item.header.origin.as_deref() == Some("subagent"))
            .collect();
        assert!(!children.is_empty());
        for child in &children {
            let parent = events(&host, child.header.parent_session.as_deref().unwrap());
            assert!(parent.iter().any(|event| event.kind == "subagent/catalog"
                && event.data["childId"] == child.header.id.as_str()));
            let own: Vec<Value> = events(&host, &child.header.id)
                .into_iter()
                .filter(|event| event.kind == "approval/policy")
                .map(|event| event.data)
                .collect();
            assert_eq!(own, [json!({ "policy": "never", "source": "delegation" })]);
        }
        // 每轮改动：记录指向写它的会话，两侧的副本都存进了那个会话的存储
        let mut records = 0;
        for item in &listed {
            for event in events(&host, &item.header.id) {
                if event.kind != "plugin:ftai/workspace-changes" {
                    continue;
                }
                records += 1;
                assert_eq!(event.data["store"]["session"], item.header.id.as_str());
                let store = ftai_plugin_workspace_changes::contents::session_directory(
                    &host.home().join("workspace-changes"),
                    &item.header.id,
                )
                .unwrap();
                for side in event.data["files"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .flat_map(|file| [&file["before"], &file["after"]])
                {
                    if side["kind"] == "capture" {
                        assert!(
                            store
                                .join("captures")
                                .join(side["id"].as_str().unwrap())
                                .is_file()
                        );
                    }
                }
            }
        }
        assert!(records > 0);
        // 用户在新版里接着对话：宿主写的系统提示接在导入的历史之后，核心照样读得回来（开头那条空的系统消息占着位置）
        for item in listed
            .iter()
            .filter(|item| item.header.origin.as_deref() != Some("subagent"))
        {
            let stored = events(&host, &item.header.id);
            check_session_log(&item.header, &with_continued_turn(&stored, None))
                .await
                .unwrap();
        }
    }
}

/// 与 0.12 的 TS 导入器在同一份样本上写出的日志与改动副本相同（`expected/session-logs/`，由当时的
/// TS 导入器生成，TS 导入器随后删除）：宿主数据目录与默认工作目录换成
/// `<host-home>`、`<default-cwd>`，其余原样。按 JSON 值逐行比较，键的先后不算不同。
#[tokio::test]
async fn sample_sessions_are_written_like_the_ts_importer() {
    for entry in std::fs::read_dir(samples()).unwrap() {
        let sample = entry.unwrap().path();
        let expected = sample.join("expected/session-logs");
        let host = FakeHost::default();
        let round = run(&host, &sample.join("ftai")).await;
        assert_eq!(round.failures, Vec::<String>::new(), "{}", sample.display());
        let (default_directory, home) = (
            host.default_directory.to_string_lossy().into_owned(),
            host.home().to_string_lossy().into_owned(),
        );
        let normalize = |text: String| -> Value {
            serde_json::from_str(
                &text
                    .replace(&default_directory, "<default-cwd>")
                    .replace(&home, "<host-home>"),
            )
            .unwrap()
        };
        let mut ids = Vec::new();
        for item in host.sessions.list() {
            let id = item.header.id.clone();
            let actual: Vec<Value> = std::iter::once(serde_json::to_string(&item.header).unwrap())
                .chain(events(&host, &id).iter().map(Event::to_line))
                .map(normalize)
                .collect();
            let file = expected.join(format!("{id}.jsonl"));
            let wanted: Vec<Value> = std::fs::read_to_string(&file)
                .unwrap_or_else(|error| panic!("{}: {error}", file.display()))
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(actual.len(), wanted.len(), "{id}: line count");
            for (index, (actual, wanted)) in actual.iter().zip(&wanted).enumerate() {
                assert_eq!(actual, wanted, "{id}: line {index}");
            }
            ids.push(format!("{id}.jsonl"));
        }
        // 写出的会话正好是 TS 导入器写出的那些
        let mut files: Vec<String> = std::fs::read_dir(&expected)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|name| name.ends_with(".jsonl"))
            .collect();
        files.sort();
        ids.sort();
        assert_eq!(ids, files, "{}", sample.display());
        // 改动副本：键是「会话 id/内容的 SHA-1」，内容同样归一化
        let captures: serde_json::Map<String, Value> =
            serde_json::from_str(&std::fs::read_to_string(expected.join("captures.json")).unwrap())
                .unwrap();
        assert!(!captures.is_empty());
        for (key, content) in &captures {
            let (session, sha) = key.split_once('/').unwrap();
            let store = ftai_plugin_workspace_changes::contents::session_directory(
                &host.home().join("workspace-changes"),
                session,
            )
            .unwrap();
            let saved = std::fs::read_to_string(store.join("captures").join(sha)).unwrap();
            let saved = saved
                .replace(&default_directory, "<default-cwd>")
                .replace(&home, "<host-home>");
            assert_eq!(Some(saved.as_str()), content.as_str(), "{key}");
        }
    }
}

fn copy_dir(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).unwrap();
    for entry in std::fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[tokio::test]
async fn top_level_forks_import_as_separate_sessions_with_their_own_subagents() {
    // 旧版「从这条回答分叉」：thread/fork 的新 rollout 先写自己的 session_meta（带 forked_from_id），再原样复制父 thread 的全部
    // 条目（含父会话的 session_meta），之后是分叉后的新轮次。用 fixture 里一个带子 agent、从 rollout 回放的会话造一个：从最新回答
    // 分叉，再问一轮。分叉会话不带界面缓存，走回放。
    let dir = tempfile::tempdir().unwrap();
    let ftai_home = dir.path().join("ftai");
    copy_dir(&samples().join("local-2026-10-18/ftai"), &ftai_home);
    let sessions: Vec<Value> = serde_json::from_str(
        &std::fs::read_to_string(ftai_home.join("desktop/sessions.json")).unwrap(),
    )
    .unwrap();
    let parent = sessions
        .iter()
        .find(|session| session["id"] == "s-nr113s2i")
        .unwrap()
        .clone();
    let parent_rollout = "sessions/2026/07/28/rollout-2026-07-28T17-11-59-019fa7c7-d509-77e3-ae70-14767a7690f8.jsonl";
    let parent_text = std::fs::read_to_string(ftai_home.join(parent_rollout)).unwrap();
    let parent_text = parent_text.trim_end();
    let mut meta: Value =
        serde_json::from_str(&parent_text[..parent_text.find('\n').unwrap()]).unwrap();
    assert_eq!(meta["type"], "session_meta");
    let fork_thread = "01a1b2c3-d4e5-7f00-8000-000000000f0c";
    let at = "2026-10-01T00:00:00.000Z";
    meta["timestamp"] = at.into();
    meta["payload"]["id"] = fork_thread.into();
    meta["payload"]["timestamp"] = at.into();
    meta["payload"]["forked_from_id"] = parent["threadId"].clone();
    let event = |payload: Value| {
        json!({ "timestamp": at, "type": "event_msg", "payload": payload }).to_string()
    };
    let fork_text = [
        meta.to_string(),
        parent_text.to_owned(),
        event(json!({ "type": "task_started", "turn_id": "fork-turn", "started_at": 1_790_000_000, "model_context_window": null })),
        event(json!({ "type": "user_message", "client_id": null, "message": "分叉后的问题", "images": [], "local_images": [], "text_elements": [] })),
        event(json!({ "type": "agent_message", "message": "分叉后的回答", "phase": null })),
        event(json!({ "type": "task_complete", "turn_id": "fork-turn", "completed_at": 1_790_000_002, "duration_ms": 2000 })),
    ]
    .join("\n");
    std::fs::create_dir_all(ftai_home.join("sessions/2026/10/01")).unwrap();
    std::fs::write(
        ftai_home.join(format!(
            "sessions/2026/10/01/rollout-2026-10-01T00-00-00-{fork_thread}.jsonl"
        )),
        format!("{fork_text}\n"),
    )
    .unwrap();
    let mut fork = parent.clone();
    fork["id"] = "s-fork".into();
    fork["threadId"] = fork_thread.into();
    fork["archived"] = false.into();
    fork["createdAt"] = 1_790_812_800_000_u64.into();
    fork["updatedAt"] = 1_790_812_800_000_u64.into();
    std::fs::write(
        ftai_home.join("desktop/sessions.json"),
        json!([fork, parent]).to_string(),
    )
    .unwrap();

    let host = FakeHost::default();
    let round = run(&host, &ftai_home).await;
    assert_eq!(round.failures, Vec::<String>::new());
    let (total, done, ..) = counts(&round, "session");
    assert_eq!((total, done), (2, 2));

    let users = |id: &str| -> Vec<Value> {
        events(&host, id)
            .into_iter()
            .filter(|event| event.kind == "user/message")
            .map(|event| event.data)
            .collect()
    };
    let (fork_id, parent_id) = (
        imported_session_id("s-fork"),
        imported_session_id("s-nr113s2i"),
    );
    let (fork_users, parent_users) = (users(&fork_id), users(&parent_id));
    assert_eq!(fork_users[..fork_users.len() - 1], parent_users[..]);
    assert!(
        fork_users
            .last()
            .unwrap()
            .to_string()
            .contains("分叉后的问题")
    );

    // 子会话按父会话分开：两边各一份，id 不同，指向同一个旧 thread
    let listed = host.sessions.list();
    let of = |id: &str| -> Vec<String> {
        listed
            .iter()
            .filter(|item| {
                item.header.origin.as_deref() == Some("subagent")
                    && item.header.parent_session.as_deref() == Some(id)
            })
            .map(|item| item.header.id.clone())
            .collect()
    };
    assert!(!of(&parent_id).is_empty());
    assert_eq!(of(&fork_id).len(), of(&parent_id).len());
    assert!(of(&fork_id).iter().all(|id| !of(&parent_id).contains(id)));
}
