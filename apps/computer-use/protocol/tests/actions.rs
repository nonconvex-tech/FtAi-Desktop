//! 写入动作的协议层：方法名、错误码字符串、动作参数的线上形状、动作回报的字段与渲染。
//!
//! 这一层只管「线上长什么样」：调用方按这些字符串分支，改了就是破坏兼容。
//! 动作做不做得成在 `helper` 的测试里。

use cu_protocol::{
    ActionMethod, ActionReport, AppClickParams, AppDragParams, AppHoverParams, AppInfo,
    AppMenuParams, AppPerformActionParams, AppPressKeyParams, AppRestoreWindowParams,
    AppScrollParams, AppSetValueParams, AppStateResult, AppTypeTextParams, ErrorCode, ErrorData,
    Method, MouseButton, Point, RpcError, ScrollDirection, render_action, render_state,
};
use serde_json::{Value, json};

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("协议类型必须能序列化")
}

fn from_json<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("协议类型必须能反序列化")
}

/// 写入动作的方法与线上名字（`app.activate` 已删掉）。这份表是契约：方法名区分大小写、精确匹配。
const NEW_METHODS: [(Method, &str); 10] = [
    (Method::AppRestoreWindow, "app.restoreWindow"),
    (Method::AppClick, "app.click"),
    (Method::AppPerformAction, "app.performAction"),
    (Method::AppSetValue, "app.setValue"),
    (Method::AppTypeText, "app.typeText"),
    (Method::AppScroll, "app.scroll"),
    (Method::AppPressKey, "app.pressKey"),
    (Method::AppDrag, "app.drag"),
    (Method::AppMenu, "app.menu"),
    (Method::AppHover, "app.hover"),
];

/// 写入动作带来的 8 个业务错误码与线上字符串。
const NEW_ERROR_CODES: [(ErrorCode, &str); 8] = [
    (ErrorCode::StaleElement, "stale_element"),
    (ErrorCode::ActionUnsupported, "action_unsupported"),
    (ErrorCode::ElementNotActionable, "element_not_actionable"),
    (ErrorCode::WouldReplaceContent, "would_replace_content"),
    (ErrorCode::SecureInput, "secure_input"),
    (ErrorCode::UserActive, "user_active"),
    // needs_foreground 改名为 foreground_not_allowed。
    (ErrorCode::ForegroundNotAllowed, "foreground_not_allowed"),
    (ErrorCode::ActivationDenied, "activation_denied"),
];

#[test]
fn 新方法名与协议一致且能往返() {
    for (method, name) in NEW_METHODS {
        assert_eq!(method.as_str(), name);
        assert_eq!(Method::parse(name), Some(method), "{name}");
        assert!(Method::ALL.contains(&method), "{name} 要在 Method::ALL 里");
    }
    // 方法名精确匹配：大小写不同就不是同一个方法。
    assert_eq!(Method::parse("app.Click"), None);
    assert_eq!(Method::parse("app.restorewindow"), None);
}

#[test]
fn 新错误码字符串与协议一致() {
    for (code, name) in NEW_ERROR_CODES {
        assert_eq!(code.as_str(), name, "as_str 与线上字符串一致");
        assert_eq!(to_json(&code), name, "序列化也用它");

        // 业务错误一律 -32000，具体原因在 data.code；message 只给开发者看，不能为空。
        let error = RpcError::business(ErrorData::code(code));
        let wire = to_json(&error);
        assert_eq!(wire["code"], -32000, "{name}");
        assert_eq!(wire["data"]["code"], name, "{name}");
        assert!(
            wire["message"].as_str().is_some_and(|m| !m.is_empty()),
            "{name} 的 message 不能为空"
        );
        assert_eq!(error.business_code(), Some(code), "{name}");
    }
}

