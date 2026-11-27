//! 画中画：经真实 Unix socket 取流（服务端按方法名把 `view.stream` 分给 `Service::stream_view`）。
//!
//! 取流：一条连接一直推帧，客户端断开连接就停止取流、释放资源；窗口关掉时帧推送结束；
//! 以及「取流只读、不受占用影响」在连接层面的样子：一路流开着时，别的连接的请求照常处理。
//! 只在 macOS 编译（服务端只在 macOS 上有）。

#![cfg(target_os = "macos")]

mod common;

use common::socket::*;
use common::*;
use cu_protocol::{PeerCheck, ViewStreamLine};
use serde_json::{Value, json};
use std::time::Duration;

fn stream_request() -> String {
    format!(
        "{}\n",
        request_line(
            json!(1),
            "view.stream",
            Some(json!({ "window_id": DOC_WINDOW, "max_edge": 800, "fps": 30 })),
        )
    )
}

fn result_line(reply: &Value) -> ViewStreamLine {
    assert!(reply.get("error").is_none(), "{reply}");
    serde_json::from_value(reply["result"].clone())
        .unwrap_or_else(|error| panic!("{error}：{reply}"))
}

#[test]
fn 一条连接一直推帧_客户端断开后小程序停止取流() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&stream_request());
    assert!(matches!(
        result_line(&client.read_reply()),
        ViewStreamLine::Config(_)
    ));
    for _ in 0..3 {
        assert!(matches!(
            result_line(&client.read_reply()),
            ViewStreamLine::Frame(_)
        ));
    }
    drop(client);

    assert!(
        wait_until(Duration::from_secs(3), || view.stopped() == 1),
        "客户端断开后要停止取流、释放资源"
    );
}

#[test]
fn 窗口关掉时推结束行_之后关掉连接() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut client = Client::connect(&dir.socket()).expect("连上");
    client.send_raw(&stream_request());
    let _config = client.read_reply();
    let _frame = client.read_reply();
    view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);

    // 关掉之前可能还有几帧在路上：读到结束行为止。
    let mut ended = false;
    for _ in 0..1000 {
        let reply = client.read_reply();
        if matches!(result_line(&reply), ViewStreamLine::End(_)) {
            ended = true;
            break;
        }
    }
    assert!(ended, "窗口关掉要推结束行");
    assert!(client.at_eof(), "结束行之后小程序关掉这条连接");
    assert!(wait_until(Duration::from_secs(3), || view.stopped() == 1));
}

#[test]
fn 一路流开着时_别的连接的请求照常处理_流也照常出帧() {
    let dir = TempDir::new();
    let system = FakeSystem::new().with_app(textedit());
    let view = system.view_handles();
    let _server = start_server(system, test_limits(), PeerCheck::SameUser, &dir.socket());

    let mut streaming = Client::connect(&dir.socket()).expect("连上");
    streaming.send_raw(&stream_request());
    let _config = streaming.read_reply();

    let mut other = Client::connect(&dir.socket()).expect("连上");
    let reply = other.call(
        json!(2),
        "app.windows",
        Some(json!({ "bundle_id": TEXTEDIT })),
    );
    assert!(reply.get("error").is_none(), "{reply}");

    let before = view.frames_sent.load(std::sync::atomic::Ordering::SeqCst);
    for _ in 0..3 {
        assert!(matches!(
            result_line(&streaming.read_reply()),
            ViewStreamLine::Frame(_)
        ));
    }
    assert!(view.frames_sent.load(std::sync::atomic::Ordering::SeqCst) > before);
}
