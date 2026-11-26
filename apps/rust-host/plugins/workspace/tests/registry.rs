//! 工作区登记。前两项由 0.12 的 `workspace.test.ts` 翻译（派生点：缓存里没有的会话只读它自己的头）；
//! 其余是登记本身的行为（0.12 用的是 `workspace` 自带的实现与测试，包里没有），照 0.12 的语义写：
//! 新建去重与顺序、改名、撤销登记、排序、按会话头核对的归属、归档与置顶、历史引导、中断修改的收尾、写前重读。

use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use ftai_framework::App;
use ftai_plugin_workspace::registry::{SessionHeaders, WorkspaceRegistry};
use ftai_plugin_workspace::types::{
    SessionActivity, SessionActivityRequest, WorkspaceChanged, WorkspaceSessionActivity,
    WorkspaceSessionStop,
};
use ftai_remote::RemoteError;
use ftai_session::{Event, Header, SessionStore};
use serde_json::{Value, json};

/// 会话存储，记下全量列出的次数。
struct Counting {
    store: SessionStore,
    lists: AtomicUsize,
}

impl SessionHeaders for Counting {
    fn list(&self) -> Vec<Header> {
        self.lists.fetch_add(1, Ordering::SeqCst);
        SessionHeaders::list(&self.store)
    }

    fn find(&self, id: &str) -> Option<Header> {
        SessionHeaders::find(&self.store, id)
    }
}

struct Host {
    _dir: tempfile::TempDir,
    root: PathBuf,
    app: App,
    sessions: Arc<Counting>,
    project: String,
}

impl Host {
    fn new() -> Host {
        let dir = tempfile::tempdir().unwrap();
        let root = dunce::canonicalize(dir.path()).unwrap();
        let project = root.join("project");
        std::fs::create_dir(&project).unwrap();
        let sessions = Arc::new(Counting {
            store: SessionStore::new(&root.join("home")),
            lists: AtomicUsize::new(0),
        });
        Host {
            _dir: dir,
            project: project.to_string_lossy().into_owned(),
            root,
            app: App::new(),
            sessions,
        }
    }

    fn home(&self) -> PathBuf {
        self.root.join("home")
    }

    fn open(&self) -> WorkspaceRegistry {
        WorkspaceRegistry::open(
            self.app.context().clone(),
            &self.home(),
            self.sessions.clone(),
        )
        .unwrap()
    }

    /// 直接写进会话存储、没经过会话服务的会话（数据导入就是这样写的）。
    fn stored(&self, id: &str, cwd: &str, created_at: u64) -> String {
        let mut writer = self
            .sessions
            .store
            .create_writer(Header::new(id, created_at, Some(cwd)))
            .unwrap();
        // 没有事件的会话不落盘；写一条标题
        writer
            .append(vec![Event::new(
                "session/title",
                json!({ "title": id, "messageSeqs": [], "source": { "kind": "user" } }),
            )])
            .unwrap();
        id.to_owned()
    }

    fn dir(&self, name: &str) -> String {
        let path = self.root.join(name);
        std::fs::create_dir_all(&path).unwrap();
        path.to_string_lossy().into_owned()
    }

    fn storage(&self) -> Value {
        serde_json::from_str(
            &std::fs::read_to_string(self.home().join("storages").join("workspace.json")).unwrap(),
        )
        .unwrap()
    }

    fn write_storage(&self, value: &Value) {
        let path = self.home().join("storages").join("workspace.json");
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, serde_json::to_string_pretty(value).unwrap()).unwrap();
    }
}

fn failure<T: std::fmt::Debug>(result: Result<T, RemoteError>, code: &str) -> RemoteError {
    let error = result.expect_err(code);
    assert_eq!(error.code, code, "{}", error.message);
    error
}

fn sorted(mut ids: Vec<String>) -> Vec<String> {
    ids.sort();
    ids
}

mod derived {
    use super::*;

