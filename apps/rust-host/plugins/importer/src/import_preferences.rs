//! 旧版偏好里新版要换个地方存的设置（同 0.12 导入器的 `import-preferences.ts`，读
//! `preferences.json`）。
//!
//! 正式版新旧两版读写同一个 `preferences.json`，语言、快捷键、侧栏外观、新会话的默认强度、权限与数据源勾选，新界面按同样的键
//! 直接读，不用导入；改了名的 `updater:*` 由主进程读偏好时复制。这里只导新版存在别处的：
//! - 默认模型：新版存在 profile 补丁的 `agent-default-model` 行（界面启动时取它作初始选择），旧版存在偏好的
//!   `provider:selected-provider`、`provider:selected-model`。新版里已经选过模型（这一行的配置里有值）时不覆盖，就此了结。
//! - 关掉的功能（`features:disabled`）：经插件管理停用对应的插件，与设置「功能」页的开关同一条路径。每个功能一个单元，做完记
//!   台账，用户之后在新版里重新打开的不会再被关掉。
//! - 远程控制没有单独的开关要导（同 main 的 `7231e066`）：插件启用即开启，是否可用看服务端白名单。
//! - 远程控制的「功能」开关（`feature:remote-control`）不建：Rust 宿主的远程控制是核心插件，没有「功能」页的开关。台账里没有
//!   这一项，有了开关之后照 0.12 补上。

use std::sync::Arc;

use ftai_plugin_host::SetEnabledError;
use ftai_profile::ProfilePatch;
use indexmap::IndexSet;
use serde_json::{Map, Value};

use crate::errors::ImportError;
use crate::legacy::js::trim;
use crate::legacy_files::LegacyFiles;
use crate::runner::{ImportStep, ImportUnit, UnitOutcome};
use crate::session_settings::model_selection;
use crate::targets::{Lookup, Plugins};

/// 默认模型在 profile 补丁里的行与包名（同 Agent 核心的 `DEFAULT_MODEL_ROW`、0.12 的 `DEFAULT_MODEL_NS`）。
pub const DEFAULT_MODEL_ROW: (&str, &str) = (
    "agent-default-model",
    "@deepseek-ai/dsh-agent-default-model",
);

/// 旧版的功能 id 到随应用分发的插件（0.12 是组合包里的行，见 `FEATURE_ROWS`）。`update`、`announcement` 不能关，`aiqa` 暂不
/// 迁移，都不在这里。
const FEATURE_PLUGINS: [(&str, &str); 3] = [
    ("feedback", "@ftai/plugin-feedback"),
    ("watchlist", "@ftai/plugin-watchlist"),
    ("terminal", "@ftai/plugin-terminal-controller"),
];

/// 旧提供方名称与模型对应的路由（[`crate::providers::route_of`]）。
pub type RouteOf = Arc<dyn Fn(&str, &str) -> Result<Option<String>, ImportError> + Send + Sync>;

/// 导入偏好用到的宿主服务。
#[derive(Clone)]
pub struct PreferenceTarget {
    pub profile: ProfilePatch,
    pub route_of: RouteOf,
    pub plugins: Lookup<dyn Plugins>,
}

fn text(value: Option<&Value>) -> &str {
    value.and_then(Value::as_str).map(trim).unwrap_or("")
}

/// 新版里选过默认模型。
const DEFAULT_MODEL_SET: &str = "default-model-set";

async fn import_default_model(
    target: &PreferenceTarget,
    prefs: &Map<String, Value>,
) -> Result<UnitOutcome, ImportError> {
    let name = text(prefs.get("provider:selected-provider"));
    let model = text(prefs.get("provider:selected-model"));
    let route = (target.route_of)(name, model)?;
    let Some(selection) = model_selection(
        route.as_deref(),
        Some(model),
        prefs.get("session:reasoning-effort"),
    ) else {
        return Ok(UnitOutcome::skipped("provider-unavailable"));
    };
    let (row, package) = DEFAULT_MODEL_ROW;
    let user = target
        .profile
        .config(row)
        .map_err(|error| ImportError::unexpected(format!("{error:#}")))?;
    if let Some(user) = user.filter(|user| user.get("provider").is_some()) {
        // 和要写的一样：上次写完还没记台账就退出了
        return Ok(
            if user.get("provider") == selection.get("provider")
                && user.get("model") == selection.get("model")
            {
                UnitOutcome::done()
            } else {
                UnitOutcome::skipped(DEFAULT_MODEL_SET)
            },
        );
    }
    target
        .profile
        .edit(row, package, |_| Ok(Some(selection)))
        .await
        .map_err(|error| ImportError::unexpected(format!("{error:#}")))?;
    Ok(UnitOutcome::done())
}

async fn disable_feature(
    target: &PreferenceTarget,
    plugin: &str,
) -> Result<UnitOutcome, ImportError> {
    let Some(plugins) = (target.plugins)() else {
        return Ok(UnitOutcome::skipped("plugin-manager-unavailable"));
    };
    // 已经关着时只是再记一次，重跑安全
    match plugins.set_enabled(plugin, false).await {
        Ok(()) => Ok(UnitOutcome::done()),
        // 开发中的插件（Agent 在对话里装的）不是旧版的功能，同没有这个插件
        Err(SetEnabledError::UnknownPlugin(_) | SetEnabledError::Developing(_)) => {
            Ok(UnitOutcome::skipped("plugin-unavailable"))
        }
        // 必达通道不能关；旧版的开关里没有它们，到这里只可能是对照表写错了
        Err(SetEnabledError::AlwaysOn(_)) => Ok(UnitOutcome::skipped("plugin-always-on")),
        Err(SetEnabledError::Unmanaged) => Ok(UnitOutcome::skipped("plugin-manager-unavailable")),
        Err(error @ SetEnabledError::Save(_)) => {
            Err(ImportError::new("plugin-disable-failed", error.to_string()))
        }
    }
}

pub fn preference_step(legacy: Arc<LegacyFiles>, target: PreferenceTarget) -> ImportStep {
    ImportStep::new("preference", move |_signal, _recorded| {
        let (legacy, target) = (legacy.clone(), target.clone());
        async move {
            let Some(prefs) = legacy.read_preferences().await? else {
                return Ok(Vec::new());
            };
            let prefs = Arc::new(prefs);
            let mut units = Vec::new();
            if !text(prefs.get("provider:selected-provider")).is_empty()
                && !text(prefs.get("provider:selected-model")).is_empty()
            {
                let (target, prefs) = (target.clone(), prefs.clone());
                units.push(
                    ImportUnit::new("default-model", move |_| async move {
                        import_default_model(&target, &prefs).await
                    })
                    .with_final_skip(DEFAULT_MODEL_SET),
                );
            }
            let disabled: IndexSet<&str> = prefs
                .get("features:disabled")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect();
            for feature in disabled {
                let Some((_, plugin)) = FEATURE_PLUGINS.iter().find(|(id, _)| *id == feature)
                else {
                    continue;
                };
                let target = target.clone();
                units.push(ImportUnit::new(
                    format!("feature:{feature}"),
                    move |_| async move { disable_feature(&target, plugin).await },
                ));
            }
            Ok(units)
        }
    })
}
