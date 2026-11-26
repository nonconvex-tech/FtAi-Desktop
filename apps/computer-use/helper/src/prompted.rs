//! 三项系统权限的「申请过」标记，以及搬到安装包外后对屏幕录制标记的一次性清除。
//!
//! 标记存在本应用自己的偏好里（按包名区分正式版与开发版）：第一次申请某一项时让系统弹框，之后改为
//! 打开系统设置的对应页（见 `macos` 模块的 `request`）。
//!
//! 为什么要清：正式版原来从 FtAi Desktop 的安装包里拉起，macOS 15.3 把它的屏幕录制算在 FtAi Desktop
//! 头上，小程序自己却记下了「申请过」。宿主改为把它复制到包外再拉起之后（包内、包外两份包名相同，
//! 共用这份偏好），屏幕录制改记在小程序名下、显示未授权；标记不清，点「去授权」只会打开系统设置，
//! 系统不弹框，列表里也没有它。所以搬出来后第一次启动清一次，之后照旧。

use std::path::Path;

/// 辅助功能申请过。
pub const PROMPTED_ACCESSIBILITY: &str = "prompted.accessibility";
/// 屏幕录制申请过。
pub const PROMPTED_SCREEN_RECORDING: &str = "prompted.screen_recording";
/// 输入监控申请过。
pub const PROMPTED_INPUT_MONITORING: &str = "prompted.input_monitoring";
/// 搬到包外后已经清过一次屏幕录制的标记。只增不删：之后无论从哪里启动都不再清。
pub const SCREEN_RECORDING_RESET_DONE: &str = "relocated.screen_recording_reset";

/// 偏好里的布尔标记。真实实现是 `NSUserDefaults`，测试换成内存里的表。
pub trait PromptFlags {
    fn get(&self, key: &str) -> bool;
    fn set(&mut self, key: &str);
    fn remove(&mut self, key: &str);
}

/// 搬到包外后第一次启动时清掉屏幕录制的「申请过」标记，返回这次是否清了。
///
/// `executable` 是本进程的可执行文件。只在它位于自己的应用包里、而这个应用包不在别的应用包里时才算
/// 「在包外」：还在安装包里运行（宿主复制失败、退回包内）时屏幕录制仍算在 FtAi Desktop 头上，不清，
/// 也不记「清过」，等真搬出来再清；不在应用包里（直接跑编出来的可执行文件）时偏好不是正式版那一份，同样不动。
/// 另两项标记一律不动：它们本来就记在小程序自己名下，授权保留。
pub fn reset_screen_recording_after_relocation(
    flags: &mut dyn PromptFlags,
    executable: &Path,
) -> bool {
    if !in_standalone_app_bundle(executable) || flags.get(SCREEN_RECORDING_RESET_DONE) {
        return false;
    }
    flags.remove(PROMPTED_SCREEN_RECORDING);
    flags.set(SCREEN_RECORDING_RESET_DONE);
    true
}

/// 上级目录里恰好有一层 `.app`：在自己的应用包里，且没有套在别的应用包里。
fn in_standalone_app_bundle(executable: &Path) -> bool {
    let bundles = executable
        .ancestors()
        .skip(1)
        .filter(|dir| {
            dir.extension()
                .is_some_and(|extension| extension.eq_ignore_ascii_case("app"))
        })
        .count();
    bundles == 1
}
