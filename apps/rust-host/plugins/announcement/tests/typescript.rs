//! 界面一半（packages/plugins/announcement）用的边界类型由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_announcement::ReceiptAction;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-announcement",
        "packages/plugins/announcement/src/client/host-types.ts",
        TypeModule::default()
            .add::<ReceiptAction>()
            // 公告接口的原始响应，解析由界面做
            .add::<serde_json::Value>(),
    );
}
