//! 场景 18：运行中撤销屏幕录制授权 → 缓存失效路径，以及「要求重启」时的收尾。
//!
//! 运行中撤销授权时，进程内的权限查询给的是缓存值（仍说「已授权」），截图才报
//! `permission_missing`。这种状态与「运行中才授权」同理：重启一次才能拿到准确结果。
//! 所以这一次请求照常回完（元素、截图失败原因都在），之后服务端要求重启并退出，
//! 下次调用由调用方重新拉起。
//!
//! 假系统造得出来的是「权限查询说已授权、截图报缺权限」这一对矛盾状态；
//! 真实系统上撤销授权后缓存多久、重启后是否恢复，只能实机验收。
#![cfg(target_os = "macos")]

mod common;

use common::socket::*;
use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, ErrorCode, PeerCheck, PermissionKind};
use serde_json::json;
use std::sync::Arc;
use std::time::Duration;

const EXIT_WAIT: Duration = Duration::from_secs(10);

/// 要截图的 `app.state`：截图失败不让整个请求失败，元素照常返回。
fn state_with_screenshot(service: &Service<FakeSystem>) -> AppStateResult {
    result_of(&call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "screenshot": {} })),
    ))
}

#[test]
fn 运行中撤销屏幕录制_截图报缺权限而状态已授权时要求重启() {
    let system = FakeSystem::new()
        .with_app(textedit())
        .with_capture_permission_missing();
    let notes = Arc::clone(&system.screenshot_permission_missing_notes);
    let restart = Arc::clone(&system.restart_required);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);
    assert!(!*restart.lock().unwrap(), "还没发生截图失败，不该要求重启");

    let state = state_with_screenshot(&service);

    // 这一次请求本身照常成功：元素在，截图那一栏写明缺权限。
    assert!(
        !state.elements.is_empty(),
        "截图失败不影响元素：{:?}",
        state.elements
    );
    assert!(state.screenshot.is_none());
    let error = state.screenshot_error.expect("截图一栏要写明错误");
    assert_eq!(error.code, ErrorCode::PermissionMissing);
    assert_eq!(error.permission, Some(PermissionKind::ScreenRecording));

    // 状态说已授权、截图却说缺权限：这是运行中被撤销，重启一次才能恢复准确。
    assert_eq!(
        *notes.lock().unwrap(),
        1,
        "这一次请求做完后要按「运行中撤销」处理"
    );
    assert!(*restart.lock().unwrap(), "应当要求重启");
}

#[test]
fn 权限查询也说没授权时_不要求重启() {
    // 权限状态与截图结果一致：用户就是没授权，重启也截不到，先让他去开开关。
    let system = FakeSystem::new()
        .with_app(textedit())
        .without(PermissionKind::ScreenRecording);
    let notes = Arc::clone(&system.screenshot_permission_missing_notes);
    let restart = Arc::clone(&system.restart_required);
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let state = state_with_screenshot(&service);

    let error = state.screenshot_error.expect("截图一栏要写明错误");
    assert_eq!(error.code, ErrorCode::PermissionMissing);
    assert_eq!(*notes.lock().unwrap(), 0, "状态与截图一致，不该按撤销处理");
    assert!(
        !*restart.lock().unwrap(),
        "重启解决不了没授权，不该要求重启"
    );
}

#[test]
fn 要求重启时_回完当前请求就退出并删掉_socket() {
    let dir = TempDir::new();
    let socket = dir.socket();
    // 闲置时长放到 30 秒：退出只能是因为要求重启，不是因为闲置。
    let limits = Limits {
        idle_timeout: Duration::from_secs(30),
        ..test_limits()
    };
    let server = start_server(
        FakeSystem::new().requiring_restart(),
        limits,
        PeerCheck::SameUser,
        &socket,
    );

    let mut client = Client::connect(&socket).expect("连得上");
    let reply = client.call(json!(1), "hello", None);
    assert_eq!(reply["id"], 1, "当前请求要照常回复：{reply}");
    assert_eq!(
        reply["result"]["protocol_version"], 1,
        "当前请求要照常回复：{reply}"
    );
    assert!(client.at_eof(), "回完这一个请求就断开这个连接");
    drop(client);

    join_within(server, EXIT_WAIT).expect("回完之后服务退出");
    assert!(!socket.exists(), "退出时删掉 socket 文件");
    assert!(
        Client::connect(&socket).is_err(),
        "下次调用要由调用方重新拉起，不能连上一个已经退出的实例"
    );
}

#[test]
fn 要求重启退出时也清空截图目录() {
    let dir = TempDir::new();
    let socket = dir.socket();
    let shots = dir.path().join("shots");
    let limits = Limits {
        idle_timeout: Duration::from_secs(30),
        ..test_limits()
    };
    let server = start_server(
        FakeSystem::new()
            .requiring_restart()
            .with_screenshot_dir(shots.clone()),
        limits,
        PeerCheck::SameUser,
        &socket,
    );
    // 服务开始之后才放进去：绑定时的清空碰不到它，退出时才清得掉。
    let shot = plant_screenshot(&shots);

    let mut client = Client::connect(&socket).expect("连得上");
    assert_eq!(client.call(json!(1), "hello", None)["id"], 1);
    drop(client);

    join_within(server, EXIT_WAIT).expect("回完之后服务退出");
    assert!(!shot.exists());
    assert_eq!(files_in(&shots), Vec::<String>::new());
}
