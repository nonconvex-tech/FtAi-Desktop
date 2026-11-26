//! 第三方提供方 → 模型路由（同 0.12 导入器的 `import-providers.ts`，读 `models.json`，换算见
//! [`crate::providers`]）。
//!
//! 一个提供方一个单元，按旧名称认（会话与默认模型按名称引用它）。经 providers 插件建路由，写法同新版设置页新建提供方：旧版的 key
//! 存进凭据服务，路由写进 profile 补丁的 llm-pi-ai 行；路由被拒时什么都不存（providers 插件写之前先按注册时的规则校验）。
//! - 可重入：路由 id 由旧名称算出，已经有这个 id 的路由说明上次写过（写完还没记台账就退出了），不再写。
//! - 新版里已有同名的提供方（用户自己先建了）时沿用它，不另建一个同名的，也不动它的 key。
//! - 托管模型扩展的预设条目不是普通路由，由对应扩展按需导入；同名的条目只认第一个（旧版按名称找提供方
//!   也是第一个）。

use std::sync::Arc;

use ftai_plugin_providers::CreateError;
use ftai_plugin_providers::profile::Profile;
use indexmap::IndexMap;
use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy::js::{str_of, trim};
use crate::legacy::models_file::read_legacy_providers;
use crate::legacy_files::LegacyFiles;
use crate::providers::{CustomRoute, plan_provider, provider_model_key};
use crate::runner::{IdMapping, ImportStep, ImportUnit, UnitOutcome};
use crate::targets::ProviderRoutes;

/// 建一条路由，返回实际用的路由 id（沿用同名的已有路由时是它的 id）。
async fn save_route(
    routes: &dyn ProviderRoutes,
    existing: &[(String, Profile)],
    route: &CustomRoute,
    api_key: Option<&str>,
) -> Result<String, ImportError> {
    if existing.iter().any(|(id, _)| *id == route.id) {
        return Ok(route.id.clone());
    }
    // 同新版设置页：显示名不能重复
    if let Some((id, _)) = existing
        .iter()
        .find(|(_, profile)| profile.display_name == route.profile.display_name)
    {
        return Ok(id.clone());
    }
    match routes.create(&route.id, &route.profile, api_key).await {
        // 已有这个 id：与上面读路由的那一刻之间别处刚写过，同样算写过
        Ok(()) | Err(CreateError::Exists) => Ok(route.id.clone()),
        // 写之前按注册时的规则校验（地址、协议、模型），被拒的原因在说明里
        Err(CreateError::Rejected(reason)) => Err(ImportError::new("provider-rejected", reason)),
        Err(error @ CreateError::Failed(_)) => Err(ImportError::unexpected(error)),
    }
}

async fn import_provider(
    routes: &dyn ProviderRoutes,
    name: &str,
    provider: &Value,
) -> Result<UnitOutcome, ImportError> {
    let plan = match plan_provider(name, provider) {
        Ok(plan) => plan,
        Err(reason) => return Ok(UnitOutcome::skipped(reason)),
    };
    let existing = routes
        .routes()
        .map_err(|error| ImportError::unexpected(format!("{error:#}")))?;
    let mut ids = Vec::new();
    for (index, route) in plan.routes.iter().enumerate() {
        let id = save_route(routes, &existing, route, plan.api_key.as_deref()).await?;
        if index == 0 {
            ids.push(IdMapping {
                kind: "provider".into(),
                old_id: name.to_owned(),
                new_id: id,
            });
        } else {
            ids.extend(route.profile.models.iter().map(|model| IdMapping {
                kind: "provider-model".into(),
                old_id: provider_model_key(name, &model.id),
                new_id: id.clone(),
            }));
        }
    }
    Ok(UnitOutcome::Done {
        ids,
        legacy: None,
        notes: Vec::new(),
    })
}

pub fn provider_step(legacy: Arc<LegacyFiles>, routes: Arc<dyn ProviderRoutes>) -> ImportStep {
    provider_step_with_managed_presets(legacy, routes, Vec::new())
}

pub fn provider_step_with_managed_presets(
    legacy: Arc<LegacyFiles>,
    routes: Arc<dyn ProviderRoutes>,
    managed_presets: Vec<String>,
) -> ImportStep {
    let managed_presets = Arc::new(managed_presets);
    ImportStep::new("provider", move |_signal, _recorded| {
        let (legacy, routes, managed_presets) =
            (legacy.clone(), routes.clone(), managed_presets.clone());
        async move {
            let mut units: IndexMap<String, Value> = IndexMap::new();
            for provider in read_legacy_providers(&legacy).await? {
                let name = trim(str_of(&provider, "name").unwrap_or(""));
                let is_managed = str_of(&provider, "presetId")
                    .is_some_and(|preset| managed_presets.iter().any(|id| id == preset));
                if name.is_empty() || is_managed || units.contains_key(name) {
                    continue;
                }
                units.insert(name.to_owned(), provider);
            }
            Ok(units
                .into_iter()
                .map(|(name, provider)| {
                    let routes = routes.clone();
                    ImportUnit::new(name.clone(), move |_| async move {
                        import_provider(routes.as_ref(), &name, &provider).await
                    })
                })
                .collect())
        }
    })
}
