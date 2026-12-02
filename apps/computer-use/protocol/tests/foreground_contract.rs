//! 协议的线上形状。新参数、新取值、新错误码、动作回报的新字段，以及给模型看的文字。
//!
//! 调用方（宿主插件）按这些字符串分支，改名就是破坏兼容：这里把它们写成字面量锁住，
//! 不引用实现里的常量。

use cu_protocol::{
    ActionMethod, ActionReport, AppClickParams, AppDragParams, AppHoverParams, AppMenuParams,
    AppPerformActionParams, AppPressKeyParams, AppScrollParams, AppSetValueParams,
    AppTypeTextParams, ClickVia, ErrorCode, ErrorData, FocusStolen, Foreground, HelloResult,
    HoverResult, RpcError, Screenshot,
};
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("协议类型必须能序列化")
}

fn from_json<T: DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("协议类型必须能反序列化")
}

/// 一个只有必填项的动作回报。
fn report(method: ActionMethod) -> ActionReport {
    ActionReport {
        method,
        confirmed: false,
        value_after: None,
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    }
}

// ---------- 参数 ----------

/// 九个写动作各自的最小参数（不含 `foreground`）。
fn action_params() -> Vec<(&'static str, Value)> {
    let base = |extra: Value| {
        let mut params = json!({ "bundle_id": "com.apple.TextEdit", "window_id": 11 });
        if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
            params.extend(extra);
        }
        params
    };
    vec![
        ("app.click", base(json!({ "element": 1 }))),
        (
            "app.performAction",
            base(json!({ "element": 1, "action": "AXPress" })),
        ),
        ("app.setValue", base(json!({ "element": 1, "value": "x" }))),
        ("app.typeText", base(json!({ "text": "x" }))),
        (
            "app.scroll",
            base(json!({ "element": 1, "direction": "down" })),
        ),
        ("app.pressKey", base(json!({ "key": "a" }))),
        (
            "app.drag",
            base(json!({ "from": { "x": 1.0, "y": 2.0 }, "to": { "x": 3.0, "y": 4.0 } })),
        ),
        ("app.menu", base(json!({ "path": ["文件"] }))),
        ("app.hover", base(json!({ "element": 1 }))),
    ]
}

/// 按方法名把参数解析成对应的结构，取出 `foreground`，再序列化回去核对线上字段。
fn foreground_of(method: &str, params: Value) -> (Option<Foreground>, Value) {
    fn round<T: DeserializeOwned + serde::Serialize>(
        params: Value,
        get: fn(&T) -> Option<Foreground>,
    ) -> (Option<Foreground>, Value) {
        let parsed: T = from_json(params);
        (get(&parsed), to_json(&parsed))
    }
    match method {
        "app.click" => round::<AppClickParams>(params, |p| p.foreground),
        "app.performAction" => round::<AppPerformActionParams>(params, |p| p.foreground),
        "app.setValue" => round::<AppSetValueParams>(params, |p| p.foreground),
        "app.typeText" => round::<AppTypeTextParams>(params, |p| p.foreground),
        "app.scroll" => round::<AppScrollParams>(params, |p| p.foreground),
        "app.pressKey" => round::<AppPressKeyParams>(params, |p| p.foreground),
        "app.drag" => round::<AppDragParams>(params, |p| p.foreground),
        "app.menu" => round::<AppMenuParams>(params, |p| p.foreground),
        "app.hover" => round::<AppHoverParams>(params, |p| p.foreground),
        other => panic!("不认识的方法 {other}"),
    }
}

#[test]
fn 所有写动作都收_foreground_取值_auto_never_不给就没有这个字段() {
    for (method, params) in action_params() {
        let (absent, wire) = foreground_of(method, params.clone());
        assert_eq!(
            absent, None,
            "{method}：不给就是 None（服务层按 never 处理）"
        );
        assert!(
            wire.get("foreground").is_none(),
            "{method}：不给就不出现：{wire}"
        );

        for (text, expected) in [("auto", Foreground::Auto), ("never", Foreground::Never)] {
            let mut with = params.clone();
            with["foreground"] = json!(text);
            let (parsed, wire) = foreground_of(method, with);
            assert_eq!(parsed, Some(expected), "{method}：{text}");
            assert_eq!(wire["foreground"], text, "{method}：序列化回去还是 {text}");
        }

        let mut bad = params.clone();
        bad["foreground"] = json!("sometimes");
        assert!(
            std::panic::catch_unwind(|| foreground_of(method, bad)).is_err(),
            "{method}：不认识的取值要解析失败（服务层回 -32602）"
        );
    }
}

