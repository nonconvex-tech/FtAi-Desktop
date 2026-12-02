//! 读状态时目标应用的启动：本来就在运行不算刚启动、没有这个应用报 `app_not_found`、
//! 启动时缺权限照实报。全部用假系统，真实系统的启动与窗口留给实机验收。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_helper::system::SystemError;
use cu_protocol::{AppStateResult, PeerCheck, PermissionKind};
use serde_json::{Value, json};
use std::time::Duration;

const LAUNCHED: &str = "com.example.coldstart";
const LAUNCHED_NAME: &str = "冷启动的应用";
const LAUNCHED_PID: i32 = 7100;
const LAUNCHED_WINDOW: u32 = 71;

fn ms(millis: u64) -> Duration {
    Duration::from_millis(millis)
}

/// 短时限。监视的总时长和窗口后的时长默认放长，要测它们的用例自己改。
fn limits() -> Limits {
    Limits {
        launch_wait: ms(100),
        launch_watch: Duration::from_secs(30),
        focus_poll: ms(10),
        focus_watch_after_window: Duration::from_secs(30),
        ..test_limits()
    }
}

fn launchable(window_delay: Option<Duration>) -> FakeApp {
    launchable_app(
        LAUNCHED,
        LAUNCHED_NAME,
        LAUNCHED_PID,
        vec![window(LAUNCHED_WINDOW, true, document_tree())],
        window_delay,
    )
}

fn service_with(system: FakeSystem, limits: Limits) -> Service<FakeSystem> {
    Service::new(system, limits, PeerCheck::SameUser)
}

fn state_params() -> Option<Value> {
    Some(json!({ "bundle_id": LAUNCHED }))
}

fn ask(service: &Service<FakeSystem>) -> Value {
    call(service, "app.state", state_params())
}

#[test]
fn 应用本来就在运行时不算刚启动() {
    let service = service(FakeSystem::new().with_app(textedit()));
    let reply = call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT })),
    );
    let result: AppStateResult = result_of(&reply);
    assert!(!result.launched);
    assert!(reply["result"].get("launched_ms").is_none(), "{reply}");
}

#[test]
fn 没有这个应用报_app_not_found() {
    let service = service_with(FakeSystem::new(), limits());
    assert_eq!(business_code(&ask(&service)), "app_not_found");
}

// ---------- 启动期间读不出窗口 ----------

fn launchable_with_read_error(window_delay: Option<Duration>, error: SystemError) -> FakeApp {
    let mut app = launchable(window_delay);
    app.launch.as_mut().unwrap().window_read_error = Some(error);
    app
}

#[test]
fn 启动时发现缺权限照实报() {
    let system = FakeSystem::new().with_app(launchable_with_read_error(
        None,
        SystemError::PermissionMissing(PermissionKind::Accessibility),
    ));
    let service = service_with(system, limits());

    let reply = ask(&service);
    assert_eq!(business_code(&reply), "permission_missing");
    assert_eq!(reply["error"]["data"]["permission"], "accessibility");
}