    #[tokio::test]
    async fn sessions_missing_from_the_cache_read_only_their_own_header_and_startup_lists_nothing_more()
     {
        let host = Host::new();
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let lists = host.sessions.lists.load(Ordering::SeqCst);

        // 同导入：写一个、挂一个（上游每挂一个都全量重读一次）
        let mut ids = Vec::new();
        for index in 0..4 {
            let id = host.stored(&format!("s-{index}"), &host.project, 1);
            registry
                .attach_session(&workspace.workspace_id, &id)
                .await
                .unwrap();
            ids.push(id);
        }
        registry.archive_session(&ids[1], false).await.unwrap();
        ids.push(host.stored("s-4", &host.project, 1));
        registry.pin_session(&ids[4]).await.unwrap();

        assert_eq!(host.sessions.lists.load(Ordering::SeqCst), lists);
        let snapshot = registry.snapshot().unwrap();
        assert_eq!(
            sorted(snapshot.workspaces[0].session_ids.clone()),
            sorted(ids[..4].to_vec())
        );
        assert_eq!(snapshot.archived_session_ids, vec![ids[1].clone()]);
        assert_eq!(snapshot.pinned_session_ids, vec![ids[4].clone()]);
    }

    #[tokio::test]
    async fn sessions_missing_from_storage_still_fail_archive_and_pin_and_attaching_is_refused() {
        let host = Host::new();
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let archived = failure(
            registry.archive_session("s-missing", true).await,
            "session/not-found",
        );
        assert_eq!(archived.details, Some(json!({ "sessionId": "s-missing" })));
        failure(registry.pin_session("s-missing").await, "session/not-found");
        let attach = failure(
            registry
                .attach_session(&workspace.workspace_id, "s-missing")
                .await,
            "workspace/attach-invalid",
        );
        assert!(
            attach
                .message
                .contains("session persistence holds no such session"),
            "{}",
            attach.message
        );
    }
}

mod workspaces {
    use super::*;

    #[tokio::test]
    async fn create_reuses_the_canonical_path_and_new_workspaces_go_first() {
        let host = Host::new();
        let registry = host.open();
        let (first, created) = registry.create(&host.project, None).await.unwrap();
        assert!(created);
        assert_eq!(
            (first.path.as_str(), first.title.as_str()),
            (host.project.as_str(), "project")
        );
        // 结尾的分隔符与 `..` 都按真实路径归一
        let alias = format!(
            "{}{}..{}project{}",
            host.project,
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR,
            std::path::MAIN_SEPARATOR
        );
        let (again, created) = registry.create(&alias, None).await.unwrap();
        assert!(!created);
        assert_eq!(again.workspace_id, first.workspace_id);

        let (second, _) = registry.create(&host.dir("other"), None).await.unwrap();
        let order: Vec<String> = registry
            .snapshot()
            .unwrap()
            .workspaces
            .into_iter()
            .map(|w| w.workspace_id)
            .collect();
        assert_eq!(
            order,
            vec![second.workspace_id.clone(), first.workspace_id.clone()]
        );
        // 写下的文件与 0.12 同格式
        let stored = host.storage();
        assert_eq!(stored["unit"], json!({ "name": "workspace", "version": 2 }));
        assert_eq!(stored["global"]["initialized"], true);
        assert_eq!(
            stored["tables"]["workspaces"][&first.workspace_id]["path"],
            json!(host.project)
        );
    }

    #[tokio::test]
    async fn create_rejects_relative_missing_and_non_directory_paths() {
        let host = Host::new();
        let registry = host.open();
        let relative = failure(
            registry.create("relative/dir", None).await,
            "workspace/invalid-path",
        );
        assert_eq!(relative.details, Some(json!({ "path": "relative/dir" })));
        failure(
            registry
                .create(&host.root.join("missing").to_string_lossy(), None)
                .await,
            "workspace/invalid-path",
        );
        let file = host.root.join("file.txt");
        std::fs::write(&file, "x").unwrap();
        failure(
            registry.create(&file.to_string_lossy(), None).await,
            "workspace/invalid-path",
        );
        assert!(registry.snapshot().unwrap().workspaces.is_empty());
    }

