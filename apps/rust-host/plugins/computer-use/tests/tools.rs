//! 工具定义：15 个名字、显示标题、按窗口操作的参数、
//! 以及每个工具在授权与占用上的分类。

use ftai_plugin_computer_use::tools::{FREE, NAMES, PERMISSION_ONLY};
use ftai_plugin_computer_use::{ToolClass, platform_supported, tool_class};

#[test]
fn 授权与占用的分类() {
    assert_eq!(tool_class(FREE), Some(ToolClass::Free));
    assert_eq!(tool_class(PERMISSION_ONLY), Some(ToolClass::Permission));
    for name in NAMES {
        if name == FREE || name == PERMISSION_ONLY {
            continue;
        }
        assert_eq!(
            tool_class(name),
            Some(ToolClass::PermissionAndOccupancy),
            "{name}"
        );
    }
    assert_eq!(tool_class("computer_nothing"), None);
}

#[test]
fn 只有_macos14及以上或windows10及以上才支持() {
    assert!(platform_supported("macos", "14.0"));
    assert!(platform_supported("macos", "14.6.1"));
    assert!(platform_supported("macos", "15.3.1"));
    assert!(!platform_supported("macos", "13.6.9"));
    assert!(!platform_supported("linux", "6.8"));
    assert!(platform_supported("windows", "10.0.19045"));
    assert!(platform_supported("windows", "10.0.22631"));
    assert!(platform_supported("windows", "11.0"));
    assert!(!platform_supported("windows", "6.3.9600"));
    // 版本号写坏时按不支持处理，不能猜成「最新」。
    assert!(!platform_supported("macos", ""));
    assert!(!platform_supported("macos", "fourteen"));
    assert!(!platform_supported("windows", ""));
    assert!(!platform_supported("windows", "ten"));
}
