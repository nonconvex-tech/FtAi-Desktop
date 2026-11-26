//! 小程序搬到安装包外后，屏幕录制的「申请过」标记清一次。
//!
//! 老用户原来从安装包里拉起小程序，屏幕录制被系统算在 FtAi Desktop 头上，小程序自己记着「申请过」。
//! 搬到包外后屏幕录制改记在小程序名下、显示未授权；标记不清，点「去授权」只会打开系统设置，
//! 系统不弹框，列表里也没有它。所以搬出来后第一次启动清一次，之后照旧。
//!
//! 偏好换成内存里的表；可执行文件的位置直接给路径，不依赖真实的应用包。

use std::collections::HashMap;
use std::path::Path;

use cu_helper::prompted::{
    PROMPTED_ACCESSIBILITY, PROMPTED_INPUT_MONITORING, PROMPTED_SCREEN_RECORDING, PromptFlags,
    reset_screen_recording_after_relocation,
};

#[derive(Default)]
struct MemoryFlags(HashMap<String, bool>);

impl PromptFlags for MemoryFlags {
    fn get(&self, key: &str) -> bool {
        self.0.get(key).copied().unwrap_or(false)
    }

    fn set(&mut self, key: &str) {
        self.0.insert(key.to_string(), true);
    }

    fn remove(&mut self, key: &str) {
        self.0.remove(key);
    }
}

/// 老用户：三项都申请过。
fn all_prompted() -> MemoryFlags {
    let mut flags = MemoryFlags::default();
    for key in [
        PROMPTED_ACCESSIBILITY,
        PROMPTED_SCREEN_RECORDING,
        PROMPTED_INPUT_MONITORING,
    ] {
        flags.set(key);
    }
    flags
}

const OUTSIDE: &str = "/Users/u/Library/Application Support/FtAi Computer Use/FtAi Computer Use.app/Contents/MacOS/ftai-computer-use";
const INSIDE: &str = "/Applications/FtAi Desktop.app/Contents/Resources/binaries/FtAi Computer Use.app/Contents/MacOS/ftai-computer-use";

/// 场景：老用户升级。辅助功能、输入监控两项的标记不动。
#[test]
fn 搬到包外后第一次启动清掉屏幕录制的标记() {
    let mut flags = all_prompted();

    let reset = reset_screen_recording_after_relocation(&mut flags, Path::new(OUTSIDE));

    assert!(reset);
    assert!(!flags.get(PROMPTED_SCREEN_RECORDING));
    assert!(flags.get(PROMPTED_ACCESSIBILITY));
    assert!(flags.get(PROMPTED_INPUT_MONITORING));
}

/// 清过一次之后用户又申请了一次屏幕录制：再启动时不再清，照旧打开系统设置。
#[test]
fn 第二次启动不再清() {
    let mut flags = all_prompted();
    assert!(reset_screen_recording_after_relocation(
        &mut flags,
        Path::new(OUTSIDE)
    ));
    flags.set(PROMPTED_SCREEN_RECORDING);

    let reset = reset_screen_recording_after_relocation(&mut flags, Path::new(OUTSIDE));

    assert!(!reset);
    assert!(flags.get(PROMPTED_SCREEN_RECORDING));
}

/// 场景：包外写不进去，退回从安装包里拉起。这时屏幕录制仍算在 FtAi Desktop 头上，不清；
/// 之后真搬到包外了，第一次启动照样清一次。
#[test]
fn 还在安装包里运行时不清() {
    let mut flags = all_prompted();

    let reset = reset_screen_recording_after_relocation(&mut flags, Path::new(INSIDE));

    assert!(!reset);
    assert!(flags.get(PROMPTED_SCREEN_RECORDING));
    assert!(flags.get(PROMPTED_ACCESSIBILITY));
    assert!(flags.get(PROMPTED_INPUT_MONITORING));

    assert!(reset_screen_recording_after_relocation(
        &mut flags,
        Path::new(OUTSIDE)
    ));
    assert!(!flags.get(PROMPTED_SCREEN_RECORDING));
}

/// 不在应用包里（如直接跑编译出来的可执行文件）：偏好不是正式版那一份，不清。
#[test]
fn 不在应用包里运行时不清() {
    let mut flags = all_prompted();

    let reset = reset_screen_recording_after_relocation(
        &mut flags,
        Path::new("/Users/u/src/apps/computer-use/target/release/ftai-computer-use"),
    );

    assert!(!reset);
    assert!(flags.get(PROMPTED_SCREEN_RECORDING));
}

/// 全新安装：从没申请过，清了也没有影响；之后申请照常是第一次。
#[test]
fn 全新安装时第一次启动后照常算第一次申请() {
    let mut flags = MemoryFlags::default();

    reset_screen_recording_after_relocation(&mut flags, Path::new(OUTSIDE));

    assert!(!flags.get(PROMPTED_SCREEN_RECORDING));
    assert!(!flags.get(PROMPTED_ACCESSIBILITY));
    assert!(!flags.get(PROMPTED_INPUT_MONITORING));
}
