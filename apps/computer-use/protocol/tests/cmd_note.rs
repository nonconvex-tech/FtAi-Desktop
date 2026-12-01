//! 带 Cmd 的点击，回报里那句「可能扩大选区或多一个插入点」只在点中
//! 文本类或列表类元素（含文字）时附上；点画布、按钮、空处时不附。由小程序判断后写进
//! `command_may_change_selection`，旧版小程序不给这一项时照旧附。

use cu_protocol::{ActionMethod, ActionReport, render_action};

/// 那句提醒里的一段，用来判断附没附（照 Claude 的说法）。
const NOTE: &str = "the press carried the Command key";

fn cmd_click(may_change: Option<bool>) -> ActionReport {
    ActionReport {
        method: ActionMethod::RawEvent,
        confirmed: false,
        value_after: None,
        press_carried_command: true,
        command_may_change_selection: may_change,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        landing: None,
    }
}

#[test]
fn 点中的不是文本或列表时不附那句提醒() {
    let text = render_action(&cmd_click(Some(false)));
    assert!(!text.contains(NOTE), "{text}");
    assert!(
        text.ends_with('.'),
        "去掉提醒后这一行照样以句号收尾：{text}"
    );
}

#[test]
fn 点中文本或列表时附那句提醒() {
    let text = render_action(&cmd_click(Some(true)));
    assert!(text.contains(NOTE), "{text}");
}

#[test]
fn 旧版小程序不给这一项时照旧附() {
    let text = render_action(&cmd_click(None));
    assert!(text.contains(NOTE), "{text}");
}

#[test]
fn 这一项可选_没有时不序列化_旧回报照常解析() {
    let json = serde_json::to_value(cmd_click(None)).unwrap();
    assert!(json.get("command_may_change_selection").is_none(), "{json}");
    let old = serde_json::json!({ "method": "raw_event", "confirmed": false, "press_carried_command": true });
    let parsed: ActionReport = serde_json::from_value(old).unwrap();
    assert_eq!(parsed.command_may_change_selection, None);
    let back: ActionReport =
        serde_json::from_value(serde_json::to_value(cmd_click(Some(false))).unwrap()).unwrap();
    assert_eq!(back.command_may_change_selection, Some(false));
}
