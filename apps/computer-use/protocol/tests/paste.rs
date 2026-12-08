//! `app.paste` 的协议层：方法名与参数形状的线上写法。
//!
//! 这一层只管「线上长什么样」：调用方按这些字符串与字段分支，改了就是破坏兼容。
//! 粘贴做不做得成、剪贴板怎么恢复在 `helper` 的测试里。

use cu_protocol::{AppPasteParams, Foreground, Method};
use serde_json::{Value, json};

fn to_json<T: serde::Serialize>(value: &T) -> Value {
    serde_json::to_value(value).expect("协议类型必须能序列化")
}

fn from_json<T: serde::de::DeserializeOwned>(value: Value) -> T {
    serde_json::from_value(value).expect("协议类型必须能反序列化")
}

/// 每个用例的共同前提：`app.paste` 登记进了协议的方法表。
/// 没登记时服务端回 -32601，线上的参数形状与结果都无从谈起。
fn registered() {
    assert!(
        Method::ALL.contains(&Method::AppPaste),
        "app.paste 要在 Method::ALL 里，否则服务端认不出这个方法"
    );
}

#[test]
fn 方法名与协议一致且能往返() {
    registered();
    assert_eq!(Method::AppPaste.as_str(), "app.paste");
    assert_eq!(Method::parse("app.paste"), Some(Method::AppPaste));
    // 方法名区分大小写，精确匹配。
    assert_eq!(Method::parse("app.Paste"), None);
    assert_eq!(Method::parse("app.pastetext"), None);
}

#[test]
fn 参数形状是包名窗口号与文字() {
    registered();
    let params = AppPasteParams {
        bundle_id: "com.apple.TextEdit".into(),
        window_id: 42,
        text: "你好".into(),
        foreground: Some(Foreground::Auto),
    };
    assert_eq!(
        to_json(&params),
        json!({
            "bundle_id": "com.apple.TextEdit",
            "window_id": 42,
            "text": "你好",
            "foreground": "auto",
        })
    );
    assert_eq!(from_json::<AppPasteParams>(to_json(&params)), params);
}

#[test]
fn 不给前台时按不许抢前台处理() {
    registered();
    // 与其余动作同一口径：缺省是 Never，由服务层自己解释。
    let params: AppPasteParams = from_json(json!({
        "bundle_id": "com.apple.TextEdit",
        "window_id": 1,
        "text": "x",
    }));
    assert_eq!(params.foreground, None);
}

#[test]
fn 坏参数反序列化失败而不是猜() {
    registered();
    for bad in [
        json!({ "window_id": 1, "text": "x" }),
        json!({ "bundle_id": "x", "text": "x" }),
        json!({ "bundle_id": "x", "window_id": 1 }),
        json!({ "bundle_id": "x", "window_id": 1, "text": 42 }),
        json!({ "bundle_id": "x", "window_id": -1, "text": "x" }),
    ] {
        assert!(
            serde_json::from_value::<AppPasteParams>(bad.clone()).is_err(),
            "不完整的参数不能猜出默认值：{bad}"
        );
    }
}
