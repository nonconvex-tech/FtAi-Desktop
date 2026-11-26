//! 实机复验暴露的四项缺陷：
//!
//! 1. 网页读不到 AX 时，不给元素的 `type` 要短抢前台发字；
//! 2. 点在行间空白、文字下方时插入点就近取；
//! 3. 善后判断「用户自己切到目标」时，左键按下那一刻光标下面是谁；
//! 4. 目标本来就在前台时，拖拽与悬停也要核对落点最上层。
//!
//! 坐标约定同其他文件：主窗口在屏幕 (100, 200) 起，800 × 600。收屏幕坐标的参数直接写屏幕
//! 坐标；`app.click` 这类收窗口内坐标的参数在调用处换算（减掉窗口原点）并在用例里注明。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::focus_guard::PointerOwner;
use cu_helper::service::Service;
use cu_helper::system::{System, TextRange};
use cu_protocol::Point;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::Duration;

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
fn 网页读不到_ax_时_不给元素打字_短抢前台发字_字只进一遍() {
    let system = chromium_without_ax();
    let globals = system.global_texts.clone();
    let attempts = system.text_attempts.clone();
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = act(
        &service,
        "app.typeText",
        json!({ "text": "你好", "foreground": "auto" }),
    );
    let result = wire(&reply);

    assert_eq!(result["method"], "keyboard", "{reply}");
    assert_eq!(result["confirmed"], false, "读不到内容，没法核对：{reply}");
    assert!(
        result["foreground_held_ms"].is_u64(),
        "要短抢一次前台：{reply}"
    );
    assert!(
        attempts.lock().unwrap().is_empty(),
        "读不到元素就没有定向投递的对象：{:?}",
        attempts.lock().unwrap()
    );
    assert_eq!(
        *globals.lock().unwrap(),
        vec!["你好".to_string()],
        "字要真的发出去，而且只发一遍"
    );
    assert_eq!(
        grab_flow(&events),
        [
            "hold",
            "activate:501",
            "post_text_global:你好",
            "activate:777",
            "release"
        ],
        "暂扣 → 激活目标 → 发字 → 还前台 → 放回输入"
    );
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

#[test]
fn 读得到焦点元素时_不给元素打字照原路线先写_ax() {
    // 守现状：焦点元素读得到就走原来那条路（AX → 定向 → 短抢），不许被「读不到焦点才短抢」
    // 的新分支吞掉。
    let field = n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .appends_selected_text()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let globals = system.global_texts.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = act(
        &service,
        "app.typeText",
        json!({ "text": "你好", "foreground": "auto" }),
    );

    assert_eq!(wire(&reply)["method"], "ax_selected_text", "{reply}");
    assert_eq!(wire(&reply)["confirmed"], true, "{reply}");
    assert_eq!(field.value_now().as_deref(), Some("你好"), "字进 AX");
    assert!(
        globals.lock().unwrap().is_empty(),
        "AX 写得进去就不该动键盘：{:?}",
        globals.lock().unwrap()
    );
    assert!(
        activated.lock().unwrap().is_empty(),
        "没抢前台：{:?}",
        activated.lock().unwrap()
    );
}

// ---------- 2. 点在文字空白处，插入点就近取 ----------

/// 多行文本框：屏幕 (150, 260) 起 400 × 120，字宽 10、行高 20、行间再空 10（每行步进 30）。
///
/// 值「第一行\n第二行\n第三行」共 11 个字（UTF-16）：第一行占 y 260～280、第二行 290～310、
/// 第三行 320～340，行间两段各 10 点空白（280～290、310～320），340 以下是最后一行下面的空白。
fn multiline_field() -> NodeBuilder {
    n("AXTextArea")
        .value("第一行\n第二行\n第三行")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .text_lines(10.0, 20.0, 10.0)
        .caret(0)
}

/// 点一下多行文本框里的一点（窗口内坐标），返回回复。
fn click_point(service: &Service<FakeSystem>, x: f64, y: f64) -> Value {
    let _ = read_state(service);
    act(service, "app.click", json!({ "point": { "x": x, "y": y } }))
}

#[test]
fn 点在两行文字之间的行距空白_插入点放到上一行末尾() {
    // 屏幕 (200, 285)：第一行与第二行之间那 10 点空白里，窗口内坐标是 (100, 85)。
    let field = multiline_field().build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 85.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(3, 0)),
        "第一行末尾（与系统真实点击一致），不是文本开头"
    );
    assert!(clicks.lock().unwrap().is_empty(), "别退到原始点击");
}

#[test]
fn 点在最后一行下面的空白_插入点放到文本末尾() {
    // 屏幕 (200, 375)：第三行下面、文本框里，窗口内坐标是 (100, 175)。
    let field = multiline_field().build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 100.0, 175.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(range(11, 0)),
        "放到末尾，不放到开头"
    );
}

#[test]
fn 点在行尾右侧的空白_插入点在本行末尾() {
    // 屏幕 (400, 300)：第二行（3 个字，到 x = 180 为止）右侧、同一行（290～310）的空白。
    let field = multiline_field().build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 300.0, 100.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(7, 0)), "第二行末尾");
}

#[test]
fn 点在文字内部_插入点就是该字() {
    // 屏幕 (165, 270)：第一行第二个字。
    let field = multiline_field().build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let service = common::service(system);

    let reply = click_point(&service, 65.0, 70.0);

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(1, 0)), "就是点到的那个字");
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

// ---------- 3. 善后判定用户切换时跳过第 20 层 ----------

fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 点一下画布（后台带 Cmd 的原始点击），开起动作之后的善后。
fn click_canvas(service: &Service<FakeSystem>) {
    let _ = read_state(service);
    let _ = act(
        service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    );
}

/// 目标自己跳到前台。
fn jump(front: &Arc<Mutex<Option<String>>>) {
    *front.lock().unwrap() = Some(TEXTEDIT.to_string());
}

fn restored_to_notes(activated: &Arc<Mutex<Vec<i32>>>) -> usize {
    activated
        .lock()
        .unwrap()
        .iter()
        .filter(|pid| **pid == NOTES_PID)
        .count()
}

#[test]
fn 左键按在目标窗口上_第_20_层有铺屏窗口_算按在目标上_不还前台() {
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_dock();
    // 屏幕 (300, 350)：在目标窗口里，同时也在程序坞那个铺满屏幕的第 20 层窗口里。
    let point = Point { x: 300.0, y: 350.0 };
    assert_eq!(
        system.pointer_owner_at(point),
        PointerOwner::App(TEXTEDIT_PID),
        "第 20 层那个铺屏窗口不算：光标下面就是目标的窗口"
    );
    system.press_left_at(point);

    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    click_canvas(&service);
    jump(&front);
    std::thread::sleep(Duration::from_millis(500));

    assert_eq!(
        restored_to_notes(&activated),
        0,
        "用户自己切过去的，不还：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(read_state(&service).focus_stolen, None, "也不回报被抢");
}

#[test]
fn 左键下面只有第_20_层的窗口_不算按在目标上_照样还前台() {
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_dock();
    // 屏幕 (1500, 900)：目标窗口（x 100～900、y 200～800）外面，只有程序坞那层铺屏窗口。
    let point = Point {
        x: 1500.0,
        y: 900.0,
    };
    assert_eq!(
        system.pointer_owner_at(point),
        PointerOwner::Unknown,
        "那儿没有目标的窗口，也没有程序坞图标"
    );
    system.press_left_at(point);

    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    click_canvas(&service);
    jump(&front);
    assert!(
        wait_for(Duration::from_secs(1), || restored_to_notes(&activated)
            == 1),
        "不算用户自己切的，要还前台：{:?}",
        activated.lock().unwrap()
    );
}

#[test]
fn 用户点了程序坞图标_算自己切的_不还前台() {
    // 程序坞在屏幕底部放了两个图标。点在图标上：那一点没有目标的窗口，只有第 20 层的铺屏窗口，
    // 靠对程序坞的 AX 命中测试才认得出是点了图标。
    let system = textedit_behind_notes(window_node().child(canvas()).build())
        .with_dock()
        .with_dock_icon(1700.0, 980.0, 64.0, 64.0)
        .with_dock_icon(1790.0, 980.0, 64.0, 64.0);
    let point = Point {
        x: 1730.0,
        y: 1000.0,
    };
    assert_eq!(
        system.pointer_owner_at(point),
        PointerOwner::Dock,
        "AX 命中测试落在程序坞图标上"
    );
    system.press_left_at(point);

    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    click_canvas(&service);
    jump(&front);
    std::thread::sleep(Duration::from_millis(500));

    assert_eq!(
        restored_to_notes(&activated),
        0,
        "用户点了程序坞，是他自己切的：{:?}",
        activated.lock().unwrap()
    );
}

#[test]
fn 第_20_层是别的应用的浮层_也不挡住判断() {
    // 换一种造法：第 20 层那个铺屏窗口不属于程序坞。跳过它看的是层号，不是进程名。
    let overlay = window(
        9100,
        false,
        n("AXWindow").frame(0.0, 0.0, 1920.0, 1080.0).build(),
    )
    .at_layer(20);
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_app(app(
        "com.example.overlay",
        "浮层",
        9100,
        vec![overlay],
    ));
    let point = Point { x: 600.0, y: 600.0 };
    assert_eq!(
        system.pointer_owner_at(point),
        PointerOwner::App(TEXTEDIT_PID),
        "第 20 层不管是谁的都不算，下面就是目标的窗口"
    );
    system.press_left_at(point);

    let front = system.frontmost.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    click_canvas(&service);
    jump(&front);
    std::thread::sleep(Duration::from_millis(500));

    assert_eq!(
        restored_to_notes(&activated),
        0,
        "{:?}",
        activated.lock().unwrap()
    );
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

#[test]
fn 目标在前台时_拖拽落点没被挡住_照常投递() {
    // 守现状：目标本来就在前台、落点上最上层就是它，直接投。
    let system = textedit_in_front(window_node().build());
    let dragged = system.dragged_mouse.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "mouse", "{reply}");
    assert_eq!(dragged.lock().unwrap().len(), 1, "真的拖了一次");
}

#[test]
fn 目标在前台时_悬停点没被挡住_照常投递() {
    // 守现状：同上，悬停这条也要照常移光标、停留、截图。
    let system = textedit_in_front(window_node().build());
    let moved = system.moved_mouse.clone();
    let captures = system.capture_count.clone();
    let service = common::service(system);

    let reply = act(
        &service,
        "app.hover",
        json!({ "point": { "x": 100.0, "y": 100.0 }, "dwell_ms": 100 }),
    );

    let _ = wire(&reply);
    assert!(!moved.lock().unwrap().is_empty(), "光标要移到悬停点");
    assert_eq!(*captures.lock().unwrap(), 1, "截一张");
}
