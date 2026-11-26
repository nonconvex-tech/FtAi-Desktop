//! 连接的自动重连，照 0.12 的 tests/reconnect.test.ts 里行为层面的用例（其余验的是 TS 实现里各个异步环节的竞态）：
//! 断开后重连并重新同步工具、连续失败到上限后撤下工具并停下且保留最后一次失败的原因、稳定超过退避上限后重新计数、
//! 刚连上就崩的服务器同样会用完次数、退避等待中停下不再重连。服务器是测试用的 stdio 服务器（真实起进程）。

mod support;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use ftai_agent::registry::ToolRegistry;
use ftai_framework::App;
use ftai_plugin_mcp::config::{Transport, parse_server_config, resolve_server};
use ftai_plugin_mcp::connection::{Connection, ConnectionSpec, Created, Phase, ReconnectPolicy};
use ftai_plugin_mcp::environment::host_environment;
use ftai_plugin_mcp::transport::spawn_stdio;
use futures::FutureExt;
use serde_json::{Value, json};
use support::{fixture_bin, fixture_tools, wait_until};

struct Started {
    _app: App,
    registry: Arc<ToolRegistry>,
    connection: Connection,
    /// 起过几次进程。
    spawned: Arc<AtomicUsize>,
}

fn policy(initial_ms: u64, max_ms: u64, max_attempts: u32) -> ReconnectPolicy {
    ReconnectPolicy {
        initial_delay: Duration::from_millis(initial_ms),
        max_delay: Duration::from_millis(max_ms),
        max_attempts,
    }
}

fn start(spec: Value, policy: ReconnectPolicy) -> Started {
    let config =
        parse_server_config(&json!({ "command": fixture_bin(), "args": [spec.to_string()] }))
            .unwrap();
    let server = Arc::new(resolve_server("fixture", &config));
    let app = App::new();
    let registry = Arc::new(ToolRegistry::default());
    let spawned = Arc::new(AtomicUsize::new(0));
    let counted = spawned.clone();
    let transport = server.transport.clone();
    let connection = Connection::start(
        &app.context().child("server"),
        ConnectionSpec {
            server: server.clone(),
            pack: None,
            factory: Arc::new(move || {
                let transport = transport.clone();
                let counted = counted.clone();
                async move {
                    let Transport::Stdio(stdio) = &transport else {
                        unreachable!()
                    };
                    counted.fetch_add(1, Ordering::SeqCst);
                    let (process, tail) =
                        spawn_stdio(stdio, &host_environment(), &std::env::temp_dir())?;
                    Ok(Created::Stdio(process, tail))
                }
                .boxed()
            }),
            registry: registry.clone(),
            policy,
            changed: Arc::new(|| {}),
        },
    );
    Started {
        _app: app,
        registry,
        connection,
        spawned,
    }
}

fn tools(started: &Started) -> Vec<String> {
    started
        .registry
        .view("s")
        .into_iter()
        .map(|tool| tool.schema.name)
        .collect()
}

#[tokio::test]
async fn a_lost_connection_reconnects_resyncs_tools_and_serves_calls() {
    let started = start(json!({ "tools": fixture_tools() }), policy(20, 1000, 5));
    started.connection.first_attempt().await;
    assert_eq!(started.connection.live().state().phase, Phase::Ready);
    let crash = started
        .registry
        .view("s")
        .into_iter()
        .find(|tool| tool.schema.name == "mcp__fixture__crash")
        .unwrap();
    let _ = crash
        .executor
        .execute(
            ftai_ext::ToolExecution {
                root_call_id: None,
                token: "t".into(),
                call_id: "c".into(),
                name: "mcp__fixture__crash".into(),
                arguments: "{}".into(),
                agent: ftai_ext::AgentRef {
                    id: "s".into(),
                    cwd: None,
                },
                model: None,
            },
            std::env::temp_dir(),
        )
        .await;
    wait_until("the second process", || {
        started.spawned.load(Ordering::SeqCst) == 2
    })
    .await;
    wait_until("ready again", || {
        started.connection.live().state().phase == Phase::Ready
    })
    .await;
    assert!(tools(&started).contains(&"mcp__fixture__add".to_owned()));
    let caller = started.connection.caller().unwrap();
    let result = caller
        .call(
            "add",
            json!({ "a": 2, "b": 2 }).as_object().cloned().unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(result.content[0]["text"], "4");
    started.connection.dispose().await;
    assert!(tools(&started).is_empty());
}

#[tokio::test]
async fn the_failure_cap_unregisters_tools_and_keeps_the_last_reason() {
    // 第一次起来就在 stderr 留话退出；之后的都一样
    let started = start(
        json!({ "stderr": "boom: config missing", "exit": 2 }),
        policy(5, 20, 3),
    );
    started.connection.first_attempt().await;
    // 首次加三次重试，之后放弃
    wait_until("the cap", || started.spawned.load(Ordering::SeqCst) == 4).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(started.spawned.load(Ordering::SeqCst), 4);
    let state = started.connection.live().state();
    assert_eq!(state.phase, Phase::Failed);
    assert!(
        state
            .error
            .as_deref()
            .unwrap()
            .contains("boom: config missing"),
        "{state:?}"
    );
    assert!(tools(&started).is_empty());
    started.connection.dispose().await;
}

#[tokio::test]
async fn a_crash_loop_with_brief_connects_still_exhausts_the_cap() {
    let started = start(
        json!({ "tools": fixture_tools(), "exitAfterMs": 50 }),
        policy(5, 2000, 2),
    );
    started.connection.first_attempt().await;
    wait_until("the cap", || started.spawned.load(Ordering::SeqCst) == 3).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(started.spawned.load(Ordering::SeqCst), 3);
    assert!(tools(&started).is_empty());
    assert_eq!(
        started.connection.live().state().error.as_deref(),
        Some("connection lost")
    );
    started.connection.dispose().await;
}

#[tokio::test]
async fn an_uptime_past_the_stability_window_resets_the_budget() {
    let started = start(
        json!({ "tools": fixture_tools(), "exitAfterMs": 150 }),
        policy(5, 50, 1),
    );
    started.connection.first_attempt().await;
    // 一次中断只许重试一次；每次都稳定超过 50 毫秒，次数重新计，所以一直重连
    wait_until("several reconnects", || {
        started.spawned.load(Ordering::SeqCst) >= 4
    })
    .await;
    started.connection.dispose().await;
}

#[tokio::test]
async fn disposing_during_the_backoff_cancels_the_pending_reconnect() {
    let started = start(json!({ "exit": 1 }), policy(10_000, 10_000, 5));
    started.connection.first_attempt().await;
    let disposed = tokio::time::timeout(Duration::from_secs(2), started.connection.dispose()).await;
    assert!(disposed.is_ok());
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(started.spawned.load(Ordering::SeqCst), 1);
}
