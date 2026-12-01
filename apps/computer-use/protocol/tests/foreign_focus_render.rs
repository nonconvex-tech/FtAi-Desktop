//! 动作之后另一个应用（如被天气 App 打开的浏览器）跳到了前台。
//!
//! `FocusStolen.other_app` 标明抢前台的不是被操作的应用。给模型的文字要把这件事说清楚，
//! 模型才知道自己的动作打开了别的应用；目标自己跳上来时的说法不变。
//! 线上形状：`other_app` 为假时不写，旧的回报与旧版插件都照常。

use cu_protocol::{
    ActionMethod, ActionReport, AppInfo, AppStateResult, FocusStolen, render_action, render_state,
};
use serde_json::json;

fn stolen(by: &str, other_app: bool) -> FocusStolen {
    FocusStolen {
        by: by.to_string(),
        restored: true,
        other_app,
    }
}

fn state(focus_stolen: FocusStolen) -> AppStateResult {
    AppStateResult {
        app: AppInfo {
            bundle_id: "com.apple.weather".to_string(),
            name: "天气".to_string(),
            pid: 10474,
        },
        window_id: 81,
        launched: false,
        launched_ms: None,
        focus_stolen: Some(focus_stolen),
        total_elements: 0,
        elements: Vec::new(),
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot: None,
        screenshot_error: None,
        changes: None,
        settle: None,
    }
}

fn report(focus_stolen: FocusStolen) -> ActionReport {
    ActionReport {
        method: ActionMethod::AxAction,
        confirmed: true,
        value_after: None,
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: Some(focus_stolen),
        landing: None,
    }
}

#[test]
fn 读状态_别的应用跳上来时说明是另一个应用_可能是上一个动作打开的() {
    let text = render_state(&state(stolen("com.google.Chrome", true)), false);

    assert!(
        text.contains("Another app came to the front after the last action: \"com.google.Chrome\""),
        "{text}"
    );
    assert!(text.contains("focus restored"), "{text}");
    assert!(text.contains("may have opened it"), "{text}");
    assert!(
        !text.contains("Focus was taken by"),
        "不再用目标自己跳上来的说法：{text}"
    );
}

#[test]
fn 读状态_目标自己跳上来时说法不变() {
    let text = render_state(&state(stolen("com.apple.weather", false)), false);

    assert!(
        text.contains("Focus was taken by \"com.apple.weather\" (focus restored)."),
        "{text}"
    );
    assert!(!text.contains("Another app"), "{text}");
}

#[test]
fn 动作回报_别的应用跳上来时说明是另一个应用() {
    let text = render_action(&report(stolen("com.google.Chrome", true)));

    assert!(
        text.contains(", another app came to the front: \"com.google.Chrome\" (focus restored)"),
        "{text}"
    );
    // 动作回报里的被抢结果来自上一个动作之后的善后：因果提示与读状态的说法对齐（MR !79 评审）。
    assert!(
        text.contains("The previous action may have opened it."),
        "{text}"
    );
    assert_eq!(text.lines().count(), 1, "回报只占一行：{text}");
}

#[test]
fn 动作回报_目标自己跳上来时说法不变() {
    let text = render_action(&report(stolen("com.apple.weather", false)));

    assert!(
        text.contains(", focus taken by \"com.apple.weather\" (focus restored)"),
        "{text}"
    );
}

#[test]
fn 线上形状_不是别的应用时不写这个字段_旧回报读得出() {
    let wire = serde_json::to_value(stolen("com.apple.weather", false)).unwrap();
    assert_eq!(wire, json!({ "by": "com.apple.weather", "restored": true }));

    let old: FocusStolen =
        serde_json::from_value(json!({ "by": "com.apple.weather", "restored": false })).unwrap();
    assert!(
        !old.other_app,
        "旧版小程序的回报没有这个字段，按目标自己跳上来读"
    );

    let wire = serde_json::to_value(stolen("com.google.Chrome", true)).unwrap();
    assert_eq!(
        wire,
        json!({ "by": "com.google.Chrome", "restored": true, "other_app": true })
    );
}
