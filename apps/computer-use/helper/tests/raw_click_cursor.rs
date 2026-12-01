//! 原始点击时把真实光标瞬移到落点，点完放回原位置。
//!
//! 实机查明：企业微信左侧导航的格子只在「点击事件落在格子里、并且那一刻真实光标也在这个格子上」时
//! 才切页。后台定向点击不动光标，就点不动；先把光标瞬移过去再定向点，被别的窗口盖着、不抢前台也能点。
//! 规则：
//! - 条件允许才瞬移（后台带 Cmd、目标在前台直接点、短抢前台点都一样），点完放回原位置；
//! - 条件是：有输入监控权限（判断得了用户在不在动鼠标）、用户这 1 秒内没动过鼠标、鼠标键没按着。
//!   任何一条不满足都不瞬移，退回不动光标的定向点击：不为瞬移报缺权限，也不为瞬移等用户停手，
//!   免得后台点击依赖这项权限、用户动鼠标时被拖住，或在用户拖动的中途把光标挪走；
//! - 光标挪开期间用户动了鼠标，照旧放回原位置，不补用户的移动量。
//!
//! 测不到的是「瞬移过去企业微信真的认这一下」「光标离开多久用户看得出来」，那些是实机项。
//!
//! 坐标约定同其他文件：窗口在屏幕 (100, 200) 起，断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::config::Limits;
use cu_helper::service::Service;
use cu_protocol::{PermissionKind, Point};
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 一块没有任何 AX 动作的画布，占窗口内 (50, 60) 起 400 × 300（屏幕 (150, 260)）。
fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 画布上窗口内 (100, 100) 那一点。
const CANVAS_IN_WINDOW: (f64, f64) = (100.0, 100.0);
/// 同一点的屏幕坐标。
const CANVAS_SCREEN: Point = Point { x: 200.0, y: 300.0 };

fn click_canvas(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": { "x": CANVAS_IN_WINDOW.0, "y": CANVAS_IN_WINDOW.1 } });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.click", params)
}

/// 流水里与光标、原始点击、暂扣、激活有关的几条，按发生顺序。
fn cursor_flow(events: &Arc<Mutex<Vec<String>>>) -> Vec<String> {
    events
        .lock()
        .unwrap()
        .iter()
        .filter(|event| {
            [
                "warp_cursor:",
                "raw_click:",
                "move_mouse:",
                "hold",
                "release",
                "activate:",
            ]
            .iter()
            .any(|prefix| event.starts_with(prefix))
        })
        .cloned()
        .collect()
}

fn warp(point: Point) -> String {
    format!("warp_cursor:{}", point_label(point))
}

/// `item` 在流水里第一次出现的位置；没有就让用例失败。
fn position(flow: &[String], item: &str) -> usize {
    flow.iter()
        .position(|event| event == item)
        .unwrap_or_else(|| panic!("流水里没有 {item}：{flow:?}"))
}

/// 等用户的上限放长到 3 秒：用例要分得清「等到停手就回」与「等到上限才回」。
fn patient_limits() -> Limits {
    Limits {
        user_wait: Duration::from_secs(3),
        ..test_limits()
    }
}

// ---------- 三条点击路径都瞬移光标 ----------

#[test]
fn 后台带_cmd_点击_先把光标瞬移到落点_点完放回原位_不发移动事件() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let events = system.events.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert!(
        result.get("waited_ms").is_none(),
        "鼠标一直没动，不等：{reply}"
    );
    assert_eq!(
        cursor_flow(&events),
        vec![
            warp(CANVAS_SCREEN),
            raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, true)),
            warp(CURSOR_HOME),
        ],
        "瞬移到落点 → 定向点 → 瞬移回原位"
    );
    assert!(
        moved.lock().unwrap().is_empty(),
        "瞬移不发移动事件：{:?}",
        moved.lock().unwrap()
    );
}

#[test]
fn 目标在前台直接点_同样瞬移光标再放回() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_frontmost(TEXTEDIT);
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert_eq!(result["press_carried_command"], false, "{reply}");
    assert_eq!(
        cursor_flow(&events),
        vec![
            warp(CANVAS_SCREEN),
            raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, false)),
            warp(CURSOR_HOME),
        ],
        "目标在前台不抢不暂扣，照样瞬移再放回"
    );
}

