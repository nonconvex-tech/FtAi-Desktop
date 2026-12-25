//! 网络变化自动重试端到端集成测试：
//! 覆盖 12 小时窗口、网络错误分类、单次重试上限、用户后续操作拦截、归档跳过、工具调用后半途断网续跑、
//! 以及宿主重启后从磁盘恢复资格与单次重试约束，并校验落盘会话满足 `session-shapes.json`。

#[path = "support/session_shapes.rs"]
mod session_shapes;

use std::collections::{HashSet, VecDeque};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use ftai_agent::engine::Engine;
use ftai_agent::network_retry::{
    NETWORK_AUTO_RETRY_EVENT, NETWORK_RETRY_WINDOW_MS, retry_network_failed_sessions_at,
};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::remote::{ENGINE, EngineConfig};
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{
    ModelApi, ModelRoute, ModelSpec, RetryMode, RetryPolicyConfig, RouteDeclaration,
    SESSION_WORKSPACES, SessionWorkspaces, ToolExecution, ToolSchema,
};
use ftai_framework::{App, PluginStatus};
use ftai_llm::routes::{LLM, ModelRoutes, StreamAdapter};
use ftai_remote::{REMOTE, Remote, RemoteError};
use ftai_session::{Header, now_millis};
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream};
use futures::{FutureExt, StreamExt};
use serde_json::{Value, json};

const MODEL: &str = "deepseek/deepseek-v4-flash";
const OTHER_MODEL: &str = "deepseek/deepseek-v4-pro";

#[derive(Clone)]
enum ScriptedReply {
    Text(String),
    ToolCall {
        id: String,
        name: String,
        arguments: String,
    },
    Error {
        code: String,
        message: String,
    },
}

#[derive(Clone, Default)]
struct ScriptedAdapter {
    requests: Arc<Mutex<Vec<Value>>>,
    replies: Arc<Mutex<VecDeque<ScriptedReply>>>,
}

impl ScriptedAdapter {
    fn push(&self, reply: ScriptedReply) {
        self.replies.lock().unwrap().push_back(reply);
    }

    fn request_count(&self) -> usize {
        self.requests.lock().unwrap().len()
    }
}

impl StreamAdapter for ScriptedAdapter {
    fn stream(&self, request: Value) -> BoxStream<'static, anyhow::Result<Value>> {
        self.requests.lock().unwrap().push(request);
        let reply = self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| ScriptedReply::Text("default ok".into()));
        let chunks = match reply {
            ScriptedReply::Text(text) => vec![
                Ok(json!({ "type": "block-start", "index": 0, "blockType": "text" })),
                Ok(json!({ "type": "text-delta", "index": 0, "text": text })),
                Ok(json!({
                    "type": "block-end",
                    "index": 0,
                    "block": { "type": "text", "text": text }
                })),
                Ok(json!({ "type": "finish", "reason": { "kind": "stop" } })),
            ],
            ScriptedReply::ToolCall {
                id,
                name,
                arguments,
            } => vec![
                Ok(json!({ "type": "block-start", "index": 0, "blockType": "tool-call" })),
                Ok(json!({
                    "type": "block-end",
                    "index": 0,
                    "block": {
                        "type": "tool-call",
                        "id": id,
                        "name": name,
                        "arguments": arguments
                    }
                })),
                Ok(json!({ "type": "finish", "reason": { "kind": "tool-calls" } })),
            ],
            ScriptedReply::Error { code, message } => vec![Ok(json!({
                "type": "finish",
                "reason": {
                    "kind": "error",
                    "failure": { "code": code, "message": message }
                }
            }))],
        };
        stream::iter(chunks).boxed()
    }
}

#[derive(Default)]
struct MemoryWorkspaces {
    archived: Mutex<HashSet<String>>,
}

impl MemoryWorkspaces {
    fn archive(&self, id: &str) {
        self.archived.lock().unwrap().insert(id.to_owned());
    }
}

impl SessionWorkspaces for MemoryWorkspaces {
    fn workspace_path(&self, _workspace_id: &str) -> Option<String> {
        None
    }

    fn workspace_of(&self, _session_id: &str) -> Option<String> {
        None
    }

    fn is_archived(&self, session_id: &str) -> bool {
        self.archived.lock().unwrap().contains(session_id)
    }

    fn archived_session_ids(&self) -> Vec<String> {
        self.archived.lock().unwrap().iter().cloned().collect()
    }

    fn attach_session<'a>(
        &'a self,
        _workspace_id: &'a str,
        _header: &'a Header,
    ) -> BoxFuture<'a, Result<(), RemoteError>> {
        async { Ok(()) }.boxed()
    }
}

struct EchoTool;

