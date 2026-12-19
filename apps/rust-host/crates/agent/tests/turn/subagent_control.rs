//! 子 Agent 现代化生命周期、自动唤醒闸门、额度熔断、换模型恢复、编辑重发交接与后台命令轻量控制端到端测试。

use super::*;
use ftai_agent::jobs::{JOBS, JobHooks, JobOutcome, JobSpec, JobStatus};
use ftai_ext::{
    AgentRequestError, AgentRequestErrorPoint, Caller as ExtCaller, Capabilities,
    RequestErrorAction, SUBAGENTS_API, SubagentActivationFrame, SubagentActivationRequest,
    SubagentDelivery, SubagentStartRequest, UserContent,
};
use ftai_remote::Caller;
use std::sync::atomic::{AtomicU64, Ordering};
use tokio::sync::{Notify, mpsc};

/// 通过真实 `ftai_remote::serve` 建立内存 JSON-RPC 桌面端连接，端到端覆盖 RPC 协议、流订阅与 `Caller::Desktop`。
struct RpcClient {
    tx: mpsc::UnboundedSender<String>,
    rx: mpsc::UnboundedReceiver<String>,
    next_id: AtomicU64,
}

impl RpcClient {
    fn connect(remote: Arc<Remote>) -> Self {
        let (in_tx, in_rx) = mpsc::unbounded_channel();
        let (out_tx, out_rx) = mpsc::unbounded_channel();
        let incoming = futures::stream::unfold(in_rx, |mut rx| async move {
            rx.recv().await.map(|frame| (frame, rx))
        });
        tokio::spawn(ftai_remote::serve(
            remote,
            Caller::Desktop,
            Box::pin(incoming),
            out_tx,
        ));
        Self {
            tx: in_tx,
            rx: out_rx,
            next_id: AtomicU64::new(1),
        }
    }

    async fn call(&mut self, method: &str, params: Value) -> Result<Value, Value> {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.tx
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        loop {
            let raw = tokio::time::timeout(Duration::from_secs(10), self.rx.recv())
                .await
                .expect("rpc call timed out")
                .expect("rpc channel closed");
            let msg: Value = serde_json::from_str(&raw).unwrap();
            if msg["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(err) = msg.get("error") {
                return Err(err.clone());
            }
            return Ok(msg["result"].clone());
        }
    }

    fn open_stream(&mut self, method: &str, params: Value) -> u64 {
        let id = self.next_id.fetch_add(1, Ordering::Relaxed);
        self.tx
            .send(json!({ "id": id, "method": method, "params": params }).to_string())
            .unwrap();
        id
    }

    async fn next_item(&mut self, stream_id: u64) -> Value {
        loop {
            let raw = tokio::time::timeout(Duration::from_secs(5), self.rx.recv())
                .await
                .expect("rpc stream timed out")
                .expect("rpc channel closed");
            let msg: Value = serde_json::from_str(&raw).unwrap();
            if msg["id"].as_u64() == Some(stream_id) {
                return msg["item"].clone();
            }
        }
    }
}

async fn subagent_host(
    home: &Path,
    workspace: &Path,
    url: &str,
) -> (App, Arc<Engine>, Arc<Remote>) {
    let config = EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: workspace.to_path_buf(),
        http: ftai_llm::http_client().unwrap(),
    };
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote.clone()).unwrap();
    provide_routes(&app, url, ModelApi::OpenaiCompletions);
    app.register(ftai_agent::remote::plugin(config)).unwrap();
    app.register(ftai_agent::jobs::plugin()).unwrap();
    app.register(ftai_agent::jobs::tools::plugin()).unwrap();
    app.register(ftai_agent::subagent::plugin()).unwrap();
    let names = ["agent", "jobs", "tool-jobs", "subagent"];
    app.compose(&names.map(|name| (name, Value::Null))).unwrap();
    for name in names {
        assert_eq!(app.settled(name).await.unwrap(), PluginStatus::Active);
    }
    let engine = app.context().get(ENGINE).unwrap();
    (app, engine, remote)
}

