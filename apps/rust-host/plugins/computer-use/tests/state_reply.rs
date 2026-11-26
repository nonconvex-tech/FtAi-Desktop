//! 插件解析小程序 `app.state` 回复时的容错：`frame` 里的非有限数值被序列化成 `null` 时，
//! 只把这一块位置丢掉，不让整条回复失败。
//!
//! 实测系统「天气」的 AX 树里有位置为 NaN / ±inf 的 0×0 分组，旧版小程序把它们写成
//! `"x": null` 之类的值；插件原来直接 `serde_json::from_value::<AppStateResult>`，一碰到
//! 就整条 `app.state` 报 `invalid type: null, expected f64`。
//!
//! 这里驱动的是两侧共用的 `cu_protocol::AppStateResult`（插件 `get_app_state` 就是对这个
//! 类型做反序列化），要求容错落在类型自身的反序列化上：`Element.frame` 遇到不全为有限数的
//! 对象时给 `None`。这样存量旧小程序也能用，`app.find` 等其他带元素的回复一并受益。
//!
//! 容错只针对位置：别的字段是 `null` 仍然按协议错误处理，不能被吞掉。

use cu_protocol::{AppStateResult, Rect};
use serde_json::{Value, json};

/// 一个最小的元素；`frame` 由用例给。
fn element(frame: Value) -> Value {
    json!({
        "index": 1,
        "role": "AXGroup",
        "enabled": true,
        "focused": false,
        "selected": false,
        "actions": [],
        "frame": frame,
        "depth": 0,
    })
}

/// 一条完整的 `app.state` 回复；`focused` 给定时附上。
fn state(elements: Value, focused: Option<Value>) -> Value {
    let mut value = json!({
        "app": { "bundle_id": "com.apple.weather", "name": "天气", "pid": 42 },
        "window_id": 7,
        "launched": false,
        "total_elements": 1,
        "elements": elements,
    });
    if let Some(focused) = focused {
        value["focused"] = focused;
    }
    value
}

fn parse(value: Value) -> AppStateResult {
    serde_json::from_value(value).expect("位置里的 null 不该让整条 app.state 失败")
}

#[test]
fn frame_的_x_或_y_是_null_时该元素置空_其他元素不受影响() {
    for null_field in ["x", "y"] {
        let mut bad = json!({ "x": 10.0, "y": 20.0, "width": 8.0, "height": 6.0 });
        bad[null_field] = Value::Null;
        let parsed = parse(state(
            json!([
                element(bad),
                element(json!({ "x": 30.0, "y": 40.0, "width": 2.0, "height": 3.0 })),
            ]),
            None,
        ));
        assert_eq!(
            parsed.elements[0].frame, None,
            "{null_field} 为 null 时整块丢掉"
        );
        assert_eq!(
            parsed.elements[1].frame,
            Some(Rect {
                x: 30.0,
                y: 40.0,
                width: 2.0,
                height: 3.0
            }),
            "别的元素不该跟着丢掉"
        );
    }
}

#[test]
fn frame_的宽或高是_null_时同样整体置空() {
    for null_field in ["width", "height"] {
        let mut bad = json!({ "x": 10.0, "y": 20.0, "width": 8.0, "height": 6.0 });
        bad[null_field] = Value::Null;
        let parsed = parse(state(json!([element(bad)]), None));
        assert_eq!(
            parsed.elements[0].frame, None,
            "{null_field} 为 null 时整块丢掉"
        );
    }
}

#[test]
fn focused_的_frame_是_null_时置空且不影响元素列表() {
    let parsed = parse(state(
        json!([element(
            json!({ "x": 10.0, "y": 20.0, "width": 8.0, "height": 6.0 })
        )]),
        Some(element(
            json!({ "x": null, "y": 20.0, "width": 8.0, "height": 6.0 }),
        )),
    ));
    assert_eq!(parsed.focused.expect("焦点元素还在").frame, None);
    assert_eq!(
        parsed.elements[0].frame,
        Some(Rect {
            x: 10.0,
            y: 20.0,
            width: 8.0,
            height: 6.0
        })
    );
}

#[test]
fn 真正的协议错误仍然报错() {
    // 截图比例是别的字段，为 null 不能被容错吞掉。
    let mut with_screenshot = state(
        json!([element(json!({
            "x": 10.0, "y": 20.0, "width": 8.0, "height": 6.0
        }))]),
        None,
    );
    with_screenshot["screenshot"] = json!({
        "path": "/tmp/shot.jpg", "width": 100, "height": 60, "scale": null
    });
    assert!(
        serde_json::from_value::<AppStateResult>(with_screenshot).is_err(),
        "Screenshot.scale 为 null 必须继续报错"
    );

    // elements 不是数组：这是结构错误，不是位置容错能盖住的。
    let mut bad_elements = state(Value::Null, None);
    bad_elements["elements"] = json!({ "index": 1 });
    assert!(
        serde_json::from_value::<AppStateResult>(bad_elements).is_err(),
        "elements 不是数组必须继续报错"
    );
}