impl ToolExecutor for EchoTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let out = serde_json::from_str::<Value>(&exec.arguments)
            .ok()
            .and_then(|v| v["text"].as_str().map(str::to_owned))
            .unwrap_or_else(|| "echoed".to_owned());
        async move { ToolResult::ok(out) }.boxed()
    }
}

struct Harness {
    app: App,
    engine: Arc<Engine>,
    adapter: Arc<ScriptedAdapter>,
    workspaces: Arc<MemoryWorkspaces>,
}

async fn boot(home: &Path, cwd: &Path) -> Harness {
    let app = App::new();
    let remote = Arc::new(Remote::default());
    app.context().provide(REMOTE, remote).unwrap();
    let routes = Arc::new(ModelRoutes::default());
    app.context().provide(LLM, routes.clone()).unwrap();
    let workspaces = Arc::new(MemoryWorkspaces::default());
    app.context()
        .provide(
            SESSION_WORKSPACES,
            workspaces.clone() as Arc<dyn SessionWorkspaces>,
        )
        .unwrap();

    let adapter = Arc::new(ScriptedAdapter::default());
    let model = |id: &str| ModelSpec {
        id: id.into(),
        name: id.into(),
        api: ModelApi::OpenaiCompletions,
        context_window: 200_000,
        max_output_tokens: 32_768,
        reasoning_efforts: vec![],
        default_reasoning_effort: None,
        images: false,
        hidden: false,
        reserve_output: false,
        verbosity: None,
        compat: None,
    };
    routes
        .register_adapter(
            &app.context().child("test-adapter"),
            vec![RouteDeclaration {
                route: ModelRoute {
                    provider: "ftai".into(),
                    display_name: "FTAI".into(),
                    models: vec![model(MODEL), model(OTHER_MODEL)],
                },
                // 关掉步内内置退避重试，让网络错误立刻落盘 turn/end，便于测试确定性验证网络变化自动重试。
                retry_policy: Some(RetryPolicyConfig {
                    mode: RetryMode::Normal,
                    max_retries: Some(0),
                    retryable_codes: None,
                    backoff: None,
                }),
                model_options: Default::default(),
            }],
            adapter.clone(),
        )
        .unwrap();

    app.register(ftai_agent::remote::plugin(EngineConfig {
        data_home: home.to_path_buf(),
        agents_home: home.join("agents"),
        default_cwd: cwd.to_path_buf(),
        http: reqwest::Client::new(),
    }))
    .unwrap();
    app.compose(&[("agent", Value::Null)]).unwrap();
    assert_eq!(app.settled("agent").await.unwrap(), PluginStatus::Active);
    let engine = app.context().get(ENGINE).unwrap();
    Harness {
        app,
        engine,
        adapter,
        workspaces,
    }
}

async fn send_prompt(engine: &Arc<Engine>, session_id: &str, request_id: &str, text: &str) {
    let prompt = Prompt {
        session_id: session_id.into(),
        request_id: request_id.into(),
        texts: vec![text.into()],
        attachments: vec![],
        setup: Some(Setup {
            cwd: None,
            permission_preset: "danger-full-access".into(),
            provider: "ftai".into(),
            model: MODEL.into(),
            reasoning_effort: None,
        }),
        mode: Mode::Queue,
        client_time_zone: None,
    };
    turn::prompt(engine, prompt).await.unwrap();
    let session = engine.session(session_id).unwrap().unwrap();
    session.when_idle().await;
}

