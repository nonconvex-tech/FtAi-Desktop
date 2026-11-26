//! 模型打开应用时绕到访达。
//!
//! 列窗口要能分清「没在运行」与「在运行但没有窗口」：前者插件会告诉模型用不带窗口号的
//! `computer_get_app_state` 在后台启动它，后者才是「请用户打开一个窗口」。以前两种情况都只回空列表，
//! 模型拿不到窗口号、又不许用 bash `open`，就去访达的「应用程序」文件夹里找。
//!
//! 列窗口本身仍不启动应用（启动只由 `app.state` 发起，见 `launch.rs`）。

mod common;

use common::*;
use cu_protocol::AppWindowsResult;
use serde_json::json;

const EDITOR: &str = "com.example.editor";

fn windows_of(service: &cu_helper::service::Service<FakeSystem>) -> AppWindowsResult {
    result_of(&call(
        service,
        "app.windows",
        Some(json!({ "bundle_id": EDITOR })),
    ))
}

#[test]
fn 没在运行的已安装应用_列窗口报没在运行_且不为列窗口启动它() {
    let system = FakeSystem::new().with_app(launchable_app(
        EDITOR,
        "编辑器",
        7300,
        vec![window(73, true, document_tree())],
        None,
    ));
    let launch_calls = system.launch_calls.clone();
    let service = service(system);

    let list = windows_of(&service);

    assert!(list.windows.is_empty(), "没在运行的应用没有窗口");
    assert!(
        !list.running,
        "要如实报没在运行，插件才知道该让模型去启动它"
    );
    assert_eq!(*launch_calls.lock().unwrap(), 0, "列窗口不发起启动");
}

#[test]
fn 在运行的应用列窗口报在运行() {
    let service = service(FakeSystem::new().with_app(app(
        EDITOR,
        "编辑器",
        7301,
        vec![window(74, true, document_tree())],
    )));

    let list = windows_of(&service);

    assert_eq!(list.windows.len(), 1);
    assert!(list.running);
}

#[test]
fn 在运行但没有窗口_报在运行且列表为空() {
    let service = service(FakeSystem::new().with_app(app(EDITOR, "编辑器", 7302, Vec::new())));

    let list = windows_of(&service);

    assert!(list.windows.is_empty());
    assert!(
        list.running,
        "在运行却没有窗口不是「没在运行」：启动它也变不出窗口"
    );
}

#[test]
fn 没有这个应用仍报_app_not_found() {
    let service = service(FakeSystem::new());

    let reply = call(
        &service,
        "app.windows",
        Some(json!({ "bundle_id": EDITOR })),
    );

    assert_eq!(business_code(&reply), "app_not_found");
}

#[test]
fn 旧版小程序的回复没有_running_字段时按在运行读() {
    // 升级后旧小程序可能还在跑（闲置 5 分钟才退出），插件会收到不带这个字段的回复。
    // 按「在运行」读，插件照旧报「没有窗口」，不会让模型去启动一个其实在运行的应用。
    let list: AppWindowsResult = serde_json::from_value(json!({ "windows": [] })).unwrap();

    assert!(list.running);
}
