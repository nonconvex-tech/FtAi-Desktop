//! 再问一次小程序这个应用现有的窗口，按得到的列表判断某个窗口到底怎么了：要不要放掉对它的占用，给模型指哪条路。
//!
//! 两处用到：小程序回 `window_unavailable` 时，判本对话自己占着的窗口（放不放锁、提示指哪条路）；要用的窗口被别的
//! 对话占着时，判那个对话占着的窗口还在不在（不在了才把它的占用放掉、让本对话接手，只用放锁这一项）。

use cu_protocol::WindowInfo;

/// 窗口的去向。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowFate {
    /// 不在了：列表里没有这个窗口号，或列表为空（应用退出了）。
    Gone,
    /// 还在，最小化了。
    Minimized,
    /// 还在、没最小化，但不在当前屏幕（当前桌面空间）上。
    OffScreen,
    /// 还在、没最小化，在当前屏幕上。
    Present,
    /// 没问到窗口列表（列窗口失败）。
    Unknown,
}

/// 给模型指的下一步。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WindowNextStep {
    /// 先把窗口恢复出来（取消最小化）。
    RestoreWindow,
    /// 先列一遍这个应用的窗口。
    ListWindows,
}

/// 判断窗口号为 `window_id` 的窗口怎么了。`windows` 为 `None` 表示没问到（列窗口失败）。
///
/// 只看窗口号对得上的那一个，同一应用的别的窗口怎样都不算。最小化先于「在不在屏上」判：最小化的窗口
/// 系统也可能报成不在屏上，那时该指的路是恢复，不是去找别的桌面。
pub fn window_fate(windows: Option<&[WindowInfo]>, window_id: u32) -> WindowFate {
    let Some(windows) = windows else {
        return WindowFate::Unknown;
    };
    match windows.iter().find(|window| window.window_id == window_id) {
        None => WindowFate::Gone,
        Some(window) if window.minimized => WindowFate::Minimized,
        Some(window) if !window.on_screen => WindowFate::OffScreen,
        Some(_) => WindowFate::Present,
    }
}

impl WindowFate {
    /// 要不要放掉对这个窗口的占用（不论占着它的是本对话还是别的对话）。
    ///
    /// 只有确实不在了才放：窗口关掉没有通知，不放的话别的对话要等到这一轮结束才用得上同一个窗口号。
    /// 最小化、不在当前桌面的窗口还是占着它的对话在用的那个，放了别的对话就能抢进来；没问到的宁可多占一会儿，
    /// 也不把还在用的窗口放掉。
    pub fn releases_lock(self) -> bool {
        self == WindowFate::Gone
    }

    /// 给模型指哪条路。
    ///
    /// 最小化单独指去恢复窗口：恢复之后同一个窗口号就能接着用，指去列窗口会让模型以为窗口关了、去找别的窗口。
    /// 其余情况照旧指去列窗口，看现在有哪些窗口号。
    pub fn next_step(self) -> WindowNextStep {
        match self {
            WindowFate::Minimized => WindowNextStep::RestoreWindow,
            WindowFate::Gone
            | WindowFate::OffScreen
            | WindowFate::Present
            | WindowFate::Unknown => WindowNextStep::ListWindows,
        }
    }
}