    #[tokio::test]
    async fn rename_trims_rejects_blank_and_duplicate_names_and_unknown_workspaces() {
        let host = Host::new();
        let registry = host.open();
        let (first, _) = registry.create(&host.project, None).await.unwrap();
        let (second, _) = registry.create(&host.dir("other"), None).await.unwrap();
        let renamed = registry
            .rename(&first.workspace_id, "  Renamed  ")
            .await
            .unwrap();
        assert_eq!(renamed.title, "Renamed");
        failure(
            registry.rename(&first.workspace_id, "   ").await,
            "gateway/bad-request",
        );
        let conflict = failure(
            registry.rename(&second.workspace_id, "Renamed").await,
            "workspace/name-conflict",
        );
        assert_eq!(conflict.details, Some(json!({ "name": "Renamed" })));
        // 改成自己现在的名字不算冲突
        registry
            .rename(&first.workspace_id, "Renamed")
            .await
            .unwrap();
        let missing = failure(registry.rename("nope", "x").await, "workspace/not-found");
        assert_eq!(missing.details, Some(json!({ "workspaceId": "nope" })));
    }

    #[tokio::test]
    async fn delete_keeps_the_directory_and_insert_before_moves_within_the_order() {
        let host = Host::new();
        let registry = host.open();
        let (a, _) = registry.create(&host.dir("a"), None).await.unwrap();
        let (b, _) = registry.create(&host.dir("b"), None).await.unwrap();
        let (c, _) = registry.create(&host.dir("c"), None).await.unwrap();
        let ids = |list: &[&str]| list.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>();
        let (a, b, c) = (a.workspace_id, b.workspace_id, c.workspace_id);
        assert_eq!(
            registry.insert_before(&c, None).await.unwrap(),
            ids(&[&b, &a, &c])
        );
        assert_eq!(
            registry.insert_before(&c, Some(&b)).await.unwrap(),
            ids(&[&c, &b, &a])
        );
        assert_eq!(
            registry.insert_before(&a, Some(&a)).await.unwrap(),
            ids(&[&c, &b, &a])
        );
        failure(
            registry.insert_before("nope", None).await,
            "workspace/not-found",
        );
        let anchor = failure(
            registry.insert_before(&a, Some("nope")).await,
            "workspace/not-found",
        );
        assert_eq!(anchor.details, Some(json!({ "workspaceId": "nope" })));

        registry.delete(&b).await.unwrap();
        assert!(host.root.join("b").is_dir());
        let order: Vec<String> = registry
            .snapshot()
            .unwrap()
            .workspaces
            .into_iter()
            .map(|w| w.workspace_id)
            .collect();
        assert_eq!(order, ids(&[&c, &a]));
        assert_eq!(host.storage()["global"].get("pendingMutation"), None);
        failure(registry.delete(&b).await, "workspace/not-found");
    }
}

mod membership {
    use super::*;

    #[tokio::test]
    async fn attaching_checks_the_header_cwd_and_new_sessions_go_first() {
        let host = Host::new();
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let first = host.stored("first", &host.project, 1);
        let second = host.stored("second", &format!("{}/", host.project), 2);
        registry
            .attach_session(&workspace.workspace_id, &first)
            .await
            .unwrap();
        registry
            .attach_session(&workspace.workspace_id, &second)
            .await
            .unwrap();
        // 已在账上的再挂一次不变
        registry
            .attach_session(&workspace.workspace_id, &first)
            .await
            .unwrap();
        assert_eq!(
            registry.snapshot().unwrap().workspaces[0].session_ids,
            vec![second.clone(), first.clone()]
        );

        let elsewhere = host.stored("elsewhere", &host.dir("other"), 3);
        let mismatch = failure(
            registry
                .attach_session(&workspace.workspace_id, &elsewhere)
                .await,
            "workspace/attach-invalid",
        );
        assert!(
            mismatch.message.contains("its cwd resolves to"),
            "{}",
            mismatch.message
        );
        let gone = host.dir("gone");
        let vanished = host.stored("vanished", &gone, 4);
        std::fs::remove_dir(&gone).unwrap();
        let unresolved = failure(
            registry
                .attach_session(&workspace.workspace_id, &vanished)
                .await,
            "workspace/attach-invalid",
        );
        assert!(
            unresolved.message.contains("does not resolve"),
            "{}",
            unresolved.message
        );
        failure(
            registry.attach_session("nope", &first).await,
            "workspace/not-found",
        );
    }

