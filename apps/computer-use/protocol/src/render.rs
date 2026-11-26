//! 把 `app.state` 的结构化结果转成给模型看的文字。
//!
//! 放在协议 crate 而不是小程序里：渲染只依赖结果的结构，调用方（宿主插件）
//! 拿到 JSON 后在自己这一侧渲染，小程序只回结构化数据。

use crate::ErrorCode;
use crate::MAX_VALUE_CHARS;
use crate::types::{
    ActionReport, AppStateResult, Element, PermissionKind, PermissionsRequestResult, Truncation,
};
use std::fmt::Write as _;

/// 截断时补在末尾的省略标记（一个字符）。
const ELLIPSIS: char = '…';

/// 截图因缺屏幕录制失败时给模型的一句。
///
/// 这是宿主给模型的指令，不能落在不可信内容边界里：`render_state` 不输出它，由宿主插件在读状态与
/// 悬停截图两处的边界闭合之后追加，靠这一份常量对齐。
pub const SCREEN_RECORDING_HINT: &str = "Ask the user to turn on Screen Recording for FtAi Computer Use in System Settings > Privacy & Security. Until then, work from the element list and do not capture the screen with shell commands.";

/// 按下带了 Cmd 的点击回报末尾的说明。
///
/// 旧说法 `pressed with Cmd` 被模型读成 Cmd 键卡住了；这里说清 Cmd 只在这一下按着、没有键一直按着，
/// 再说为什么打字或删除前要先看选区（Cmd 点击在列表里多选、在编辑器里加光标）。
const CMD_CLICK_NOTE: &str = "Cmd held during this click only. No key stays held. A Cmd-click can \
     extend the selection or add a caret, so check the selection and caret before typing or deleting.";

/// 渲染 `app.state` 的结果。
///
/// 约定：
/// - `elements` 里的每个元素占一行，这一行带编号、角色、标题；
/// - 值超过 `MAX_VALUE_CHARS` 个字符的截断（同 `truncate_value`）；
/// - 只列 `elements`（前 K 个），编号表里其余的不出现，但写明还有多少个（`total_elements - elements.len()`）。
/// - `window_minimized` 由调用方给出（结果里没有这个字段）：窗口最小化且截图因
///   `window_unavailable` 失败时，末尾追加一行提示，告诉模型可以用 `computer_restore_window` 先把窗口取回来。
///
/// 输出是给模型读的英文标签加原文：字段名固定（`title=`、`value=` 等）。凡是来自应用或系统的字段
/// （名称、包名、角色、子角色、动作名、各段文字、抢前台的应用）一律带引号并转义换行：这些都是
/// 对方应用能控制的内容，不转义就能用换行伪造出新的行，打乱「一个元素一行」。
/// 元素按层级缩进，缩进两格对应深一层。
pub fn render_state(state: &AppStateResult, window_minimized: bool) -> String {
    let mut out = String::new();
    // 写进 String 不会失败，下面的 `let _ =` 只是吞掉 fmt::Result。
    let _ = writeln!(
        out,
        "App: {} ({}), pid {}, window {}",
        quote(&state.app.name),
        quote(&state.app.bundle_id),
        state.app.pid,
        state.window_id
    );
    if state.launched {
        let _ = writeln!(out, "Launched in background for this request.");
    }
    if let Some(ms) = state.launched_ms {
        let _ = writeln!(out, "Launch took {ms} ms.");
    }
    if let Some(stolen) = &state.focus_stolen {
        let restored = if stolen.restored {
            "focus restored"
        } else {
            "focus NOT restored"
        };
        if stolen.other_app {
            // 别的应用跳上来，多半是上一个动作让被操作的应用打开了它（如天气 App 把网页交给浏览器）：
            // 说清楚，模型才会告诉用户、或换一种不打开别的应用的做法。
            let _ = writeln!(
                out,
                "Another app came to the front after the last action: {} ({restored}); the action may have opened it.",
                quote(&stolen.by)
            );
        } else {
            let _ = writeln!(
                out,
                "Focus was taken by {} ({restored}).",
                quote(&stolen.by)
            );
        }
    }

    let shown = state.elements.len();
    let _ = writeln!(out, "Elements: showing {shown} of {}", state.total_elements);
    for element in &state.elements {
        let _ = writeln!(out, "{}", element_line(element));
    }
    // 编号表里没列出来的：只写个数，提示可以用 computer_find 按角色或文字找。
    let hidden = state.total_elements.saturating_sub(shown);
    if hidden > 0 {
        let _ = writeln!(
            out,
            "... {hidden} more elements not shown (use computer_find to search them by role or text)."
        );
    }
    if let Some(reason) = state.truncated {
        let reason = match reason {
            Truncation::NodeLimit => "node limit reached",
            Truncation::TimeLimit => "time limit reached",
        };
        let _ = writeln!(
            out,
            "Traversal truncated: {reason}; the window has more content."
        );
    }

    if let Some(focused) = &state.focused {
        let _ = writeln!(out, "Focused: {}", element_summary(focused));
    }
    if let Some(selected) = &state.selected_text {
        let _ = writeln!(out, "Selected text: {}", quote(&truncate_value(selected)));
    }
    if let Some(shot) = &state.screenshot {
        let _ = writeln!(
            out,
            "Screenshot: {}x{} px, scale {} px/pt.",
            shot.width, shot.height, shot.scale
        );
        let _ = writeln!(out, "Screenshot file: {}", quote(&shot.path));
    }
    if let Some(error) = &state.screenshot_error {
        let mut line = format!("Screenshot unavailable: {}", error.code.as_str());
        if let Some(permission) = error.permission {
            let permission = match permission {
                PermissionKind::Accessibility => "accessibility",
                PermissionKind::ScreenRecording => "screen_recording",
                PermissionKind::InputMonitoring => "input_monitoring",
            };
            let _ = write!(line, " ({permission})");
        }
        // 缺屏幕录制的补句（`SCREEN_RECORDING_HINT`）不在这里写：这段输出整段会被插件包进不可信内容
        // 边界，补句是宿主给模型的指令，由插件接在边界闭合之后。
        let _ = writeln!(out, "{line}");
    }
    // 最小化的窗口截不到图（ScreenCaptureKit 会一直等到超时）。只有调用方知道窗口最小化，
    // 所以由它给进来：这时告诉模型可以用 computer_restore_window 把窗口取回来再截，
    // 免得它把「截不到」当成别的问题、反复重试。
    if window_minimized
        && state
            .screenshot_error
            .as_ref()
            .is_some_and(|error| error.code == ErrorCode::WindowUnavailable)
    {
        // 直接写出工具名与参数：模型看不到窗口状态，只说「窗口不可用」会让它反复重试截图。
        let _ = writeln!(
            out,
            "The window is minimized: call computer_restore_window (bundle_id={}, window_id={}) to restore it, then take the screenshot again.",
            quote(&state.app.bundle_id),
            state.window_id
        );
    }
    out
}

