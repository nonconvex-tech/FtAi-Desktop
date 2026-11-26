//! 判定一次电脑操控调用时用到的输入、结论与只读判定。
//!
//! 这里放判定链上的类型与纯函数：动作分类（[`Action`]）、授权范围（[`GrantScope`]）、只读类
//! 应用被拒时给模型的提示（[`ReadOnlyKind::hint`]）、判定结论 [`PermissionOutcome`]，以及
//! 只读判定 [`read_only_outcome`]。
//!
//! 判定本身在插件入口的 `ComputerUse::authorize`：固定拒绝与只读类只看「分类 + 动作」，
//! 普通应用交给 [`crate::gate::decide`]（名单、权限预设与无人值守）。授权改造后插件不再
//! 自己出提问卡，判定也不携带会话/调用这类旧参数。

use cu_protocol::BlockReason;

use crate::catalog::{AppClass, ReadOnlyKind};

/// 一次调用要做的事。只读与写入的分界线按这个分。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    ListWindows,
    ReadState,
    Find,
    RestoreWindow,
    Click,
    TypeText,
    PressKey,
    SetValue,
    PerformAction,
    MenuList,
    MenuPress,
    Scroll,
    Paste,
    Hover,
    Drag,
}

impl Action {
    /// 只读类应用上放不放行。放行：读状态、查元素、滚动、悬停、列出菜单、恢复窗口。
    pub fn read_only_allowed(self) -> bool {
        matches!(
            self,
            Action::ListWindows
                | Action::ReadState
                | Action::Find
                | Action::Scroll
                | Action::Hover
                | Action::MenuList
                | Action::RestoreWindow
        )
    }
}

/// 卡上的授权范围。线上值 `session` / `always`（`ftaiComputerUse.chooseGrant` 的 `scope`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum GrantScope {
    Session,
    Always,
}

/// 一次判定的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PermissionOutcome {
    Allowed,
    /// 目标是电脑操控自己或小程序自己。
    SelfApp,
    /// 固定拒绝清单里的应用。
    Blocked {
        reason: BlockReason,
    },
    /// 只读类应用上的写动作（或按下菜单）。浏览器附「请改用 browser_*」的提示。
    ReadOnly {
        hint: Option<&'static str>,
    },
    /// 无人值守且不在「总是允许」名单里。
    Unattended,
    /// 同一轮里用户已经拒绝过这个应用：不再出卡，直接拒绝。
    Declined,
    /// 拿不到答复（读名单出错、没有界面）。
    Unavailable,
}

/// 只读类应用的判定，三态：
///
/// - 只读类应用上的写动作（`!action.read_only_allowed()`）→ `ReadOnly { hint }`，按拒绝处理；
/// - 只读类应用上的读动作 → `Allowed`，直接放行；
/// - 其余应用（`Normal` 等）→ `None`，交给后面的判定。
///
/// 返回值不含任何授权名单输入，只取决于应用分类与动作：名单、会话与权限模式都无法让这里
/// 的结论变成放行或拒绝。固定拒绝与「自己」由 `authorize` 的固定分支处理，这里不重复判。
///
/// 读动作的 `Allowed` 必须在这里就定下来，不能留给后面的名单判定：请求批准的权限预设下，
/// 名单没有命中就会走 [`crate::gate::decide`] 的 `Ask` 弹审批卡，而这正是只读应用不该被问的。
pub fn read_only_outcome(class: AppClass, action: Action) -> Option<PermissionOutcome> {
    let AppClass::ReadOnly(kind) = class else {
        return None;
    };
    if action.read_only_allowed() {
        return Some(PermissionOutcome::Allowed);
    }
    Some(PermissionOutcome::ReadOnly { hint: kind.hint() })
}

impl ReadOnlyKind {
    /// 只读类应用被拒绝写动作时给模型的提示。
    pub fn hint(self) -> Option<&'static str> {
        match self {
            // 网页内容走浏览器工具更可靠：这里直接告诉模型换哪一组工具。
            ReadOnlyKind::Browser => Some(
                "This is a browser: only read actions are allowed here. Use the browser_* tools for web pages.",
            ),
            // 终端与 IDE 没有对应的替代工具组，只说这是只读应用。
            ReadOnlyKind::Terminal | ReadOnlyKind::Ide => None,
        }
    }
}
