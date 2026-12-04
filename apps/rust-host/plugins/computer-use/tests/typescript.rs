//! 界面一半（packages/plugins/computer-use）用的画中画边界类型由这里生成，见 `ftai_ext::check_typescript`。
//! 改了类型之后运行 `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-computer-use --test typescript`。
//!
//! 这一批之前的 `ftaiComputerUse` 方法（名单、权限、本对话授权）仍是界面一半手写的类型（`host-remote.ts`），不在这里。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_computer_use::cursor_setting::CursorSetting;
use ftai_plugin_computer_use::occupancy::{InUse, UsedApp};
use ftai_plugin_computer_use::views::{
    FocusWindowParams, FrameItem, FramesParams, ViewCard, ViewCursor, ViewsParams,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-computer-use",
        "packages/plugins/computer-use/src/client/host-types.ts",
        TypeModule::default()
            .add::<ViewCursor>()
            .add::<ViewCard>()
            .add::<ViewsParams>()
            .add::<FramesParams>()
            .add::<FrameItem>()
            .add::<FocusWindowParams>()
            .add::<CursorSetting>()
            .add::<UsedApp>()
            .add::<InUse>(),
    );
}
