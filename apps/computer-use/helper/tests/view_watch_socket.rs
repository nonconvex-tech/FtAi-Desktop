//! `view.watch` 盯窗口，经真实 Unix socket（服务端按方法名把它分给 `Service::watch_window`）。
//!
//! 画中画里不在最前、没在取流的卡片，以前只在 agent 下一次动作或本轮结束时才核对窗口，用户手动关掉窗口后卡片要等
//! 几十秒才退场。照 Codex 改成小程序盯着每张卡片的窗口，关掉的当下推一行结束行。这里锁住小程序一侧的行为：
//! 窗口开着时一直不回、关掉时回一行 `{"end": "window_closed"}` 再关连接、开始时窗口已不在或应用没在运行就立刻回、
//! 客户端断开就停、盯着的时候别的连接照常处理、参数不对回 -32602。只在 macOS 编译（服务端只在 macOS 上有）。

#![cfg(target_os = "macos")]

mod common;

use common::socket::*;
use common::*;
use cu_protocol::{PeerCheck, ViewStreamEnd, ViewStreamEndReason};
use serde_json::{Value, json};
use std::time::Duration;

fn watch_request(bundle_id: &str, window_id: u32) -> String {
    format!(
        "{}\n",
        request_line(
            json!(7),
            "view.watch",
            Some(json!({ "bundle_id": bundle_id, "window_id": window_id })),
        )
    )
}

/// 回复是一行结束行 `{"end": "window_closed"}`，id 与请求相同。
fn assert_end_line(reply: &Value) {
    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(reply["id"], json!(7), "{reply}");
    let end: ViewStreamEnd = serde_json::from_value(reply["result"].clone())
        .unwrap_or_else(|error| panic!("{error}：{reply}"));
    assert_eq!(end.end, ViewStreamEndReason::WindowClosed);
}

#[test]
fn 窗口开着时一直不回_关掉后回一行结束行_随后关掉连接() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&watch_request(TEXTEDIT, DOC_WINDOW));
    assert!(
        wait_until(Duration::from_secs(3), || !view.watches().is_empty()),
        "小程序要开始盯这个窗口"
    );
    assert_eq!(
        view.watches(),
        vec![(TEXTEDIT_PID, DOC_WINDOW)],
        "按包名找到应用的进程，盯这个窗口"
    );
    assert_eq!(
        client.read_reply_within(Duration::from_millis(300)),
        None,
        "窗口开着时不回任何东西"
    );

    view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);

    assert_end_line(&client.read_reply());
    assert!(client.at_eof(), "结束行之后小程序关掉这条连接");
    assert!(
        wait_until(Duration::from_secs(3), || view.watches_stopped() == 1),
        "回完结束行就停止盯、释放资源"
    );
}

#[test]
fn 开始时窗口已经不在_立刻回结束行() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    // 文本编辑在运行，但没有这个窗口号。
    client.send_raw(&watch_request(TEXTEDIT, 4040));

    assert_end_line(
        &client
            .read_reply_within(Duration::from_secs(2))
            .expect("窗口不在要立刻回结束行"),
    );
    assert!(client.at_eof());
}

#[test]
fn 应用没在运行_按窗口已关掉立刻回结束行_不去盯() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&watch_request("com.example.not-running", DOC_WINDOW));

    assert_end_line(
        &client
            .read_reply_within(Duration::from_secs(2))
            .expect("应用没在运行要立刻回结束行"),
    );
    assert!(client.at_eof());
    assert!(view.watches().is_empty(), "找不到进程就不去盯");
}

#[test]
fn 客户端断开后_小程序停止盯() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&watch_request(TEXTEDIT, DOC_WINDOW));
    assert!(wait_until(Duration::from_secs(3), || view.watches().len() == 1));
    drop(client);

    assert!(
        wait_until(Duration::from_secs(3), || view.watches_stopped() == 1),
        "插件断开（卡片退场）后要停止盯、释放资源"
    );
}

#[test]
fn 盯着窗口的时候_别的连接的请求照常处理() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut watching = Client::connect(&dir.socket()).expect("连上");
    watching.send_raw(&watch_request(TEXTEDIT, DOC_WINDOW));
    assert!(wait_until(Duration::from_secs(3), || view.watches().len() == 1));

    let mut other = Client::connect(&dir.socket()).expect("连上");
    let reply = other.call(
        json!(2),
        "app.windows",
        Some(json!({ "bundle_id": TEXTEDIT })),
    );
    assert!(reply.get("error").is_none(), "不占串行锁：{reply}");

    // 盯的那一路照常：窗口关掉照样回结束行。
    view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
    assert_end_line(&watching.read_reply());
}

#[test]
fn 参数不对_回参数错误后关掉连接() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&format!(
        "{}\n",
        request_line(
            json!(7),
            "view.watch",
            Some(json!({ "window_id": "不是数字" }))
        )
    ));

    let reply = client.read_reply();
    assert_eq!(reply["error"]["code"], json!(-32602), "{reply}");
    assert!(client.at_eof());
    assert!(view.watches().is_empty());
}
