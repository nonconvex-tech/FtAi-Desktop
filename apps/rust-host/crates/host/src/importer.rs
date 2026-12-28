//! 旧版数据导入在宿主里的组合（对应 0.12 组合包的 `ftai-legacy-desktop`、`ftai-importer` 两行）：
//!
//! - 打包版默认组合（[`crate::install::Install::importer`]）：开发版的 `FTAI_HOME` 是开发者本机真实的 `~/.ftai`，默认不导，
//!   要导时在启动环境里设 `FTAI_IMPORTER=1`。
//! - 旧登录令牌只有桌面端主进程读得到，经父子通道代读（[`MainProcessLegacyDesktop`]）。
use ftai_plugin_importer::targets::LegacyDesktop;
use futures::future::BoxFuture;
use serde_json::{Value, json};

/// 主进程代读的旧版本机数据。
pub struct MainProcessLegacyDesktop;

impl LegacyDesktop for MainProcessLegacyDesktop {
    fn read_user_token(&self) -> BoxFuture<'_, anyhow::Result<Option<String>>> {
        Box::pin(async {
            let token = crate::broker::request("legacy.userToken", Value::Null).await?;
            Ok(serde_json::from_value(token)?)
        })
    }
}

/// 组合里的导入器一行；不导入时为 None。
pub fn composition(paths: &crate::Paths) -> Option<(&'static str, Value)> {
    if !paths.install.importer() {
        return None;
    }
    Some((
        "importer",
        json!({
            "home": paths.data_home,
            "ftaiHome": paths.ftai_home,
            // 旧版主进程的偏好，在桌面端的 userData 里
            "preferencesFile": paths.install.preferences_file(),
        }),
    ))
}
