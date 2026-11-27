//! 画中画：真实屏幕上的光标不干扰现有判断。
//!
//! 场景：
//! - 「光标正停在下一次点击的位置上」：命中测试、遮挡核对、按坐标点击的结果和没有光标时一样；
//! - 「用户点在光标所在的位置」：照样算用户在操作目标应用，让路照常；
//! - 「模型截图、列窗口」：截到的图和列出的窗口里都没有这个光标。
//!
//! 光标窗口是小程序自己的窗口，紧贴目标窗口上一层。假系统按平台的样子把它放进「含住这一点的窗口」
//! 「这一点最上层的窗口」这两类事实里，再按共用规则 `without_cursor_window` 去掉（system.rs）。
//! 每条都和「没有光标」的同一套操作对照。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_helper::system::InputKind;
use cu_protocol::{AppStateResult, AppWindowsResult, AppsListResult, Point};
use serde_json::{Value, json};

/// 在窗口内 `(x, y)` 显示光标（不带脉冲）。
fn show_cursor_at(service: &Service<FakeSystem>, x: f64, y: f64) {
    let reply = call(
        service,
        "cursor.show",
        Some(json!({ "window_id": DOC_WINDOW, "x": x, "y": y, "pulse": false })),
    );
    assert!(reply.get("error").is_none(), "光标应当显示出来：{reply}");
}

/// 文档窗口里只有「保存」按钮（屏幕 (150, 260, 80, 30)，窗口内 (50, 60, 80, 30)）。
fn save_button_tree() -> (FakeNode, FakeNode) {
    let save = button("保存").frame(150.0, 260.0, 80.0, 30.0).build();
    let root = window_node().node(save.clone()).build();
    (root, save)
}

/// 点「保存」按钮里的一点（窗口内 (60, 70)），交回回报的线上形状（去掉落点：落点本来就随光标无关）。
fn click_save_point(service: &Service<FakeSystem>) -> Value {
    let reply = act(
        service,
        "app.click",
        json!({ "point": { "x": 60.0, "y": 70.0 } }),
    );
    let mut result = wire(&reply).clone();
    if let Some(result) = result.as_object_mut() {
        result.remove("landing");
    }
    result
}

#[test]
fn 光标停在按坐标点击的位置上_命中测试与点击结果和没有光标时一样() {
    // 没有光标：命中「保存」按钮，走 AX。
    let (root, save) = save_button_tree();
    let baseline = service(textedit_behind_notes(root));
    let _ = read_state(&baseline);
    let expected = click_save_point(&baseline);
    assert_eq!(save.performed_actions(), ["AXPress"]);

    // 光标正停在要点的位置上。
    let (root, save) = save_button_tree();
    let system = textedit_behind_notes(root);
    let clicks = system.raw_clicks.clone();
    let service = service(system);
    let _ = read_state(&service);
    show_cursor_at(&service, 60.0, 70.0);

    assert_eq!(click_save_point(&service), expected);
    assert_eq!(save.performed_actions(), ["AXPress"], "照样命中按钮、走 AX");
    assert!(clicks.lock().unwrap().is_empty(), "不因为光标改走原始点击");
}

#[test]
fn 光标停在没有元素的位置上_遮挡核对不把光标当成盖住目标的窗口_照样原始点击() {
    let point = json!({ "point": { "x": 100.0, "y": 100.0 } });

    let baseline_system = textedit_behind_notes(window_node().build()).with_nothing_hit();
    let baseline_clicks = baseline_system.raw_clicks.clone();
    let baseline = service(baseline_system);
    let _ = read_state(&baseline);
    let expected = wire(&act(&baseline, "app.click", point.clone())).clone();
    assert_eq!(expected["method"], "raw_event", "{expected}");

    let system = textedit_behind_notes(window_node().build()).with_nothing_hit();
    let clicks = system.raw_clicks.clone();
    let service = service(system);
    let _ = read_state(&service);
    show_cursor_at(&service, 100.0, 100.0);
    let reply = act(&service, "app.click", point);

    assert!(
        reply.get("error").is_none(),
        "光标不算盖住目标的窗口：{reply}"
    );
    assert_eq!(wire(&reply)["method"], expected["method"], "{reply}");
    assert_eq!(*clicks.lock().unwrap(), *baseline_clicks.lock().unwrap());
}