/// 把值截到 `MAX_VALUE_CHARS` 个字符（按 Unicode 标量计，不切坏多字节字符）。
/// 没超出的原样返回；超出的保留前 `MAX_VALUE_CHARS` 个字符，末尾可以再带一个省略标记字符。
pub fn truncate_value(value: &str) -> String {
    // 找到第 MAX_VALUE_CHARS 个字符之后的字节位置；找不到说明没超出。
    match value.char_indices().nth(MAX_VALUE_CHARS) {
        None => value.to_string(),
        Some((cut, _)) => {
            let mut truncated = value[..cut].to_string();
            truncated.push(ELLIPSIS);
            truncated
        }
    }
}

/// 渲染一个动作回报，给模型看。一行写完，形如：
///
/// ```text
/// Action: ax_action, confirmed.
/// Action: ax_value, NOT confirmed, value="新内容".
/// ```
///
/// 约定：
/// - 第一段是实际走的路（`ax_action`、`ax_selected_text`、`ax_value`、`keyboard`、`hit_test`、
///   `mouse`、`ax_caret`、`raw_event`）；
/// - 核对通过写 `confirmed`，没通过写 `NOT confirmed`（没通过不是错误，动作已经做了）；
/// - 回读到值才写 `value=`，值同 `render_state` 一样先截断、再加引号转义（它来自对方应用）；
/// - 等过用户、抢过前台、关过弹出菜单、之前的动作之后被抢过前台这几项只在发生过时才写，
///   都缺省时整行只有上面几项；
/// - 按下带了 Cmd 时在整行最后补 `CMD_CLICK_NOTE`：没有别的应用跳上来时作为最后
///   一个逗号项、以它的句号收尾；别的应用跳上来时逗号项照旧以句号收尾、接因果那句，它自成一句放在
///   最后。放最后是因为它讲的是「接下来打字前要做什么」，夹在中间容易被读成某一项的修饰。
pub fn render_action(report: &ActionReport) -> String {
    // 「没核对上」不是错误，所以照常一行写完，不另起一行、也不加错误措辞。
    let verdict = if report.confirmed {
        "confirmed"
    } else {
        "NOT confirmed"
    };
    let mut line = format!("Action: {}, {verdict}", report.method.as_str());
    if let Some(value) = &report.value_after {
        // 值来自对方应用：截断 + 引号转义，免得它撑长这一行或伪造出换行。
        let _ = write!(line, ", value={}", quote(&truncate_value(value)));
    }
    if let Some(ms) = report.waited_ms {
        let _ = write!(line, ", waited {ms} ms for the user");
    }
    if let Some(ms) = report.foreground_held_ms {
        let _ = write!(line, ", foreground held {ms} ms");
    }
    if report.menu_closed {
        line.push_str(", popup menu closed");
    }
    if let Some(stolen) = &report.focus_stolen {
        let restored = if stolen.restored {
            "focus restored"
        } else {
            "focus NOT restored"
        };
        // 包名来自系统、可被对方应用控制：同样引号转义，伪造不出新行。
        if stolen.other_app {
            let _ = write!(
                line,
                ", another app came to the front: {} ({restored})",
                quote(&stolen.by)
            );
        } else {
            let _ = write!(line, ", focus taken by {} ({restored})", quote(&stolen.by));
        }
    }
    // 动作回报带的被抢结果来自上一个动作之后的善后：别的应用跳上来时同读状态一样补一句因果，
    // 模型才知道可能是它上一个动作打开了那个应用。
    let other_app = report
        .focus_stolen
        .as_ref()
        .is_some_and(|stolen| stolen.other_app);
    if other_app {
        line.push_str(". The previous action may have opened it.");
        if report.press_carried_command {
            let _ = write!(line, " {CMD_CLICK_NOTE}");
        }
    } else if report.press_carried_command {
        // 作为最后一个逗号项，它自己的句号就是整行的句号，不再补一个。
        let _ = write!(line, ", {CMD_CLICK_NOTE}");
    } else {
        line.push('.');
    }
    line
}

