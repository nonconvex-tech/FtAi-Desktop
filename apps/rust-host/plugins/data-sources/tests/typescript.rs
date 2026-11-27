//! 界面用的边界类型（设置页「数据源」、数据菜单与 `@` 联想、聊天里的 FTShare 限额提示）由这里生成，见 `ftai_ext::check_typescript`。

use ftai_ext::{TypeModule, check_typescript};
use ftai_plugin_data_sources::credentials::DataSourceCredentialsStatus;
use ftai_plugin_data_sources::ftshare_limit::{
    FtshareAuthMode, FtshareLimitKind, FtshareLimitNotice,
};
use ftai_plugin_data_sources::market::{
    DataSourceMarket, DataSourceMarketEntry, DataSourceMarketStatus, DataSourceMarketVersion,
};
use ftai_plugin_data_sources::packages::{
    DataSourceAuthDeclaration, DataSourceCatalogView, DataSourceEnablement, DataSourceSummary,
};
use ftai_plugin_data_sources::protocol::{DataSourceLocale, DataSourceSelection};

#[test]
fn generated_typescript_is_current() {
    check_typescript(
        "ftai-plugin-data-sources",
        "packages/client/app/src/client/types/host/data-sources.ts",
        TypeModule::default()
            .add::<DataSourceSummary>()
            .add::<DataSourceAuthDeclaration>()
            .add::<DataSourceLocale>()
            .add::<DataSourceCatalogView>()
            .add::<DataSourceEnablement>()
            .add::<DataSourceCredentialsStatus>()
            .add::<DataSourceMarket>()
            .add::<DataSourceMarketEntry>()
            .add::<DataSourceMarketVersion>()
            .add::<DataSourceMarketStatus>()
            .add::<DataSourceSelection>()
            .add::<FtshareLimitNotice>()
            .add::<FtshareLimitKind>()
            .add::<FtshareAuthMode>(),
    );
}
