//! 数据源的设置文件（`FTAI_HOST_HOME/data-sources.json`），两项：
//!
//! - **启用状态**：设置页级的源与一级分类开关，照 0.12 的 enablement.ts，宿主按它过滤，已安排的任务也遵守设置页的停用。
//!   记「被关掉的一级分类」而不是「打开的」：包更新新增的分类默认可见。
//! - **预装过的源**（docs/features/data-source-market.md 的「预装与自动更新」）：宿主预装过、或检查时已经装着的预装源。
//!   预装只装不在这里的源，所以用户卸载后不再装回。
//!
//! 文件还不存在时两项都从旧版主进程的偏好导入；文件里还没有预装这一项（旧版写的文件）时只导入这一项。之后只认设置文件。
//! 与 0.12 的差别：每次现读文件（不缓存，文件很小）。

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde_json::{Map, Value, json};

use crate::packages::DataSourceEnablement;
use crate::protocol::is_safe_source_id;

/// 旧版界面记启用状态的偏好键。
pub const LEGACY_ENABLEMENT_KEY: &str = "data-sources:enablement";
/// 旧版界面「首次使用自动装 ftshare」记下已装配过的源的偏好键：其中的源当作预装过。
pub const LEGACY_PROVISIONED_KEY: &str = "data-sources:provisioned";

pub type EnablementMap = Map<String, Value>;

/// 设置文件的内容。
struct Settings {
    enablement: EnablementMap,
    preinstalled: Vec<String>,
}

/// 只留形状正确的条目；坏条目丢弃（按默认启用）。
fn normalize(raw: Option<&Value>) -> EnablementMap {
    let mut map = EnablementMap::new();
    let Some(Value::Object(raw)) = raw else {
        return map;
    };
    for (source_id, value) in raw {
        let Some(enabled) = value.get("enabled").and_then(Value::as_bool) else {
            continue;
        };
        let mut disabled: Vec<String> = Vec::new();
        for id in value
            .get("disabledCategoryIds")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            if !disabled.iter().any(|seen| seen == id) {
                disabled.push(id.to_owned());
            }
        }
        map.insert(
            source_id.clone(),
            json!({ "enabled": enabled, "disabledCategoryIds": disabled }),
        );
    }
    map
}

/// 源 id 列表：只留合法的 id，去重，保持原顺序；不是数组时为空。
fn normalize_ids(raw: Option<&Value>) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for id in raw
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if is_safe_source_id(id) && !ids.iter().any(|seen| seen == id) {
            ids.push(id.to_owned());
        }
    }
    ids
}

/// 映射成按源查的表。
pub fn as_policy(map: &EnablementMap) -> HashMap<String, DataSourceEnablement> {
    map.iter()
        .filter_map(|(source_id, value)| {
            serde_json::from_value(value.clone())
                .ok()
                .map(|enablement| (source_id.clone(), enablement))
        })
        .collect()
}

pub struct SettingsStore {
    path: PathBuf,
    legacy_preferences: Option<PathBuf>,
    /// 读改写串行：两项在同一个文件里，任一项的写入都要基于另一项的最新值。
    queue: tokio::sync::Mutex<()>,
}

impl SettingsStore {
    pub fn new(path: PathBuf, legacy_preferences: Option<PathBuf>) -> SettingsStore {
        SettingsStore {
            path,
            legacy_preferences,
            queue: tokio::sync::Mutex::new(()),
        }
    }

    /// 全部源的启用状态（没有记录的源按启用）。
    pub async fn all(&self) -> EnablementMap {
        let _queue = self.queue.lock().await;
        self.load().enablement
    }

    /// 启用或停用一个源。
    pub async fn set_source_enabled(
        &self,
        source_id: &str,
        enabled: bool,
    ) -> std::io::Result<EnablementMap> {
        self.update(|settings| {
            let mut current = current(&settings.enablement, source_id);
            current["enabled"] = enabled.into();
            settings.enablement.insert(source_id.to_owned(), current);
        })
        .await
        .map(|settings| settings.enablement)
    }

