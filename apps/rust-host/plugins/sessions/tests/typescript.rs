//! 界面用的边界类型（侧聊）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_sessions::side_chat::SideChat;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-sessions",
        "packages/client/app/src/client/types/host/sessions.ts",
        TypeModule::default().add::<SideChat>(),
    );
}
