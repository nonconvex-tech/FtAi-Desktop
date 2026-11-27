//! 经宿主协议走一遍（0.12 没有这层测试）：方法登记与按名字传参、错误码与参数原样带到界面、交接流的帧，
//! 以及界面断开后交接照样跑完、事务记录留到确认；插件停用后方法撤销。

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::{commit, git, init_repo, s, temp_dir, write};
use ftai_framework::{App, PluginStatus};
use ftai_remote::{REMOTE, Remote, serve_connection};
use serde_json::{Value, json};
use tokio::sync::mpsc;

struct Lines(mpsc::UnboundedReceiver<String>);

impl futures::Stream for Lines {
    type Item = String;
    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<String>> {
        self.0.poll_recv(cx)
    }
}

struct Client {
    next_id: u64,
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
}

impl Client {
    fn connect(remote: Arc<Remote>) -> Client {
        let (to_host, incoming) = mpsc::unbounded_channel();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        tokio::spawn(serve_connection(remote, Lines(incoming), outgoing));
        Client {
            next_id: 1,
            to_host,
            from_host,
        }
    }

    fn send(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id;
        self.next_id += 1;
        self.to_host
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        id
    }

    async fn frame(&mut self) -> Value {
        let frame = tokio::time::timeout(Duration::from_secs(30), self.from_host.recv())
            .await
            .unwrap()
            .unwrap();
        serde_json::from_str(&frame).unwrap()
    }

    /// 调用一个方法，返回 `result` 或 `error`。
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.send(method, params);
        let frame = self.frame().await;
        assert_eq!(frame["id"], id);
        match frame.get("error") {
            Some(error) => Err(error.clone()),
            None => Ok(frame["result"].clone()),
        }
    }

    /// 读完一个流，返回各帧。
    async fn stream(&mut self, method: &str, params: Value) -> Vec<Value> {
        let id = self.send(method, params);
        let mut items = Vec::new();
        loop {
            let frame = self.frame().await;
            assert_eq!(frame["id"], id);
            match frame.get("item") {
                Some(item) => items.push(item.clone()),
                None => {
                    assert!(frame.get("error").is_none(), "{frame}");
                    return items;
                }
            }
        }
    }
}

struct Harness {
    temp: common::Temp,
    app: App,
    remote: Arc<Remote>,
}

async fn harness() -> Harness {
    let temp = temp_dir();
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.register(ftai_plugin_git::plugin()).unwrap();
    app.compose(&[("git", json!({ "home": temp.join("home") }))])
        .unwrap();
    assert_eq!(app.settled("git").await.unwrap(), PluginStatus::Active);
    Harness { temp, app, remote }
}

/// 仓库与托管目录下检出 `task` 的 worktree，源上有一处未提交的改动。
fn handoff_fixture(harness: &Harness) -> (std::path::PathBuf, std::path::PathBuf) {
    let repo = harness.temp.join("repo");
    init_repo(&repo);
    write(&repo, "tracked.txt", "base\n");
    git(&repo, &["add", "."]);
    commit(&repo, "base");
    let managed_root = harness.temp.join("home").join("worktrees");
    std::fs::create_dir_all(&managed_root).unwrap();
    let managed = managed_root.join("repo-0000beef");
    git(
        &repo,
        &["worktree", "add", "-q", "-b", "task", &s(&managed), "main"],
    );
    write(&managed, "tracked.txt", "changed\n");
    (repo, managed)
}

fn execute_params(
    repo: &std::path::Path,
    managed: &std::path::Path,
    transaction_id: &str,
) -> Value {
    json!({
        "projectPath": s(repo),
        "managedWorktreePath": s(managed),
        "sourcePath": s(managed),
        "targetPath": s(repo),
        "taskBranch": "task",
        "direction": "managedToLocal",
        "transactionId": transaction_id,
    })
}

#[tokio::test]
async fn methods_take_named_parameters_and_errors_reach_the_ui_with_their_details() {
    let harness = harness().await;
    let mut client = Client::connect(harness.remote.clone());
    let repo = harness.temp.join("repo");
    init_repo(&repo);
    write(&repo, "tracked.txt", "base\n");
    git(&repo, &["add", "."]);
    commit(&repo, "base");

    let probe = client
        .call("ftaiGit.probe", json!({ "cwd": s(&repo) }))
        .await
        .unwrap();
    assert_eq!(probe["available"], true);
    assert_eq!(probe["reason"], Value::Null);

    write(&repo, "tracked.txt", "changed\n");
    let status = client
        .call("ftaiGit.status", json!({ "cwd": s(&repo) }))
        .await
        .unwrap();
    assert_eq!(status["branch"], "main");
    assert_eq!(status["changes"][0]["worktreeStatus"], "M");

    let outside = client
        .call(
            "ftaiGit.fileVersions",
            json!({ "cwd": s(&repo), "path": "../x", "scope": "unstaged" }),
        )
        .await
        .unwrap_err();
    assert_eq!(outside["code"], "ftai-git/path-outside-repository");
    assert_eq!(outside["details"], json!({ "path": "../x" }));

    let root = client.call("ftaiWorktree.root", Value::Null).await.unwrap();
    assert_eq!(root, json!(s(&harness.temp.join("home").join("worktrees"))));
    assert_eq!(
        client
            .call("ftaiWorktree.listManaged", Value::Null)
            .await
            .unwrap(),
        json!([])
    );
    let eligibility = client
        .call(
            "ftaiWorktree.eligibility",
            json!({ "projectPath": s(&repo) }),
        )
        .await
        .unwrap();
    assert_eq!(
        eligibility,
        json!({ "isRepository": true, "hasCommits": true, "currentBranch": "main" })
    );
}

