//! 验收场景 9（与 23 的自动部分）：固定拒绝清单。
//!
//! 包名在这里独立写一份，不从实现里取：清单是契约，实现漏一个这里就要红。
//! 系统自带的包名取自 macOS 15.3.1 本机应用的 Info.plist；第三方的取自公开资料。

use cu_helper::refusal::{Refusal, check_target, peer_chain};
use cu_protocol::{BlockReason, ErrorCode};
use std::collections::HashMap;

/// FtAi 正式版与小程序自己（正式、开发版）。
const SELF_APPS: [&str; 3] = [
    "tech.ft.ftai-desktop",
    "tech.ft.ftai-desktop.computer-use",
    "tech.ft.ftai-desktop.computer-use.dev",
];

/// 钥匙串访问、系统的「密码」与第三方密码管理器。
const CREDENTIAL_APPS: [&str; 9] = [
    // 钥匙串访问（macOS 15 起在 /System/Library/CoreServices/Applications/）
    "com.apple.keychainaccess",
    // 系统的「密码」（macOS 15）
    "com.apple.Passwords",
    // 1Password 7
    "com.agilebits.onepassword7",
    // 1Password 8
    "com.1password.1password",
    "com.bitwarden.desktop",
    "org.keepassxc.keepassxc",
    "com.dashlane.Dashlane",
    // 疑似 Mac App Store 版 Dashlane，没核实到官方出处，照样拒。
    "com.dashlane.dashlanephonefinal",
    "in.sinew.Enpass-Desktop",
];

/// 系统设置（旧版「系统偏好设置」同一个包名）。
const SETTINGS_APPS: [&str; 1] = ["com.apple.systempreferences"];

/// 登录窗口与系统授权弹框。
const AUTH_APPS: [&str; 3] = [
    "com.apple.loginwindow",
    // 「某某想要进行更改，输入密码以允许」一类的授权弹框
    "com.apple.SecurityAgent",
    // 触控 ID / 密码的本地认证弹框
    "com.apple.LocalAuthentication.UIAgent",
];

/// 实机验收要读的应用与常见应用：一个都不能被拒。
const ORDINARY_APPS: [&str; 10] = [
    "com.apple.TextEdit",
    "com.apple.finder",
    "com.apple.calculator",
    "com.apple.iCal",
    "com.apple.Notes",
    "com.apple.iWork.Numbers",
    "com.apple.Safari",
    "com.kangfenmao.CherryStudio",
    "com.tencent.WeWorkMac",
    // 开发版 FtAi 用 Electron 默认包名：只靠包名不能拒，要看父进程链。
    "com.github.Electron",
];

/// 调用方进程 4242 的祖先：4242 → 300 → 100 → 1。
const CHAIN: [i32; 4] = [4242, 300, 100, 1];

#[test]
fn ftai_与小程序自己判_self_app() {
    for bundle_id in SELF_APPS {
        assert_eq!(
            check_target(bundle_id, Some(900), &CHAIN),
            Err(Refusal::SelfApp),
            "{bundle_id}"
        );
        assert_eq!(
            check_target(bundle_id, None, &CHAIN),
            Err(Refusal::SelfApp),
            "{bundle_id} 没在运行也要拒"
        );
    }
}

#[test]
fn 密码类应用判_blocked_app() {
    for bundle_id in CREDENTIAL_APPS {
        assert_eq!(
            check_target(bundle_id, Some(900), &CHAIN),
            Err(Refusal::Blocked(BlockReason::Credentials)),
            "{bundle_id}"
        );
    }
}

#[test]
fn 系统设置判_blocked_app() {
    for bundle_id in SETTINGS_APPS {
        assert_eq!(
            check_target(bundle_id, Some(900), &CHAIN),
            Err(Refusal::Blocked(BlockReason::SystemSettings)),
            "{bundle_id}"
        );
    }
}

#[test]
fn 登录窗口与授权弹框判_blocked_app() {
    for bundle_id in AUTH_APPS {
        assert_eq!(
            check_target(bundle_id, Some(900), &CHAIN),
            Err(Refusal::Blocked(BlockReason::SystemAuth)),
            "{bundle_id}"
        );
    }
}

#[test]
fn 普通应用不被拒() {
    for bundle_id in ORDINARY_APPS {
        assert_eq!(
            check_target(bundle_id, Some(900), &CHAIN),
            Ok(()),
            "{bundle_id}"
        );
        assert_eq!(check_target(bundle_id, None, &CHAIN), Ok(()), "{bundle_id}");
    }
}