#[test]
fn 本应用的对话框真的盖住时_有光标也照样报_window_covered() {
    // 文本编辑自己的对话框（窗口 12）盖在文档窗口的这一点上：没有光标时报 window_covered。
    let make = || {
        let mut dialog = window(
            12,
            false,
            n("AXWindow").frame(150.0, 250.0, 300.0, 200.0).build(),
        );
        dialog.info.frame = rect(150.0, 250.0, 300.0, 200.0);
        FakeSystem::new()
            .with_app(app(
                TEXTEDIT,
                "文本编辑",
                TEXTEDIT_PID,
                vec![dialog, window(DOC_WINDOW, true, window_node().build())],
            ))
            .with_app(notes())
            .with_frontmost(NOTES)
            .with_nothing_hit()
    };
    let point = json!({ "point": { "x": 100.0, "y": 100.0 } });

    let baseline = service(make());
    let _ = read_state(&baseline);
    let expected = act(&baseline, "app.click", point.clone());
    assert_eq!(business_code(&expected), "window_covered", "{expected}");

    let service = service(make());
    let _ = read_state(&service);
    show_cursor_at(&service, 100.0, 100.0);
    let reply = act(&service, "app.click", point);
    assert_eq!(business_code(&reply), "window_covered", "{reply}");
}

#[test]
fn 用户点在光标所在的位置_照样算在操作目标应用_让路照常() {
    // 光标在窗口内 (50, 60)，屏幕 (150, 260)。用户在这一点按下鼠标：算在文本编辑头上。
    let system = textedit_in_front(document_tree());
    let hands = system.hands();
    let service = service(system);
    let _ = read_state(&service);
    show_cursor_at(&service, 50.0, 60.0);

    hands.input(InputKind::MouseDown, Point { x: 150.0, y: 260.0 }, false);

    let reply = act(
        &service,
        "app.click",
        json!({ "point": { "x": 300.0, "y": 300.0 } }),
    );
    assert_eq!(
        business_code(&reply),
        "user_interacting",
        "用户在目标应用上按了鼠标，受管的调用要让路：{reply}"
    );
}

#[test]
fn 真实光标动作的落点核对_不把光标当成压在目标上的窗口() {
    // 文本编辑在前台：悬停要动真实光标，投之前核对落点上最上层的是目标窗口。光标正停在悬停点上。
    let hover = json!({ "point": { "x": 60.0, "y": 70.0 }, "dwell_ms": 0 });

    let baseline = service(textedit_in_front(document_tree()));
    let _ = read_state(&baseline);
    let expected = act(&baseline, "app.hover", hover.clone());
    assert!(expected.get("error").is_none(), "{expected}");

    let service = service(textedit_in_front(document_tree()));
    let _ = read_state(&service);
    show_cursor_at(&service, 60.0, 70.0);
    let reply = act(&service, "app.hover", hover);
    assert!(
        reply.get("error").is_none(),
        "光标窗口不算压在目标上的窗口：{reply}"
    );
}

#[test]
fn 模型截图与列窗口_都没有这个光标() {
    let baseline = service(textedit_behind_notes(document_tree()));
    let expected_state: AppStateResult = result_of(&call(
        &baseline,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "screenshot": {} })),
    ));

    let system = textedit_behind_notes(document_tree());
    let service = service(system);
    show_cursor_at(&service, 50.0, 60.0);

    let state: AppStateResult = result_of(&call(
        &service,
        "app.state",
        Some(json!({ "bundle_id": TEXTEDIT, "window_id": DOC_WINDOW, "screenshot": {} })),
    ));
    let shot = state.screenshot.as_ref().expect("截了图");
    let expected_shot = expected_state.screenshot.as_ref().expect("对照也截了图");
    assert_eq!(
        std::fs::read(&shot.path).expect("读截图"),
        std::fs::read(&expected_shot.path).expect("读对照截图"),
        "按窗口截图，截不到光标窗口"
    );
    assert_eq!(state.elements, expected_state.elements, "元素里没有光标");

    let windows: AppWindowsResult = result_of(&call(
        &service,
        "app.windows",
        Some(json!({ "bundle_id": TEXTEDIT })),
    ));
    assert!(
        windows
            .windows
            .iter()
            .all(|window| window.window_id != CURSOR_WINDOW),
        "列出的窗口里没有光标：{windows:?}"
    );
    let apps: AppsListResult = result_of(&call(&service, "apps.list", None));
    assert!(
        apps.apps.iter().all(|app| app.pid != Some(HELPER_PID)),
        "应用列表里也没有小程序自己"
    );
}