#[test]
fn 短抢前台点击_目标占着前台时瞬移_放开暂扣之前已放回() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let events = system.events.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(
        &service,
        json!({ "via": "foreground", "foreground": "auto" }),
    );

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result["foreground_held_ms"].is_u64(), "{reply}");
    let flow = cursor_flow(&events);
    let activated = position(&flow, &format!("activate:{TEXTEDIT_PID}"));
    let there = position(&flow, &warp(CANVAS_SCREEN));
    let clicked = position(
        &flow,
        &raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, false)),
    );
    let back = position(&flow, &warp(CURSOR_HOME));
    let released = position(&flow, "release");
    assert!(
        activated < there && there < clicked && clicked < back && back < released,
        "激活目标 → 瞬移 → 点 → 放回光标 → 放开暂扣：{flow:?}"
    );
    assert!(
        moved.lock().unwrap().is_empty(),
        "原始点击不发全局移动：{:?}",
        moved.lock().unwrap()
    );
}

#[test]
fn 连点两下_只瞬移一次_两下都在光标到位期间投出() {
    let system = textedit_behind_notes(window_node().child(canvas()).build());
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({ "count": 2 }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        cursor_flow(&events),
        vec![
            warp(CANVAS_SCREEN),
            raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 2, true)),
            warp(CURSOR_HOME),
        ]
    );
}

#[test]
fn 按编号点没有无障碍动作的格子_瞬移到格子中心() {
    // 企业微信左侧导航的格子：AXCell，没有任何 AX 动作。
    let cell = n("AXCell")
        .description("会议")
        .frame(150.0, 260.0, 60.0, 56.0)
        .build();
    let system = textedit_behind_notes(window_node().node(cell).build());
    let events = system.events.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXCell");
    let reply = act(&service, "app.click", json!({ "element": index }));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    let center = Point { x: 180.0, y: 288.0 };
    assert_eq!(
        cursor_flow(&events),
        vec![
            warp(center),
            raw_click_label(&raw(DOC_WINDOW, 180.0, 288.0, 1, true)),
            warp(CURSOR_HOME),
        ]
    );
}

// ---------- 等用户的鼠标停手 ----------

#[test]
fn 用户一秒内动过鼠标_不等他停手_也不瞬移_照旧定向点() {
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_mouse_idle(0.2);
    let events = system.events.clone();
    let service = service_with_limits(system, patient_limits());

    let _ = read_state(&service);
    let started = Instant::now();
    let reply = click_canvas(&service, json!({}));
    let elapsed = started.elapsed();

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result.get("waited_ms").is_none(), "不为瞬移等用户：{reply}");
    assert!(
        elapsed < Duration::from_millis(250),
        "不为瞬移等用户：{elapsed:?}"
    );
    assert_eq!(
        cursor_flow(&events),
        vec![raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, true))],
        "用户在动鼠标：不瞬移，只定向点"
    );
}

#[test]
fn 用户一直在动鼠标_不报_user_active_不瞬移_照常定向点() {
    for frontmost in [None, Some(TEXTEDIT)] {
        let mut system =
            textedit_behind_notes(window_node().child(canvas()).build()).with_mouse_idle(0.2);
        if let Some(bundle_id) = frontmost {
            system = system.with_frontmost(bundle_id);
        }
        let situation = if frontmost.is_some() {
            "目标在前台"
        } else {
            "目标在后台"
        };
        let warped = system.warped_cursor.clone();
        let clicks = system.raw_clicks.clone();
        let service = service_with_limits(system, patient_limits());

        let _ = read_state(&service);
        let started = Instant::now();
        let reply = click_canvas(&service, json!({}));
        let elapsed = started.elapsed();

        assert_eq!(wire(&reply)["method"], "raw_event", "{situation}：{reply}");
        assert!(
            elapsed < Duration::from_millis(250),
            "{situation}：不等用户停手：{elapsed:?}"
        );
        assert!(
            warped.lock().unwrap().is_empty(),
            "{situation}：光标不动：{:?}",
            warped.lock().unwrap()
        );
        assert_eq!(
            clicks.lock().unwrap().len(),
            1,
            "{situation}：照常投一次点击：{:?}",
            clicks.lock().unwrap()
        );
    }
}

