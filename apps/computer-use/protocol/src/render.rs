//! 把 `app.state` 的结构化结果转成给模型看的文字。
//!
//! 放在协议 crate 而不是小程序里：渲染只依赖结果的结构，调用方（宿主插件）
//! 拿到 JSON 后在自己这一侧渲染，小程序只回结构化数据。

use crate::ErrorCode;
use crate::MAX_VALUE_CHARS;
use crate::types::{
    ActionReport, AppFindResult, AppStateResult, Element, PermissionKind, PermissionsRequestResult,
    StateChanges, Truncation,
};
use std::fmt::Write as _;

/// 截断时补在末尾的省略标记（一个字符）。
const ELLIPSIS: char = '…';

/// 截图因缺屏幕录制失败时给模型的一句。
///
/// 这是宿主给模型的指令，不能落在不可信内容边界里：`render_state` 不输出它，由宿主插件在读状态与
/// 悬停截图两处的边界闭合之后追加，靠这一份常量对齐。
pub const SCREEN_RECORDING_HINT: &str = "Ask the user to turn on Screen Recording for FtAi Computer Use in System Settings > Privacy & Security. Until then, work from the element list and do not capture the screen with shell commands.";

/// 按下带了 Cmd 的点击回报末尾的说明（照 Claude 的说法）。
///
/// 先说是谁、为什么带了 Command 键（为了在后台送达应用，是这一下按下的属性），再说为什么打字或删除前要先看
/// 选区（列表里可能切换了这一项、编辑器里可能多了一个光标）。不说「held」「没有键一直按着」：原来的
/// `Cmd held during this click only. No key stays held.` 仍被 DeepSeek Flash 读成用户的 Cmd 键卡住了；更早的
/// `pressed with Cmd` 也是这样。
const CMD_CLICK_NOTE: &str = "To reach the app in the background, the press carried the Command key. \
     Most targets ignore it, but a list may have toggled this item instead of selecting only it, and \
     an editor may have added a second caret; check the selection and carets before typing or deleting.";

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
    render_state_scaled(state, window_minimized, None)
}