async fn spawn_child(app: &App, parent_id: &str, label: &str, task_prompt: &str) -> String {
    let api = app.context().get(SUBAGENTS_API).unwrap();
    let caller = ExtCaller {
        plugin: Some("test".into()),
        capabilities: Capabilities::ALL,
        first_party: true,
        app: None,
    };
    let mut stream = api.start_activation(
        &caller,
        SubagentActivationRequest {
            provider: "spawn".into(),
            label: label.into(),
            child_id: None,
            delivery: SubagentDelivery::Parent,
            request: SubagentStartRequest {
                parent: parent_id.into(),
                prompt: vec![UserContent::Text {
                    text: task_prompt.into(),
                }],
                cwd: None,
                max_depth: None,
                tool_filter: None,
                persona: None,
                agent_options: None,
            },
        },
    );
    match stream.next().await.unwrap().unwrap() {
        SubagentActivationFrame::Started { child_id, .. } => child_id,
        other => panic!("expected Started frame, got {other:?}"),
    }
}

#[tokio::test]
async fn user_stop_blocks_background_job_auto_wake_but_delivers_on_next_prompt() {
    let (url, gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let jobs = app.context().get(JOBS).unwrap();
    let mut rpc = RpcClient::connect(remote.clone());
    let mut bg_rpc = RpcClient::connect(remote.clone());

    gateway.script.lock().unwrap().push_back(Scripted::Stall(
        "data: {\"choices\":[{\"delta\":{\"content\":\"working\"}}]}\n\n".into(),
    ));
    let session = engine
        .create("chat-1", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    let mut follow = session.follow(-1);

    let finish_job = Arc::new(Notify::new());
    let finish_clone = finish_job.clone();
    let job_id = jobs
        .start(
            JobSpec {
                kind: "bash".into(),
                label: "cargo build".into(),
                owner: Some("chat-1".into()),
                output_limit_bytes: Some(4096),
            },
            move |_id| JobHooks {
                cancel: Box::new(|_| {}),
                done: async move {
                    finish_clone.notified().await;
                    JobOutcome {
                        status: JobStatus::Completed,
                        detail: Some("exit code: 0".into()),
                        result: Some("build ok".into()),
                    }
                }
                .boxed(),
                output: Vec::new(),
            },
        )
        .unwrap();

    let bg_id = bg_rpc.open_stream("session.watchBackground", json!({ "sessionId": "chat-1" }));
    let first_bg = bg_rpc.next_item(bg_id).await;
    assert!(first_bg["autoWakePaused"].is_null());
    assert_eq!(first_bg["runningJobs"].as_array().unwrap().len(), 1);
    assert_eq!(first_bg["runningJobs"][0]["id"], job_id);

    turn::prompt(&engine, prompt("chat-1")).await.unwrap();
    while gateway.requests.lock().unwrap().is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    rpc.call("session.cancel", json!({ "sessionId": "chat-1" }))
        .await
        .unwrap();
    let _ = follow_until_idle(&mut follow).await;

    let paused_bg = bg_rpc.next_item(bg_id).await;
    assert_eq!(paused_bg["autoWakePaused"], "user");

    finish_job.notify_one();
    let after_job_bg = bg_rpc.next_item(bg_id).await;
    assert_eq!(after_job_bg["runningJobs"].as_array().unwrap().len(), 0);

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        gateway.requests.lock().unwrap().len(),
        1,
        "background job completion must not wake a user-stopped session"
    );
    assert!(!session.running());

    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Sse(text_reply("All noted.", "stop")));
    let mut next_prompt = prompt("chat-1");
    next_prompt.request_id = "req-2".into();
    next_prompt.texts = vec!["Continue please".into()];
    turn::prompt(&engine, next_prompt).await.unwrap();
    let _ = follow_until_idle(&mut follow).await;

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 2);
    let second_body = requests[1].to_string();
    assert!(
        second_body.contains("cargo build") && second_body.contains("Continue please"),
        "retained background job notice should be delivered alongside next user prompt: {second_body}"
    );
}