    #[tokio::test]
    async fn sessions_whose_header_no_longer_matches_are_filtered_from_the_projection_and_pruned_on_write()
     {
        let host = Host::new();
        let other = host.dir("other");
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let member = host.stored("member", &host.project, 1);
        registry
            .attach_session(&workspace.workspace_id, &member)
            .await
            .unwrap();
        drop(registry);
        // 账上的会话头指向别的目录（数据被改过）：投影里滤掉，下一次写入时从账上去掉
        let mut stored = host.storage();
        let stranger = host.stored("stranger", &other, 2);
        stored["tables"]["workspaces"][&workspace.workspace_id]["sessionIds"] =
            json!([member, stranger]);
        host.write_storage(&stored);

        let registry = host.open();
        assert_eq!(
            registry.snapshot().unwrap().workspaces[0].session_ids,
            vec![member.clone()]
        );
        registry
            .rename(&workspace.workspace_id, "renamed")
            .await
            .unwrap();
        assert_eq!(
            host.storage()["tables"]["workspaces"][&workspace.workspace_id]["sessionIds"],
            json!([member])
        );
    }

    #[tokio::test]
    async fn insert_session_before_reorders_only_accounted_sessions() {
        let host = Host::new();
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let id = workspace.workspace_id.clone();
        for name in ["a", "b", "c"] {
            let session = host.stored(name, &host.project, 1);
            registry.attach_session(&id, &session).await.unwrap();
        }
        // 挂接排在最前：c b a
        let moved = registry
            .insert_session_before(&id, "a", Some("c"))
            .await
            .unwrap();
        assert_eq!(moved.session_ids, vec!["a", "c", "b"]);
        let appended = registry
            .insert_session_before(&id, "a", None)
            .await
            .unwrap();
        assert_eq!(appended.session_ids, vec!["c", "b", "a"]);
        let invalid = failure(
            registry.insert_session_before(&id, "zz", None).await,
            "workspace/move-invalid",
        );
        assert_eq!(
            invalid.details,
            Some(json!({ "workspaceId": id, "sessionId": "zz" }))
        );
        failure(
            registry.insert_session_before(&id, "a", Some("zz")).await,
            "workspace/move-invalid",
        );
    }
}

mod archive_and_pin {
    use super::*;

    #[tokio::test]
    async fn archiving_drops_the_pin_keeps_the_slot_and_stops_the_sessions_work() {
        let host = Host::new();
        let stopped: Arc<Mutex<Vec<String>>> = Arc::default();
        let seen = stopped.clone();
        host.app.context().on::<WorkspaceSessionStop, _, _>(
            move |request: SessionActivityRequest| {
                let seen = seen.clone();
                async move {
                    seen.lock().unwrap().push(request.session_id);
                    Ok(())
                }
            },
        );
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        let session = host.stored("s", &host.project, 1);
        registry
            .attach_session(&workspace.workspace_id, &session)
            .await
            .unwrap();
        assert_eq!(
            registry.pin_session(&session).await.unwrap(),
            vec![session.clone()]
        );
        assert_eq!(
            registry.archive_session(&session, true).await.unwrap(),
            vec![session.clone()]
        );
        assert_eq!(*stopped.lock().unwrap(), vec![session.clone()]);
        let snapshot = registry.snapshot().unwrap();
        assert!(snapshot.pinned_session_ids.is_empty());
        assert_eq!(snapshot.workspaces[0].session_ids, vec![session.clone()]);
        // 已归档的再归档不写也不再停
        registry.archive_session(&session, true).await.unwrap();
        assert_eq!(stopped.lock().unwrap().len(), 1);

        failure(registry.pin_session(&session).await, "gateway/bad-request");
        assert!(
            registry
                .unarchive_session(&session)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            registry
                .unarchive_session(&session)
                .await
                .unwrap()
                .is_empty()
        );
        assert!(
            registry
                .unpin_session("never-pinned")
                .await
                .unwrap()
                .is_empty()
        );
    }

