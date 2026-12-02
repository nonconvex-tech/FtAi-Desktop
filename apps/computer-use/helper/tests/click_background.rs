//! 点击走哪条路。AX 动作 → 后台带 Cmd 的原始点击 → 需要时自动短抢前台。
//!
//! 能测的是服务层的决定：先试了什么、投了几次原始点击、每次带不带 Cmd、投递那一刻前台是谁、
//! 有没有暂扣与激活、回报写了什么。测不到的是「带 Cmd 与字段 51、58 真的点中且不换前台」
//! 「Cmd 的副作用有没有被三条保护挡住」，那些是实机项。
//!
//! 坐标约定同其他文件：窗口在屏幕 (100, 200) 起，800 × 600；断言里的点一律是屏幕坐标。
//! 用户的前台是备忘录（`NOTES`），文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use serde_json::{Value, json};

/// 一块没有任何 AX 动作的画布，占窗口内 (50, 60) 起 400 × 300（屏幕 (150, 260)）。
fn canvas() -> NodeBuilder {
    n("AXGroup")
        .description("画布")
        .frame(150.0, 260.0, 400.0, 300.0)
}

/// 画布上窗口内 (100, 100) 那一点，屏幕坐标 (200, 300)。
fn canvas_point() -> Value {
    json!({ "x": 100.0, "y": 100.0 })
}

fn click(service: &Service<FakeSystem>, extra: Value) -> Value {
    act(service, "app.click", extra)
}

fn click_canvas(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": canvas_point() });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    click(service, params)
}

// ---------- AX 动作与后台原始点击 ----------

#[test]
fn via_foreground_但这一轮不许抢_报_foreground_not_allowed_什么都不做() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let activated = system.activated_pids.clone();
    let holds = system.hold_log.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let reply = click(&service, json!({ "element": index, "via": "foreground" }));

    assert_eq!(business_code(&reply), "foreground_not_allowed", "{reply}");
    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
    assert!(activated.lock().unwrap().is_empty(), "前台不动");
    assert!(holds.lock().unwrap().is_empty());
}

// ---------- 双击、三击 ----------

#[test]
fn count_不在_1_到_3_报参数错误_什么都不做() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    for count in [0, 4] {
        let reply = click(&service, json!({ "element": index, "count": count }));
        assert_eq!(rpc_code(&reply), -32602, "count={count}：{reply}");
    }
    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
}

// ---------- 右键、中键与弹出菜单 ----------

#[test]
fn 右键报_menu_presenting_中键报_action_unsupported_都不发事件() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let system = textedit_behind_notes(window_node().node(save.clone()).build());
    let clicks = system.raw_clicks.clone();
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let index = index_by_role(&read_state(&service), "AXButton");
    let right = click(
        &service,
        json!({ "element": index, "button": "right", "foreground": "auto" }),
    );
    assert_eq!(business_code(&right), "menu_presenting", "{right}");
    let middle = click(
        &service,
        json!({ "point": canvas_point(), "button": "middle", "foreground": "auto" }),
    );
    assert_eq!(business_code(&middle), "action_unsupported", "{middle}");

    assert!(save.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
    assert!(moved.lock().unwrap().is_empty());
}

#[test]
fn 点下拉控件和菜单按钮_点前报_menu_presenting_不发事件() {
    let popup = n("AXPopUpButton")
        .title("字体")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(150.0, 260.0, 120.0, 24.0)
        .build();
    let menu_button = n("AXMenuButton")
        .title("更多")
        .actions(&["AXPress"])
        .frame(300.0, 260.0, 60.0, 24.0)
        .build();
    let system = textedit_behind_notes(
        window_node()
            .node(popup.clone())
            .node(menu_button.clone())
            .build(),
    );
    let clicks = system.raw_clicks.clone();
    let service = common::service(system);

    let state = read_state(&service);
    let cases = [
        json!({ "element": index_by_role(&state, "AXPopUpButton") }),
        json!({ "element": index_by_role(&state, "AXMenuButton") }),
        json!({ "element": index_by_role(&state, "AXPopUpButton"), "via": "raw" }),
        // 按坐标点中下拉控件（窗口内 (60, 70) → 屏幕 (160, 270)）。
        json!({ "point": { "x": 60.0, "y": 70.0 } }),
    ];
    for params in cases {
        let reply = click(&service, params.clone());
        assert_eq!(
            business_code(&reply),
            "menu_presenting",
            "{params}：{reply}"
        );
    }
    assert!(
        popup.performed_actions().is_empty(),
        "{:?}",
        popup.performed_actions()
    );
    assert!(menu_button.performed_actions().is_empty());
    assert!(clicks.lock().unwrap().is_empty());
}

// ── 带 Cmd 的那句提醒只在点中文本类或列表类元素时附 ──────────
// 小程序按点中元素自己的角色判断（取不到上级）：文本框、文本区、组合框、文字，以及列表、表格、大纲、行、
// 单元格、分栏浏览器算「可能改了选区」；画布、按钮、空处不算。

#[test]
fn 后台带_cmd_点画布_带了_cmd_但标明不会改选区() {
    let service = common::service(textedit_behind_notes(window_node().child(canvas()).build()));
    let _ = read_state(&service);
    let reply = click_canvas(&service, json!({}));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], false,
        "点画布不会改选区：{reply}"
    );
}

#[test]
fn 后台带_cmd_点列表行里的文字_标明可能改了选区() {
    // 列表行里点到的是一段文字（没有 AX 动作，走后台带 Cmd 的原始点击）：Cmd 点击会多选。
    let row = n("AXRow")
        .frame(150.0, 260.0, 400.0, 24.0)
        .node(
            n("AXStaticText")
                .value("报告.txt")
                .frame(150.0, 260.0, 200.0, 24.0)
                .build(),
        )
        .build();
    let list = n("AXList")
        .frame(150.0, 260.0, 400.0, 300.0)
        .node(row)
        .build();
    let service = common::service(textedit_behind_notes(window_node().node(list).build()));
    let _ = read_state(&service);
    // 窗口内 (60, 70) → 屏幕 (160, 270)，落在那段文字上
    let reply = click(&service, json!({ "point": { "x": 60.0, "y": 70.0 } }));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], true,
        "列表里 Cmd 点击会多选：{reply}"
    );
}

#[test]
fn 后台带_cmd_点在空处_标明不会改选区() {
    let service = common::service(textedit_behind_notes(window_node().child(canvas()).build()));
    let _ = read_state(&service);
    // 窗口内 (600, 500) 在画布之外，没点中任何元素
    let reply = click(&service, json!({ "point": { "x": 600.0, "y": 500.0 } }));
    let result = wire(&reply);
    assert_eq!(result["press_carried_command"], true, "{reply}");
    assert_eq!(
        result["command_may_change_selection"], false,
        "点在空处不会改选区：{reply}"
    );
}
