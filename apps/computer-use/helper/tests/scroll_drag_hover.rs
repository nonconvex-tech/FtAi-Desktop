//! 滚动退到后台滚轮、拖拽与悬停走短抢前台 + 真实光标。
//!
//! 坐标一律断言屏幕坐标（窗口在 (100, 200) 起）。光标一开始在 `CURSOR_HOME`，不与任何窗口重合，
//! 「放回原位」就是最后回到它。用户的前台是备忘录，文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::{RawWheel, TextRange};
use cu_protocol::{HoverResult, PermissionKind, Point};
use serde_json::{Value, json};
use std::time::{Duration, Instant};

const SCROLL_ACTIONS: [&str; 2] = ["AXScrollUpByPage", "AXScrollDownByPage"];

/// 没有滚动条的滚动区域（网页里的那种），屏幕 (150, 260, 400, 300)，中心 (350, 410)。
fn area_without_bar() -> FakeNode {
    n("AXScrollArea")
        .actions(&SCROLL_ACTIONS)
        .frame(150.0, 260.0, 400.0, 300.0)
        .build()
}

fn scroll(service: &Service<FakeSystem>, extra: Value) -> Value {
    let index = index_by_role(&read_state(service), "AXScrollArea");
    let mut params = json!({ "element": index, "direction": "down" });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.scroll", params)
}

fn point(x: f64, y: f64) -> Point {
    Point { x, y }
}

fn wheel_at_center(dy: i32) -> RawWheel {
    RawWheel {
        pid: TEXTEDIT_PID,
        window_id: DOC_WINDOW,
        point: point(350.0, 410.0),
        dx: 0,
        dy,
    }
}

// ---------- 滚动 ----------

#[test]
fn 没有滚动条_后台滚轮_不带_cmd_光标与前台都不动() {
    let system = textedit_behind_notes(window_node().node(area_without_bar()).build());
    let wheels = system.raw_wheels.clone();
    let global_wheels = system.wheeled.clone();
    let moved = system.moved_mouse.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let reply = scroll(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    // 1 步 = 3 行（`SCROLL_LINES_PER_STEP`），向下为正。
    assert_eq!(
        *wheels.lock().unwrap(),
        vec![(wheel_at_center(3), Some(NOTES.to_string()))],
        "定向给目标的后台滚轮，落在元素中心"
    );
    assert!(
        global_wheels.lock().unwrap().is_empty(),
        "不投移动光标的全局滚轮"
    );
    assert!(moved.lock().unwrap().is_empty(), "光标不动");
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(holds.lock().unwrap().is_empty());
}

#[test]
fn 后台滚轮不等用户() {
    let system =
        textedit_behind_notes(window_node().node(area_without_bar()).build()).with_idle(0.2);
    let wheels = system.raw_wheels.clone();
    let service = common::service(system);

    let reply = scroll(&service, json!({}));

    assert!(wire(&reply).get("waited_ms").is_none(), "{reply}");
    assert_eq!(wheels.lock().unwrap().len(), 1);
}

#[test]
fn 后台滚轮失败_走短抢前台的全局滚轮_光标放回原位() {
    let system = textedit_behind_notes(window_node().node(area_without_bar()).build())
        .with_raw_wheel_failure();
    let events = system.events.clone();
    let global_wheels = system.wheeled.clone();
    let cursor = system.cursor.clone();
    let service = common::service(system);

    let reply = scroll(&service, json!({ "foreground": "auto" }));

    let result = wire(&reply);
    assert_eq!(result["method"], "mouse", "真实光标：{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        *global_wheels.lock().unwrap(),
        vec![(point(350.0, 410.0), 0, 3)]
    );
    let flow = grab_flow(&events);
    let wheel = flow
        .iter()
        .position(|event| event.starts_with("scroll_wheel:"))
        .unwrap_or_else(|| panic!("{flow:?}"));
    let activate_target = flow.iter().position(|event| event == "activate:501");
    let give_back = flow.iter().position(|event| event == "activate:777");
    assert!(
        matches!((activate_target, give_back), (Some(a), Some(b)) if a < wheel && wheel < b),
        "滚轮在目标占着前台时投：{flow:?}"
    );
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME, "光标放回原位");

    // 不许抢时如实报。
    let system = textedit_behind_notes(window_node().node(area_without_bar()).build())
        .with_raw_wheel_failure();
    let global_wheels = system.wheeled.clone();
    let service = common::service(system);
    let reply = scroll(&service, json!({}));
    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(global_wheels.lock().unwrap().is_empty());
}

#[test]
fn 系统低于_15_时没有滚动条_直接短抢前台() {
    let system = textedit_behind_notes(window_node().node(area_without_bar()).build())
        .with_os_version("14.7.1");
    let wheels = system.raw_wheels.clone();
    let global_wheels = system.wheeled.clone();
    let service = common::service(system);

    let reply = scroll(&service, json!({ "foreground": "auto" }));

    assert!(wire(&reply)["foreground_held_ms"].is_u64(), "{reply}");
    assert!(wheels.lock().unwrap().is_empty(), "低于 15 不发后台滚轮");
    assert_eq!(global_wheels.lock().unwrap().len(), 1);
}