#[test]
fn 换个大小写也拒() {
    assert_eq!(
        check_target("COM.APPLE.KEYCHAINACCESS", None, &CHAIN),
        Err(Refusal::Blocked(BlockReason::Credentials))
    );
    assert_eq!(
        check_target("com.apple.passwords", None, &CHAIN),
        Err(Refusal::Blocked(BlockReason::Credentials))
    );
    assert_eq!(
        check_target("Tech.FT.FtAi-Desktop", None, &CHAIN),
        Err(Refusal::SelfApp)
    );
}

#[test]
fn 父进程链里有目标应用时判_self_app() {
    // 开发版 FtAi 主进程是 100，调用方（宿主）是它的子孙。
    assert_eq!(
        check_target("com.github.Electron", Some(100), &CHAIN),
        Err(Refusal::SelfApp)
    );
    // 同一个包名的另一个 Electron 应用不在链上：照常读。
    assert_eq!(
        check_target("com.github.Electron", Some(555), &CHAIN),
        Ok(())
    );
    // 任何包名都一样：链上的就是自己。
    assert_eq!(
        check_target("com.apple.TextEdit", Some(300), &CHAIN),
        Err(Refusal::SelfApp)
    );
}

#[test]
fn 拒绝原因对应的错误码() {
    assert_eq!(Refusal::SelfApp.error_code(), ErrorCode::SelfApp);
    assert_eq!(
        Refusal::Blocked(BlockReason::Credentials).error_code(),
        ErrorCode::BlockedApp
    );
}

#[test]
fn 沿父进程往上找到链() {
    let parents: HashMap<i32, i32> = [(4242, 300), (300, 100), (100, 1)].into_iter().collect();
    let chain = peer_chain(4242, |pid| parents.get(&pid).copied());
    for pid in [4242, 300, 100] {
        assert!(chain.contains(&pid), "链里要有 {pid}：{chain:?}");
    }
}

#[test]
fn 父进程成环或取不到时也能结束() {
    // 坏数据：5 → 6 → 5 成环。
    let cycle: HashMap<i32, i32> = [(5, 6), (6, 5)].into_iter().collect();
    let chain = peer_chain(5, |pid| cycle.get(&pid).copied());
    assert!(chain.contains(&5) && chain.contains(&6), "{chain:?}");

    // 进程自己的父进程是自己。
    let chain = peer_chain(7, |pid| Some(pid));
    assert!(chain.contains(&7), "{chain:?}");

    // 取不到父进程。
    let chain = peer_chain(8, |_| None);
    assert_eq!(chain, vec![8]);
}

// ---------- 按前缀匹配：清单项的子包名也拦 ----------

#[test]
fn 清单项的子包名也被拦() {
    // 「密码」应用包里的菜单栏附属程序：不拦就能读到它弹层里的内容。
    assert_eq!(
        check_target("com.apple.Passwords.MenuBarExtra", Some(900), &CHAIN),
        Err(Refusal::Blocked(BlockReason::Credentials))
    );
    assert_eq!(
        check_target("com.1password.1password.helper", None, &CHAIN),
        Err(Refusal::Blocked(BlockReason::Credentials))
    );
    assert_eq!(
        check_target("com.apple.systempreferences.extension", None, &CHAIN),
        Err(Refusal::Blocked(BlockReason::SystemSettings))
    );
    // FtAi 的子程序（辅助进程、渲染进程等）都算自己。
    for child in [
        "tech.ft.ftai-desktop.helper",
        "tech.ft.ftai-desktop.anything",
        "tech.ft.ftai-desktop.helper.renderer",
    ] {
        assert_eq!(
            check_target(child, Some(900), &CHAIN),
            Err(Refusal::SelfApp),
            "{child}"
        );
    }
}

#[test]
fn 只在点号边界上算前缀() {
    // 前缀后面紧跟的不是点：是另一个包名，不拦。
    for lookalike in [
        "com.apple.Passwordsfoo",
        "com.apple.keychainaccessx",
        "tech.ft.ftai-desktopx",
        "tech.ft.ftai-desktop-helper",
        "com.bitwarden.desktop2",
    ] {
        assert_eq!(
            check_target(lookalike, Some(900), &CHAIN),
            Ok(()),
            "{lookalike}"
        );
    }
}

#[test]
fn 子包名换个大小写也拦() {
    assert_eq!(
        check_target("COM.APPLE.PASSWORDS.MENUBAREXTRA", None, &CHAIN),
        Err(Refusal::Blocked(BlockReason::Credentials))
    );
    assert_eq!(
        check_target("Tech.FT.FtAi-Desktop.Helper", None, &CHAIN),
        Err(Refusal::SelfApp)
    );
}
