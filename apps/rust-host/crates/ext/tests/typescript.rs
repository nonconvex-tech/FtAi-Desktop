//! 三端共用的失败分类由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_remote::{AppError, Diagnostic, ErrorCategory, UserAction};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-ext",
        "packages/shared/errors/types.ts",
        TypeModule::default()
            .add::<ErrorCategory>()
            .add::<UserAction>()
            .add::<Diagnostic>()
            .add::<AppError>(),
    );
}
