//! 界面用的边界类型（账号与埋点）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_ftai_account::types::{
    AccountState, CreditOverviewQuery, CreditRecordsQuery, FtaiUser, SignInStart,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-ftai-account",
        "packages/client/app/src/client/types/host/ftai-account.ts",
        TypeModule::default()
            .add::<AccountState>()
            .add::<CreditOverviewQuery>()
            .add::<CreditRecordsQuery>()
            .add::<FtaiUser>()
            .add::<SignInStart>()
            // 额度、套餐等原样交给界面校验的服务端响应
            .add::<serde_json::Value>(),
    );
}
