//! 给 TS 插件的 `loader`（0.12 的 `ctx.loader`）：FtAi 没有条目树，cordis loader 的 `create`、`remove`、`update`、`import`、`resolve` 没有对应，
//! 只开放开关，走插件页同一条路径（[`TsPlugins::set_enabled`]）。放开给第三方：必达通道之外都能停能开，持久；宿主日志记下谁动了谁。

use std::sync::{Arc, Weak};

use ftai_ext::{ApiError, Caller, LOADER_API, LoaderApi, LoaderEntry};
use ftai_framework::Context;
use futures::future::BoxFuture;

use crate::TsPlugins;
use crate::packages::SetEnabledError;

pub(crate) fn provide(ctx: &Context, service: &Arc<TsPlugins>) -> anyhow::Result<()> {
    ctx.provide(
        LOADER_API,
        Arc::new(Loader {
            plugins: Arc::downgrade(service),
            ctx: ctx.clone(),
        }) as Arc<dyn LoaderApi>,
    )?;
    Ok(())
}

struct Loader {
    plugins: Weak<TsPlugins>,
    /// 开关另起的任务挂在这里：调用方（可能正被停用）撤销了也要做完。
    ctx: Context,
}

impl Loader {
    fn plugins(&self) -> anyhow::Result<Arc<TsPlugins>> {
        self.plugins
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the plugin process supervisor is gone"))
    }
}

fn rejected(error: SetEnabledError) -> anyhow::Error {
    let message = error.to_string();
    let code = match error {
        SetEnabledError::UnknownPlugin(_) => "unknown_plugin",
        SetEnabledError::AlwaysOn(_) => "always_on",
        SetEnabledError::Developing(_) => "plugin_developing",
        SetEnabledError::Unmanaged => "unmanaged",
        SetEnabledError::Save(_) => "failed",
    };
    ApiError::new(code, message).into()
}

impl LoaderApi for Loader {
    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<LoaderEntry>>> {
        let plugins = self.plugins();
        Box::pin(async move {
            Ok(plugins?
                .plugins()
                .into_iter()
                .map(|plugin| LoaderEntry {
                    name: plugin.name,
                    enabled: !plugin.disabled,
                    always_on: plugin.always_on,
                    first_party: plugin.first_party,
                    version: plugin.version,
                })
                .collect())
        })
    }

    /// 先答复再做。不这样会锁死：停用要等插件的撤销（`plugins.disable` 等 fiber 的 dispose），而撤销可能正等着这次调用——插件停自己时
    /// 它在 `apply` 或工具体里等答复，撤销清理里调开关时还要排 `busy` 锁，那把锁正被这次停用拿着。所以这里只查能不能做，真正的开关另起任务。
    fn set_enabled(
        &self,
        caller: &Caller,
        name: String,
        enabled: bool,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        let (plugins, ctx) = (self.plugins(), self.ctx.clone());
        let caller = caller.plugin.clone();
        Box::pin(async move {
            let plugins = plugins?;
            plugins.check_switch(&name, enabled).map_err(rejected)?;
            tracing::info!(
                ?caller,
                plugin = name,
                enabled,
                "a plugin switched a plugin"
            );
            ctx.spawn(async move {
                if let Err(error) = plugins.set_enabled(&name, enabled).await {
                    tracing::warn!(
                        ?caller,
                        plugin = name,
                        enabled,
                        "switching a plugin failed: {error}"
                    );
                }
            });
            Ok(())
        })
    }
}
