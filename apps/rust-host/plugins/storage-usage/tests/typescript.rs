//! 界面用的边界类型（设置页「存储空间」）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_storage_usage::CategoryUsage;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-storage-usage",
        "packages/client/app/src/client/types/host/storage-usage.ts",
        TypeModule::default().add::<CategoryUsage>(),
    );
}
