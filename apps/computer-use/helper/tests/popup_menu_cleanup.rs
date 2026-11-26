//! 原始点击弹出的第 101 层菜单，
//! 短抢重点失败时也要关掉。
//!
//! - 带 Cmd 那一下之后插入点没动、要短抢重点之前，先关掉它弹出的菜单；关不掉报 `menu_presenting`，
//!   不再短抢重点；
//! - 这次调用投出去的点击之后失败（如重点投出后暂扣先到了上限），照样关一次菜单，再回原来的错误；
//! - 重点在投出去之前就失败时不碰菜单（此刻开着的菜单可能是用户的），由 `yield_user.rs` 里
//!   「用户点目标时开了菜单」那条用例锁住。
//!
//! 坐标约定同 `click_background.rs`：窗口在屏幕 (100, 200) 起；文本框窗口内 (100, 80) 是屏幕 (200, 280)。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::system::KeyName;
use serde_json::json;
use std::time::Duration;

/// 旧版原生文本框（TextKit 1）：换算不了插入点，带 Cmd 点了插入点不动，不带 Cmd 点才动。
fn old_text_area() -> FakeNode {
    n("AXTextArea")
        .value("hello world")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .caret(0)
        .caret_on_click(6)
        .command_click_keeps_caret()
        .build()
}

fn click_text(service: &cu_helper::service::Service<FakeSystem>) -> serde_json::Value {
    act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 80.0 }, "foreground": "auto" }),
    )
}

/// 流水里第一个满足 `wanted` 的位置。
fn position(flow: &[String], wanted: impl Fn(&str) -> bool) -> Option<usize> {
    flow.iter().position(|event| wanted(event))
}

fn is_cmd_click(event: &str) -> bool {
    event.starts_with("raw_click:") && event.ends_with(":cmd")
}

fn is_plain_click(event: &str) -> bool {
    event.starts_with("raw_click:") && event.ends_with(":plain")
}

fn is_escape_to_editor(event: &str) -> bool {
    event.starts_with(&format!("post_key:{TEXTEDIT_PID}:escape"))
}

fn escapes_to_editor(flow: &[String]) -> usize {
    flow.iter()
        .filter(|event| is_escape_to_editor(event))
        .count()
}

#[test]
fn 带_cmd_那一下弹出菜单_插入点没动_先关菜单再短抢重点() {
    let field = old_text_area();
    let system = textedit_behind_notes(window_node().node(field.clone()).build())
        .opening_menu_on_raw_click();
    let events = system.events.clone();
    let menus = system.menus_open.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_text(&service);

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "要短抢重点：{reply}");
    assert_eq!(result["menu_closed"], true, "{reply}");
    assert_eq!(field.selection_now().map(|range| range.location), Some(6));

    let flow = events.lock().unwrap().clone();
    let cmd = position(&flow, is_cmd_click);
    let first_escape = position(&flow, is_escape_to_editor);
    let activated = position(&flow, |event| event == format!("activate:{TEXTEDIT_PID}"));
    let plain = position(&flow, is_plain_click);
    assert!(
        matches!(
            (cmd, first_escape, activated, plain),
            (Some(c), Some(e), Some(a), Some(p)) if c < e && e < a && a < p
        ),
        "带 Cmd 点 → 发 Esc 关它弹的菜单 → 激活 → 不带 Cmd 重点：{flow:?}"
    );
    assert_eq!(
        escapes_to_editor(&flow),
        2,
        "重点前关一次，重点自己弹的菜单点完再关一次：{flow:?}"
    );
    assert!(menus.lock().unwrap().is_empty(), "菜单都关掉了");
}

#[test]
fn 带_cmd_那一下弹出的菜单关不掉_报_menu_presenting_不再短抢重点() {
    let field = old_text_area();
    let system = textedit_behind_notes(window_node().node(field.clone()).build())
        .opening_menu_on_raw_click()
        .with_stuck_menu();
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_text(&service);

    assert_eq!(business_code(&reply), "menu_presenting", "{reply}");
    assert_eq!(
        *clicks.lock().unwrap(),
        vec![(
            raw(DOC_WINDOW, 200.0, 280.0, 1, true),
            Some(NOTES.to_string())
        )],
        "只有带 Cmd 那一下，菜单关不掉就不在它上面再点"
    );
    assert!(activated.lock().unwrap().is_empty(), "不短抢前台");
    assert!(holds.lock().unwrap().is_empty(), "不暂扣用户的输入");
    let flow = events.lock().unwrap().clone();
    assert!(escapes_to_editor(&flow) >= 1, "关之前试过 Esc：{flow:?}");
    assert_eq!(field.selection_now().map(|range| range.location), Some(0));
}

#[test]
fn 短抢重点已投出_暂扣先到上限_回_foreground_timeout_之前照样关掉它弹的菜单() {
    // 后台原始投递关掉：直接短抢前台点（`RawRoute::Layered` 走不了后台那条）。点击投出去之后
    // 1.2 秒才返回，暂扣上限 0.5 秒：看门狗先强制放行，短抢报 `foreground_timeout`。
    let mut system = textedit_behind_notes(window_node().node(old_text_area()).build())
        .opening_menu_on_raw_click();
    system.raw_click_delay = Duration::from_millis(1200);
    let clicks = system.raw_clicks.clone();
    let events = system.events.clone();
    let menus = system.menus_open.clone();
    let service = service_with_limits(
        system,
        Limits {
            background_raw: false,
            foreground_hold: Duration::from_millis(500),
            ..test_limits()
        },
    );

    let _ = read_state(&service);
    let reply = click_text(&service);

    assert_eq!(
        business_code(&reply),
        "foreground_timeout",
        "原来的错误照回：{reply}"
    );
    // 先取出来再比：比较值里留着锁的话，断言失败时格式化消息再锁会自锁死锁。
    let posted = clicks.lock().unwrap().clone();
    assert_eq!(posted.len(), 1, "点只投了一次：{posted:?}");
    let flow = events.lock().unwrap().clone();
    let plain = position(&flow, is_plain_click);
    let escape = position(&flow, is_escape_to_editor);
    assert!(
        matches!((plain, escape), (Some(p), Some(e)) if p < e),
        "点投出去了、弹了菜单：失败也要发 Esc 关掉：{flow:?}"
    );
    assert_eq!(escapes_to_editor(&flow), 1, "{flow:?}");
    assert!(menus.lock().unwrap().is_empty(), "菜单关掉了");
}

#[test]
fn 守卫_重点在投出去之前就失败_这一轮不许抢_不发_esc() {
    // 「重点没投出去时不碰菜单」的另一处：带 Cmd 那一下没弹菜单，插入点没动，这一轮不许抢前台（`foreground_not_allowed`）。
    // 重点没投出去，这次调用之后什么菜单都不该由它来关。
    let field = old_text_area();
    let system = textedit_behind_notes(window_node().node(field).build());
    let events = system.events.clone();
    let keys = system.posted_keys.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    // 不给 `foreground`：默认不许抢前台。
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 80.0 } }),
    );

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    let flow = events.lock().unwrap().clone();
    assert!(position(&flow, is_cmd_click).is_some(), "{flow:?}");
    assert!(position(&flow, is_plain_click).is_none(), "{flow:?}");
    let posted_keys = keys.lock().unwrap().clone();
    assert!(
        !posted_keys
            .iter()
            .any(|(_, key, _)| *key == KeyName::Escape),
        "没有菜单，也没发 Esc：{posted_keys:?}"
    );
}
