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
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::Point;
use serde_json::{Value, json};
use std::time::Duration;

/// 等小程序自己跟上（层级、隐藏、降透明度）最多多久。测试里盯窗口的间隔是 10 毫秒。
const FOLLOW_WAIT: Duration = Duration::from_secs(1);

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
fn 点击时带一次脉冲() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, true));

    assert!(view.overlay_now().expect("显示着").pulse);
    assert_eq!(
        view.overlay_log().last().map(String::as_str),
        Some("show:(190,275):above:11:a1.0:pulse")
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

#[test]
fn 目标窗口被别的窗口盖住_光标也被盖住() {
    let system = system();
    let view = system.view_handles();
    // 别的应用的窗口在最前，盖住文本编辑的文档窗口。
    *view.order.lock().unwrap() = vec![OTHER_WINDOW, DOC_WINDOW];
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

    assert_eq!(
        view.order_now(),
        vec![OTHER_WINDOW, CURSOR_WINDOW, DOC_WINDOW],
        "光标紧贴目标，排在盖住它的窗口后面，不浮在用户正在用的窗口上"
    );
    // 过一会儿也不会自己跑到最前面去。
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(
        view.order_now(),
        vec![OTHER_WINDOW, CURSOR_WINDOW, DOC_WINDOW]
    );
}

#[test]
fn 目标窗口被抬到最前面_光标立刻跟上_不用等下一次动作() {
    let system = system();
    let view = system.view_handles();
    *view.order.lock().unwrap() = vec![OTHER_WINDOW, DOC_WINDOW];
    let service = service(system);
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

    // 用户（或短抢前台）把文档窗口抬到最前：光标窗口留在原处，不再紧贴它。
    view.raise_to_front(DOC_WINDOW);
    assert_eq!(
        view.order_now(),
        vec![DOC_WINDOW, OTHER_WINDOW, CURSOR_WINDOW]
    );

    assert!(
        wait_for(FOLLOW_WAIT, || view
            .order_now()
            .starts_with(&[CURSOR_WINDOW, DOC_WINDOW])),
        "没有新请求，光标也要跟到目标的上一层：{:?}",
        view.order_now()
    );
    let overlay = view.overlay_now().expect("仍显示着");
    assert_eq!(overlay.at, Point { x: 190.0, y: 275.0 }, "位置不变");
}

#[test]
fn 静止超过阈值降透明度_下一次动作恢复() {
    let system = system();
    let view = system.view_handles();
    let service = service_with_limits(
        system,
        Limits {
            cursor_idle_fade: Duration::from_millis(80),
            ..test_limits()
        },
    );

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    assert_eq!(view.overlay_now().expect("显示着").opacity, 1.0, "刚动过");

    assert!(
        wait_for(FOLLOW_WAIT, || view
            .overlay_now()
            .is_some_and(|overlay| overlay.opacity == 0.4)),
        "静止满阈值降到 40%：{:?}",
        view.overlay_log()
    );
    let overlay = view.overlay_now().expect("降透明度不是隐藏");
    assert_eq!(overlay.at, Point { x: 190.0, y: 275.0 });

    ok(&show(&service, DOC_WINDOW, 100.0, 80.0, false));
    assert_eq!(
        view.overlay_now().expect("显示着").opacity,
        1.0,
        "下一次动作恢复"
    );
}

#[test]
fn 静止不到阈值不降透明度() {
    let system = system();
    let view = system.view_handles();
    // 用默认的 2 秒：100 毫秒之内绝不能降。
    let service = service(system);

    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(view.overlay_now().expect("显示着").opacity, 1.0);
}

#[test]
fn 目标窗口最小化或不在当前桌面_光标隐藏_回来后再出现() {
    for hidden in [FakeWindowState::Minimized, FakeWindowState::OffScreen] {
        let system = system();
        let view = system.view_handles();
        let service = service(system);
        ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

        view.set_window_state(DOC_WINDOW, hidden);
        assert!(
            wait_for(FOLLOW_WAIT, || view.overlay_now().is_none()),
            "{hidden:?}：窗口看不见时光标隐藏"
        );

        view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
        assert!(
            wait_for(FOLLOW_WAIT, || view.overlay_now().is_some()),
            "{hidden:?}：窗口回来后光标再出现"
        );
        let overlay = view.overlay_now().expect("显示着");
        assert_eq!(overlay.above, DOC_WINDOW, "{hidden:?}");
        assert_eq!(
            overlay.at,
            Point { x: 190.0, y: 275.0 },
            "{hidden:?}：回到原来的位置"
        );
    }
}

#[test]
fn 被控窗口关掉时光标隐藏_下一次操作别的窗口时出现在那个窗口上() {
    let system = system();
    let view = system.view_handles();
    let service = service(system);
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

    view.set_window_state(DOC_WINDOW, FakeWindowState::Closed);
    assert!(
        wait_for(FOLLOW_WAIT, || view.overlay_now().is_none()),
        "窗口关掉，光标隐藏"
    );

    ok(&show(&service, OTHER_WINDOW, 40.0, 30.0, false));
    let overlay = view.overlay_now().expect("操作别的窗口时出现");
    assert_eq!(overlay.above, OTHER_WINDOW);
    assert_eq!(overlay.at, Point { x: 140.0, y: 230.0 });
}

#[test]
fn 隐藏之后窗口再变化_光标不会自己出来() {
    // 本轮结束、设置关掉光标都经 cursor.hide：之后小程序不再盯着那个窗口。
    let system = system();
    let view = system.view_handles();
    let service = service(system);
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    ok(&hide(&service));

    view.set_window_state(DOC_WINDOW, FakeWindowState::Minimized);
    view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
    view.raise_to_front(DOC_WINDOW);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(view.overlay_now(), None, "{:?}", view.overlay_log());
}

#[test]
fn 静止降透明度之后隐藏_跟随线程不会把光标显示回来() {
    // 插件停用时发 cursor.hide，光标要立刻消失，并且一直不再出现。
    let system = system();
    let view = system.view_handles();
    let service = service_with_limits(
        system,
        Limits {
            cursor_idle_fade: Duration::from_millis(40),
            ..test_limits()
        },
    );
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    assert!(
        wait_for(FOLLOW_WAIT, || view
            .overlay_now()
            .is_some_and(|overlay| overlay.opacity == 0.4)),
        "先静止降到 0.4"
    );

    ok(&hide(&service));
    assert_eq!(view.overlay_now(), None, "立刻消失");

    std::thread::sleep(Duration::from_millis(150));
    assert_eq!(view.overlay_now(), None, "{:?}", view.overlay_log());
    assert_eq!(
        view.overlay_log().last().map(String::as_str),
        Some("hide"),
        "隐藏之后没有再显示：{:?}",
        view.overlay_log()
    );
}

#[test]
fn 发光标的进程没了_光标隐藏_不再跟随() {
    // FtAi 崩溃或被强退：宿主发不出 cursor.hide，光标不能一直贴在目标窗口上等到小程序闲置退出。
    let system = system();
    let view = system.view_handles();
    let service = service(system);
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));

    view.exit_process(PEER.pid);

    assert!(
        wait_for(FOLLOW_WAIT, || view.overlay_now().is_none()),
        "调用方没了，光标隐藏：{:?}",
        view.overlay_log()
    );
    // 跟随线程也停了：之后不再查目标窗口，窗口怎么变光标都不会回来。
    std::thread::sleep(Duration::from_millis(50));
    let queries = view.state_queries();
    view.raise_to_front(DOC_WINDOW);
    std::thread::sleep(Duration::from_millis(100));
    assert_eq!(view.state_queries(), queries, "不再盯着目标窗口");
    assert_eq!(view.overlay_now(), None, "{:?}", view.overlay_log());
}

