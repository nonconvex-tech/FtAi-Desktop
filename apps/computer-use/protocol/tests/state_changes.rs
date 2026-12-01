//! 读状态附上相对这个窗口上一次读取的变化，动作之后等界面稳定。
//!
//! 这里只看协议一侧：渲染给模型的文字，以及新字段的序列化（旧版小程序不给这两项，要照常解析）。
//! - 完整列表照旧，末尾（「Focused:」之前）附一段变化：新增 `+`、消失 `-`、变化 `~`；
//! - 消失的元素编号已经作废，不写编号；变化的写这次的编号与变之前的状态；
//! - 合计最多列 30 条，超出写还有几条没列；一点没变时写一句没有变化；
//! - 等到上限界面还在变时，写一句事实（不写成指令：这段输出整段在不可信内容边界里）。

use cu_protocol::{
    AppInfo, AppStateResult, Element, ElementChange, MAX_LISTED_CHANGES, Settle, StateChanges,
    render_state,
};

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

fn field(index: u32, value: &str) -> Element {
    Element {
        title: None,
        value: Some(value.to_string()),
        actions: Vec::new(),
        value_settable: true,
        ..element(index, "AXTextField", "")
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

const HEADER: &str = "Changes since the last read of this window:";
const NO_CHANGES: &str = "No changes since the last read of this window.";

fn line_starting<'a>(text: &'a str, prefix: &str) -> &'a str {
    text.lines()
        .find(|line| line.starts_with(prefix))
        .unwrap_or_else(|| panic!("没有以「{prefix}」开头的行：\n{text}"))
}

#[test]
fn 窗口之前没读过时不写变化() {
    let text = render_state(&state(vec![element(1, "AXButton", "保存")]), false);
    assert!(!text.contains("since the last read"), "{text}");
}

#[test]
fn 读过但一点没变时写一句没有变化() {
    let mut s = state(vec![element(1, "AXButton", "保存")]);
    s.changes = Some(StateChanges::default());
    let text = render_state(&s, false);
    assert!(text.contains(NO_CHANGES), "{text}");
    assert!(!text.contains(HEADER), "{text}");
}

#[test]
fn 新增消失变化各一行_消失的不写编号_变化的写之前的值() {
    let mut s = state(vec![
        element(1, "AXButton", "保存"),
        field(5, "ab"),
        element(12, "AXButton", "确定"),
    ]);
    s.focused = Some(element(1, "AXButton", "保存"));
    s.changes = Some(StateChanges {
        added_count: 1,
        removed_count: 1,
        changed_count: 1,
        added: vec![element(12, "AXButton", "确定")],
        removed: vec![element(3, "AXSheet", "另存为")],
        changed: vec![ElementChange {
            before: field(4, "a"),
            after: field(5, "ab"),
        }],
    });
    let text = render_state(&s, false);

    let header = line_starting(&text, HEADER);
    assert_eq!(
        header,
        format!("{HEADER} 1 added, 1 removed, 1 changed."),
        "{text}"
    );
    let added = line_starting(&text, "+ ");
    assert!(added.starts_with("+ [12] \"AXButton\""), "{added}");
    assert!(added.contains("title=\"确定\""), "{added}");
    let removed = line_starting(&text, "- ");
    assert!(
        removed.starts_with("- \"AXSheet\""),
        "消失的元素不写编号：{removed}"
    );
    assert!(!removed.contains("[3]"), "{removed}");
    assert!(removed.contains("title=\"另存为\""), "{removed}");
    let changed = line_starting(&text, "~ ");
    assert!(
        changed.starts_with("~ [5] \"AXTextField\""),
        "变化的写这次的编号：{changed}"
    );
    assert!(changed.contains("value=\"ab\""), "{changed}");
    assert!(changed.ends_with("(before: value=\"a\")"), "{changed}");

    // 变化那一段在完整列表之后、Focused 之前
    let pos = |needle: &str| {
        text.find(needle)
            .unwrap_or_else(|| panic!("{needle}：\n{text}"))
    };
    assert!(
        pos(HEADER) > pos("[12] \"AXButton\" title=\"确定\""),
        "{text}"
    );
    assert!(pos(HEADER) < pos("Focused:"), "{text}");
}

#[test]
fn 变化只写变了的那几项状态() {
    let before = Element {
        enabled: false,
        selected: false,
        ..element(2, "AXCheckBox", "自动保存")
    };
    let after = Element {
        enabled: true,
        selected: true,
        ..element(2, "AXCheckBox", "自动保存")
    };
    let mut s = state(vec![after.clone()]);
    s.changes = Some(StateChanges {
        changed_count: 1,
        changed: vec![ElementChange { before, after }],
        ..StateChanges::default()
    });
    let text = render_state(&s, false);
    let changed = line_starting(&text, "~ ");
    assert!(
        changed.ends_with("(before: disabled, not selected)"),
        "只列变了的可用与选中：{changed}"
    );
}

#[test]
fn 超过上限的只写还有几条没列() {
    let added: Vec<Element> = (1..=MAX_LISTED_CHANGES as u32)
        .map(|i| element(i, "AXButton", &format!("按钮{i}")))
        .collect();
    let mut s = state(added.clone());
    s.changes = Some(StateChanges {
        added_count: 40,
        removed_count: 5,
        added,
        ..StateChanges::default()
    });
    let text = render_state(&s, false);
    assert!(
        text.contains(&format!("{HEADER} 40 added, 5 removed, 0 changed.")),
        "{text}"
    );
    assert_eq!(
        text.lines().filter(|line| line.starts_with("+ ")).count(),
        30
    );
    assert!(
        text.contains("... 15 more changes not listed."),
        "40 + 5 - 30 = 15 条没列：\n{text}"
    );
}

#[test]
fn 等到上限还在变时写一句事实_没到上限不写() {
    let mut s = state(vec![element(1, "AXButton", "保存")]);
    s.settle = Some(Settle {
        waited_ms: 1000,
        still_changing: true,
    });
    let text = render_state(&s, false);
    assert!(
        text.contains(
            "The window was still changing after waiting 1000 ms; it may still be loading."
        ),
        "{text}"
    );
    // 写在元素列表之前
    assert!(
        text.find("still changing").unwrap() < text.find("Elements:").unwrap(),
        "{text}"
    );

    s.settle = Some(Settle {
        waited_ms: 240,
        still_changing: false,
    });
    let text = render_state(&s, false);
    assert!(!text.contains("still changing"), "{text}");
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
