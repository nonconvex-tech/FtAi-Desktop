//! 读状态缺屏幕录制时告诉模型该做什么。
//!
//! 改动前只写一行 `Screenshot unavailable: permission_missing (screen_recording)`，模型不提醒用户，
//! 转去用 shell 自己截屏。补一句：请用户打开屏幕录制、在那之前看元素列表、别用 shell 截屏。
//! 只在缺的是屏幕录制时补；截图因别的原因失败不补。
//!
//! 这句是宿主给模型的指令，不能落在不可信内容边界 `<external_…>` 里。`render_state` 的整段输出
//! 由插件包进边界，所以协议的 `render_state` **不再输出**补句，补句由插件接在闭合标记之后（读状态与
//! 悬停两处）。协议这里只管常量原文与「渲染里不含」；插件那两处由插件一侧的用例与契约用例锁
//! （`apps/rust-host/plugins/computer-use/tests/point_click.rs`）。

use cu_protocol::{
    AppInfo, AppStateResult, Element, ErrorCode, ErrorData, PermissionKind, SCREEN_RECORDING_HINT,
    render_state,
};

/// 定下的原文：常量就是这句，一字不差。
const EXPECTED_HINT: &str = "Ask the user to turn on Screen Recording for FtAi Computer Use in \
     System Settings > Privacy & Security. Until then, work from the element list and do not \
     capture the screen with shell commands.";

/// 截图不可用那行（缺屏幕录制时）。
const UNAVAILABLE_LINE: &str = "Screenshot unavailable: permission_missing (screen_recording)";

fn button(index: u32, title: &str) -> Element {
    Element {
        index,
        role: "AXButton".to_string(),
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

/// 两个按钮的 `app.state` 结果，截图失败原因由参数给。
fn state_with(error: Option<ErrorData>) -> AppStateResult {
    AppStateResult {
        app: AppInfo {
            bundle_id: "com.tencent.WeWorkMac".to_string(),
            name: "企业微信".to_string(),
            pid: 501,
        },
        window_id: 11,
        launched: false,
        launched_ms: None,
        focus_stolen: None,
        total_elements: 2,
        elements: vec![button(1, "会议"), button(2, "日程")],
        focused: None,
        selected_text: None,
        truncated: None,
        hidden_items: 0,
        screenshot: None,
        screenshot_error: error,
        changes: None,
        settle: None,
    }
}

fn missing(permission: Option<PermissionKind>) -> ErrorData {
    ErrorData {
        code: ErrorCode::PermissionMissing,
        permission,
        reason: None,
        retry_after_ms: None,
    }
}

#[test]
fn 补句常量就是定下的原文() {
    assert_eq!(SCREEN_RECORDING_HINT, EXPECTED_HINT);
}

#[test]
fn 缺屏幕录制时_元素列表照给_截图不可用那行照旧_渲染里不含补句() {
    // 补句挪到插件的不可信边界之外，协议渲染不再输出它。
    let text = render_state(
        &state_with(Some(missing(Some(PermissionKind::ScreenRecording)))),
        false,
    );

    assert!(
        text.contains(r#"[1] "AXButton" title="会议""#),
        "元素照给：\n{text}"
    );
    assert!(
        text.contains(r#"[2] "AXButton" title="日程""#),
        "元素照给：\n{text}"
    );
    assert!(
        text.contains(UNAVAILABLE_LINE),
        "截图不可用那行照旧在：\n{text}"
    );
    assert!(
        !text.contains(SCREEN_RECORDING_HINT) && !text.contains("Screen Recording"),
        "补句由插件接在边界之外，渲染里不该有：\n{text}"
    );
}

#[test]
fn 截图因别的原因失败时_渲染里同样没有这句() {
    let others = [
        ("窗口不可用", ErrorData::code(ErrorCode::WindowUnavailable)),
        ("超时", ErrorData::code(ErrorCode::Timeout)),
        (
            "缺的是辅助功能",
            missing(Some(PermissionKind::Accessibility)),
        ),
        (
            "缺的是输入监控",
            missing(Some(PermissionKind::InputMonitoring)),
        ),
        ("没说缺哪项", missing(None)),
    ];
    for (what, error) in others {
        for minimized in [false, true] {
            let text = render_state(&state_with(Some(error.clone())), minimized);
            assert!(text.contains("Screenshot unavailable"), "{what}：\n{text}");
            assert!(
                !text.contains(SCREEN_RECORDING_HINT) && !text.contains("Screen Recording"),
                "{what}（minimized={minimized}）：\n{text}"
            );
        }
    }

    // 截图截成了（没有 screenshot_error）同样没有。
    let text = render_state(&state_with(None), false);
    assert!(!text.contains(SCREEN_RECORDING_HINT), "{text}");
}
