//! 画中画：真实屏幕上的光标（`cursor.show` / `cursor.hide`）。
//!
//! 场景：
//! - 「agent 本轮第一次操控某个应用」：真实屏幕上这个窗口上方出现圆点光标；
//! - 「目标窗口被别的窗口盖住」：光标也被盖住，不浮在用户正在用的窗口上；
//! - 「目标窗口被抬到最前面」：光标立刻跟到它上一层，不用等下一次动作；
//! - 「被控窗口关掉时，屏幕上的光标正停在它上面」：光标隐藏；下一次操作别的窗口时出现在那个窗口上；
//! - 「光标停着不动超过 2 秒」：降到 40% 透明度，下一次动作恢复；
//! - 「目标窗口最小化或不在当前桌面」：光标隐藏，窗口回来后再出现；藏着时放慢查询；
//! - 「FtAi 崩溃或被强退」：发 `cursor.show` 的进程没了，光标隐藏、不再跟随；
//! - 「本轮结束」里「真实屏幕上的光标隐藏」的小程序一半（`cursor.hide`）。
//!
//! 假系统按平台的做法记光标窗口的层级（`FakeView::order`）：显示时挪到目标窗口正前面；之后目标被抬起、
//! 最小化、关掉，都要靠小程序自己盯着（`Limits::cursor_follow_poll`）跟上，测试不再发请求。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::Point;
use serde_json::{Value, json};
use std::time::Duration;

/// 另一个应用：一个窗口，和文本编辑的文档窗口叠在同一块地方。
const OTHER_APP: &str = "com.example.Other";
const OTHER_PID: i32 = 610;
const OTHER_WINDOW: u32 = 21;

fn other_app() -> FakeApp {
    app(
        OTHER_APP,
        "别的应用",
        OTHER_PID,
        vec![window(OTHER_WINDOW, true, window_node().build())],
    )
}

/// 文本编辑与别的应用各一个窗口。屏幕上的次序由各用例自己摆。
fn system() -> FakeSystem {
    FakeSystem::new().with_app(textedit()).with_app(other_app())
}

fn show(service: &Service<FakeSystem>, window_id: u32, x: f64, y: f64, pulse: bool) -> Value {
    call(
        service,
        "cursor.show",
        Some(json!({ "window_id": window_id, "x": x, "y": y, "pulse": pulse })),
    )
}

fn hide(service: &Service<FakeSystem>) -> Value {
    call(service, "cursor.hide", Some(json!({})))
}

fn ok(reply: &Value) {
    assert!(reply.get("error").is_none(), "应当成功：{reply}");
}

#[test]
fn 显示光标_落在目标窗口里的那一点_紧贴目标窗口上一层() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

    let overlay = view.overlay_now().expect("光标应当显示着");
    assert_eq!(
        overlay.at,
        Point { x: 190.0, y: 275.0 },
        "窗口内 (90, 75) 加上窗口原点 (100, 200)"
    );
    assert_eq!(overlay.above, DOC_WINDOW);
    assert_eq!(overlay.opacity, 1.0);
    assert!(!overlay.pulse);
    let order = view.order_now();
    let at = order
        .iter()
        .position(|id| *id == CURSOR_WINDOW)
        .expect("光标窗口在屏幕上");
    assert_eq!(
        order.get(at + 1),
        Some(&DOC_WINDOW),
        "紧贴目标窗口：{order:?}"
    );
}

#[test]
fn 隐藏光标_重复隐藏也不报错() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    ok(&hide(&service));
    assert_eq!(view.overlay_now(), None);
    assert!(
        !view.order_now().contains(&CURSOR_WINDOW),
        "隐藏后光标窗口不在屏幕上"
    );
    ok(&hide(&service));
}

#[test]
fn 光标显示不受让路影响() {
    // 用户正在操作文本编辑：受管的调用会回 user_interacting，光标只是画在屏幕上，不碰应用，照常显示。
    let system = system().with_app_interaction(TEXTEDIT_PID, Duration::ZERO);
    let view = system.view_handles();
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    assert!(view.overlay_now().is_some());
}

#[test]
fn 目标窗口不存在_报窗口不可用_不显示() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    let reply = show(&service, 999, 10.0, 10.0, false);
    assert_eq!(business_code(&reply), "window_unavailable", "{reply}");
    assert_eq!(view.overlay_now(), None);
}
