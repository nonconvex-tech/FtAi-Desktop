//! 协议层：JSON-RPC 标准错误码、业务错误的形状、错误码字符串与方法名。
//! 对应验收场景 2（各自返回对应的标准错误）与接口约定（业务错误一律 -32000、码放 data.code）。

use cu_protocol::{
    Caller, ErrorCode, ErrorData, Method, PermissionKind, PermissionsStatus, Request, Response,
    RpcError, rpc_code,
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
            other_conversation: false,
            window_id: None,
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
            other_conversation: false,
            window_id: None,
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

/// 让路对齐 Codex 的两个错误码与 `retry_after_ms`。插件按这些字面量分支
/// （`apps/rust-host/plugins/computer-use/tests/yield_user.rs` 照同一份字面量回复）。
#[test]
fn 让路的两个错误码与_retry_after_ms_的线上形状() {
    let interacting = RpcError::business(ErrorData {
        code: ErrorCode::UserInteracting,
        permission: None,
        reason: None,
        retry_after_ms: Some(1500),
        other_conversation: false,
        window_id: None,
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

// ---------- 是哪个对话发来的 ----------

/// 宿主与小程序都从这里取类型，线上的字段名只在这里锁一份。
#[test]
fn caller_放在请求最外层_参数不变_能往返() {
    for (conversation, others) in [
        ("session-1", vec![]),
        ("2f6d0c1e-7b1a-4c55-9a77-0d1f6c3f2b10", vec![11]),
        ("对话 甲", vec![7, 4001, u32::MAX]),
    ] {
        let params = json!({ "bundle_id": "com.apple.TextEdit", "window_id": 12 });
        let caller = Caller {
            conversation: conversation.to_string(),
            others: others.clone(),
        };
        let request = Request {
            caller: Some(caller.clone()),
            ..Request::new(json!(3), Method::AppPressKey, Some(params.clone()))
        };
        let wire = to_json(&request);
        assert_eq!(
            wire["caller"],
            json!({ "conversation": conversation, "others": others }),
            "放在最外层：{wire}"
        );
        assert_eq!(wire["params"], params, "不动动作的参数：{wire}");
        let parsed: Request = serde_json::from_value(wire).expect("读得回来");
        assert_eq!(parsed.caller, Some(caller));
        assert_eq!(parsed, request);
    }
}

#[test]
fn 不给_caller_时不出现在线上_线上没有时读成不给() {
    let request = Request::new(json!(1), Method::AppsList, None);
    assert_eq!(request.caller, None, "调用方构造的请求默认不带");
    let wire = to_json(&request);
    assert!(wire.get("caller").is_none(), "{wire}");
    let parsed: Request =
        serde_json::from_value(json!({ "jsonrpc": "2.0", "id": 1, "method": "hello" })).unwrap();
    assert_eq!(parsed.caller, None);
}

#[test]
fn caller_的_others_可以不给_conversation_必须给() {
    let caller: Caller = serde_json::from_value(json!({ "conversation": "s" })).unwrap();
    assert_eq!(
        caller,
        Caller {
            conversation: "s".to_string(),
            others: Vec::new(),
        }
    );
    for broken in [
        json!({}),
        json!({ "others": [1] }),
        json!({ "conversation": 5 }),
        json!({ "conversation": "s", "others": [-1] }),
        json!({ "conversation": "s", "others": "1" }),
        json!({ "conversation": "s", "others": null }),
    ] {
        assert!(
            serde_json::from_value::<Caller>(broken.clone()).is_err(),
            "形状不对的要读不出来：{broken}"
        );
    }
}

#[test]
fn caller_为_null_读成不给_多出来的字段忽略() {
    let request: Request = serde_json::from_value(json!({
        "jsonrpc": "2.0", "id": 1, "method": "app.state", "caller": null
    }))
    .expect("caller 为 null 的请求读得出来");
    assert_eq!(request.caller, None);

    let caller: Caller = serde_json::from_value(json!({
        "conversation": "s", "others": [1], "turn": 3, "nested": { "conversation": "t" }
    }))
    .expect("多出来的字段不碍事");
    assert_eq!(
        caller,
        Caller {
            conversation: "s".to_string(),
            others: vec![1],
        }
    );
}

#[test]
fn 另一个对话用过与窗口被占着_两个错误码的线上字符串() {
    for (code, name) in [
        (ErrorCode::ConversationChanged, "conversation_changed"),
        (ErrorCode::WindowBusy, "window_busy"),
    ] {
        assert_eq!(code.as_str(), name, "as_str 与线上字符串一致");
        assert_eq!(to_json(&code), json!(name));
        assert_eq!(
            serde_json::from_value::<ErrorCode>(json!(name)).expect("认得线上的字符串"),
            code
        );
        assert_eq!(
            to_json(&RpcError::business(ErrorData::code(code))),
            json!({ "code": -32000, "message": name, "data": { "code": name } }),
            "只有错误码，不带别的字段"
        );
    }
}

#[test]
fn other_conversation_为真才上线_线上没有时读成假() {
    let data = ErrorData {
        retry_after_ms: Some(700),
        other_conversation: true,
        ..ErrorData::code(ErrorCode::UserInteracting)
    };
    let wire = to_json(&RpcError::business(data.clone()));
    assert_eq!(
        wire["data"],
        json!({ "code": "user_interacting", "retry_after_ms": 700, "other_conversation": true })
    );
    let parsed: RpcError = serde_json::from_value(wire).unwrap();
    assert_eq!(parsed.data, Some(data));

    let plain = ErrorData::code(ErrorCode::UserInteracting);
    assert!(!plain.other_conversation, "默认是假");
    assert!(
        to_json(&plain).get("other_conversation").is_none(),
        "为假时不上线：{}",
        to_json(&plain)
    );
    let parsed: ErrorData =
        serde_json::from_value(json!({ "code": "user_interacting", "retry_after_ms": 5 })).unwrap();
    assert!(!parsed.other_conversation);
}

#[test]
fn caller_打印出来不带对话_id() {
    const ID: &str = "对话-7f3e1c-不进日志";
    let caller = Caller {
        conversation: ID.to_string(),
        others: vec![11, 4001],
    };
    for printed in [format!("{caller:?}"), format!("{caller:#?}")] {
        assert!(
            !printed.contains(ID),
            "Caller 打印出来带了对话 id：{printed}"
        );
    }
    let request = Request {
        caller: Some(caller),
        ..Request::new(
            json!(7),
            Method::AppState,
            Some(json!({ "bundle_id": "b" })),
        )
    };
    for printed in [format!("{request:?}"), format!("{request:#?}")] {
        assert!(
            !printed.contains(ID),
            "Request 打印出来带了对话 id：{printed}"
        );
    }
}

// ---------- window_busy 带窗口号 ----------

/// 宿主按 `window_id` 认出挡住这次请求的是哪个窗口：没有时线上不带这个键，有时是数字，读回来不变。
#[test]
fn window_busy_的窗口号_没有时不上线_有时是数字且读得回来() {
    let plain = ErrorData::code(ErrorCode::WindowBusy);
    assert_eq!(plain.window_id, None, "默认没有窗口号");
    let wire = to_json(&RpcError::business(plain.clone()));
    assert!(
        wire["data"].get("window_id").is_none(),
        "没有窗口号时不上线：{wire}"
    );
    let parsed: RpcError = serde_json::from_value(wire).unwrap();
    assert_eq!(parsed.data, Some(plain));

    let busy = ErrorData {
        window_id: Some(7),
        ..ErrorData::code(ErrorCode::WindowBusy)
    };
    let wire = to_json(&RpcError::business(busy.clone()));
    assert_eq!(
        wire["data"],
        json!({ "code": "window_busy", "window_id": 7 })
    );
    let parsed: RpcError = serde_json::from_value(wire).unwrap();
    assert_eq!(parsed.data, Some(busy));
}
