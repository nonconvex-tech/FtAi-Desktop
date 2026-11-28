//! 界面用的边界类型由这里生成，见 `ftai_ext::check_typescript`：设置「功能与插件」页的凭据访问与插件权限（含按插件的授权与等用户答的授权请求），受管控功能的远程可用性，
//! 插件市场（含批量安装的结果）与插件下载源，以及各插件在本机的缓存与数据。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_host::credentials::{CredentialAccessEntry, CredentialAccessSnapshot};
use ftai_plugin_host::{
    BatchInstallFailure, BatchInstallResult, FeatureAvailability, GrantAnswer, GrantRequest,
    MarketCategory, MarketLocalized, MarketOrigin, MarketPlugin, MarketStatus, MarketVersion,
    PluginGrant, PluginMarket, PluginRegistry, PluginStorage, PluginTrust, PublishedPlugin,
    StorageOwner,
};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-host",
        "packages/client/app/src/client/types/host/plugin-credentials.ts",
        TypeModule::default()
            .add::<CredentialAccessEntry>()
            .add::<CredentialAccessSnapshot>(),
    );
    check_typescript(
        "ftai-plugin-host",
        "packages/client/app/src/client/types/host/plugin-trust.ts",
        TypeModule::default()
            .add::<PluginGrant>()
            .add::<PluginTrust>()
            .add::<GrantRequest>()
            .add::<GrantAnswer>(),
    );
    check_typescript(
        "ftai-plugin-host",
        "packages/client/app/src/client/types/host/feature-availability.ts",
        TypeModule::default().add::<FeatureAvailability>(),
    );
    check_typescript(
        "ftai-plugin-host",
        "packages/client/app/src/client/types/host/plugin-market.ts",
        TypeModule::default()
            .add::<MarketLocalized>()
            .add::<MarketCategory>()
            .add::<MarketVersion>()
            .add::<MarketStatus>()
            .add::<MarketOrigin>()
            .add::<MarketPlugin>()
            .add::<PluginMarket>()
            .add::<PluginRegistry>()
            .add::<PublishedPlugin>()
            .add::<BatchInstallFailure>()
            .add::<BatchInstallResult>(),
    );
    check_typescript(
        "ftai-plugin-host",
        "packages/client/app/src/client/types/host/plugin-storage.ts",
        TypeModule::default()
            .add::<StorageOwner>()
            .add::<PluginStorage>(),
    );
}