#[tokio::test]
async fn quota_failure_runs_request_error_hook_stops_running_subagents_and_resumes_with_new_model()
{
    let (url, gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let mut rpc = RpcClient::connect(remote.clone());

    let hook_hits = Arc::new(Mutex::new(0usize));
    let hook_hits_clone = hook_hits.clone();
    app.context().on_waterfall::<AgentRequestErrorPoint, _, _>(
        move |input: AgentRequestError, next| {
            let hits = hook_hits_clone.clone();
            async move {
                *hits.lock().unwrap() += 1;
                let _: Option<RequestErrorAction> = next.run(input).await;
                None
            }
        },
    );

    let parent = engine
        .create("parent-quota", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    rpc.call(
        "session.selectModel",
        json!({
            "sessionId": "parent-quota",
            "provider": "ftai",
            "model": MODEL
        }),
    )
    .await
    .unwrap();

    // 1) 启动 1 个持续运行中的子 Agent（Stall），确定消费第 1 个脚本
    gateway.script.lock().unwrap().push_back(Scripted::Stall(
        "data: {\"choices\":[{\"delta\":{\"content\":\"child working\"}}]}\n\n".into(),
    ));
    let child_id = spawn_child(&app, "parent-quota", "Long audit", "Inspect codebase").await;
    let child = engine.session(&child_id).unwrap().unwrap();
    while gateway.requests.lock().unwrap().is_empty() {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // 2) 主会话发消息并遇到 HTTP 402（QUOTA）
    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Status(402));
    let mut follow = parent.follow(-1);
    turn::prompt(&engine, prompt("parent-quota")).await.unwrap();
    let _ = follow_until_idle(&mut follow).await;

    assert!(
        *hook_hits.lock().unwrap() >= 1,
        "QUOTA must still flow through agent/request-error hook"
    );

    // 运行中的子 Agent 应被主会话 QUOTA 联动停止，且结算后不会再次唤醒父会话刷 402。
    tokio::time::timeout(Duration::from_secs(5), child.when_idle())
        .await
        .expect("running subagent should be stopped when parent hits QUOTA");
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        gateway.requests.lock().unwrap().len(),
        2,
        "settling the quota-stopped child must not trigger another parent request"
    );

    // 3) 用户切换父会话模型至 OTHER_MODEL，再通过 subagent.resume 原上下文恢复子 Agent。
    rpc.call(
        "session.selectModel",
        json!({
            "sessionId": "parent-quota",
            "provider": "ftai",
            "model": OTHER_MODEL
        }),
    )
    .await
    .unwrap();

    {
        let mut script = gateway.script.lock().unwrap();
        script.push_back(Scripted::Sse(text_reply(
            "Child finished on new model.",
            "stop",
        )));
        script.push_back(Scripted::Sse(text_reply(
            "Parent received child result.",
            "stop",
        )));
    }

    let resumed = rpc
        .call(
            "subagent.resume",
            json!({
                "sessionId": "parent-quota",
                "childSessionIds": [child_id]
            }),
        )
        .await
        .unwrap();
    assert_eq!(resumed["outcomes"][0]["status"], "resumed");

    tokio::time::timeout(Duration::from_secs(5), child.when_idle())
        .await
        .expect("resumed child should finish");
    let _ = follow_until_idle(&mut follow).await;

    let requests = gateway.requests.lock().unwrap();
    assert_eq!(requests.len(), 4);
    assert_eq!(requests[2]["model"], OTHER_MODEL);
    assert!(
        requests[2].to_string().contains("Inspect codebase"),
        "resumed child must retain original task context"
    );
}

#[tokio::test]
async fn stop_all_subagents_stops_children_independently_and_keeps_idle_parent_quiet() {
    let (url, gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let mut rpc = RpcClient::connect(remote.clone());

    let parent = engine
        .create("parent-stop-all", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    rpc.call(
        "session.selectModel",
        json!({
            "sessionId": "parent-stop-all",
            "provider": "ftai",
            "model": MODEL
        }),
    )
    .await
    .unwrap();

    {
        let mut script = gateway.script.lock().unwrap();
        script.push_back(Scripted::Stall(
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n".into(),
        ));
        script.push_back(Scripted::Stall(
            "data: {\"choices\":[{\"delta\":{\"content\":\"b\"}}]}\n\n".into(),
        ));
    }
    let child_a = spawn_child(&app, "parent-stop-all", "Task A", "Work A").await;
    let child_b = spawn_child(&app, "parent-stop-all", "Task B", "Work B").await;
    while gateway.requests.lock().unwrap().len() < 2 {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    let stopped = rpc
        .call(
            "subagent.stopAll",
            json!({ "sessionId": "parent-stop-all" }),
        )
        .await
        .unwrap();
    let stopped_ids = stopped["stopped"].as_array().unwrap();
    assert_eq!(stopped_ids.len(), 2);

    let sess_a = engine.session(&child_a).unwrap().unwrap();
    let sess_b = engine.session(&child_b).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(5), sess_a.when_idle())
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), sess_b.when_idle())
        .await
        .unwrap();

    // 空闲父会话绝不会因用户主动停止子 Agent 而被反向唤醒
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(gateway.requests.lock().unwrap().len(), 2);
    assert!(!parent.running());
}

#[tokio::test]
async fn transfer_inherited_lets_replacement_session_resume_subagents_after_old_parent_archived() {
    let (url, gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let mut rpc = RpcClient::connect(remote.clone());

    struct MockArchive(Mutex<std::collections::HashSet<String>>);
    impl SessionWorkspaces for MockArchive {
        fn workspace_of(&self, _session_id: &str) -> Option<String> {
            None
        }
        fn workspace_path(&self, _workspace_id: &str) -> Option<String> {
            None
        }
        fn is_archived(&self, session_id: &str) -> bool {
            self.0.lock().unwrap().contains(session_id)
        }
        fn archived_session_ids(&self) -> Vec<String> {
            self.0.lock().unwrap().iter().cloned().collect()
        }
        fn attach_session(
            &self,
            _workspace_id: &str,
            _header: &ftai_session::Header,
        ) -> BoxFuture<'static, Result<(), RemoteError>> {
            async { Ok(()) }.boxed()
        }
    }
    let archive_state = Arc::new(MockArchive(Mutex::default()));
    app.context()
        .provide(SESSION_WORKSPACES, archive_state.clone())
        .unwrap();

    let old_parent = engine
        .create("old-parent", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    let mut old_follow = old_parent.follow(-1);

    // 1) 旧父会话完成第 1 轮（这样才可分叉），然后派出 1 个子 Agent，子 Agent 遇 402 失败结算。
    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Sse(text_reply("First turn ok.", "stop")));
    turn::prompt(&engine, prompt("old-parent")).await.unwrap();
    let _ = follow_until_idle(&mut old_follow).await;

    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Status(402));
    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Sse(text_reply("Saw child error.", "stop")));
    let child_id = spawn_child(&app, "old-parent", "Audit task", "Original task").await;
    let child = engine.session(&child_id).unwrap().unwrap();
    tokio::time::timeout(Duration::from_secs(5), child.when_idle())
        .await
        .unwrap();
    let _ = follow_until_idle(&mut old_follow).await;

    // 2) 分叉出新主会话（模拟编辑重发），交接分叉点前的子 Agent，再归档旧父会话。
    let new_parent = ftai_agent::fork::fork(&engine, "old-parent", None)
        .await
        .unwrap();
    let transfer = rpc
        .call(
            "subagent.transferInherited",
            json!({
                "oldSessionId": "old-parent",
                "newSessionId": new_parent.id
            }),
        )
        .await
        .unwrap();
    assert_eq!(transfer["transferred"], 1);
    let transfer_again = rpc
        .call(
            "subagent.transferInherited",
            json!({
                "oldSessionId": "old-parent",
                "newSessionId": new_parent.id
            }),
        )
        .await
        .unwrap();
    assert_eq!(transfer_again["transferred"], 0);

    archive_state.0.lock().unwrap().insert("old-parent".into());

    // 3) 新父会话恢复已交接的子 Agent，不会被 UNAUTHORIZED 或归档门禁拦死。
    gateway.script.lock().unwrap().clear();
    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Sse(text_reply(
            "Resumed under new parent!",
            "stop",
        )));
    gateway
        .script
        .lock()
        .unwrap()
        .push_back(Scripted::Sse(text_reply("New parent got result.", "stop")));

    let mut new_follow = new_parent.follow(-1);
    let resumed = rpc
        .call(
            "subagent.resume",
            json!({
                "sessionId": new_parent.id,
                "childSessionIds": [child_id]
            }),
        )
        .await
        .unwrap();
    assert_eq!(resumed["outcomes"][0]["status"], "resumed");

    tokio::time::timeout(Duration::from_secs(5), child.when_idle())
        .await
        .unwrap();
    let _ = follow_until_idle(&mut new_follow).await;
    assert!(
        new_parent
            .events_in(None, None)
            .iter()
            .any(|e| e.to_string().contains("New parent got result.")),
        "new parent must receive resumed child settlement after old parent is archived"
    );
}

