//! 界面用的边界类型（设置页「管理记忆」的列表、正文、账号槽位与整理预览）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_memory::manage::{
    ConsolidationApplyResult, ConsolidationDeletePreview, ConsolidationPreview,
    ConsolidationUpsertPreview, MemoryAccountInfo, MemoryContent, MemoryEntry, MemoryScope,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-memory",
        "packages/client/app/src/client/types/host/memory.ts",
        TypeModule::default()
            .add::<MemoryScope>()
            .add::<MemoryAccountInfo>()
            .add::<MemoryEntry>()
            .add::<MemoryContent>()
            .add::<ConsolidationUpsertPreview>()
            .add::<ConsolidationDeletePreview>()
            .add::<ConsolidationPreview>()
            .add::<ConsolidationApplyResult>(),
    );
}