    /// 启用或停用源里的一个一级分类。
    pub async fn set_category_enabled(
        &self,
        source_id: &str,
        category_id: &str,
        enabled: bool,
    ) -> std::io::Result<EnablementMap> {
        self.update(|settings| {
            let mut current = current(&settings.enablement, source_id);
            let mut disabled: Vec<String> =
                serde_json::from_value(current["disabledCategoryIds"].clone()).unwrap_or_default();
            disabled.retain(|id| id != category_id);
            if !enabled {
                disabled.push(category_id.to_owned());
            }
            current["disabledCategoryIds"] = json!(disabled);
            settings.enablement.insert(source_id.to_owned(), current);
        })
        .await
        .map(|settings| settings.enablement)
    }

    /// 预装过的源。
    pub async fn preinstalled(&self) -> Vec<String> {
        let _queue = self.queue.lock().await;
        self.load().preinstalled
    }

    /// 记下这些源预装过（已记过的不重复记）。
    pub async fn mark_preinstalled(&self, source_ids: &[String]) -> std::io::Result<()> {
        self.update(|settings| {
            for id in source_ids {
                if !settings.preinstalled.contains(id) {
                    settings.preinstalled.push(id.clone());
                }
            }
        })
        .await
        .map(drop)
    }

    async fn update(&self, change: impl FnOnce(&mut Settings)) -> std::io::Result<Settings> {
        let _queue = self.queue.lock().await;
        let mut settings = self.load();
        change(&mut settings);
        self.write(&settings)?;
        Ok(settings)
    }

    fn write(&self, settings: &Settings) -> std::io::Result<()> {
        let value = json!({
            "enablement": settings.enablement,
            "preinstalled": settings.preinstalled,
        });
        let text = format!(
            "{}\n",
            serde_json::to_string_pretty(&value).expect("serializable")
        );
        write_file_atomic(
            &self.path,
            text.as_bytes(),
            WriteOptions {
                mode: 0o600,
                dir_mode: None,
            },
        )
    }

    /// 读设置文件；文件还不存在、或还没有预装这一项时，从旧偏好导入缺的部分并写出。
    fn load(&self) -> Settings {
        let value = match std::fs::read_to_string(&self.path) {
            Ok(text) => match serde_json::from_str::<Value>(&text) {
                Ok(value) => value,
                Err(_) => {
                    tracing::warn!(
                        "ftai-data-sources: {} is unreadable; starting from the defaults",
                        self.path.display()
                    );
                    return defaults();
                }
            },
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Value::Null,
            Err(error) => {
                tracing::warn!(
                    "ftai-data-sources: {} is unreadable ({error}); starting from the defaults",
                    self.path.display()
                );
                return defaults();
            }
        };
        if value.get("preinstalled").is_some() {
            return Settings {
                enablement: normalize(value.get("enablement")),
                preinstalled: normalize_ids(value.get("preinstalled")),
            };
        }
        let legacy = legacy_preferences(self.legacy_preferences.as_deref());
        let enablement = if value.is_null() {
            normalize(legacy.get(LEGACY_ENABLEMENT_KEY))
        } else {
            normalize(value.get("enablement"))
        };
        let settings = Settings {
            enablement,
            preinstalled: normalize_ids(legacy.get(LEGACY_PROVISIONED_KEY)),
        };
        if let Err(error) = self.write(&settings) {
            tracing::warn!(
                "ftai-data-sources: writing {} failed: {error}",
                self.path.display()
            );
        }
        settings
    }
}

fn defaults() -> Settings {
    Settings {
        enablement: EnablementMap::new(),
        preinstalled: Vec::new(),
    }
}

fn current(map: &EnablementMap, source_id: &str) -> Value {
    map.get(source_id)
        .cloned()
        .unwrap_or_else(|| json!(DataSourceEnablement::default()))
}

/// 旧版主进程的偏好；没有或读不了时为空对象。
fn legacy_preferences(path: Option<&Path>) -> Value {
    let Some(path) = path else {
        return json!({});
    };
    match std::fs::read_to_string(path) {
        Ok(text) => serde_json::from_str::<Value>(&text).unwrap_or_else(|error| {
            tracing::warn!(
                "ftai-data-sources: cannot import from {}: {error}",
                path.display()
            );
            json!({})
        }),
        Err(error) => {
            if error.kind() != std::io::ErrorKind::NotFound {
                tracing::warn!(
                    "ftai-data-sources: cannot import from {}: {error}",
                    path.display()
                );
            }
            json!({})
        }
    }
}
