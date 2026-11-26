//! 会话过期，照 0.12 的 tests/session.test.ts（main 的 c6c5c9e2）：服务端结束会话后（空闲回收、重启），带旧会话 id 的请求
//! 收到 404，连接要不带 id 重新 initialize，并把这个请求重试一次。0.12 在连接监管里换一代连接，这里由 rmcp 的传输做（默认的
//! `reinit_on_expired_session`）：同样只重试一次、同时撞上的共用一次重建，客户端与工具不换，连接不报断开。
//! 0.12 的「连接稳定过后重建不接着之前的失败计数」不翻：重建不经连接监管，不动失败计数。

mod support;

use serde_json::{Value, json};
use support::{Harness, Options, SessionCounts, fixture_tools, harness, http_session_fixture};

async fn connect(url: &str) -> Harness {
    let mut h = harness(Options {
        file: Some(json!({ "mcpServers": { "remote": { "url": url } } })),
        ..Options::default()
    })
    .await;
    h.ready("remote").await;
    h
}

async fn greet(h: &Harness) -> (bool, String) {
    let result = h
        .execute("mcp__remote__greet", json!({ "name": "again" }))
        .await;
    (result.is_error, result.text())
}

#[tokio::test]
async fn a_tool_call_on_an_expired_session_reinitializes_and_retries_once() {
    let server = http_session_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = connect(&server.url).await;
    assert_eq!(greet(&h).await, (false, "Hello, again!".to_owned()));

    server.expire();
    assert_eq!(greet(&h).await, (false, "Hello, again!".to_owned()));
    let counts = server.counts();
    assert_eq!((counts.opened, counts.executed), (2, 2));
    assert!(counts.not_found > 0);
    // 正常行为，不当成断开：状态一直是 ready，工具还在
    assert_eq!(h.server("remote").await.unwrap()["state"], "ready");
    assert!(h.has_tool("mcp__remote__greet"));
}

#[tokio::test]
async fn direct_calls_from_the_provider_renew_the_session_too() {
    let server = http_session_fixture(json!({ "tools": fixture_tools() })).await;
    let h = harness(Options::default()).await;
    let scope = h.app.context().child("provider");
    h.mcp
        .provide_server(&scope, "demo", "remote", &json!({ "url": server.url }))
        .unwrap();
    let call = || {
        h.mcp
            .call_provided_tool("demo", "remote", "greet", json!({ "name": "FtAi" }))
    };
    call().await.unwrap();
    server.expire();
    let result: Value = call().await.unwrap();
    assert_eq!(
        result["content"],
        json!([{ "type": "text", "text": "Hello, FtAi!" }])
    );
    assert_eq!(server.counts().opened, 2);
}

#[tokio::test]
async fn concurrent_calls_on_an_expired_session_share_one_renewal() {
    let server = http_session_fixture(json!({ "tools": fixture_tools() })).await;
    let h = connect(&server.url).await;
    server.expire();
    let results = futures::future::join_all((0..3).map(|_| greet(&h))).await;
    for result in results {
        assert_eq!(result, (false, "Hello, again!".to_owned()));
    }
    let counts = server.counts();
    assert_eq!((counts.opened, counts.executed), (2, 3));
}

#[tokio::test]
async fn a_second_404_after_the_renewal_goes_back_to_the_caller() {
    let server = http_session_fixture(json!({ "tools": fixture_tools() })).await;
    let mut h = connect(&server.url).await;
    server.reject_calls();
    let (is_error, _) = greet(&h).await;
    assert!(is_error);
    // 只这一次调用失败，连接照旧（不断开、不重连）
    tokio::time::sleep(std::time::Duration::from_millis(600)).await;
    assert_eq!(h.server("remote").await.unwrap()["state"], "ready");
    assert_eq!(
        server.counts(),
        SessionCounts {
            opened: 2,
            not_found: 2,
            executed: 0
        }
    );
}
