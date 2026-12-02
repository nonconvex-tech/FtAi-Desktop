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

use common::*;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, ErrorCode, PeerCheck, PermissionKind};
use serde_json::json;
use std::sync::Arc;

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