#[tokio::test]
async fn retries_recent_network_failure_once_without_duplicating_user_message() {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let h = boot(home.path(), cwd.path()).await;

    h.engine.create("s-net", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TRANSPORT".into(),
        message: "network error: connection reset".into(),
    });
    h.adapter
        .push(ScriptedReply::Text("recovered reply".into()));

    send_prompt(&h.engine, "s-net", "req-1", "hello after outage").await;
    assert_eq!(h.adapter.request_count(), 1);

    let retried =
        retry_network_failed_sessions_at(&h.engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await;
    assert_eq!(retried, vec!["s-net".to_owned()]);

    let session = h.engine.session("s-net").unwrap().unwrap();
    session.when_idle().await;
    assert_eq!(h.adapter.request_count(), 2);

    let events = session.events_json();
    // 只应有一条可见用户消息，不重复追加用户气泡。
    let user_prompts: Vec<&Value> = events
        .iter()
        .filter(|e| e["type"] == "user/message" && e["data"]["source"]["kind"] == "user")
        .collect();
    assert_eq!(user_prompts.len(), 1);

    // 应写入可忽略的自动重试标记，关联 failedTurn=1 -> retryTurn=2。
    let markers: Vec<&Value> = events
        .iter()
        .filter(|e| e["type"] == NETWORK_AUTO_RETRY_EVENT)
        .collect();
    assert_eq!(markers.len(), 1);
    assert_eq!(markers[0]["ignorable"], json!(true));
    assert_eq!(markers[0]["data"]["failedTurn"], json!(1));
    assert_eq!(markers[0]["data"]["retryTurn"], json!(2));
    assert_eq!(markers[0]["data"]["errorCode"], json!("TRANSPORT"));

    // 第二轮正常完成并输出回复。
    let last_end = events
        .iter()
        .rev()
        .find(|e| e["type"] == "turn/end")
        .unwrap();
    assert_eq!(last_end["data"]["turn"], json!(2));
    assert_eq!(last_end["data"]["reason"]["kind"], json!("completed"));

    // 成功后再次触发网络变化不再重试。
    let second =
        retry_network_failed_sessions_at(&h.engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await;
    assert!(second.is_empty());

    session_shapes::check(home.path());
}

#[tokio::test]
async fn does_not_retry_a_second_time_when_auto_retry_also_fails_with_network_error() {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let h = boot(home.path(), cwd.path()).await;

    h.engine.create("s-once", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TRANSPORT".into(),
        message: "offline #1".into(),
    });
    h.adapter.push(ScriptedReply::Error {
        code: "TIMEOUT".into(),
        message: "still offline #2".into(),
    });

    send_prompt(&h.engine, "s-once", "req-1", "try once").await;
    assert_eq!(h.adapter.request_count(), 1);

    // 第一次 network change：触发自动重试（turn 2），但 turn 2 也因网络错误失败。
    let first =
        retry_network_failed_sessions_at(&h.engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await;
    assert_eq!(first, vec!["s-once".to_owned()]);
    h.engine
        .session("s-once")
        .unwrap()
        .unwrap()
        .when_idle()
        .await;
    assert_eq!(h.adapter.request_count(), 2);

    // 第二次 network change：同一原始失败已自动重试过 1 次，不得再次自动重试。
    let second =
        retry_network_failed_sessions_at(&h.engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await;
    assert!(second.is_empty());
    assert_eq!(h.adapter.request_count(), 2);

    session_shapes::check(home.path());
}

#[tokio::test]
async fn retries_after_tool_result_mid_turn_network_failure() {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let h = boot(home.path(), cwd.path()).await;
    h.engine
        .registry()
        .register(
            &h.app.context(),
            None,
            Tool {
                schema: ToolSchema {
                    name: "echo_test".into(),
                    description: "echo".into(),
                    parameters: json!({
                        "type": "object",
                        "properties": { "text": { "type": "string" } },
                        "required": ["text"]
                    }),
                },
                executor: Arc::new(EchoTool),
                needs_approval: false,
            },
        )
        .unwrap();

    h.engine.create("s-tool", None).await.unwrap();
    // 第 1 步调用工具，第 2 步拿到工具结果后发请求时断网；网络恢复后应基于 tool/result 续跑完成回复。
    h.adapter.push(ScriptedReply::ToolCall {
        id: "call-1".into(),
        name: "echo_test".into(),
        arguments: r#"{"text":"pong"}"#.into(),
    });
    h.adapter.push(ScriptedReply::Error {
        code: "STREAM_CLOSED".into(),
        message: "stream dropped".into(),
    });
    h.adapter
        .push(ScriptedReply::Text("tool output was pong".into()));

    send_prompt(&h.engine, "s-tool", "req-tool", "run echo").await;
    assert_eq!(h.adapter.request_count(), 2);

    let retried =
        retry_network_failed_sessions_at(&h.engine, now_millis(), NETWORK_RETRY_WINDOW_MS).await;
    assert_eq!(retried, vec!["s-tool".to_owned()]);

    let session = h.engine.session("s-tool").unwrap().unwrap();
    session.when_idle().await;
    assert_eq!(h.adapter.request_count(), 3);

    let events = session.events_json();
    let last_end = events
        .iter()
        .rev()
        .find(|e| e["type"] == "turn/end")
        .unwrap();
    assert_eq!(last_end["data"]["reason"]["kind"], json!("completed"));

    session_shapes::check(home.path());
}

#[tokio::test]
async fn skips_user_operated_archived_expired_and_non_network_sessions() {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();
    let h = boot(home.path(), cwd.path()).await;

    // 1. 非网络错误（AUTH）不自动重试。
    h.engine.create("s-auth", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "AUTH".into(),
        message: "invalid token".into(),
    });
    send_prompt(&h.engine, "s-auth", "r-auth", "hi").await;

    // 2. 失败后用户切换了模型，不自动重试。
    h.engine.create("s-model", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TRANSPORT".into(),
        message: "offline".into(),
    });
    send_prompt(&h.engine, "s-model", "r-model", "hi").await;
    let s_model = h.engine.session("s-model").unwrap().unwrap();
    h.engine
        .select_model(&s_model, "ftai", OTHER_MODEL, None)
        .unwrap();

    // 3. 失败后用户手动改名，不自动重试。
    h.engine.create("s-rename", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TRANSPORT".into(),
        message: "offline".into(),
    });
    send_prompt(&h.engine, "s-rename", "r-rename", "hi").await;
    let s_rename = h.engine.session("s-rename").unwrap().unwrap();
    h.engine.rename(&s_rename, "Custom Name").unwrap();
    // 插件换自己起的标题：文字对得上才换
    assert!(!h.engine.retitle(&s_rename, "Other", "New").unwrap());
    assert!(
        h.engine
            .retitle(&s_rename, "Custom Name", "Renamed")
            .unwrap()
    );
    assert!(!h.engine.retitle(&s_rename, "Custom Name", "Again").unwrap());

    // 4. 失败后归档的会话，不自动重试。
    h.engine.create("s-archived", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TIMEOUT".into(),
        message: "timed out".into(),
    });
    send_prompt(&h.engine, "s-archived", "r-archived", "hi").await;
    h.workspaces.archive("s-archived");

    // 5. 符合条件但超出 12 小时窗口的会话，不自动重试。
    h.engine.create("s-old", None).await.unwrap();
    h.adapter.push(ScriptedReply::Error {
        code: "TRANSPORT".into(),
        message: "offline".into(),
    });
    send_prompt(&h.engine, "s-old", "r-old", "hi").await;
    let failed_at = h
        .engine
        .session("s-old")
        .unwrap()
        .unwrap()
        .events_json()
        .iter()
        .rev()
        .find(|e| e["type"] == "turn/end")
        .unwrap()["time"]
        .as_u64()
        .unwrap();

    let count_before = h.adapter.request_count();
    // 超过 12 小时：全部 5 个会话均不应触发。
    let expired = retry_network_failed_sessions_at(
        &h.engine,
        failed_at + NETWORK_RETRY_WINDOW_MS + 1,
        NETWORK_RETRY_WINDOW_MS,
    )
    .await;
    assert!(expired.is_empty());
    assert_eq!(h.adapter.request_count(), count_before);

    // 回到 12 小时窗口内：只有 s-old 应被自动重试。
    h.adapter.push(ScriptedReply::Text("ok".into()));
    let retried = retry_network_failed_sessions_at(
        &h.engine,
        failed_at + NETWORK_RETRY_WINDOW_MS,
        NETWORK_RETRY_WINDOW_MS,
    )
    .await;
    assert_eq!(retried, vec!["s-old".to_owned()]);
    h.engine
        .session("s-old")
        .unwrap()
        .unwrap()
        .when_idle()
        .await;
    assert_eq!(h.adapter.request_count(), count_before + 1);
}