    #[tokio::test]
    async fn without_stop_activity_a_session_with_running_work_is_refused() {
        let host = Host::new();
        host.app
            .context()
            .on_waterfall::<WorkspaceSessionActivity, _, _>(
                |request: SessionActivityRequest, next| async move {
                    let busy = request.session_id == "busy";
                    let mut activity = next.run(request).await;
                    if busy {
                        activity.push(SessionActivity {
                            kind: "turn".into(),
                            items: None,
                        });
                    }
                    activity
                },
            );
        let registry = host.open();
        let busy = host.stored("busy", &host.project, 1);
        let refused = failure(
            registry.archive_session(&busy, false).await,
            "workspace/session-active",
        );
        assert_eq!(
            refused.details,
            Some(json!({ "sessionId": "busy", "activity": [{ "kind": "turn" }] }))
        );
        assert!(registry.snapshot().unwrap().archived_session_ids.is_empty());
        registry.archive_session(&busy, true).await.unwrap();
    }

    #[tokio::test]
    async fn pins_go_first_and_every_change_is_announced() {
        let host = Host::new();
        let changes = Arc::new(AtomicUsize::new(0));
        let counted = changes.clone();
        host.app.context().on::<WorkspaceChanged, _, _>(move |()| {
            counted.fetch_add(1, Ordering::SeqCst);
            async {}
        });
        let registry = host.open();
        let a = host.stored("a", &host.project, 1);
        let b = host.stored("b", &host.project, 2);
        registry.pin_session(&a).await.unwrap();
        assert_eq!(
            registry.pin_session(&b).await.unwrap(),
            vec![b.clone(), a.clone()]
        );
        assert_eq!(
            registry.pin_session(&a).await.unwrap(),
            vec![b.clone(), a.clone()]
        );
        assert_eq!(changes.load(Ordering::SeqCst), 2);
    }

    #[tokio::test]
    async fn read_state_starts_from_read_since_and_only_real_changes_are_written() {
        let host = Host::new();
        let changes = Arc::new(AtomicUsize::new(0));
        let counted = changes.clone();
        host.app.context().on::<WorkspaceChanged, _, _>(move |()| {
            counted.fetch_add(1, Ordering::SeqCst);
            async {}
        });
        let registry = host.open();
        let a = host.stored("a", &host.project, 1);
        let since = registry.snapshot().unwrap().read_since;
        assert!(
            since > 0,
            "the first start records when read tracking began"
        );
        assert!(registry.snapshot().unwrap().read_states.is_empty());
        // 标未读：已读时间沿用开始记已读的时间
        let unread = registry.mark_session_unread(&a).await.unwrap();
        assert_eq!((unread.read_at, unread.marked_unread), (since, true));
        // 再标一次没有变化：不写盘、不推送
        registry.mark_session_unread(&a).await.unwrap();
        assert_eq!(changes.load(Ordering::SeqCst), 1);
        let read = registry.mark_session_read(&a).await.unwrap();
        assert!(!read.marked_unread && read.read_at >= since);
        assert_eq!(registry.snapshot().unwrap().read_states[&a], read);
        assert_eq!(changes.load(Ordering::SeqCst), 2);
        failure(
            registry.mark_session_read("s-missing").await,
            "session/not-found",
        );
        // 重开后沿用同一个开始时间与已读状态
        drop(registry);
        let reopened = host.open();
        assert_eq!(reopened.snapshot().unwrap().read_since, since);
        assert_eq!(reopened.snapshot().unwrap().read_states[&a], read);
    }
}

mod startup {
    use super::*;

    #[tokio::test]
    async fn the_first_start_groups_history_by_cwd_newest_first_and_marks_the_registry_initialized()
    {
        let host = Host::new();
        let older = host.dir("older");
        let newer = host.dir("newer");
        host.stored("o1", &older, 1_000);
        host.stored("n1", &newer, 2_000);
        host.stored("n2", &newer, 3_000);
        host.stored("o2", &older, 1_500);
        let registry = host.open();
        let snapshot = registry.snapshot().unwrap();
        let groups: Vec<(String, Vec<String>)> = snapshot
            .workspaces
            .iter()
            .map(|workspace| (workspace.title.clone(), workspace.session_ids.clone()))
            .collect();
        assert_eq!(
            groups,
            vec![
                ("newer".to_owned(), vec!["n2".to_owned(), "n1".to_owned()]),
                ("older".to_owned(), vec!["o2".to_owned(), "o1".to_owned()]),
            ]
        );
        assert_eq!(
            snapshot.workspaces[0].created_at,
            "1970-01-01T00:00:03.000Z"
        );
        assert_eq!(host.storage()["global"]["initialized"], true);
        drop(registry);
        // 已引导过：再启动不重排、不重建
        host.stored("later", &older, 9_000);
        let registry = host.open();
        assert_eq!(registry.snapshot().unwrap().workspaces.len(), 2);
    }