#[test]
fn click_的_count_与_via_的线上形状() {
    let click: AppClickParams = from_json(json!({
        "bundle_id": "a", "window_id": 1, "element": 2
    }));
    assert_eq!(click.count, None, "不给 = 1，由服务层补");
    assert_eq!(click.via, None, "不给 = 按分层走");

    let click: AppClickParams = from_json(json!({
        "bundle_id": "a", "window_id": 1, "element": 2, "count": 3, "via": "raw"
    }));
    assert_eq!(click.count, Some(3));
    assert_eq!(click.via, Some(ClickVia::Raw));

    for (text, expected) in [("raw", ClickVia::Raw), ("foreground", ClickVia::Foreground)] {
        assert_eq!(to_json(&expected), text);
        assert_eq!(from_json::<ClickVia>(json!(text)), expected);
    }
    assert!(serde_json::from_value::<ClickVia>(json!("ax")).is_err());
}

// ---------- 取值与错误码 ----------

#[test]
fn 动作方法新增_ax_caret_与_raw_event_mouse_仍是_mouse() {
    for (method, name) in [
        (ActionMethod::AxCaret, "ax_caret"),
        (ActionMethod::RawEvent, "raw_event"),
        (ActionMethod::Mouse, "mouse"),
    ] {
        assert_eq!(method.as_str(), name, "as_str 与线上一致");
        assert_eq!(to_json(&method), name);
        assert_eq!(from_json::<ActionMethod>(json!(name)), method);
    }
}

#[test]
fn 新错误码的线上字符串_needs_foreground_已改名() {
    for (code, name) in [
        (ErrorCode::ForegroundNotAllowed, "foreground_not_allowed"),
        (ErrorCode::ForegroundTimeout, "foreground_timeout"),
        (ErrorCode::MenuPresenting, "menu_presenting"),
    ] {
        assert_eq!(code.as_str(), name);
        assert_eq!(to_json(&code), name);
        let wire = to_json(&RpcError::business(ErrorData::code(code)));
        assert_eq!(wire["code"], -32000, "{name}");
        assert_eq!(wire["data"]["code"], name, "{name}");
    }
    assert!(
        serde_json::from_value::<ErrorCode>(json!("needs_foreground")).is_err(),
        "needs_foreground 改名为 foreground_not_allowed，旧字符串不再认"
    );
}

// ---------- 结果 ----------

#[test]
fn 动作回报的新字段_线上名字与缺省() {
    let full = ActionReport {
        press_carried_command: true,
        command_may_change_selection: None,
        foreground_held_ms: Some(120),
        waited_ms: Some(1500),
        menu_closed: true,
        focus_stolen: Some(FocusStolen {
            by: "com.example.app".to_string(),
            restored: true,
            other_app: false,
        }),
        ..report(ActionMethod::AxAction)
    };
    let wire = to_json(&full);
    assert_eq!(wire["press_carried_command"], true);
    assert_eq!(wire["foreground_held_ms"], 120);
    assert_eq!(wire["waited_ms"], 1500);
    assert_eq!(wire["menu_closed"], true);
    assert_eq!(wire["focus_stolen"]["by"], "com.example.app");
    assert_eq!(wire["focus_stolen"]["restored"], true);
    assert_eq!(from_json::<ActionReport>(wire), full, "往返不丢字段");

    // 没抢过、没等过、没被抢时不带这三个字段。
    let bare = to_json(&report(ActionMethod::AxAction));
    for field in ["foreground_held_ms", "waited_ms", "focus_stolen"] {
        assert!(bare.get(field).is_none(), "{field} 没有就不出现：{bare}");
    }
    // 旧版小程序的回报没有新字段，照样读得出。
    let old: ActionReport = from_json(json!({ "method": "ax_action", "confirmed": true }));
    assert!(!old.press_carried_command && !old.menu_closed);
    assert_eq!(old.foreground_held_ms, None);
}

#[test]
fn hello_的能力里有_background_raw_旧版读作_false() {
    let hello: HelloResult = from_json(json!({
        "protocol_version": 1, "helper_version": "0.1.0", "os_version": "15.3.1",
        "peer_check": "same_user", "can_capture_window": true, "background_raw": true
    }));
    assert!(hello.background_raw);
    assert_eq!(to_json(&hello)["background_raw"], true);
    let old: HelloResult = from_json(json!({
        "protocol_version": 1, "helper_version": "0.1.0", "os_version": "15.3.1",
        "peer_check": "same_user", "can_capture_window": true
    }));
    assert!(!old.background_raw);
}

#[test]
fn 悬停结果是动作回报加截图_回报字段平铺在顶层() {
    let result = HoverResult {
        report: report(ActionMethod::Mouse),
        screenshot: Some(Screenshot {
            path: "/tmp/shot.jpg".to_string(),
            width: 8,
            height: 6,
            scale: 2.0,
        }),
        screenshot_error: None,
    };
    let wire = to_json(&result);
    assert_eq!(wire["method"], "mouse", "回报字段在顶层：{wire}");
    assert_eq!(wire["screenshot"]["path"], "/tmp/shot.jpg");
    assert!(wire.get("report").is_none(), "不套一层 report：{wire}");
    // 只认动作回报的调用方（cu-cli 的概括行）照样读得出。
    let as_report: ActionReport = from_json(wire);
    assert_eq!(as_report.method, ActionMethod::Mouse);
}

// ---------- 给模型看的文字 ----------
