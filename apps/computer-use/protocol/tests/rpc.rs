//! 协议层：JSON-RPC 标准错误码、业务错误的形状、错误码字符串与方法名。
//! 对应验收场景 2（各自返回对应的标准错误）与接口约定（业务错误一律 -32000、码放 data.code）。

use cu_protocol::{
    ErrorCode, ErrorData, Method, PermissionKind, PermissionsStatus, Request, Response, RpcError,
    rpc_code,
};
use serde_json::{Value, json};

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("协议类型必须能序列化")
}

/// 读取方法的全部业务错误码与线上字符串，加上启动中。这份表是契约：调用方按字符串分支。
const ERROR_CODES: [(ErrorCode, &str); 9] = [
    (ErrorCode::SelfApp, "self_app"),
    (ErrorCode::BlockedApp, "blocked_app"),
    (ErrorCode::PermissionMissing, "permission_missing"),
    (ErrorCode::WindowUnavailable, "window_unavailable"),
    (ErrorCode::AppNotFound, "app_not_found"),
    (ErrorCode::AppLaunching, "app_launching"),
    (ErrorCode::NoState, "no_state"),
    (ErrorCode::Timeout, "timeout"),
    (ErrorCode::PeerRejected, "peer_rejected"),
];

#[test]
fn 标准错误码各自对上且不带业务数据() {
    let cases = [
        (RpcError::parse_error("第 1 列不是 JSON"), -32700),
        (RpcError::invalid_request("缺 method"), -32600),
        (RpcError::method_not_found("no.such"), -32601),
        (RpcError::invalid_params("缺 bundle_id"), -32602),
    ];
    for (error, expected) in cases {
        assert_eq!(error.code, expected, "{error:?}");
        assert!(error.data.is_none(), "协议层错误不带 data：{error:?}");
        assert_eq!(error.business_code(), None, "{error:?}");
        assert!(!error.message.is_empty(), "message 不能为空：{error:?}");
    }
    assert_eq!(rpc_code::PARSE_ERROR, -32700);
    assert_eq!(rpc_code::METHOD_NOT_FOUND, -32601);
    assert_eq!(rpc_code::INVALID_PARAMS, -32602);
    assert_eq!(rpc_code::BUSINESS_ERROR, -32000);
}

#[test]
fn 业务错误一律_32000_错误码字符串放在_data_code() {
    for (code, name) in ERROR_CODES {
        let error = RpcError::business(ErrorData {
            code,
            permission: None,
            reason: None,
            retry_after_ms: None,
        });
        let wire = to_json(&error);
        assert_eq!(wire["code"], -32000, "{name}");
        assert_eq!(wire["data"]["code"], name, "{name}");
        assert!(
            wire["message"].as_str().is_some_and(|m| !m.is_empty()),
            "{name} 的 message 不能为空"
        );
        assert_eq!(error.business_code(), Some(code), "{name}");
        assert_eq!(code.as_str(), name, "as_str 与线上字符串一致");
    }
}

#[test]
fn 权限状态三项都上线且名字固定() {
    // 三项各自决定能不能做一类事：辅助功能给 AX、屏幕录制给截图、输入监控给「用户正在操作」
    // 的判断。少报一项，调用方就无从知道要不要提示用户去授权。
    let wire = to_json(&PermissionsStatus {
        accessibility: true,
        screen_recording: false,
        input_monitoring: true,
    });
    assert_eq!(wire["accessibility"], true);
    assert_eq!(wire["screen_recording"], false);
    assert_eq!(wire["input_monitoring"], true);
}

#[test]
fn 缺权限的业务错误写明缺哪一项() {
    for (kind, name) in [
        (PermissionKind::Accessibility, "accessibility"),
        (PermissionKind::ScreenRecording, "screen_recording"),
        (PermissionKind::InputMonitoring, "input_monitoring"),
    ] {
        let wire = to_json(&RpcError::business(ErrorData {
            code: ErrorCode::PermissionMissing,
            permission: Some(kind),
            reason: None,
            retry_after_ms: None,
        }));
        assert_eq!(wire["data"]["code"], "permission_missing");
        assert_eq!(wire["data"]["permission"], name);
    }
}