#[tokio::test]
async fn discovers_failed_session_from_disk_across_engine_restart_and_respects_limit() {
    let home = tempfile::tempdir().unwrap();
    let cwd = tempfile::tempdir().unwrap();

    // 进程 1：发起请求因网络错误失败后退出。
    {
        let h1 = boot(home.path(), cwd.path()).await;
        h1.engine.create("s-restart", None).await.unwrap();
        h1.adapter.push(ScriptedReply::Error {
            code: "TRANSPORT".into(),
            message: "offline before restart".into(),
        });
        send_prompt(&h1.engine, "s-restart", "r-1", "persist me").await;
        h1.app.shutdown();
    }

    // 进程 2：冷启动后未调用 catalog.watch，直接收到网络变化事件，应从磁盘发现并自动重试（失败）。
    {
        let h2 = boot(home.path(), cwd.path()).await;
        h2.adapter.push(ScriptedReply::Error {
            code: "TRANSPORT".into(),
            message: "still offline after restart".into(),
        });
        let retried =
            retry_network_failed_sessions_at(&h2.engine, now_millis(), NETWORK_RETRY_WINDOW_MS)
                .await;
        assert_eq!(retried, vec!["s-restart".to_owned()]);
        h2.engine
            .session("s-restart")
            .unwrap()
            .unwrap()
            .when_idle()
            .await;
        assert_eq!(h2.adapter.request_count(), 1);
        h2.app.shutdown();
    }

    // 进程 3：再次重启后收到网络变化事件，因日志中已记录自动重试标记，不得再次自动重试。
    {
        let h3 = boot(home.path(), cwd.path()).await;
        let retried =
            retry_network_failed_sessions_at(&h3.engine, now_millis(), NETWORK_RETRY_WINDOW_MS)
                .await;
        assert!(retried.is_empty());
        assert_eq!(h3.adapter.request_count(), 0);
        h3.app.shutdown();
    }

    session_shapes::check(home.path());
}
