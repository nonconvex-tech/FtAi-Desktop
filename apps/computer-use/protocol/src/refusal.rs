//! 固定拒绝清单：这些应用不看授权，读取也拒。
//!
//! 小程序（`helper/src/refusal.rs`）与宿主插件（`plugins/computer-use/src/catalog.rs`）各有一份判定逻辑，
//! 清单只在这里写一次：两边引用同一份，避免各改各的漂移。本 crate 是纯协议 crate，不带 macOS 依赖。
//!
//! 包名比较不区分大小写：系统按包名找应用时不区分大小写，换个大小写不能绕过拒绝。
//! 清单项的子包名也算命中（`com.apple.Passwords.MenuBarExtra` 算「密码」，
//! `tech.ft.ftai-desktop.helper` 算 FtAi 自己）：应用包里的附属程序、辅助进程用的是主应用包名加后缀，
//! 不拦就能从它们那里读到同样的内容。只在点号边界上算前缀，`com.apple.Passwordsfoo` 这类只是
//! 开头相同的另一个包名不拦。

use crate::BlockReason;

/// FtAi 正式版与小程序自己（正式、开发版；含 macOS 包名与 Windows 可执行文件名）。
pub const SELF_APPS: [&str; 6] = [
    "tech.ft.ftai-desktop",
    "tech.ft.ftai-desktop.computer-use",
    "tech.ft.ftai-desktop.computer-use.dev",
    "ftai desktop.exe",
    "ftai-computer-use.exe",
    "ftai-rust-host.exe",
];

/// 固定拒绝清单：包名（macOS）或可执行文件名（Windows）与原因。读取也拒，`apps.list` 照常列出并带上原因。
pub const BLOCKED_APPS: [(&str, BlockReason); 30] = [
    // ---------- macOS ----------
    // 钥匙串访问
    ("com.apple.keychainaccess", BlockReason::Credentials),
    // 系统的「密码」（macOS 15）
    ("com.apple.Passwords", BlockReason::Credentials),
    // 1Password 7、1Password 8
    ("com.agilebits.onepassword7", BlockReason::Credentials),
    ("com.1password.1password", BlockReason::Credentials),
    ("com.bitwarden.desktop", BlockReason::Credentials),
    ("com.lastpass.LastPass", BlockReason::Credentials),
    ("org.keepassxc.keepassxc", BlockReason::Credentials),
    ("com.dashlane.Dashlane", BlockReason::Credentials),
    // 疑似 Mac App Store 版 Dashlane，没核实到官方出处，照样拒。
    ("com.dashlane.dashlanephonefinal", BlockReason::Credentials),
    ("in.sinew.Enpass-Desktop", BlockReason::Credentials),
    // 系统设置（旧版「系统偏好设置」同一个包名）：能改系统与隐私授权。
    ("com.apple.systempreferences", BlockReason::SystemSettings),
    ("com.apple.loginwindow", BlockReason::SystemAuth),
    // 「某某想要进行更改，输入密码以允许」一类的授权弹框
    ("com.apple.SecurityAgent", BlockReason::SystemAuth),
    // 触控 ID / 密码的本地认证弹框
    (
        "com.apple.LocalAuthentication.UIAgent",
        BlockReason::SystemAuth,
    ),
    // ---------- Windows ----------
    // 密码管理器与凭据管理器
    ("1password.exe", BlockReason::Credentials),
    ("bitwarden.exe", BlockReason::Credentials),
    ("keepassxc.exe", BlockReason::Credentials),
    ("keepass.exe", BlockReason::Credentials),
    ("lastpass.exe", BlockReason::Credentials),
    ("dashlane.exe", BlockReason::Credentials),
    ("enpass.exe", BlockReason::Credentials),
    ("credentialuibroker.exe", BlockReason::Credentials),
    // 系统设置与系统管理控制台
    ("systemsettings.exe", BlockReason::SystemSettings),
    ("control.exe", BlockReason::SystemSettings),
    ("mmc.exe", BlockReason::SystemSettings),
    ("regedit.exe", BlockReason::SystemSettings),
    // UAC 提权弹框与登录/锁屏界面
    ("consent.exe", BlockReason::SystemAuth),
    ("logonui.exe", BlockReason::SystemAuth),
    ("lockapp.exe", BlockReason::SystemAuth),
    ("winlogon.exe", BlockReason::SystemAuth),
];

/// 清单项 `entry` 管不管得到 `bundle_id`：两者相等，或 `bundle_id` 以「`entry`.」开头（见模块文档）。
/// 不区分大小写，按 Unicode 规则转小写，不只 ASCII。
pub fn covers(entry: &str, bundle_id: &str) -> bool {
    let entry = entry.to_lowercase();
    let bundle_id = bundle_id.to_lowercase();
    match bundle_id.strip_prefix(&entry) {
        Some(rest) => rest.is_empty() || rest.starts_with('.'),
        None => false,
    }
}

/// 这个包名是不是 FtAi 或小程序自己。
pub fn is_self_app(bundle_id: &str) -> bool {
    SELF_APPS.iter().any(|own| covers(own, bundle_id))
}

/// 固定拒绝清单里的原因；不在清单里为 `None`。
pub fn classify_blocked(bundle_id: &str) -> Option<BlockReason> {
    BLOCKED_APPS
        .iter()
        .find(|(blocked, _)| covers(blocked, bundle_id))
        .map(|(_, reason)| *reason)
}
