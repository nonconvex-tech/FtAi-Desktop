//! 应用分类：哪些应用一律不许碰，哪些只能读不能写。
//!
//! 判定顺序里的前两步（固定拒绝、只读类）都在这里给出。固定拒绝清单放在 `cu-protocol`，
//! 与小程序自己的拒绝规则（`apps/computer-use/helper/src/refusal.rs`）是同一份；
//! 只读类清单只有插件用得到，写在这里。

use cu_protocol::BlockReason;

/// 一个应用属于哪一类。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppClass {
    /// 普通应用：能不能操作看授权。
    Normal,
    /// 只读类：能读状态、查元素、滚动、悬停、列出菜单，其余动作拒绝。
    ReadOnly(ReadOnlyKind),
    /// FtAi 自己与小程序自己。
    SelfApp,
    /// 固定拒绝：密码类、系统设置、登录与授权弹框。
    Blocked(BlockReason),
}

/// 只读类应用的三类。浏览器另外附「改用 browser_*」的提示。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReadOnlyKind {
    Browser,
    Terminal,
    Ide,
}

/// 浏览器：网页内容走 `browser_*` 工具更可靠，这里只放行读。
const BROWSERS: [&str; 13] = [
    // macOS
    "com.apple.Safari",
    "com.google.Chrome",
    "com.microsoft.edgemac",
    "org.mozilla.firefox",
    "com.brave.Browser",
    "company.thebrowser.Browser",
    // Windows
    "chrome.exe",
    "msedge.exe",
    "firefox.exe",
    "brave.exe",
    "arc.exe",
    "opera.exe",
    "vivaldi.exe",
];

/// 终端：命令的执行效果不该由电脑操控代劳。
const TERMINALS: [&str; 12] = [
    // macOS
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "dev.warp.Warp-Stable",
    "com.mitchellh.ghostty",
    // Windows
    "windowsterminal.exe",
    "cmd.exe",
    "powershell.exe",
    "pwsh.exe",
    "wezterm-gui.exe",
    "alacritty.exe",
    "mintty.exe",
    "warp.exe",
];

/// IDE：改动代码有更合适的工具（文件工具与 git），这里只放行读。
const IDES: [&str; 19] = [
    // macOS
    "com.microsoft.VSCode",
    "com.microsoft.VSCodeInsiders",
    "com.apple.dt.Xcode",
    "com.sublimetext.4",
    "dev.zed.Zed",
    // Windows
    "code.exe",
    "code - insiders.exe",
    "devenv.exe",
    "cursor.exe",
    "windsurf.exe",
    "zed.exe",
    "sublime_text.exe",
    "idea64.exe",
    "pycharm64.exe",
    "webstorm64.exe",
    "clion64.exe",
    "goland64.exe",
    "rider64.exe",
    "rustrover64.exe",
];

/// JetBrains 全家桶（IntelliJ IDEA、PyCharm、WebStorm 等）用同一个前缀。
const JETBRAINS: &str = "com.jetbrains";

/// 按包名判断应用属于哪一类。大小写不敏感；清单里的条目按「相等，或以 `条目.` 开头」匹配。
pub fn classify(bundle_id: &str) -> AppClass {
    // 判定链的顺序：自己 → 固定拒绝 → 只读类 → 普通。
    if cu_protocol::is_self_app(bundle_id) {
        return AppClass::SelfApp;
    }
    if let Some(reason) = cu_protocol::classify_blocked(bundle_id) {
        return AppClass::Blocked(reason);
    }
    if BROWSERS.iter().any(|entry| covers(entry, bundle_id)) {
        return AppClass::ReadOnly(ReadOnlyKind::Browser);
    }
    if TERMINALS.iter().any(|entry| covers(entry, bundle_id)) {
        return AppClass::ReadOnly(ReadOnlyKind::Terminal);
    }
    if IDES.iter().any(|entry| covers(entry, bundle_id)) || covers(JETBRAINS, bundle_id) {
        return AppClass::ReadOnly(ReadOnlyKind::Ide);
    }
    AppClass::Normal
}

/// 清单项 `entry` 管不管得到 `bundle_id`：相等，或以「`entry`.」开头。
fn covers(entry: &str, bundle_id: &str) -> bool {
    cu_protocol::covers(entry, bundle_id)
}