#[tokio::test]
async fn jobs_kill_by_user_enforces_ownership_and_keeps_idle_session_quiet() {
    let (url, gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let jobs = app.context().get(JOBS).unwrap();
    let mut rpc = RpcClient::connect(remote.clone());

    let session_a = engine
        .create("chat-a", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();
    let _session_b = engine
        .create("chat-b", Some(&workspace.path().to_string_lossy()))
        .await
        .unwrap();

    let cancelled = Arc::new(Notify::new());
    let cancelled_clone = cancelled.clone();
    let cancel_trigger = cancelled.clone();
    let job_id = jobs
        .start(
            JobSpec {
                kind: "bash".into(),
                label: "sleep 60".into(),
                owner: Some("chat-a".into()),
                output_limit_bytes: Some(4096),
            },
            move |_id| JobHooks {
                cancel: Box::new(move |_| cancel_trigger.notify_one()),
                done: async move {
                    cancelled_clone.notified().await;
                    JobOutcome {
                        status: JobStatus::Killed,
                        detail: Some("stopped by user".into()),
                        result: None,
                    }
                }
                .boxed(),
                output: Vec::new(),
            },
        )
        .unwrap();

    let err = rpc
        .call(
            "jobs.kill",
            json!({ "sessionId": "chat-b", "jobId": job_id }),
        )
        .await
        .unwrap_err();
    assert_eq!(err["code"], "job/foreign");

    let ok = rpc
        .call(
            "jobs.kill",
            json!({ "sessionId": "chat-a", "jobId": job_id }),
        )
        .await
        .unwrap();
    assert_eq!(ok["outcome"], "requested");

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(gateway.requests.lock().unwrap().len(), 0);
    assert!(!session_a.running());
}

#[tokio::test]
async fn watch_background_never_loads_cold_sessions() {
    let (url, _gateway) = start_gateway().await;
    let home = tempfile::tempdir().unwrap();
    let workspace = tempfile::tempdir().unwrap();
    let (_app, engine, remote) = subagent_host(home.path(), workspace.path(), &url).await;
    let mut rpc = RpcClient::connect(remote.clone());

    let stream_id = rpc.open_stream(
        "session.watchBackground",
        json!({ "sessionId": "cold-session-never-loaded" }),
    );
    let snap = rpc.next_item(stream_id).await;
    assert!(snap["autoWakePaused"].is_null());
    assert_eq!(snap["runningJobs"], json!([]));
    assert!(
        engine.live("cold-session-never-loaded").is_none(),
        "watchBackground must not load cold sessions into memory"
    );
}