#[test]
fn 动作参数省略可选项时取默认() {
    // setValue / typeText 不给 allow_replace：默认不允许覆盖。
    let set_value: AppSetValueParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11, "element": 3, "value": "新内容"
    }));
    assert!(!set_value.allow_replace);
    assert_eq!(set_value.element, 3);

    let type_text: AppTypeTextParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11, "text": "你好"
    }));
    assert_eq!(type_text.element, None, "不给 element 就用当前焦点元素");
    assert!(!type_text.allow_replace);

    // click 不给 button 就是左键，不给 point 就走元素。
    let click: AppClickParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11, "element": 2
    }));
    assert_eq!(click.point, None);
    assert_eq!(click.button, None);
    assert_eq!(click.element, Some(2));

    // scroll 不给 amount 就滚 1 步（每步为可滚范围的 1/10）；element 是必填项。
    let scroll: AppScrollParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11, "element": 4, "direction": "down"
    }));
    assert_eq!(scroll.amount, None);
    assert_eq!(scroll.element, 4, "element 是必填项，不是可选项");

    // 不给 element 直接解析失败：服务层不再替调用方猜滚哪个元素。
    // 线上症状是窗口里有两个可滚区域时猜中侧边栏，文件列表一动不动却每次都报成功。
    assert!(
        serde_json::from_value::<AppScrollParams>(json!({
            "bundle_id": "com.apple.TextEdit", "window_id": 11, "direction": "down"
        }))
        .is_err(),
        "滚动必须指定 element，缺字段不能解析成功"
    );

    // pressKey 不给 modifiers 就没有修饰键。
    let press: AppPressKeyParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11, "key": "a"
    }));
    assert!(press.modifiers.is_empty());
}

#[test]
fn 动作参数的取值与线上字符串一致() {
    // 坐标是窗口内的点，浮点。
    let click: AppClickParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit", "window_id": 11,
        "point": { "x": 10.5, "y": 20.0 }
    }));
    assert_eq!(click.point, Some(Point { x: 10.5, y: 20.0 }));

    for (text, expected) in [
        ("left", MouseButton::Left),
        ("right", MouseButton::Right),
        ("middle", MouseButton::Middle),
    ] {
        let click: AppClickParams = from_json(json!({
            "bundle_id": "a", "window_id": 1, "element": 1, "button": text
        }));
        assert_eq!(click.button, Some(expected), "{text}");
        assert_eq!(to_json(&expected), text, "{text}");
    }

    for (text, expected) in [
        ("up", ScrollDirection::Up),
        ("down", ScrollDirection::Down),
        ("left", ScrollDirection::Left),
        ("right", ScrollDirection::Right),
    ] {
        let scroll: AppScrollParams = from_json(json!({
            "bundle_id": "a", "window_id": 1, "element": 4, "direction": text
        }));
        assert_eq!(scroll.direction, expected, "{text}");
        assert_eq!(to_json(&expected), text, "{text}");
    }

    // 菜单路径是字符串数组，按顺序从菜单栏第一层往下。
    let menu: AppMenuParams = from_json(json!({
        "bundle_id": "a", "window_id": 1, "path": ["文件", "导出"]
    }));
    assert_eq!(menu.path, ["文件", "导出"]);

    // 拖拽给两个点。
    let drag: AppDragParams = from_json(json!({
        "bundle_id": "a", "window_id": 1,
        "from": { "x": 1.0, "y": 2.0 }, "to": { "x": 3.0, "y": 4.0 }
    }));
    assert_eq!(drag.from, Point { x: 1.0, y: 2.0 });
    assert_eq!(drag.to, Point { x: 3.0, y: 4.0 });

    // 其余三组参数的原样往返。
    let restore: AppRestoreWindowParams = from_json(json!({ "bundle_id": "a", "window_id": 9 }));
    assert_eq!(restore.window_id, 9);
    let action: AppPerformActionParams = from_json(json!({
        "bundle_id": "a", "window_id": 1, "element": 2, "action": "AXShowMenu"
    }));
    assert_eq!(action.action, "AXShowMenu");
    let hover: AppHoverParams = from_json(json!({
        "bundle_id": "a", "window_id": 1, "element": 5
    }));
    assert_eq!(hover.element, Some(5));
    assert_eq!(hover.point, None);
}

#[test]
fn 动作回报的线上形状() {
    // 五个 method 取值。
    for (method, name) in [
        (ActionMethod::AxAction, "ax_action"),
        (ActionMethod::AxSelectedText, "ax_selected_text"),
        (ActionMethod::AxValue, "ax_value"),
        (ActionMethod::Keyboard, "keyboard"),
        (ActionMethod::HitTest, "hit_test"),
    ] {
        assert_eq!(method.as_str(), name);
        assert_eq!(to_json(&method), name, "{name}");
    }

    // 没有回读到值时 value_after 不出现。
    let without_value = ActionReport {
        method: ActionMethod::AxAction,
        confirmed: true,
        value_after: None,
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    };
    let wire = to_json(&without_value);
    assert_eq!(wire["method"], "ax_action");
    assert_eq!(wire["confirmed"], true);
    assert!(
        wire.get("value_after").is_none(),
        "没回读到值就不带这个字段：{wire}"
    );

    // 回读到值就带上；没核对上时 confirmed 为 false（不是错误）。
    let with_value = ActionReport {
        method: ActionMethod::AxValue,
        confirmed: false,
        value_after: Some("新内容".to_string()),
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    };
    let wire = to_json(&with_value);
    assert_eq!(wire["method"], "ax_value");
    assert_eq!(wire["confirmed"], false);
    assert_eq!(wire["value_after"], "新内容");
}