#[test]
fn 用户只在打字_鼠标没动_不等_直接瞬移点击() {
    // `with_idle` 只刷新键鼠的「最近一次外部输入」，相当于用户刚敲过键盘、没碰鼠标。
    let system = textedit_behind_notes(window_node().child(canvas()).build()).with_idle(0.2);
    let events = system.events.clone();
    let service = service_with_limits(system, patient_limits());

    let _ = read_state(&service);
    let started = Instant::now();
    let reply = click_canvas(&service, json!({}));
    let elapsed = started.elapsed();

    let result = wire(&reply);
    assert_eq!(result["method"], "raw_event", "{reply}");
    assert!(result.get("waited_ms").is_none(), "不等打字的用户：{reply}");
    assert!(
        elapsed < Duration::from_secs(1),
        "不等打字的用户：{elapsed:?}"
    );
    assert_eq!(
        cursor_flow(&events),
        vec![
            warp(CANVAS_SCREEN),
            raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, true)),
            warp(CURSOR_HOME),
        ]
    );
}

#[test]
fn 光标挪开期间用户动了鼠标_照旧放回原位置() {
    let mut system = textedit_behind_notes(window_node().child(canvas()).build());
    // 点击投递要 200 毫秒，用户在第 100 毫秒把光标推到别处。
    system.raw_click_delay = Duration::from_millis(200);
    let cursor = system.cursor.clone();
    let mouse_idle = system.mouse_idle.clone();
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let user = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(100));
        *cursor.lock().unwrap() = Point { x: 900.0, y: 900.0 };
        *mouse_idle.lock().unwrap() = 0.0;
    });
    let reply = click_canvas(&service, json!({}));
    user.join().unwrap();

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    let flow = cursor_flow(&events);
    assert_eq!(
        flow.last(),
        Some(&warp(CURSOR_HOME)),
        "放回点击前的位置，不补用户的移动量：{flow:?}"
    );
}

// ---------- 判断不了、做不了的时候 ----------

#[test]
fn 缺输入监控权限_不报缺权限_不瞬移_照常定向点() {
    for frontmost in [None, Some(TEXTEDIT)] {
        let mut system = textedit_behind_notes(window_node().child(canvas()).build())
            .without(PermissionKind::InputMonitoring);
        if let Some(bundle_id) = frontmost {
            system = system.with_frontmost(bundle_id);
        }
        let situation = if frontmost.is_some() {
            "目标在前台"
        } else {
            "目标在后台"
        };
        let warped = system.warped_cursor.clone();
        let clicks = system.raw_clicks.clone();
        let service = service_with_limits(system, patient_limits());

        let _ = read_state(&service);
        let reply = click_canvas(&service, json!({}));

        assert_eq!(wire(&reply)["method"], "raw_event", "{situation}：{reply}");
        assert!(
            warped.lock().unwrap().is_empty(),
            "{situation}：判断不了用户在不在动鼠标，不瞬移：{:?}",
            warped.lock().unwrap()
        );
        assert_eq!(
            clicks.lock().unwrap().len(),
            1,
            "{situation}：照常投一次点击"
        );
    }
}

#[test]
fn 鼠标键按着_用户可能在拖动_不瞬移_照常定向点() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_mouse_button_down();
    let events = system.events.clone();
    let service = service_with_limits(system, patient_limits());

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        cursor_flow(&events),
        vec![raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, true))],
        "鼠标键按着：不瞬移，只定向点"
    );
}

#[test]
fn 读不到光标位置_放不回去就不瞬移_照旧定向点() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_cursor_unreadable();
    let warped = system.warped_cursor.clone();
    let events = system.events.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert!(
        warped.lock().unwrap().is_empty(),
        "不瞬移：{:?}",
        warped.lock().unwrap()
    );
    assert_eq!(
        cursor_flow(&events),
        vec![raw_click_label(&raw(DOC_WINDOW, 200.0, 300.0, 1, true))]
    );
}

#[test]
fn 瞬移失败_照旧定向点_不再试着放回() {
    let system =
        textedit_behind_notes(window_node().child(canvas()).build()).with_warp_cursor_failure();
    let warped = system.warped_cursor.clone();
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));

    assert_eq!(wire(&reply)["method"], "raw_event", "{reply}");
    assert_eq!(
        *warped.lock().unwrap(),
        vec![CANVAS_SCREEN],
        "只试过一次瞬移到落点，没挪动就不放回"
    );
    assert_eq!(
        clicks.lock().unwrap().len(),
        1,
        "照旧投一次定向点击：{:?}",
        clicks.lock().unwrap()
    );
}
