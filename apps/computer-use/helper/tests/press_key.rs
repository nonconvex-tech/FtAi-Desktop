//! `app.pressKey`。
//!
//! 能测的是**服务层的决定**：键名认不认、投给了哪个进程、带不带修饰键、
//! 用户正在操作时做不做、不碰焦点。
//!
//! **测不到的是「按键在目标应用里真的生效」**：系统会不会被应用收下、快捷键有没有触发，
//! 假系统给不出答案，只能实机看。对 Chromium 系的投递效果同样未验证——服务层在这里不按
//! 应用类型分叉，测试只验「投给了谁、带的什么键、走了哪条通道」，不代表投出去真的有效。
//!
//! 断言要分清两条通道：不带修饰键的与「shift + 字符」走进程投递（`posted_keys`，不要求前台），
//! 其余组合键走全局投递（`posted_global_keys`，要求应用在前台）。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{AppStateResult, PeerCheck};
use serde_json::{Value, json};

/// 系统前台当时是别的应用（访达）。全程不该变。
const FINDER: &str = "com.apple.finder";

/// 一个能接收键盘输入的输入框。
fn text_field() -> FakeNode {
    n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build()
}

fn state_of(service: &Service<FakeSystem>) -> AppStateResult {
    let reply = call(
        service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW })),
    );
    result_of(&reply)
}

fn press_key(
    service: &Service<FakeSystem>,
    bundle_id: &str,
    window_id: u32,
    key: &str,
    modifiers: &[&str],
) -> Value {
    call(
        service,
        "app.pressKey",
        Some(json!({
            "bundle_id": bundle_id, "window_id": window_id,
            "key": key, "modifiers": modifiers
        })),
    )
}

/// 只有文本编辑一个应用、一个主窗口。
fn textedit_with_field() -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            501,
            vec![window(
                DOC_WINDOW,
                true,
                window_node().node(text_field()).build(),
            )],
        ))
        .with_frontmost(FINDER)
}

// ---------- 投递 ----------

#[test]
fn 应用不在前台时组合键报_foreground_not_allowed_且一个键都不投递() {
    // 全局投递只送给前台应用：目标在后台时不投，否则这一键会落到用户正在用的应用上。
    // 组合键要短抢前台，没给 foreground=auto 就报 foreground_not_allowed。
    // 前台在这里是访达。
    let system = textedit_with_field();
    let global_keys = system.posted_global_keys.clone();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "s", &["cmd"]);

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(global_keys.lock().unwrap().is_empty(), "不该全局投递");
    assert!(keys.lock().unwrap().is_empty(), "也不该退到进程投递");
}

// ---------- 拒绝路径 ----------

#[test]
fn 系统处于安全输入状态时按键报_secure_input_且不投递() {
    // 场景 7 的按键侧：安全输入是系统级的键盘拦截，与哪个应用、哪个输入框无关。
    let system = textedit_with_field().with_secure_input();
    let keys = system.posted_keys.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let _ = state_of(&service);
    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    assert_eq!(business_code(&reply), "secure_input", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
}

// ---------- 边界 ----------

#[test]
fn 应用没在运行时按键报_app_not_found_且不投递() {
    // 场景 11：没有这个应用就没有可投递的对象。
    let system = FakeSystem::new();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, DOC_WINDOW, "return", &[]);
    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或 activate"
    );
    assert!(activated.lock().unwrap().is_empty());
}

#[test]
fn 窗口不存在时按键报_window_unavailable_且不投递() {
    // 场景 11：窗口号对不上说明调用方拿的是过期状态，不能照样往应用里投键盘。
    let system = textedit_with_field();
    let keys = system.posted_keys.clone();
    let events = system.events.clone();
    let activated = system.activated_pids.clone();
    let service = Service::new(system, test_limits(), PeerCheck::SameUser);

    let reply = press_key(&service, TEXTEDIT, 9999, "return", &[]);
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert!(keys.lock().unwrap().is_empty(), "一个键都不该投递");
    assert!(
        events.lock().unwrap().is_empty(),
        "不该有 raise 或 activate"
    );
    assert!(activated.lock().unwrap().is_empty());
}
