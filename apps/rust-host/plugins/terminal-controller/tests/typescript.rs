//! 界面一半（packages/plugins/terminal-controller）用的边界类型由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_terminal_controller::types::{
    TerminalCreateRequest, TerminalEnvironment, TerminalFrame, TerminalRetentionFrame,
    TerminalShell, WebTerminalInfo,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-terminal-controller",
        "packages/plugins/terminal-controller/src/client/host-types.ts",
        TypeModule::default()
            .add::<TerminalShell>()
            .add::<TerminalEnvironment>()
            .add::<WebTerminalInfo>()
            .add::<TerminalCreateRequest>()
            .add::<TerminalFrame>()
            .add::<TerminalRetentionFrame>(),
    );
}
