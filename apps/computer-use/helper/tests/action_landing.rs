//! 画中画：动作回报里的落点（`landing`，窗口内坐标，单位点）。
//!
//! 动作回报的落点：按编号点击时就是小程序实际点的位置；只给插件算光标位置用，
//! `render_action` 不输出它，模型看到的回报文字不变（契约：同时加载协议的渲染与小程序的回报）。
//!
//! 落点的取法：点击、悬停取实际落下的那一点，拖拽取终点，滚动取滚动的位置（滚动只有按编号，
//! 是元素中心）；打字、按键、设值、菜单、显式执行动作没有落点。

mod common;

use common::*;
use cu_helper::system::AxError;
use cu_protocol::{ActionReport, HoverResult, Point, render_action};
use serde_json::json;

fn report_of(reply: &serde_json::Value) -> ActionReport {
    result_of::<ActionReport>(reply)
}

/// 模型看到的回报文字与落点无关：带不带落点渲染出来一模一样，也不提「landing」。
fn assert_model_text_ignores_landing(report: &ActionReport) {
    let mut without = report.clone();
    without.landing = None;
    let text = render_action(report);
    assert_eq!(text, render_action(&without), "落点不进模型文字");
    assert!(!text.contains("landing"), "{text}");
}

#[test]
fn 按编号点按钮走_ax_落点是元素中心_模型文字里没有落点() {
    // 「保存」按钮屏幕 (150, 260, 80, 30)，窗口原点 (100, 200)：窗口内中心 (90, 75)。
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service(textedit_behind_notes(window_node().node(save).build()));
    let index = index_by_role(&read_state(&service), "AXButton");

    let report = report_of(&act(&service, "app.click", json!({ "element": index })));

    assert_eq!(
        report.landing,
        Some(Point { x: 90.0, y: 75.0 }),
        "{report:?}"
    );
    assert_model_text_ignores_landing(&report);
}

#[test]
fn 按编号点击退到原始点击_落点是实际点的位置() {
    // AX 动作报错，退到后台原始点击：实际点在屏幕 (190, 275)，窗口内 (90, 75)。
    let save = button("保存")
        .frame(150.0, 260.0, 80.0, 30.0)
        .action_fails(AxError::Other(-25206))
        .build();
    let system = textedit_behind_notes(window_node().node(save).build());
    let clicks = system.raw_clicks.clone();
    let service = service(system);
    let index = index_by_role(&read_state(&service), "AXButton");

    let report = report_of(&act(&service, "app.click", json!({ "element": index })));

    let (click, _) = clicks.lock().unwrap()[0];
    assert_eq!(
        report.landing,
        Some(Point {
            x: click.point.x - 100.0,
            y: click.point.y - 200.0,
        }),
        "落点就是小程序实际点的那一点（换成窗口内坐标）：{report:?}"
    );
    assert_model_text_ignores_landing(&report);
}

#[test]
fn 按坐标点击_落点是那个坐标() {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let service = service(textedit_behind_notes(window_node().node(save).build()));
    let _ = read_state(&service);

    let report = report_of(&act(
        &service,
        "app.click",
        json!({ "point": { "x": 60.0, "y": 70.0 } }),
    ));

    assert_eq!(
        report.landing,
        Some(Point { x: 60.0, y: 70.0 }),
        "{report:?}"
    );
    assert_model_text_ignores_landing(&report);
}

#[test]
fn 按坐标拿不到元素时原始点击_落点是那个坐标() {
    let service = service(textedit_behind_notes(window_node().build()).with_nothing_hit());
    let _ = read_state(&service);

    let report = report_of(&act(
        &service,
        "app.click",
        json!({ "point": { "x": 100.0, "y": 100.0 } }),
    ));

    assert_eq!(
        report.landing,
        Some(Point { x: 100.0, y: 100.0 }),
        "{report:?}"
    );
}

#[test]
fn 悬停_落点是悬停的那一点() {
    let service = service(textedit_in_front(document_tree()));
    let _ = read_state(&service);

    let reply = act(
        &service,
        "app.hover",
        json!({ "point": { "x": 60.0, "y": 70.0 }, "dwell_ms": 0 }),
    );
    let result: HoverResult = result_of(&reply);

    assert_eq!(
        result.report.landing,
        Some(Point { x: 60.0, y: 70.0 }),
        "{reply}"
    );
    assert_model_text_ignores_landing(&result.report);
}