#[test]
fn 成功回复只有_result_失败回复只有_error() {
    let ok = to_json(&Response::success(json!(7), json!({ "a": 1 })));
    assert_eq!(ok["jsonrpc"], "2.0");
    assert_eq!(ok["id"], 7);
    assert_eq!(ok["result"]["a"], 1);
    assert!(ok.get("error").is_none(), "成功回复不得带 error：{ok}");

    let failed = to_json(&Response::failure(
        Value::Null,
        RpcError::parse_error("坏 JSON"),
    ));
    assert_eq!(failed["jsonrpc"], "2.0");
    assert!(failed["id"].is_null(), "拿不到请求 id 时回 null：{failed}");
    assert_eq!(failed["error"]["code"], -32700);
    assert!(
        failed.get("result").is_none(),
        "失败回复不得带 result：{failed}"
    );
}

#[test]
fn 方法名与协议一致且能往返() {
    let expected = [
        (Method::Hello, "hello"),
        (Method::PermissionsStatus, "permissions.status"),
        (Method::PermissionsRequest, "permissions.request"),
        (Method::AppsList, "apps.list"),
        (Method::AppWindows, "app.windows"),
        (Method::AppState, "app.state"),
        (Method::AppFind, "app.find"),
        // 写入动作。数量在这里锁死，以后再加方法要先确认协议变化是有意的。
        // app.activate 已删掉。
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
        // 粘贴。
        (Method::AppPaste, "app.paste"),
        // 画中画：取流、真实屏幕上的光标、切到前台（只给用户点画中画用）。
        (Method::ViewStream, "view.stream"),
        (Method::CursorShow, "cursor.show"),
        (Method::CursorHide, "cursor.hide"),
        (Method::AppFocus, "app.focus"),
        // 画中画卡片上的应用图标（只给画中画用）。
        (Method::AppIcon, "app.icon"),
        // 盯卡片的窗口，关掉的当下让卡片退场（只给画中画用）。
        (Method::ViewWatch, "view.watch"),
    ];
    assert_eq!(Method::ALL.len(), expected.len());
    for (method, name) in expected {
        assert_eq!(method.as_str(), name);
        assert_eq!(Method::parse(name), Some(method), "{name}");
    }
    assert_eq!(Method::parse("no.such"), None);
    assert_eq!(Method::parse(""), None);

    let request = to_json(&Request::new(
        json!("a1"),
        Method::AppState,
        Some(json!({ "bundle_id": "com.apple.TextEdit" })),
    ));
    assert_eq!(request["jsonrpc"], "2.0");
    assert_eq!(request["id"], "a1");
    assert_eq!(request["method"], "app.state");
    assert_eq!(request["params"]["bundle_id"], "com.apple.TextEdit");
}

/// 让路对齐 Codex 的两个错误码与 `retry_after_ms`。插件按这些字面量分支
/// （`apps/rust-host/plugins/computer-use/tests/yield_user.rs` 照同一份字面量回复）。
#[test]
fn 让路的两个错误码与_retry_after_ms_的线上形状() {
    let interacting = RpcError::business(ErrorData {
        code: ErrorCode::UserInteracting,
        permission: None,
        reason: None,
        retry_after_ms: Some(1500),
    });
    assert_eq!(
        to_json(&interacting),
        json!({
            "code": -32000,
            "message": "user_interacting",
            "data": { "code": "user_interacting", "retry_after_ms": 1500 }
        })
    );
    assert_eq!(ErrorCode::UserInteracting.as_str(), "user_interacting");

    let changed = RpcError::business(ErrorData::code(ErrorCode::UserChanged));
    assert_eq!(
        to_json(&changed),
        json!({
            "code": -32000,
            "message": "user_changed",
            "data": { "code": "user_changed" }
        }),
        "不给 retry_after_ms 时不上线"
    );
    assert_eq!(ErrorCode::UserChanged.as_str(), "user_changed");

    // 反过来：线上的字面量按协议类型读回来。
    let parsed: RpcError = serde_json::from_value(json!({
        "code": -32000,
        "message": "user_interacting",
        "data": { "code": "user_interacting", "retry_after_ms": 250 }
    }))
    .unwrap();
    assert_eq!(parsed.business_code(), Some(ErrorCode::UserInteracting));
    assert_eq!(parsed.data.and_then(|data| data.retry_after_ms), Some(250));
}