#[tokio::test]
async fn a_handoff_streams_progress_then_its_result_and_recover_reports_it_until_acknowledged() {
    let harness = harness().await;
    let mut client = Client::connect(harness.remote.clone());
    let (repo, managed) = handoff_fixture(&harness);

    let frames = client
        .stream(
            "ftaiWorktree.handoffExecute",
            execute_params(&repo, &managed, "service-1"),
        )
        .await;
    assert_eq!(frames.len(), 15, "{frames:?}");
    assert_eq!(
        frames[0],
        json!({ "kind": "progress", "stage": "preflight", "completed": false, "movedChanges": null })
    );
    assert_eq!(frames[3]["movedChanges"], true);
    let last = &frames[14];
    assert_eq!(last["kind"], "completed");
    assert_eq!(last["result"]["taskBranch"], "task");
    assert_eq!(
        last["result"]["displacedCheckout"],
        json!({ "kind": "branch", "branch": "main" })
    );
    assert_eq!(git(&repo, &["branch", "--show-current"]), "task");

    let recovered = client
        .call(
            "ftaiWorktree.handoffRecover",
            json!({ "transactionId": "service-1" }),
        )
        .await
        .unwrap();
    assert_eq!(recovered["status"], "completed");
    client
        .call(
            "ftaiWorktree.handoffAcknowledge",
            json!({ "transactionId": "service-1" }),
        )
        .await
        .unwrap();
    let missing = client
        .call(
            "ftaiWorktree.handoffRecover",
            json!({ "transactionId": "service-1" }),
        )
        .await
        .unwrap();
    assert_eq!(missing, json!({ "status": "missing", "result": null }));

    let invalid = client
        .call(
            "ftaiWorktree.handoffRecover",
            json!({ "transactionId": "../x" }),
        )
        .await
        .unwrap_err();
    assert_eq!(invalid["code"], "ftai-worktree/handoff-failed");
    assert_eq!(invalid["details"]["reason"], "transaction-invalid");
}

#[tokio::test]
async fn a_handoff_finishes_even_when_the_ui_disconnects_once_it_has_started() {
    let harness = harness().await;
    let (repo, managed) = handoff_fixture(&harness);
    let mut client = Client::connect(harness.remote.clone());
    client.send(
        "ftaiWorktree.handoffExecute",
        execute_params(&repo, &managed, "service-2"),
    );
    // 收到第一帧（交接已开始）就断开：进行中的流随之中止，事务不受影响
    assert_eq!(client.frame().await["item"]["stage"], "preflight");
    drop(client);

    let transaction = harness
        .temp
        .join("home")
        .join("worktree-handoffs")
        .join("service-2");
    let deadline = tokio::time::Instant::now() + Duration::from_secs(30);
    while !transaction.join("transaction-5-completed.json").exists() {
        assert!(
            tokio::time::Instant::now() < deadline,
            "handoff did not finish"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert_eq!(git(&repo, &["branch", "--show-current"]), "task");
    assert_eq!(common::read(&repo, "tracked.txt"), "changed\n");

    // 界面下次启动时按事务记录收敛
    let mut client = Client::connect(harness.remote.clone());
    let recovered = client
        .call(
            "ftaiWorktree.handoffRecover",
            json!({ "transactionId": "service-2" }),
        )
        .await
        .unwrap();
    assert_eq!(recovered["status"], "completed");
}

#[tokio::test]
async fn disabling_the_plugin_withdraws_its_methods() {
    let harness = harness().await;
    assert_eq!(harness.remote.method_count(), 37);
    harness.app.disable("git").unwrap();
    assert_eq!(harness.remote.method_count(), 0);
}

/// 内部服务 `ftaiWorktrees`：一方插件从默认分支建托管 worktree，分支重名报稳定的码，删掉后目录与分支都不在。
#[tokio::test]
async fn first_party_plugins_create_and_remove_managed_worktrees() {
    let harness = harness().await;
    let repo = harness.temp.join("repo");
    init_repo(&repo);
    write(&repo, "tracked.txt", "base\n");
    git(&repo, &["add", "."]);
    commit(&repo, "base");
    // 用户本地停在别的分支上，工单仍从默认分支出发
    git(&repo, &["checkout", "-q", "-b", "local-work"]);
    let worktrees = harness
        .app
        .context()
        .get(ftai_ext::FTAI_WORKTREES_API)
        .unwrap();
    let caller = ftai_ext::Caller {
        plugin: Some("@ftai/plugin-example".to_owned()),
        first_party: true,
        app: None,
        capabilities: ftai_ext::Capabilities::ALL,
    };
    let created = worktrees
        .create(&caller, s(&repo), "example/fix-copy".to_owned())
        .await
        .unwrap();
    assert_eq!(created.branch, "example/fix-copy");
    assert_eq!(created.base_branch, "main");
    assert!(
        std::path::Path::new(&created.path)
            .join("tracked.txt")
            .exists()
    );
    let taken = worktrees
        .create(&caller, s(&repo), "example/fix-copy".to_owned())
        .await
        .unwrap_err();
    assert_eq!(
        taken.downcast::<ftai_ext::ApiError>().unwrap().code,
        "ftai-worktree/branch-exists"
    );
    worktrees
        .remove(
            &caller,
            created.project_path.clone(),
            created.path.clone(),
            created.branch.clone(),
            false,
        )
        .await
        .unwrap();
    assert!(!std::path::Path::new(&created.path).exists());
    let branches = git(&repo, &["branch", "--list", "example/fix-copy"]);
    assert!(branches.trim().is_empty());
}