/// 同 [`render_state`]，元素的框按截图像素写（照 Claude）。
///
/// 倍数（截图像素 / 窗口里的点）先用这次读状态的截图；这次没截图时用 `latest_scale`，即调用方记下的这个窗口
/// 最近一次截图的倍数；都没有就不写框：没截过图的窗口不能按坐标操作，写点的坐标反而会让模型
/// 拿两套单位去比。
pub fn render_state_scaled(
    state: &AppStateResult,
    window_minimized: bool,
    latest_scale: Option<f64>,
) -> String {
    let scale = state
        .screenshot
        .as_ref()
        .map(|shot| shot.scale)
        .or(latest_scale)
        .filter(|scale| scale.is_finite() && *scale > 0.0);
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

    // 等到上限界面还在变。只写事实，不写成指令：这段输出整段在插件给的不可信内容边界里。
    if let Some(settle) = state.settle
        && settle.still_changing
    {
        let _ = writeln!(
            out,
            "The window was still changing after waiting {} ms; it may still be loading.",
            settle.waited_ms
        );
    }

    let shown = state.elements.len();
    let _ = writeln!(out, "Elements: showing {shown} of {}", state.total_elements);
    for element in &state.elements {
        let _ = writeln!(out, "{}", element_line(element, scale));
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
        let reason = truncation_reason(reason);
        // 照 Claude：说清没读到的部分查找也找不到，看得见的用截图坐标。原来只说「还有更多内容」，
        // 模型在「打开」面板里按名字找不到「取消」就认定它不存在。
        let _ = writeln!(
            out,
            "Traversal truncated: {reason}. Parts of this window are not in this list or in computer_find results; for something you can see in the screenshot but cannot find, use its screenshot coordinates."
        );
    }
    // 可滚动的列表只读了看得见的行：写明还有几行没读、要用先滚动。原来什么都不说，查找没命中时
    // 模型会当成不存在。
    if state.hidden_items > 0 {
        let _ = writeln!(
            out,
            "{} items in scrollable lists are scrolled out of view and not listed here or searched by computer_find. Scroll the list to bring them into view, then call computer_get_app_state again.",
            state.hidden_items
        );
    }

    if let Some(changes) = &state.changes {
        render_changes(&mut out, changes, scale);
    }

    if let Some(focused) = &state.focused {
        let _ = writeln!(out, "Focused: {}", element_summary(focused, scale));
    }
    if let Some(selected) = &state.selected_text {
        let _ = writeln!(out, "Selected text: {}", quote(&truncate_value(selected)));
    }
    if let Some(shot) = &state.screenshot {
        // 只写像素尺寸：坐标就是截图像素，由插件按 `scale` 换成点；
        // 给模型看 scale 反而可能让它再换算一遍，偏一倍。
        let _ = writeln!(out, "Screenshot: {}x{} px.", shot.width, shot.height);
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
    // 带 Cmd 的那句提醒只在可能改了选区时附（点中文本类、列表类元素）；小程序说不会改（点画布、
    // 按钮、空处）时不附，免得模型起疑。旧版小程序不给这一项，照旧附。
    let cmd_note =
        report.press_carried_command && report.command_may_change_selection != Some(false);
    if other_app {
        line.push_str(". The previous action may have opened it.");
    } else {
        line.push('.');
    }
    // 那几句单独成句，接在整行的句号后面（原来作为最后一个逗号项）。
    if cmd_note {
        let _ = write!(line, " {CMD_CLICK_NOTE}");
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

/// 相对这个窗口上一次读状态的变化：新增 `+`、消失 `-`、变化 `~` 各一行。消失的元素编号已经
/// 作废，不写编号；变化的写这次的编号，末尾括号里写变之前的状态（只写变了的几项）。没列完的写还有几条。
/// 新增、变化的行按这次的位置写框；消失的元素不写，那是上一次读到的位置。
fn render_changes(out: &mut String, changes: &StateChanges, scale: Option<f64>) {
    let total = changes.added_count + changes.removed_count + changes.changed_count;
    if total == 0 {
        let _ = writeln!(out, "No changes since the last read of this window.");
        return;
    }
    let _ = writeln!(
        out,
        "Changes since the last read of this window: {} added, {} removed, {} changed.",
        changes.added_count, changes.removed_count, changes.changed_count
    );
    for element in &changes.added {
        let _ = writeln!(out, "+ {}", element_summary(element, scale));
    }
    for element in &changes.removed {
        let _ = writeln!(out, "- {}", element_unnumbered(element));
    }
    for change in &changes.changed {
        let _ = writeln!(
            out,
            "~ {} (before: {})",
            element_summary(&change.after, scale),
            before_note(&change.before, &change.after)
        );
    }
    let listed = changes.added.len() + changes.removed.len() + changes.changed.len();
    if total > listed {
        let _ = writeln!(out, "... {} more changes not listed.", total - listed);
    }
}

/// 不带编号的元素描述：消失的元素用（它的编号属于上一次读状态，已经作废）。
fn element_unnumbered(element: &Element) -> String {
    let summary = element_summary(element, None);
    match summary.split_once("] ") {
        Some((_, rest)) => rest.to_string(),
        None => summary,
    }
}

/// 变之前的状态，只写和现在不同的几项（值、可用、焦点、选中）。
fn before_note(before: &Element, after: &Element) -> String {
    let mut notes = Vec::new();
    if before.value != after.value {
        notes.push(match &before.value {
            Some(value) => format!("value={}", quote(&truncate_value(value))),
            None => "no value".to_string(),
        });
    }
    if before.enabled != after.enabled {
        notes.push(
            if before.enabled {
                "enabled"
            } else {
                "disabled"
            }
            .to_string(),
        );
    }
    if before.focused != after.focused {
        notes.push(
            if before.focused {
                "focused"
            } else {
                "not focused"
            }
            .to_string(),
        );
    }
    if before.selected != after.selected {
        notes.push(
            if before.selected {
                "selected"
            } else {
                "not selected"
            }
            .to_string(),
        );
    }
    notes.join(", ")
}

/// 一个元素的一行：缩进、`[编号] 角色`、框、各段文字与状态。
fn element_line(element: &Element, scale: Option<f64>) -> String {
    let indent = "  ".repeat(element.depth as usize);
    format!("{indent}{}", element_summary(element, scale))
}

/// 不带缩进的元素描述，焦点元素那一行也用它。给了倍数且读得到位置时，角色后面写框。
fn element_summary(element: &Element, scale: Option<f64>) -> String {
    let mut line = format!("[{}] {}", element.index, quote(&element.role));
    if let Some(subrole) = &element.subrole {
        let _ = write!(line, ":{}", quote(subrole));
    }
    if let Some(frame) = frame_label(element, scale) {
        let _ = write!(line, " {frame}");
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

/// 元素在截图里的框，写成 `[x,y 宽×高]`（照 Claude 的写法），单位是截图像素、四舍五入到整数。
/// 没给倍数或元素读不到位置时为 `None`。
///
/// 起因：没名字的按钮在编号表里一行行全都一样，模型对不上截图，只能按顺序猜编号（企业微信按到了「文档」）。
fn frame_label(element: &Element, scale: Option<f64>) -> Option<String> {
    let scale = scale?;
    let frame = element.frame.as_ref()?;
    let px = |points: f64| (points * scale).round() as i64;
    Some(format!(
        "[{},{} {}×{}]",
        px(frame.x),
        px(frame.y),
        px(frame.width),
        px(frame.height)
    ))
}

/// 带引号输出一段文字：用 Rust 字符串字面量的转义规则，换行等控制字符被转义成 `\n`，
/// 中文、表情等可打印字符原样保留。
fn quote(text: &str) -> String {
    format!("{text:?}")
}

/// 渲染 `app.find` 的结果，给模型看（从宿主插件挪过来，好在协议这边测）。
///
/// 没找到且编号表没读全时说清楚没读到的部分没搜，看得见的用截图坐标；找到了就不加这句。
///
/// 元素的框与编号表同一种写法，倍数由调用方给（这个窗口最近一次截图的），不给就不写。
pub fn render_find(found: &AppFindResult, scale: Option<f64>) -> String {
    let scale = scale.filter(|scale| scale.is_finite() && *scale > 0.0);
    // 滚出可视区的行没读，也就没搜：命中与否都写明，没命中时提示先滚动。
    let hidden = found.hidden_items;
    if found.elements.is_empty() {
        let mut text = match found.truncated {
            Some(reason) => format!(
                "No elements matched. The latest computer_get_app_state did not read the whole window ({}), so its unread parts were not searched; for something you can see in the screenshot, use its screenshot coordinates.",
                truncation_reason(reason)
            ),
            None => "No elements matched.".to_string(),
        };
        if hidden > 0 {
            let _ = write!(
                text,
                " {hidden} items in scrollable lists are scrolled out of view and were not searched. Scroll the list to bring them into view, call computer_get_app_state, and search again."
            );
        }
        return text;
    }
    let mut body = String::new();
    for element in &found.elements {
        let _ = write!(body, "[{}] {}", element.index, element.role);
        if let Some(subrole) = &element.subrole {
            let _ = write!(body, ":{subrole}");
        }
        if let Some(frame) = frame_label(element, scale) {
            let _ = write!(body, " {frame}");
        }
        if let Some(title) = &element.title {
            let _ = write!(body, " title={title:?}");
        }
        if let Some(value) = &element.value {
            let _ = write!(body, " value={:?}", truncate_value(value));
        }
        if !element.enabled {
            body.push_str(" disabled");
        }
        body.push('\n');
    }
    if hidden > 0 {
        let _ = writeln!(
            body,
            "{hidden} items in scrollable lists are scrolled out of view and were not searched."
        );
    }
    body.trim_end().to_string()
}

fn truncation_reason(reason: Truncation) -> &'static str {
    match reason {
        Truncation::NodeLimit => "node limit reached",
        Truncation::TimeLimit => "time limit reached",
    }
}
