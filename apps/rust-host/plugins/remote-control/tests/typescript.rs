//! 界面一半（packages/plugins/remote-control）与应用服务层用的边界类型由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_remote_control::controller::{
    ConnectEvent, Device, HostMethod, JoinEvent, JoinStart,
};
use ftai_plugin_remote_control::hub::ActiveConnection;
use ftai_plugin_remote_control::pairing::PairingAnswer;
use ftai_plugin_remote_control::peer::provider::PeerToolsState;
use ftai_plugin_remote_control::rpc::{HostInfo, PermissionMode};
use ftai_plugin_remote_control::service::{LocalDeviceInfo, RemoteControlState};
use ftai_plugin_remote_control::switch::PairingMode;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-remote-control",
        "packages/plugins/remote-control/src/client/host-types.ts",
        TypeModule::default()
            .add::<RemoteControlState>()
            .add::<LocalDeviceInfo>()
            .add::<ActiveConnection>()
            .add::<PermissionMode>()
            .add::<PairingMode>()
            .add::<PairingAnswer>()
            .add::<PeerToolsState>(),
    );
}

/// 控制端的类型给应用的服务层用（侧栏里的远程设备，services/rust/remote-devices.ts）。
#[test]
fn controller_typescript_is_current() {
    check_typescript(
        "ftai-plugin-remote-control",
        "packages/client/app/src/client/types/host/remote-control.ts",
        TypeModule::default()
            .add::<Device>()
            .add::<HostMethod>()
            .add::<HostInfo>()
            .add::<ConnectEvent>()
            .add::<JoinStart>()
            .add::<JoinEvent>(),
    );
}