// ---------- 拖拽 ----------

/// 原生文本框，屏幕 (150, 260, 400, 120)，每个字宽 10 点。
fn text_area() -> FakeNode {
    n("AXTextArea")
        .value("hello world")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .chars_every(10.0)
        .caret(0)
        .build()
}

fn drag(service: &Service<FakeSystem>, from: (f64, f64), to: (f64, f64), extra: Value) -> Value {
    let mut params = json!({
        "from": { "x": from.0, "y": from.1 },
        "to": { "x": to.0, "y": to.1 }
    });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.drag", params)
}

#[test]
fn 起止都在同一个原生文本框里的拖拽_用_ax_设选区_不发鼠标事件() {
    // 起点屏幕 (160, 270) 是第 1 个字，终点 (300, 270) 换算到 15、夹到末尾 11。
    let field = text_area();
    let system = textedit_behind_notes(window_node().node(field.clone()).build());
    let dragged = system.dragged_mouse.clone();
    let moved = system.moved_mouse.clone();
    let activated = system.activated_pids.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = drag(&service, (60.0, 70.0), (200.0, 70.0), json!({}));

    assert_eq!(wire(&reply)["method"], "ax_caret", "{reply}");
    assert_eq!(
        field.selection_now(),
        Some(TextRange {
            location: 1,
            length: 10
        })
    );
    assert!(dragged.lock().unwrap().is_empty(), "不发鼠标事件");
    assert!(moved.lock().unwrap().is_empty());
    assert!(activated.lock().unwrap().is_empty(), "不抢前台");
}

#[test]
fn 其他拖拽_短抢前台加真实光标_回报抢过前台及时长_光标放回原位() {
    let system = textedit_behind_notes(window_node().build());
    let events = system.events.clone();
    let cursor = system.cursor.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = drag(
        &service,
        (10.0, 20.0),
        (300.0, 400.0),
        json!({ "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "mouse", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    assert_eq!(
        grab_flow(&events),
        [
            "hold".to_string(),
            "activate:501".to_string(),
            "drag_mouse:(110,220)->(400,600)".to_string(),
            "activate:777".to_string(),
            "release".to_string(),
            cursor_home_event(),
        ],
        "暂扣 → 激活目标 → 拖拽 → 还前台 → 放回输入 → 光标放回原位"
    );
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME);
    assert!(!*holding.lock().unwrap());
}

#[test]
fn 拖拽进行中用户动了鼠标_中止报_user_active_放开暂扣还前台() {
    // 「先发 Esc 再松开」在平台层（`drag_mouse` 的契约），这里验服务层的善后。
    let system = textedit_behind_notes(window_node().build()).with_drag_interrupted_by_user();
    let activated = system.activated_pids.clone();
    let holding = system.holding.clone();
    let service = common::service(system);

    let reply = drag(
        &service,
        (10.0, 20.0),
        (300.0, 400.0),
        json!({ "foreground": "auto" }),
    );

    assert_eq!(business_code(&reply), "user_active", "{reply}");
    assert!(!*holding.lock().unwrap(), "暂扣要放开");
    assert_eq!(
        *activated.lock().unwrap(),
        vec![TEXTEDIT_PID, NOTES_PID],
        "前台要还"
    );
}

// ---------- 悬停 ----------

fn hover(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": { "x": 100.0, "y": 100.0 } });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.hover", params)
}

#[test]
fn 悬停_短抢前台加真实光标_停留后截图_一个动作内做完_光标放回原位() {
    let system = textedit_behind_notes(window_node().build());
    let events = system.events.clone();
    let cursor = system.cursor.clone();
    let service = common::service(system);

    let started = Instant::now();
    let reply = hover(&service, json!({ "dwell_ms": 200, "foreground": "auto" }));
    let elapsed = started.elapsed();

    let result: HoverResult = result_of(&reply);
    assert_eq!(wire(&reply)["method"], "mouse", "{reply}");
    assert!(
        result.report.foreground_held_ms.is_some_and(|ms| ms >= 200),
        "抢着前台停留过 200 毫秒：{reply}"
    );
    let shot = result
        .screenshot
        .unwrap_or_else(|| panic!("结果要带截图：{reply}"));
    assert!(
        std::path::Path::new(&shot.path).exists(),
        "截图文件要在：{}",
        shot.path
    );
    assert!(elapsed >= Duration::from_millis(200), "要停留：{elapsed:?}");
    assert_eq!(
        grab_flow(&events),
        [
            "hold".to_string(),
            "activate:501".to_string(),
            "move_mouse:(200,300)".to_string(),
            "activate:777".to_string(),
            "release".to_string(),
            cursor_home_event(),
        ]
    );
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME);
}