/// 渲染 `permissions.request` 的结果，给模型看。
///
/// 约定：
/// - 没弹框、打开了系统设置、仍未授权时，要明确写出「需要在系统设置里手动把应用加入列表并打开开关」；
/// - 已经授权时不写这句；真的弹过框时也不写（弹框本身会引导用户，写了反而误导）。
pub fn render_permissions_request(result: &PermissionsRequestResult) -> String {
    if result.granted {
        return "Permission granted.".to_string();
    }
    if result.prompted {
        // 系统刚弹了授权框：框本身就在引导用户去点允许，不要再教一遍，那样反而分散注意力。
        return "The system is asking for permission: approve it in the dialog, then ask again."
            .to_string();
    }
    if result.opened_settings {
        // 已经打开设置页却没弹框、也还没授权：多半是这个应用不在列表里。
        // 光打开设置页，用户在列表里找不到它，必须自己点 + 把应用加进去再打开开关。
        // 结果里没有权限种类，所以只说「对应的列表」，不指名是哪一项。
        return "Permission is still off. If the app is not listed in the relevant list in System \
                Settings, opening that page alone does not help: click + in that list to add the \
                app, turn its switch on, then ask again."
            .to_string();
    }
    "Permission not granted yet: ask the user to allow it, then call permissions.request again."
        .to_string()
}

/// 一个元素的一行：缩进、`[编号] 角色`、各段文字与状态。
fn element_line(element: &Element) -> String {
    let indent = "  ".repeat(element.depth as usize);
    format!("{indent}{}", element_summary(element))
}

/// 不带缩进的元素描述，焦点元素那一行也用它。
fn element_summary(element: &Element) -> String {
    let mut line = format!("[{}] {}", element.index, quote(&element.role));
    if let Some(subrole) = &element.subrole {
        let _ = write!(line, ":{}", quote(subrole));
    }
    for (label, text) in [
        ("title", &element.title),
        ("value", &element.value),
        ("desc", &element.description),
    ] {
        if let Some(text) = text {
            let _ = write!(line, " {label}={}", quote(&truncate_value(text)));
        }
    }
    if !element.enabled {
        line.push_str(" disabled");
    }
    if element.focused {
        line.push_str(" focused");
    }
    if element.selected {
        line.push_str(" selected");
    }
    // 值可写（如文本框）：可以直接写入文字。
    if element.value_settable {
        line.push_str(" editable");
    }
    if !element.actions.is_empty() {
        let actions: Vec<String> = element.actions.iter().map(|action| quote(action)).collect();
        let _ = write!(line, " actions={}", actions.join(","));
    }
    line
}

/// 带引号输出一段文字：用 Rust 字符串字面量的转义规则，换行等控制字符被转义成 `\n`，
/// 中文、表情等可打印字符原样保留。
fn quote(text: &str) -> String {
    format!("{text:?}")
}
