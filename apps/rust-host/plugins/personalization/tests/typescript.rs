//! 界面用的边界类型（回复风格的设置与个人说明）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_personalization::instructions::UserInstructions;
use ftai_plugin_personalization::settings::{BaseStyle, Personalization, TraitLevel};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-personalization",
        "packages/client/app/src/client/types/host/personalization.ts",
        TypeModule::default()
            .add::<BaseStyle>()
            .add::<TraitLevel>()
            .add::<Personalization>()
            .add::<UserInstructions>(),
    );
}
