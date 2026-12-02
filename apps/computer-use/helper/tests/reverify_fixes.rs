//! 实机复验暴露的几项缺陷：
//!
//! 1. 网页读不到 AX 时，不给元素的 `type` 要短抢前台发字，不许抢时如实报；
//! 2. 读不到文字范围时插入点照系统换算的结果；
//! 4. 目标本来就在前台时，拖拽与悬停也要核对落点最上层。
//!
//! 坐标约定同其他文件：主窗口在屏幕 (100, 200) 起，800 × 600。收屏幕坐标的参数直接写屏幕
//! 坐标；`app.click` 这类收窗口内坐标的参数在调用处换算（减掉窗口原点）并在用例里注明。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::TextRange;
use cu_protocol::Point;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};

fn range(location: usize, length: usize) -> TextRange {
    TextRange { location, length }
}

// ---------- 1. 网页读不到 AX 时，打字走短抢 ----------

/// Chromium 应用在后台、AX 完全读不到：窗口树里只有一个按钮，应用级焦点元素读不到，
/// 也没有元素自报焦点（`--disable-renderer-accessibility` 的样子）。
fn chromium_without_ax() -> FakeSystem {
    let root = window_node()
        .child(button("保存").frame(150.0, 260.0, 80.0, 30.0))
        .build();
    textedit_behind_notes(root).with_chromium(TEXTEDIT_PID)
}

#[test]
fn 网页读不到_ax_时_不许抢前台_报_foreground_not_allowed_不投递() {
    let system = chromium_without_ax();
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    // 不给 foreground（默认 never）。
    let reply = act(&service, "app.typeText", json!({ "text": "你好" }));

    assert_eq!(
        business_code(&reply),
        "foreground_not_allowed",
        "不给抢就报「不许抢」，不是「这个动作做不到」：{reply}"
    );
    assert!(globals.lock().unwrap().is_empty(), "一个字都不许发");
    assert!(
        activated.lock().unwrap().is_empty(),
        "前台不动：{:?}",
        activated.lock().unwrap()
    );
}

// ---------- 2. 点在文字空白处，插入点就近取 ----------

/// 点一下多行文本框里的一点（窗口内坐标），返回回复。
fn click_point(service: &Service<FakeSystem>, x: f64, y: f64) -> Value {
    let _ = read_state(service);
    act(service, "app.click", json!({ "point": { "x": x, "y": y } }))
}

#[test]
fn 读不到文字范围时_照_axRangeForPosition_的结果_不报错() {
    // 只有 AXRangeForPosition（按横坐标换算），没有 AXBoundsForRange：判断不了点在不在文字外，
    // 就照系统换算的结果，不报错也不退原始点击。
    let field = n("AXTextArea")
        .value("hello world")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chars_every(10.0)
        .caret(0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    // 屏幕 (190, 270) → 窗口内 (90, 70)：离文字左边 40 点，第 4 个字。
    let reply = click_point(&service, 90.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(4, 0)));
    assert!(clicks.lock().unwrap().is_empty());
}

// ---------- 4. 目标在前台时，拖拽/悬停核对落点 ----------

/// 落点上压着的别的应用的浮动窗口号。
const FLOATING_WINDOW: u32 = 4242;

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

fn cursor_stayed_home(moved: &Arc<Mutex<Vec<Point>>>) -> bool {
    moved
        .lock()
        .unwrap()
        .iter()
        .all(|point| *point == CURSOR_HOME)
}

#[test]
fn 目标在前台时_悬停点被挡住_不投递_报_element_not_actionable_光标不动() {
    let system = textedit_in_front(window_node().build()).covered_by(FLOATING_WINDOW);
    let moved = system.moved_mouse.clone();
    let captures = system.capture_count.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.hover",
        json!({ "point": { "x": 100.0, "y": 100.0 }, "dwell_ms": 100 }),
    );

    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert!(cursor_stayed_home(&moved), "光标不动");
    assert_eq!(*captures.lock().unwrap(), 0, "不截图");
}

#[test]
fn 目标在前台时_拖拽落点被挡住_不投递_报_element_not_actionable_光标拖动都不动() {
    let system = textedit_in_front(window_node().build()).covered_by(FLOATING_WINDOW);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({}));

    assert_eq!(business_code(&reply), "element_not_actionable", "{reply}");
    assert!(dragged.lock().unwrap().is_empty(), "不做这次拖拽");
    assert!(cursor_stayed_home(&moved), "光标不动");
    assert!(!*holding.lock().unwrap(), "没抢前台，没有暂扣");
}
