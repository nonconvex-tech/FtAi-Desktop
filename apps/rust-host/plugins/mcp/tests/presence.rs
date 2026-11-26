//! 宿主空闲（没有客户端连着，也没有轮次在跑，`ftai_ext::presence`）时停掉全部服务器，工具随之撤下；只是没有客户端、还有轮次
//! 在跑时留着；醒来时照配置重新起。
mod support;

use std::sync::Arc;
use std::time::Duration;

use ftai_ext::presence::{Presence, Tier};
use serde_json::json;
use support::{Options, fixture, harness};

const TOOL: &str = "mcp__fixture__add";

async fn until(what: &str, done: impl Fn() -> bool) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while !done() {
        assert!(tokio::time::Instant::now() < deadline, "never {what}");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn servers_stop_while_the_host_is_idle_and_start_again_when_it_wakes() {
    let presence = Arc::new(Presence::new());
    presence.set(Tier::Attended);
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        presence: Some(presence.clone()),
        ..Options::default()
    })
    .await;
    h.ready("fixture").await;
    assert!(h.has_tool(TOOL));

    // 客户端走了、轮次还在跑：轮次要用，留着
    presence.set(Tier::Draining);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert!(h.has_tool(TOOL));

    presence.set(Tier::Idle);
    until("stopped", || !h.has_tool(TOOL)).await;

    presence.set(Tier::Attended);
    h.ready("fixture").await;
    assert!(h.has_tool(TOOL));
}

/// 宿主起来时就空闲（还没有客户端连上）：服务器不起，等醒来才起，不先起后停。
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_idle_host_starts_no_server_until_it_wakes() {
    let presence = Arc::new(Presence::new());
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "fixture": fixture() } })),
        presence: Some(presence.clone()),
        ..Options::default()
    })
    .await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!h.has_tool(TOOL));
    presence.set(Tier::Attended);
    h.ready("fixture").await;
    assert!(h.has_tool(TOOL));
}
