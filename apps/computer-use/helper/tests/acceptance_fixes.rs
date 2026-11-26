//! 实机验收不通过的六项：点非主窗口再打字、动作中途被抢、真实光标的落点、中文选词、
//! 点在文字下方的空白、回报如实。
//!
//! 坐标约定同其他文件：主窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::TextRange;
use cu_protocol::FocusStolen;
use serde_json::{Value, json};
use std::time::Duration;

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

// ---------- 1. 点非主窗口再打字 ----------

const SECOND_WINDOW: u32 = 12;

#[test]
fn 点非主窗口里的原生文本框_把它设成主窗口_之后不给元素打字进这个窗口() {
    // 两个窗口：A（11）是主窗口，B（12）在它右边、不是主窗口。应用的键盘焦点跟着主窗口走：
    // B 不是主窗口时读它的树没有焦点元素，不给元素打字就找不到地方打。
    let a_field = text_area("甲").appends_selected_text().build();
    let b_field = n("AXTextArea")
        .value("hello")
        .focused()
        .settable()
        .appends_selected_text()
        .frame(1050.0, 260.0, 400.0, 120.0)
        .char_index(2)
        .caret(0)
        .build();
    let mut system = FakeSystem::new()
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![
                window(
                    DOC_WINDOW,
                    true,
                    window_node().node(a_field.clone()).build(),
                ),
                window(
                    SECOND_WINDOW,
                    false,
                    n("AXWindow")
                        .title("另一个文档")
                        .frame(1000.0, 200.0, 800.0, 600.0)
                        .node(b_field.clone())
                        .build(),
                ),
            ],
        ))
        .with_app(notes())
        .with_frontmost(NOTES)
        .raising_makes_main()
        .focus_follows_main();
    system.apps[0].windows[1].info.frame = rect(1000.0, 200.0, 800.0, 600.0);
    let events = system.events.clone();
    let service = common::service(system);

    // 按坐标点 B 里的文本框：窗口内 (100, 80) → 屏幕 (1100, 280)，走 AX 放插入点。
    let _ = read_state_of(&service, SECOND_WINDOW);
    let click = act_on(
        &service,
        "app.click",
        SECOND_WINDOW,
        json!({ "point": { "x": 100.0, "y": 80.0 } }),
    );
    assert_eq!(wire(&click)["method"], "ax_caret", "{click}");
    assert!(
        events
            .lock()
            .unwrap()
            .iter()
            .any(|event| *event == raised(SECOND_WINDOW)),
        "点的时候要把 B 设成主窗口：{:?}",
        events.lock().unwrap()
    );

    // 不给元素打字：要进 B 的焦点元素。
    let _ = read_state_of(&service, SECOND_WINDOW);
    let typed = act_on(
        &service,
        "app.typeText",
        SECOND_WINDOW,
        json!({ "text": "你好" }),
    );
    assert!(typed.get("error").is_none(), "打字要成功：{typed}");
    assert_eq!(b_field.value_now().as_deref(), Some("hello你好"), "字进 B");
    assert_eq!(a_field.value_now().as_deref(), Some("甲"), "A 不受影响");
}

// ---------- 2. 善后：目标在动作还没返回时就跳上来 ----------

#[test]
fn 目标在动作执行中就跳到前台_也还给动作前的用户前台_回报还回去了() {
    // 按钮一按，目标就把自己带到前台（动作还没返回、善后还没开始）。「还给谁」以动作开始前
    // 用户的前台（备忘录）为准。
    let system = FakeSystem::new();
    let front = system.frontmost.clone();
    let opener = button("打开")
        .frame(150.0, 260.0, 80.0, 30.0)
        .brings_app_front(front, TEXTEDIT)
        .build();
    let system = system
        .with_app(app(
            TEXTEDIT,
            "文本编辑",
            TEXTEDIT_PID,
            vec![window(DOC_WINDOW, true, window_node().node(opener).build())],
        ))
        .with_app(notes())
        .with_frontmost(NOTES);
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = act(&service, "app.click", json!({ "element": index }));
    assert_eq!(wire(&reply)["method"], "ax_action", "{reply}");

    assert!(
        wait_for(Duration::from_secs(1), || {
            let pids = activated.lock().unwrap().clone();
            pids.contains(&NOTES_PID)
        }),
        "要把前台还给备忘录：{:?}",
        activated.lock().unwrap()
    );
    assert_eq!(
        read_state(&service).focus_stolen,
        Some(FocusStolen {
            by: TEXTEDIT.to_string(),
            restored: true,
            other_app: false
        })
    );
}

// ---------- 3. 真实光标动作前核对落点 ----------

/// 落点上压着的别的应用的窗口号。
const COVERING_WINDOW: u32 = 4242;

#[test]
fn 短抢后落点上最上层不是目标窗口_不拖_还前台放开暂扣_报_activation_denied() {
    let system = textedit_behind_notes(window_node().build()).covered_by(COVERING_WINDOW);
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({ "foreground": "auto" }));

    assert_eq!(business_code(&reply), "activation_denied", "{reply}");
    assert!(dragged.lock().unwrap().is_empty(), "不做这次拖拽");
    let moves = moved.lock().unwrap().clone();
    assert!(
        moves.iter().all(|point| *point == CURSOR_HOME),
        "光标不动：{moves:?}"
    );
    assert!(!*holding.lock().unwrap(), "暂扣要放开");
    assert_eq!(
        {
            let pids = activated.lock().unwrap().clone();
            pids
        },
        vec![TEXTEDIT_PID, NOTES_PID],
        "抢过的前台要还"
    );
}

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

#[test]
fn 短抢激活目标之后先_raise_目标窗口再用真实光标() {
    let system = textedit_behind_notes(window_node().build());
    let events = system.events.clone();
    let service = common::service(system);

    let reply = drag(&service, json!({ "foreground": "auto" }));
    let _ = wire(&reply);

    let flow = events.lock().unwrap().clone();
    let activated = flow.iter().position(|event| event == "activate:501");
    let raised_at = flow.iter().position(|event| *event == raised(DOC_WINDOW));
    let dragged = flow
        .iter()
        .position(|event| event.starts_with("drag_mouse:"));
    assert!(
        matches!((activated, raised_at, dragged), (Some(a), Some(r), Some(d)) if a < r && r < d),
        "激活目标 → raise 目标窗口 → 拖拽：{flow:?}"
    );
}

// ---------- 4. 中文双击选词 ----------

#[test]
fn 双击中文_词的边界由系统分词给_不按字符类别切() {
    // 「我们今天去公园」，第 3 个字（天）在「今天」里。按字符类别切会把整串汉字当成一个词。
    let field = text_area("我们今天去公园").char_index(3).caret(0).build();
    let system = textedit_behind_notes(window_node().node(field.clone()).build())
        .with_word_ranges(&[(0, 2), (2, 2), (4, 1), (5, 2)]);
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 80.0 }, "count": 2 }),
    );

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(field.selection_now(), Some(range(2, 2)), "选中「今天」");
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
