//! 自动短抢前台的前置条件、等待、顺序与安全上限。
//!
//! 「必须抢」的那一步用组合键（`cmd+a`，只能全局投递）和拖拽（真实光标）来触发：
//! 两者都不用先读编号表。用户的前台是备忘录，文本编辑在后台。
//!
//! 测不到的：真实激活与回读、暂扣与重放不丢键、SIGKILL 后键鼠恢复，都是实机项。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::PermissionKind;
use serde_json::{Value, json};

fn select_all(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "key": "a", "modifiers": ["cmd"] });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.pressKey", params)
}

fn drag(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({
        "from": { "x": 10.0, "y": 20.0 },
        "to": { "x": 300.0, "y": 400.0 }
    });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.drag", params)
}

fn background() -> FakeSystem {
    textedit_behind_notes(window_node().build())
}

// ---------- 前置条件 ----------

#[test]
fn 必须抢但_foreground_没给或为_never_报_foreground_not_allowed_前台不动() {
    for extra in [json!({}), json!({ "foreground": "never" })] {
        let system = background();
        let events = system.events.clone();
        let globals = system.posted_global_keys.clone();
        let activated = system.activated_pids.clone();
        let service = common::service(system);

        let reply = select_all(&service, extra.clone());

        assert_eq!(
            business_code(&reply),
            "foreground_not_allowed",
            "{extra}：{reply}"
        );
        assert!(activated.lock().unwrap().is_empty(), "{extra}：前台不动");
        assert!(globals.lock().unwrap().is_empty(), "{extra}");
        assert!(
            grab_flow(&events).is_empty(),
            "{extra}：不暂扣：{:?}",
            grab_flow(&events)
        );
    }
}

#[test]
fn 系统在安全输入状态_报_secure_input_不抢() {
    let system = background().with_secure_input();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let dragged = system.dragged_mouse.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "secure_input", "{reply}");
    assert!(activated.lock().unwrap().is_empty());
    assert!(holds.lock().unwrap().is_empty());
    assert!(dragged.lock().unwrap().is_empty());
}

#[test]
fn 目标窗口不在当前桌面_报_window_unavailable_不抢不切桌面() {
    let mut system = background();
    system.apps[0].windows[0].info.on_screen = false;
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(
        activated.lock().unwrap().is_empty(),
        "激活会把用户带到别的桌面"
    );
    assert!(holds.lock().unwrap().is_empty());
    assert!(globals.lock().unwrap().is_empty());
}

#[test]
fn 缺输入监控权限_报_permission_missing_不抢() {
    // 没有输入监控就暂扣不了用户的键鼠：不能在用户手上抢前台。
    let system = background().without(PermissionKind::InputMonitoring);
    let activated = system.activated_pids.clone();
    let globals = system.posted_global_keys.clone();
    let service = common::service(system);

    let reply = select_all(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "permission_missing", "{reply}");
    assert_eq!(
        reply["error"]["data"]["permission"], "input_monitoring",
        "{reply}"
    );
    assert!(activated.lock().unwrap().is_empty());
    assert!(globals.lock().unwrap().is_empty());
}
