//! 界面用的边界类型（导入进度、报告与旧版的本机状态）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_importer::types::{ImportReport, ImportStatus, ImportedLocalStates};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-importer",
        "packages/client/app/src/client/types/host/importer.ts",
        TypeModule::default()
            .add::<ImportStatus>()
            .add::<ImportReport>()
            .add::<ImportedLocalStates>(),
    );
}
