//! 界面用的边界类型（每轮改动的记录与两侧内容）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_workspace_changes::types::{
    WORKSPACE_CHANGES_RECORD, WorkspaceChangedFile, WorkspaceFileContents,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-workspace-changes",
        "packages/client/app/src/client/types/host/workspace-changes.ts",
        TypeModule::default()
            .constant("WORKSPACE_CHANGES_RECORD", WORKSPACE_CHANGES_RECORD)
            .add::<WorkspaceChangedFile>()
            .add::<WorkspaceFileContents>(),
    );
}
