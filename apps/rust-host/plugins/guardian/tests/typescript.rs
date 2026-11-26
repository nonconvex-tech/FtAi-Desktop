//! 界面用到的取值（熔断中断一轮时记的取消原因）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_guardian::DENIAL_LIMIT_REASON;

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-guardian",
        "packages/client/app/src/client/types/host/guardian.ts",
        TypeModule::default().constant("DENIAL_LIMIT_REASON", DENIAL_LIMIT_REASON),
    );
}