#[test]
fn 按键没有落点_点击有落点() {
    // 同 press_key.rs 的夹具：窗口里一个有焦点的文本框，按回车定向投给目标进程。
    let field = n("AXTextArea")
        .value("")
        .focused()
        .settable()
        .frame(150.0, 260.0, 400.0, 120.0)
        .build();
    let service = service(
        FakeSystem::new()
            .with_app(app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![window(DOC_WINDOW, true, window_node().node(field).build())],
            ))
            .with_frontmost("com.apple.finder"),
    );
    let _ = read_state(&service);

    let pressed = act(
        &service,
        "app.pressKey",
        json!({ "key": "return", "modifiers": [] }),
    );
    // 写动作之后编号表作废：点之前重读一次。
    let _ = read_state(&service);
    let clicked = act(
        &service,
        "app.click",
        json!({ "point": { "x": 400.0, "y": 400.0 } }),
    );

    assert_eq!(report_of(&pressed).landing, None, "按键没有位置：{pressed}");
    // 线上也没有这个字段（不是 null）。
    assert!(wire(&pressed).get("landing").is_none(), "{pressed}");
    assert_eq!(
        report_of(&clicked).landing,
        Some(Point { x: 400.0, y: 400.0 }),
        "同一个窗口里的点击有落点：{clicked}"
    );
}

#[test]
fn 拖拽_落点是终点() {
    let service = service(textedit_behind_notes(window_node().build()));

    let reply = act(
        &service,
        "app.drag",
        json!({
            "from": { "x": 10.0, "y": 20.0 },
            "to": { "x": 300.0, "y": 400.0 },
            "foreground": "auto"
        }),
    );

    assert_eq!(
        report_of(&reply).landing,
        Some(Point { x: 300.0, y: 400.0 }),
        "{reply}"
    );
    assert_model_text_ignores_landing(&report_of(&reply));
}

#[test]
fn 滚动_落点是滚动区域的中心() {
    // 没有滚动条的滚动区域，屏幕 (150, 260, 400, 300)，中心 (350, 410)，窗口内 (250, 210)。
    let area = n("AXScrollArea")
        .actions(&["AXScrollUpByPage", "AXScrollDownByPage"])
        .frame(150.0, 260.0, 400.0, 300.0)
        .build();
    let service = service(textedit_behind_notes(window_node().node(area).build()));
    let index = index_by_role(&read_state(&service), "AXScrollArea");

    let reply = act(
        &service,
        "app.scroll",
        json!({ "element": index, "direction": "down" }),
    );

    assert_eq!(
        report_of(&reply).landing,
        Some(Point { x: 250.0, y: 210.0 }),
        "{reply}"
    );
}

#[test]
fn 设值_打字_显式执行动作都没有落点_同一窗口里的点击有() {
    // 窗口里一个空文本框、一个带「显示菜单」动作的按钮。
    let field = n("AXTextField")
        .settable()
        .focused()
        .frame(150.0, 260.0, 200.0, 30.0)
        .build();
    let more = n("AXButton")
        .title("更多")
        .actions(&["AXPress", "AXShowMenu"])
        .frame(400.0, 260.0, 80.0, 30.0)
        .build();
    let service = service(textedit_behind_notes(
        window_node().node(field).node(more).build(),
    ));

    let mut replies = Vec::new();
    let field_index = index_by_role(&read_state(&service), "AXTextField");
    replies.push((
        "设值",
        act(
            &service,
            "app.setValue",
            json!({ "element": field_index, "value": "新内容" }),
        ),
    ));
    let field_index = index_by_role(&read_state(&service), "AXTextField");
    replies.push((
        "打字",
        act(
            &service,
            "app.typeText",
            json!({ "element": field_index, "text": "你好" }),
        ),
    ));
    let more_index = index_by_role(&read_state(&service), "AXButton");
    replies.push((
        "显式执行动作",
        act(
            &service,
            "app.performAction",
            json!({ "element": more_index, "action": "AXShowMenu" }),
        ),
    ));
    let more_index = index_by_role(&read_state(&service), "AXButton");
    let clicked = act(&service, "app.click", json!({ "element": more_index }));

    for (name, reply) in &replies {
        assert!(reply.get("error").is_none(), "{name} 应当成功：{reply}");
        assert!(
            wire(reply).get("landing").is_none(),
            "{name} 没有落点：{reply}"
        );
    }
    // 「更多」按钮屏幕 (400, 260, 80, 30)，窗口内中心 (340, 75)。
    assert_eq!(
        report_of(&clicked).landing,
        Some(Point { x: 340.0, y: 75.0 }),
        "{clicked}"
    );
}