#[test]
fn 悬停_目标就在前台时直接做_也停留截图并放回光标() {
    let system = textedit_in_front(window_node().build());
    let moved = system.moved_mouse.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let reply = hover(&service, json!({ "dwell_ms": 100 }));

    let result: HoverResult = result_of(&reply);
    assert!(result.screenshot.is_some(), "{reply}");
    assert!(
        result.report.foreground_held_ms.is_none(),
        "没抢前台：{reply}"
    );
    assert_eq!(
        *moved.lock().unwrap(),
        vec![point(200.0, 300.0), CURSOR_HOME]
    );
    assert!(holds.lock().unwrap().is_empty());
}

#[test]
fn 悬停_不给_dwell_ms_停_800_毫秒() {
    let system = textedit_in_front(window_node().build());
    let service = common::service(system);

    let started = Instant::now();
    let reply = hover(&service, json!({}));
    let elapsed = started.elapsed();

    let _: HoverResult = result_of(&reply);
    assert!(
        elapsed >= Duration::from_millis(800),
        "默认停 800 毫秒：{elapsed:?}"
    );
}

#[test]
fn 悬停_dwell_ms_超过_1500_报参数错误_光标不动() {
    let system = textedit_in_front(window_node().build());
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let reply = hover(&service, json!({ "dwell_ms": 1501 }));

    assert_eq!(rpc_code(&reply), -32602, "{reply}");
    assert!(moved.lock().unwrap().is_empty());
}

#[test]
fn 悬停_截图没截成不让动作失败_原因放进_screenshot_error() {
    let system = textedit_in_front(window_node().build()).without(PermissionKind::ScreenRecording);
    let cursor = system.cursor.clone();
    let service = common::service(system);

    let reply = hover(&service, json!({ "dwell_ms": 50 }));

    let result: HoverResult = result_of(&reply);
    assert!(result.screenshot.is_none(), "{reply}");
    assert_eq!(
        wire(&reply)["screenshot_error"]["code"],
        "permission_missing",
        "{reply}"
    );
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME);
}

#[test]
fn 悬停停留期间用户动了鼠标_中止_不截图_光标放回原位_报_user_active() {
    // 真实光标的动作（拖拽、悬停）进行中用户动了鼠标就中止。模拟：光标到了悬停点
    // 100 毫秒后，输入监视记下一次用户移动鼠标；停留本来要 1200 毫秒。
    // 两种走法都要中止：短抢前台的（还前台、放开暂扣）与目标本来就在前台、直接做的。
    for grab in [true, false] {
        let system = if grab {
            textedit_behind_notes(window_node().build())
        } else {
            textedit_in_front(window_node().build())
        };
        let cursor = system.cursor.clone();
        let watched_cursor = system.cursor.clone();
        let moved_at = system.user_mouse_moved_at.clone();
        let captures = system.capture_count.clone();
        let activated = system.activated_pids.clone();
        let holding = system.holding.clone();
        let holds = system.hold_log.clone();
        let service = common::service(system);

        let user = std::thread::spawn(move || {
            let arrived = wait_for(Duration::from_secs(2), || {
                *watched_cursor.lock().unwrap() == Point { x: 200.0, y: 300.0 }
            });
            std::thread::sleep(Duration::from_millis(100));
            *moved_at.lock().unwrap() = Some(Instant::now());
            arrived
        });
        let started = Instant::now();
        let reply = hover(&service, json!({ "dwell_ms": 1200, "foreground": "auto" }));
        let elapsed = started.elapsed();
        assert!(user.join().unwrap(), "grab={grab}：光标应当先到悬停点");

        assert_eq!(business_code(&reply), "user_active", "grab={grab}：{reply}");
        assert!(
            elapsed < Duration::from_millis(900),
            "grab={grab}：用户一动就中止，不把 1200 毫秒停完：{elapsed:?}"
        );
        assert_eq!(
            {
                let shots = *captures.lock().unwrap();
                shots
            },
            0,
            "grab={grab}：中止就不截图"
        );
        assert_eq!(
            {
                let at = *cursor.lock().unwrap();
                at
            },
            CURSOR_HOME,
            "grab={grab}：光标放回原位"
        );
        let pids = activated.lock().unwrap().clone();
        let log = holds.lock().unwrap().clone();
        if grab {
            assert!(!*holding.lock().unwrap(), "暂扣要放开");
            assert!(
                log.iter().any(|(what, _)| *what == "release"),
                "暂扣要放开：{log:?}"
            );
            assert_eq!(pids, vec![TEXTEDIT_PID, NOTES_PID], "抢过前台的照常还前台");
        } else {
            assert!(pids.is_empty(), "目标本来就在前台：不激活：{pids:?}");
            assert!(log.is_empty(), "目标本来就在前台：不暂扣：{log:?}");
        }
    }
}
