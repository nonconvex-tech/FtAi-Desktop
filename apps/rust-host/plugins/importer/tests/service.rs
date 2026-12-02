//! 插件层，由 0.12 的 `service.test.ts` 翻译：起来后在后台跑一轮，`watch` 先推当前进度、跑完推 finished；`rerun` 立即再跑一轮且
//! 不叠出两轮；`report` 与 `localStates` 经宿主协议取；导入汇总的埋点（`telemetry.test.ts` 的第二项）。另加 Rust 宿主独有的
//! 一条：有一份数据不归这个宿主写时一轮不跑。

mod common;

use std::path::Path;
use std::sync::Arc;

use common::targets::FakeHost;
use ftai_framework::{App, PluginStatus};
use ftai_plugin_importer::FTAI_IMPORT;
use ftai_plugin_importer::targets::Targets;
use ftai_plugin_importer::types::ImportState;
use ftai_remote::{REMOTE, Remote, serve_connection};
use serde_json::{Value, json};
use tokio::sync::mpsc;

async fn host(root: &Path, targets: Targets) -> (App, Arc<Remote>) {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    app.register(ftai_plugin_importer::plugin_with(targets))
        .unwrap();
    app.compose(&[(
        "importer",
        json!({ "home": root.join("host"), "ftaiHome": root.join(".ftai") }),
    )])
    .unwrap();
    assert_eq!(app.settled("importer").await.unwrap(), PluginStatus::Active);
    (app, remote)
}

/// 宿主协议的一条连接：发请求，收应答与流里的帧。
struct Client {
    to_host: mpsc::UnboundedSender<String>,
    from_host: mpsc::UnboundedReceiver<String>,
    next: u64,
}

impl Client {
    fn connect(remote: &Arc<Remote>) -> Client {
        let (to_host, mut incoming) = mpsc::unbounded_channel::<String>();
        let (outgoing, from_host) = mpsc::unbounded_channel();
        let lines = futures::stream::poll_fn(move |cx| incoming.poll_recv(cx));
        tokio::spawn(serve_connection(remote.clone(), Box::pin(lines), outgoing));
        Client {
            to_host,
            from_host,
            next: 0,
        }
    }

    fn request(&mut self, method: &str) -> u64 {
        self.next += 1;
        self.to_host
            .send(json!({ "id": self.next, "method": method, "params": null }).to_string())
            .unwrap();
        self.next
    }

    /// 下一帧属于请求 `id` 的帧。
    async fn frame(&mut self, id: u64) -> Value {
        loop {
            let frame: Value = serde_json::from_str(&self.from_host.recv().await.unwrap()).unwrap();
            if frame["id"] == id {
                return frame;
            }
        }
    }

    async fn call(&mut self, method: &str) -> Value {
        let id = self.request(method);
        let frame = self.frame(id).await;
        assert_eq!(frame.get("error"), None, "{method}");
        frame["result"].clone()
    }

    /// 等 `watch` 推到 `end`，返回见过的状态。
    async fn until(&mut self, end: &str) -> Vec<String> {
        let id = self.request("ftaiImport.watch");
        let mut seen = Vec::new();
        loop {
            let frame = self.frame(id).await;
            let state = frame["item"]["state"].as_str().unwrap().to_owned();
            seen.push(state.clone());
            if state == end {
                return seen;
            }
        }
    }

    async fn until_finished(&mut self) -> Vec<String> {
        self.until("finished").await
    }
}

#[tokio::test]
async fn the_plugin_runs_a_round_in_the_background_and_watch_reports_it_finished() {
    let root = tempfile::tempdir().unwrap();
    let (app, remote) = host(root.path(), FakeHost::default().targets()).await;
    let mut client = Client::connect(&remote);
    let seen = client.until_finished().await;
    assert_eq!(seen.last().map(String::as_str), Some("finished"));
    app.disable("importer").unwrap();
}

#[tokio::test]
async fn rerun_starts_one_round_at_a_time_and_report_and_local_states_are_served() {
    let root = tempfile::tempdir().unwrap();
    let (app, remote) = host(root.path(), FakeHost::default().targets()).await;
    let mut client = Client::connect(&remote);
    client.until_finished().await;

    let import = app.context().get(FTAI_IMPORT).unwrap();
    import.rerun();
    // 开新的一轮是同步的：紧接着再调不会叠出第二轮
    assert_eq!(import.status().state, ImportState::Running);
    import.rerun();
    client.until_finished().await;
    let report = client.call("ftaiImport.report").await;
    assert_eq!(report["status"]["state"], "finished");
    // 没有旧数据：只有登录令牌那一项（主进程那边没有令牌）
    assert_eq!(
        report["items"],
        json!([{ "kind": "credential", "key": "login-token", "status": "skipped", "reason": "legacy-token-missing" }])
    );
    assert_eq!(
        client.call("ftaiImport.localStates").await,
        json!({ "sessions": {}, "pinnedProjectIds": [] })
    );
    // 经宿主协议也能再跑一轮
    assert_eq!(client.call("ftaiImport.rerun").await, Value::Null);
    client.until_finished().await;

    // 停用后不再开新的一轮
    app.disable("importer").unwrap();
    import.rerun();
    assert_eq!(import.status().state, ImportState::Finished);
}
