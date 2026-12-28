//! 界面用的边界类型（凭据存不存得下）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_credentials_keyring::store::{Impact, StoreState};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-credentials-keyring",
        "packages/client/app/src/client/types/host/credential-store.ts",
        TypeModule::default().add::<StoreState>().add::<Impact>(),
    );
}
