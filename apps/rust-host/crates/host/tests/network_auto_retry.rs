//! 宿主组合中 `network` 与 `network-auto-retry` 联动验证：
//! 模拟操作系统触发网络变化事件，确认宿主组合自动触发符合条件的断网失败对话重试一次。

#[path = "support/composed.rs"]
mod composed;

use std::collections::VecDeque;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ftai_agent::network_retry::NETWORK_AUTO_RETRY_EVENT;
use ftai_agent::remote::ENGINE;
use ftai_agent::turn::{self, Mode, Prompt, Setup};
use ftai_ext::{ModelApi, ModelRoute, ModelSpec, RetryMode, RetryPolicyConfig, RouteDeclaration};
use ftai_llm::routes::{LLM, StreamAdapter};
use ftai_plugin_network::FTAI_NETWORK;
use futures::StreamExt;
use futures::stream::{self, BoxStream};
use serde_json::{Value, json};

const PROVIDER: &str = "test-net-retry";
const MODEL: &str = "test-model";

#[derive(Default)]
struct Scripted(Mutex<VecDeque<Result<String, (&'static str, &'static str)>>>);

impl StreamAdapter for Scripted {
    fn stream(&self, _request: Value) -> BoxStream<'static, anyhow::Result<Value>> {
        let next = self
            .0
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| Ok("ok".into()));
        let chunks = match next {
            Ok(text) => vec![
                Ok(json!({ "type": "block-start", "index": 0, "blockType": "text" })),
                Ok(json!({ "type": "text-delta", "index": 0, "text": text })),
                Ok(json!({
                    "type": "block-end",
                    "index": 0,
                    "block": { "type": "text", "text": text }
                })),
                Ok(json!({ "type": "finish", "reason": { "kind": "stop" } })),
            ],
            Err((code, message)) => vec![Ok(json!({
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

#[tokio::test]
async fn host_network_change_triggers_auto_retry_for_failed_session() {
    let dir = tempfile::tempdir().unwrap();
    let cwd = dir.path().join("workspace");
    std::fs::create_dir_all(&cwd).unwrap();
    let paths = ftai_host::Paths {
        data_home: dir.path().join("host"),
        ftai_home: dir.path().join("ftai"),
        agents_home: dir.path().join("agents"),
        install: Default::default(),
    };
    let (app, _remote, _names) = composed::compose(&paths, &cwd).await;
    app.all_settled().await;
    assert_eq!(
        app.status("network-auto-retry"),
        Some(ftai_framework::PluginStatus::Active)
    );
    let routes = app.context().get(LLM).unwrap();
    let engine = app.context().get(ENGINE).unwrap();
    let network = app.context().get(FTAI_NETWORK).unwrap();

    let adapter = Arc::new(Scripted::default());
    adapter
        .0
        .lock()
        .unwrap()
        .push_back(Err(("TRANSPORT", "network unreachable")));
    adapter
        .0
        .lock()
        .unwrap()
        .push_back(Ok("retried via host".into()));

    routes
        .register_adapter(
            &app.context().child("test-net-retry-route"),
            vec![RouteDeclaration {
                route: ModelRoute {
                    provider: PROVIDER.into(),
                    display_name: "Test".into(),
                    models: vec![ModelSpec {
                        id: MODEL.into(),
                        name: MODEL.into(),
                        api: ModelApi::OpenaiCompletions,
                        context_window: 128_000,
                        max_output_tokens: 4_096,
                        reasoning_efforts: vec![],
                        default_reasoning_effort: None,
                        images: false,
                        hidden: false,
                        reserve_output: false,
                        compat: None,
                    }],
                },
                retry_policy: Some(RetryPolicyConfig {
                    mode: RetryMode::Normal,
                    max_retries: Some(0),
                    retryable_codes: None,
                    backoff: None,
                }),
                model_options: Default::default(),
            }],
            adapter,
        )
        .unwrap();

    engine.create("host-retry-1", None).await.unwrap();
    turn::prompt(
        &engine,
        Prompt {
            session_id: "host-retry-1".into(),
            request_id: "req-host-1".into(),
            texts: vec!["hello".into()],
            attachments: vec![],
            setup: Some(Setup {
                cwd: None,
                permission_preset: "danger-full-access".into(),
                provider: PROVIDER.into(),
                model: MODEL.into(),
                reasoning_effort: None,
            }),
            mode: Mode::Queue,
            client_time_zone: None,
        },
    )
    .await
    .unwrap();
    let session = engine.session("host-retry-1").unwrap().unwrap();
    session.when_idle().await;

    // 模拟操作系统发生 network change 事件。
    network.notify_network_change();

    // 等待自动重试轮次启动并落盘完成。
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    loop {
        let events = session.events_json();
        let done = events.iter().any(|e| {
            e["type"] == "turn/end"
                && e["data"]["turn"] == json!(2)
                && e["data"]["reason"]["kind"] == json!("completed")
        });
        if done {
            assert!(events.iter().any(|e| e["type"] == NETWORK_AUTO_RETRY_EVENT));
            break;
        }
        assert!(
            tokio::time::Instant::now() < deadline,
            "timed out waiting for host network-auto-retry to complete turn 2"
        );
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    app.shutdown();
}
