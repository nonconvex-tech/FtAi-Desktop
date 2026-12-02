//! 后台原始投递的可用性（macOS 低于 15 或开关关掉、`hello` 报的能力），
//! 以及让路与短抢前台几项限额的默认值（无实测依据）。

mod common;

use common::*;
use cu_helper::config::{Limits, background_raw_available};
use cu_protocol::HelloResult;

#[test]
fn 系统_15_及以上且开关开着才能后台原始投递() {
    for (version, expected) in [
        ("15.0", true),
        ("15.3.1", true),
        // macOS 26 起版本号跳到 26，仍在「15 以上」。
        ("26.0", true),
        ("14.7.1", false),
        ("13.6", false),
        // 认不出主版本号的一律不能用：不在不认识的系统上发依赖未公开字段的事件。
        ("", false),
        ("unknown", false),
    ] {
        assert_eq!(
            background_raw_available(version, true),
            expected,
            "系统版本 {version:?}"
        );
    }
    assert!(
        !background_raw_available("15.3.1", false),
        "开关关掉时即使系统够新也不能用"
    );
}

fn hello(system: FakeSystem, limits: Limits) -> HelloResult {
    let service = service_with_limits(system, limits);
    result_of(&call(&service, "hello", None))
}

#[test]
fn hello_的能力里如实回报_background_raw() {
    assert!(
        hello(FakeSystem::new(), test_limits()).background_raw,
        "15.3.1 且开关开着"
    );
    assert!(
        !hello(FakeSystem::new().with_os_version("14.7.1"), test_limits()).background_raw,
        "低于 15"
    );
    assert!(
        !hello(
            FakeSystem::new(),
            Limits {
                background_raw: false,
                ..test_limits()
            }
        )
        .background_raw,
        "开关关掉"
    );
}
