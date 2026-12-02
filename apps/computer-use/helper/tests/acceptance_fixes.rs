//! 实机验收不通过的几项：真实光标的落点、点在文字下方的空白、回报如实。
//!
//! 坐标约定同其他文件：主窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::TextRange;
use serde_json::{Value, json};

fn range(location: usize, length: usize) -> TextRange {
    TextRange { location, length }
}

/// 原生多行文本框，屏幕 (150, 260) 起 400 × 120，有焦点。
fn text_area(value: &str) -> NodeBuilder {
    n("AXTextArea")
        .value(value)
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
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

// ---------- 3. 真实光标动作前核对落点 ----------

/// 落点上压着的别的应用的窗口号。
const COVERING_WINDOW: u32 = 4242;

#[test]
fn 短抢后落点上最上层不是目标窗口_不悬停不截图_报_activation_denied() {
    let system = textedit_behind_notes(window_node().build()).covered_by(COVERING_WINDOW);
    let moved = system.moved_mouse.clone();
    let captures = system.capture_count.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.hover",
        json!({ "point": { "x": 100.0, "y": 100.0 }, "dwell_ms": 100, "foreground": "auto" }),
    );

    assert_eq!(business_code(&reply), "activation_denied", "{reply}");
    let moves = moved.lock().unwrap().clone();
    assert!(
        moves.iter().all(|point| *point == CURSOR_HOME),
        "光标不动：{moves:?}"
    );
    assert_eq!(
        {
            let shots = *captures.lock().unwrap();
            shots
        },
        0,
        "不截图"
    );
    assert!(!*holding.lock().unwrap(), "暂扣要放开");
}

// ---------- 5. 点在文字下方的空白处 ----------

#[test]
fn 点在原生文本框最后一行下面的空白处_插入点放到文本末尾() {
    // 文字只占第一行（屏幕 y 260～280）；点在 y = 300，系统换算给的是开头（0）。
    let field = text_area("hello world")
        .chars_every(10.0)
        .caret(0)
        .text_extent(150.0, 260.0, 400.0, 20.0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    );

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(11, 0)),
        "放到末尾，不放到开头"
    );
    assert!(clicks.lock().unwrap().is_empty());
}

// ---------- 6. 回报要如实 ----------

#[test]
fn 组合键全局投递后没法回读_confirmed_为_false() {
    // 短抢前台的与目标本来就在前台、直接投的两种都一样。
    for system in [
        textedit_behind_notes(window_node().build()),
        textedit_in_front(window_node().build()),
    ] {
        let service = common::service(system);
        let reply = act(
            &service,
            "app.pressKey",
            json!({ "key": "a", "modifiers": ["cmd"], "foreground": "auto" }),
        );
        assert_eq!(wire(&reply)["confirmed"], false, "{reply}");
    }
}

#[test]
fn 拖拽的落点没法回读_confirmed_为_false() {
    for system in [
        textedit_behind_notes(window_node().build()),
        textedit_in_front(window_node().build()),
    ] {
        let service = common::service(system);
        let reply = drag(&service, json!({ "foreground": "auto" }));
        assert_eq!(wire(&reply)["method"], "mouse", "{reply}");
        assert_eq!(wire(&reply)["confirmed"], false, "{reply}");
    }
}

#[test]
fn 滚动的落点在屏幕外_报_element_not_actionable_不投() {
    // 窗口从屏幕 x = 1800 起、一大半在屏幕右边外面；滚动区域整个在显示器（1920 宽）右边，
    // 但仍在窗口里。落点是它露在窗口里那部分的中心，x = 2150，不在任何显示器上。
    let area = n("AXScrollArea")
        .actions(&["AXScrollUpByPage", "AXScrollDownByPage"])
        .frame(1950.0, 260.0, 400.0, 300.0)
        .build();
    let mut system = textedit_behind_notes(
        n("AXWindow")
            .title("报告.txt")
            .frame(1800.0, 200.0, 800.0, 600.0)
            .node(area)
            .build(),
    );
    system.apps[0].windows[0].info.frame = rect(1800.0, 200.0, 800.0, 600.0);
    let raw_wheels = system.raw_wheels.clone();
    let wheeled = system.wheeled.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXScrollArea");
    let reply = act(
        &service,
        "app.scroll",
        json!({ "element": index, "direction": "down", "foreground": "auto" }),
    );

    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert!(raw_wheels.lock().unwrap().is_empty(), "不投后台滚轮");
    assert!(wheeled.lock().unwrap().is_empty(), "也不投全局滚轮");
}
