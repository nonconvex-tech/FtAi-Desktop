//! 给界面的接口里能脱离宿主单测的部分。
//!
//! 设置页要显示三项系统权限的状态，缺哪一项就提示用户去开哪一项。宿主协议上的
//! `ftaiComputerUse` 方法（名单、停止、占用流）要真起插件框架才测得到，不在这里；
//! 占用与停止的语义在 `occupancy.rs`，名单的读写在 `grants.rs`。

use cu_protocol::PermissionsStatus;
use ftai_plugin_computer_use::system_permissions_value;
use serde_json::json;

#[test]
fn 系统权限状态按三项给出() {
    // 界面按这三个字段决定提示哪一项；字段名是给界面的契约，不能随手改。
    let value = system_permissions_value(&PermissionsStatus {
        accessibility: true,
        screen_recording: false,
        input_monitoring: false,
    });
    assert_eq!(
        value,
        json!({
            "accessibility": true,
            "screenRecording": false,
            "inputMonitoring": false,
        })
    );
}

#[test]
fn 三项权限都缺时都报_false() {
    let value = system_permissions_value(&PermissionsStatus {
        accessibility: false,
        screen_recording: false,
        input_monitoring: false,
    });
    assert_eq!(
        value,
        json!({
            "accessibility": false,
            "screenRecording": false,
            "inputMonitoring": false,
        })
    );
}