#[test]
fn 动作回报渲染成一行给模型看的文字() {
    // 核对通过：写 confirmed，不写 NOT confirmed。
    let ok = render_action(&ActionReport {
        method: ActionMethod::AxAction,
        confirmed: true,
        value_after: None,
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    });
    assert!(ok.contains("ax_action"), "{ok}");
    assert!(ok.contains("confirmed"), "{ok}");
    assert!(!ok.contains("NOT confirmed"), "{ok}");
    assert_eq!(ok.lines().count(), 1, "回报只占一行：{ok}");

    // 核对没通过：要能看出没通过，并且带上回读到的值。
    let unconfirmed = render_action(&ActionReport {
        method: ActionMethod::AxValue,
        confirmed: false,
        value_after: Some("旧内容".to_string()),
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    });
    assert!(unconfirmed.contains("ax_value"), "{unconfirmed}");
    assert!(unconfirmed.contains("NOT confirmed"), "{unconfirmed}");
    assert!(unconfirmed.contains("旧内容"), "{unconfirmed}");
    assert_eq!(unconfirmed.lines().count(), 1, "{unconfirmed}");

    // 超长的值按 MAX_VALUE_CHARS 截断：第 201 个字起不出现。
    let long = format!("{}{}", "甲".repeat(200), "乙".repeat(50));
    let text = render_action(&ActionReport {
        method: ActionMethod::AxValue,
        confirmed: true,
        value_after: Some(long),
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    });
    assert!(
        text.contains(&"甲".repeat(200)),
        "前 200 个字要保留：{text}"
    );
    assert!(!text.contains('乙'), "第 201 个字起不得出现：{text}");
}

/// 一个元素为空的 `app.state` 结果，截图失败原因由参数给。
fn state_with_screenshot_error(error: ErrorCode) -> AppStateResult {
    AppStateResult {
        app: AppInfo {
            bundle_id: "com.apple.TextEdit".to_string(),
            name: "文本编辑".to_string(),
            pid: 501,
        },
        window_id: 11,
        launched: false,
        launched_ms: None,
        focus_stolen: None,
        total_elements: 0,
        elements: Vec::new(),
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot: None,
        screenshot_error: Some(ErrorData::code(error)),
        changes: None,
        settle: None,
    }
}

#[test]
fn 最小化的窗口截图失败时_渲染里提示可以先恢复窗口() {
    let text = render_state(
        &state_with_screenshot_error(ErrorCode::WindowUnavailable),
        true,
    );
    assert!(
        text.contains("computer_restore_window"),
        "要告诉模型可以用哪个工具把窗口取回来：\n{text}"
    );
    assert!(!text.contains("app.restoreWindow"), "{text}");
    // 原有的那行「截图不可用」照常在，提示是追加的。
    assert!(text.contains("Screenshot unavailable"), "{text}");
    assert!(text.contains("window_unavailable"), "{text}");
}

#[test]
fn 没最小化或不是窗口不可用时_不提示恢复窗口() {
    // 窗口没最小化：截不到可能是别的原因，提恢复会误导。
    let text = render_state(
        &state_with_screenshot_error(ErrorCode::WindowUnavailable),
        false,
    );
    assert!(!text.contains("computer_restore_window"), "{text}");

    // 最小化但失败原因不是 window_unavailable（如缺屏幕录制）：同样不该提恢复。
    let text = render_state(
        &state_with_screenshot_error(ErrorCode::PermissionMissing),
        true,
    );
    assert!(!text.contains("computer_restore_window"), "{text}");
}

#[test]
fn 元素列表未显示完时_提示使用_computer_find() {
    let mut result = state_with_screenshot_error(ErrorCode::WindowUnavailable);
    result.screenshot_error = None;
    result.total_elements = 5;
    let text = render_state(&result, false);
    assert!(text.contains("computer_find"), "{text}");
    assert!(!text.contains("app.find"), "{text}");
}
