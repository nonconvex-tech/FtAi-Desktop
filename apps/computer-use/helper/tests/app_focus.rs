//! 画中画：`app.focus` 把应用连同窗口切到前台。
//!
//! 场景「点画中画的画面：那个应用连同那个窗口切到前台」。只给用户点画中画时用，
//! 不开放给模型（不是工具）：用户自己点的，所以不过让路。
//!
//! 手动验收后（C）：切到的必须是这个窗口——返回成功时它确实是应用的主窗口、应用在前台，做不到就回错误码；
//! 用户点卡片引起的前台切换不被上一个动作的善后当成「目标抢了前台」切回去。
//!
//! 假系统里 `AXRaise` 默认只把窗口排到最前、不改主窗口（实机文本编辑在后台时就是这样）；`raising_makes_main()` 模拟
//! raise 之后它成了主窗口。

mod common;

use common::*;
use cu_helper::service::Service;
use serde_json::{Value, json};
use std::time::Duration;

fn focus(service: &Service<FakeSystem>, bundle_id: &str, window_id: u32) -> Value {
    call(
        service,
        "app.focus",
        Some(json!({ "bundle_id": bundle_id, "window_id": window_id })),
    )
}

/// 文本编辑两个窗口：文档窗口（主窗口）与「打开」面板。用户在用备忘录。
fn textedit_with_panel_behind_notes() -> FakeSystem {
    FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![
                window(DOC_WINDOW, true, window_node().build()),
                window(12, false, window_node().build()),
            ],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
}

#[test]
fn 用户正在操作别的应用也照样切_不让路() {
    // 点画中画是用户自己的动作：不按「用户正在操作」让路。
    let system = textedit_with_panel_behind_notes()
        .with_app_interaction(TEXTEDIT_PID, Duration::ZERO)
        .with_idle(0.0);
    let front = system.frontmost.clone();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, DOC_WINDOW);

    assert!(reply.get("error").is_none(), "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(TEXTEDIT));
}

#[test]
fn 窗口已经关了_报窗口不可用_前台不动() {
    let system = textedit_with_panel_behind_notes();
    let front = system.frontmost.clone();
    let service = service(system);

    let reply = focus(&service, TEXTEDIT, 999);

    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert_eq!(FakeSystem::front_now(&front).as_deref(), Some(NOTES));
}

#[test]
fn 应用没在运行_报应用不存在() {
    let service = service(textedit_with_panel_behind_notes());

    let reply = focus(&service, "com.example.Missing", 1);

    assert_eq!(business_code(&reply), "app_not_found", "{reply}");
}
