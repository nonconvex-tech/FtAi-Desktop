//! 滚动退到后台滚轮、拖拽与悬停走短抢前台 + 真实光标。
//!
//! 坐标一律断言屏幕坐标（窗口在 (100, 200) 起）。光标一开始在 `CURSOR_HOME`，不与任何窗口重合，
//! 「放回原位」就是最后回到它。用户的前台是备忘录，文本编辑在后台，除非用例另说。

mod common;

use common::*;
use cu_helper::service::Service;
use cu_protocol::{HoverResult, PermissionKind};
use serde_json::{Value, json};

// ---------- 悬停 ----------

fn hover(service: &Service<FakeSystem>, extra: Value) -> Value {
    let mut params = json!({ "point": { "x": 100.0, "y": 100.0 } });
    if let (Some(params), Value::Object(extra)) = (params.as_object_mut(), extra) {
        params.extend(extra);
    }
    act(service, "app.hover", params)
}

#[test]
fn 悬停_dwell_ms_超过_1500_报参数错误_光标不动() {
    let system = textedit_in_front(window_node().build());
    let moved = system.moved_mouse.clone();
    let service = common::service(system);

    let reply = hover(&service, json!({ "dwell_ms": 1501 }));

    assert_eq!(rpc_code(&reply), -32602, "{reply}");
    assert!(moved.lock().unwrap().is_empty());
}

#[test]
fn 悬停_截图没截成不让动作失败_原因放进_screenshot_error() {
    let system = textedit_in_front(window_node().build()).without(PermissionKind::ScreenRecording);
    let cursor = system.cursor.clone();
    let service = common::service(system);

    let reply = hover(&service, json!({ "dwell_ms": 50 }));

    let result: HoverResult = result_of(&reply);
    assert!(result.screenshot.is_none(), "{reply}");
    assert_eq!(
        wire(&reply)["screenshot_error"]["code"],
        "permission_missing",
        "{reply}"
    );
    assert_eq!(*cursor.lock().unwrap(), CURSOR_HOME);
}
