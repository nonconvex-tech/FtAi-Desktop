//! 界面用的边界类型（能力包管理与市场）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_packs::types::{
    PackEntry, PackEvent, PackInstallOptions, PackInstallResult, PackInstallSource,
    PackOfficialMarket,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-packs",
        "packages/client/app/src/client/types/host/packs.ts",
        TypeModule::default()
            .add::<PackEntry>()
            .add::<PackEvent>()
            .add::<PackInstallSource>()
            .add::<PackInstallOptions>()
            .add::<PackInstallResult>()
            .add::<PackOfficialMarket>(),
    );
}