#[test]
fn 目标窗口看不见时_放慢查询_只等它回来() {
    // 显示着时每 10 毫秒看一次；藏着时没有位置与层级要跟，按 200 毫秒看一次。
    let system = system();
    let view = system.view_handles();
    let service = service_with_limits(
        system,
        Limits {
            cursor_follow_poll: Duration::from_millis(10),
            cursor_hidden_poll: Duration::from_millis(200),
            ..test_limits()
        },
    );
    ok(&show(&service, DOC_WINDOW, 90.0, 75.0, false));
    view.set_window_state(DOC_WINDOW, FakeWindowState::Minimized);
    assert!(
        wait_for(FOLLOW_WAIT, || view.overlay_now().is_none()),
        "最小化，光标隐藏"
    );

    let queries = view.state_queries();
    std::thread::sleep(Duration::from_millis(600));

    // 按 10 毫秒查会有约 60 次；按 200 毫秒是 3 次，留一次余量。
    let hidden = view.state_queries() - queries;
    assert!(hidden <= 4, "藏着时 600 毫秒里查了 {hidden} 次");
    view.set_window_state(DOC_WINDOW, FakeWindowState::Normal);
    assert!(
        wait_for(FOLLOW_WAIT, || view.overlay_now().is_some()),
        "窗口回来后光标再出现"
    );
}