    #[tokio::test]
    async fn the_file_written_by_0_12_is_used_in_place() {
        let host = Host::new();
        let session = host.stored("session-1", &host.project, 1);
        host.write_storage(&json!({
            "unit": { "name": "workspace", "version": 2 },
            "global": {
                "initialized": true,
                "workspaceIds": ["w-1"],
                "archivedSessionIds": ["session-archived"],
                "pinnedSessionIds": []
            },
            "tables": { "workspaces": { "w-1": {
                "path": host.project,
                "title": "我的项目",
                "sessionIds": [session],
                "createdAt": "2026-10-20T08:00:00.000Z",
                "updatedAt": "2026-10-20T08:00:00.000Z"
            } } }
        }));
        let registry = host.open();
        let snapshot = registry.snapshot().unwrap();
        assert_eq!(snapshot.workspaces[0].title, "我的项目");
        assert_eq!(snapshot.workspaces[0].session_ids, vec![session]);
        assert_eq!(snapshot.archived_session_ids, vec!["session-archived"]);
    }

    #[tokio::test]
    async fn an_interrupted_create_is_finished_by_removing_its_record_and_an_inconsistent_order_fails_loud()
     {
        let host = Host::new();
        let record = json!({
            "path": host.project, "title": "project", "sessionIds": [],
            "createdAt": "2026-10-20T08:00:00.000Z", "updatedAt": "2026-10-20T08:00:00.000Z"
        });
        host.write_storage(&json!({
            "unit": { "name": "workspace", "version": 2 },
            "global": {
                "initialized": true, "workspaceIds": [],
                "pendingMutation": { "operation": "create", "workspaceId": "w-half" }
            },
            "tables": { "workspaces": { "w-half": record } }
        }));
        let registry = host.open();
        assert!(registry.snapshot().unwrap().workspaces.is_empty());
        let stored = host.storage();
        assert_eq!(stored["global"].get("pendingMutation"), None);
        assert_eq!(stored["tables"]["workspaces"], json!({}));
        drop(registry);

        host.write_storage(&json!({
            "unit": { "name": "workspace", "version": 2 },
            "global": { "initialized": true, "workspaceIds": ["w-1", "w-1"] },
            "tables": { "workspaces": { "w-1": record } }
        }));
        let error = WorkspaceRegistry::open(
            host.app.context().clone(),
            &host.home(),
            host.sessions.clone(),
        )
        .err()
        .unwrap();
        assert!(
            format!("{error:#}").contains("repeats workspace 'w-1'"),
            "{error:#}"
        );
    }
}

mod reread {
    use super::*;

    #[tokio::test]
    async fn every_change_rereads_the_file_so_writes_made_elsewhere_are_not_overwritten() {
        let host = Host::new();
        let registry = host.open();
        let (workspace, _) = registry.create(&host.project, None).await.unwrap();
        // 登记之外有人往文件里归档了一个会话
        let mut stored = host.storage();
        stored["global"]["archivedSessionIds"] = json!(["archived-elsewhere"]);
        host.write_storage(&stored);

        registry
            .rename(&workspace.workspace_id, "renamed")
            .await
            .unwrap();
        let stored = host.storage();
        assert_eq!(
            stored["global"]["archivedSessionIds"],
            json!(["archived-elsewhere"])
        );
        assert_eq!(
            stored["tables"]["workspaces"][&workspace.workspace_id]["title"],
            "renamed"
        );
    }
}

#[test]
fn iso_timestamps_round_trip_like_date_to_iso_string() {
    use ftai_plugin_workspace::types::{iso_from_millis, parse_iso_millis};
    for (millis, text) in [
        (0, "1970-01-01T00:00:00.000Z"),
        (1_761_350_400_123, "2025-10-25T00:00:00.123Z"),
        (951_782_400_000, "2000-02-29T00:00:00.000Z"),
    ] {
        assert_eq!(iso_from_millis(millis), text);
        assert_eq!(parse_iso_millis(text), Some(millis));
    }
    assert_eq!(parse_iso_millis("not a date"), None);
}

