//! 读状态附上相对这个窗口上一次读取的变化，动作之后等界面稳定。
//!
//! 这里只看协议一侧：渲染给模型的文字，以及新字段的序列化（旧版小程序不给这两项，要照常解析）。
//! - 完整列表照旧，末尾（「Focused:」之前）附一段变化：新增 `+`、消失 `-`、变化 `~`；
//! - 消失的元素编号已经作废，不写编号；变化的写这次的编号与变之前的状态；
//! - 合计最多列 30 条，超出写还有几条没列；一点没变时写一句没有变化；
//! - 等到上限界面还在变时，写一句事实（不写成指令：这段输出整段在不可信内容边界里）。

use cu_protocol::{AppInfo, AppStateResult, Element, Settle, StateChanges};

fn element(index: u32, role: &str, title: &str) -> Element {
    Element {
        index,
        role: role.to_string(),
        subrole: None,
        title: Some(title.to_string()),
        value: None,
        description: None,
        enabled: true,
        focused: false,
        selected: false,
        actions: vec!["AXPress".to_string()],
        value_settable: false,
        frame: None,
        depth: 0,
    }
}

fn state(elements: Vec<Element>) -> AppStateResult {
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
        total_elements: elements.len(),
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot: None,
        screenshot_error: None,
        changes: None,
        settle: None,
        elements,
    }
}

#[test]
fn 新字段可选_旧版小程序不给时照常解析_没有时不序列化() {
    let old = serde_json::json!({
        "app": { "bundle_id": "com.apple.TextEdit", "name": "文本编辑", "pid": 501 },
        "window_id": 11,
        "launched": false,
        "total_elements": 0,
        "elements": []
    });
    let parsed: AppStateResult = serde_json::from_value(old).unwrap();
    assert_eq!(parsed.changes, None);
    assert_eq!(parsed.settle, None);

    let json = serde_json::to_value(state(Vec::new())).unwrap();
    assert!(json.get("changes").is_none(), "{json}");
    assert!(json.get("settle").is_none(), "{json}");

    let mut full = state(vec![element(1, "AXButton", "保存")]);
    full.changes = Some(StateChanges {
        added_count: 1,
        added: vec![element(1, "AXButton", "保存")],
        ..StateChanges::default()
    });
    full.settle = Some(Settle {
        waited_ms: 220,
        still_changing: false,
    });
    let back: AppStateResult =
        serde_json::from_value(serde_json::to_value(&full).unwrap()).unwrap();
    assert_eq!(back, full);
}