/// 给 Agent 核心的接口：挂接还没落盘的会话（按传来的会话头核对归属），查路径与归属，归档集随归档与取消归档变化。
#[tokio::test]
async fn the_agent_core_attaches_new_sessions_and_reads_archived_ones() {
    use ftai_ext::SessionWorkspaces;
    let host = Host::new();
    let registry = host.open();
    let (workspace, _) = registry.create(&host.project, None).await.unwrap();
    let id = workspace.workspace_id.clone();
    let lookup: &dyn SessionWorkspaces = &registry;
    assert_eq!(
        lookup.workspace_path(&id).as_deref(),
        Some(host.project.as_str())
    );
    assert_eq!(lookup.workspace_path("missing"), None);

    // 新建、还没落盘的会话：头里的目录就是工作区的路径才挂得上
    let fresh = Header::new("fresh", 1, Some(&host.project));
    lookup.attach_session(&id, &fresh).await.unwrap();
    assert_eq!(lookup.workspace_of("fresh").as_deref(), Some(id.as_str()));
    let elsewhere = Header::new("elsewhere", 2, Some(&host.dir("other")));
    let refused = lookup.attach_session(&id, &elsewhere).await;
    failure(refused, "workspace/attach-invalid");
    assert_eq!(lookup.workspace_of("elsewhere"), None);

    assert!(!lookup.is_archived("fresh"));
    registry.archive_session("fresh", true).await.unwrap();
    assert!(lookup.is_archived("fresh"));
    registry.unarchive_session("fresh").await.unwrap();
    assert!(!lookup.is_archived("fresh"));
}

/// 已归档的会话列表（ACN 的空闲扫描据此对账）：按归档的先后，没挂到工作区的也在；取消归档的移出。
#[tokio::test]
async fn the_archived_session_list_keeps_archive_order() {
    use ftai_ext::SessionWorkspaces;
    let host = Host::new();
    let registry = host.open();
    let (workspace, _) = registry.create(&host.project, None).await.unwrap();
    let attached = host.stored("attached", &host.project, 1);
    registry
        .attach_session(&workspace.workspace_id, &attached)
        .await
        .unwrap();
    let loose = host.stored("loose", &host.dir("other"), 2);
    let lookup: &dyn SessionWorkspaces = &registry;
    assert!(lookup.archived_session_ids().is_empty());

    registry.archive_session(&loose, false).await.unwrap();
    registry.archive_session(&attached, false).await.unwrap();
    assert_eq!(
        lookup.archived_session_ids(),
        vec![loose.clone(), attached.clone()]
    );
    registry.unarchive_session(&loose).await.unwrap();
    assert_eq!(lookup.archived_session_ids(), vec![attached]);
}

/// 插件听 `session/created`：Agent 核心刚读进内存、还没落盘的会话，登记据此认得，能归档。
#[tokio::test]
async fn sessions_entering_the_agent_core_are_known_before_they_are_written() {
    use ftai_framework::PluginStatus;
    use ftai_plugin_workspace::WORKSPACE_REGISTRY;
    let host = Host::new();
    host.app
        .context()
        .provide(
            ftai_remote::REMOTE,
            Arc::new(ftai_remote::Remote::default()),
        )
        .unwrap();
    host.app.register(ftai_plugin_workspace::plugin()).unwrap();
    host.app
        .compose(&[("workspace", json!({ "home": host.home() }))])
        .unwrap();
    assert_eq!(
        host.app.settled("workspace").await.unwrap(),
        PluginStatus::Active
    );
    let registry = host.app.context().get(WORKSPACE_REGISTRY).unwrap();
    failure(
        registry.archive_session("unseen", true).await,
        "session/not-found",
    );
    host.app
        .context()
        .emit::<ftai_ext::SessionCreated>(Header::new("fresh", 1, Some(&host.project)))
        .await;
    registry.archive_session("fresh", true).await.unwrap();
    assert_eq!(
        host.storage()["global"]["archivedSessionIds"],
        json!(["fresh"])
    );
}
