//! 存储用量（remote 命名空间 `storageUsage`）：设置页「存储空间」各类数据在本机占了多少（docs/features/storage-usage.md）。
//!
//! 每一类是哪些目录由组合给出（宿主的 `storage_usage`），本插件不认识任何具体目录，只按 [`measure`] 统计。只读，不删任何东西。
//!
//! 界面用的类型由 tests/typescript.rs 生成。

mod measure;

use std::path::PathBuf;
use std::sync::Arc;

use ftai_framework::{Context, PluginSpec};
use ftai_remote::{REMOTE, RemoteError};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

pub use measure::{measure, measure_paths};

/// 核心的一类，名称由界面翻译。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(rename_all = "camelCase")]
#[ts(rename = "StorageCoreCategory")]
pub enum CoreCategory {
    Sessions,
    Attachments,
    Worktrees,
    Plugins,
    Capabilities,
    DataSources,
    Browser,
    Cache,
    Logs,
    Other,
}

/// 一类数据归谁：核心的，或一方功能插件的（名称取「功能与插件」页那一行）。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize, TS)]
#[serde(tag = "kind", rename_all = "camelCase")]
#[ts(rename = "StorageCategory")]
pub enum Category {
    Core {
        id: CoreCategory,
    },
    /// `plugin` 是插件的包名。
    Feature {
        plugin: String,
    },
}

/// 组合给出的一类与它的位置。
#[derive(Debug, Clone, Deserialize)]
pub struct CategoryPaths {
    #[serde(flatten)]
    pub category: Category,
    pub paths: Vec<PathBuf>,
}

#[derive(Debug, Default, Deserialize)]
pub struct Config {
    #[serde(default)]
    pub categories: Vec<CategoryPaths>,
}

/// 一类数据的用量。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[ts(rename = "StorageCategoryUsage")]
pub struct CategoryUsage {
    #[serde(flatten)]
    #[ts(flatten)]
    pub category: Category,
    /// 其中文件的逻辑大小之和（字节）。
    #[ts(type = "number")]
    pub bytes: u64,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("storage-usage", |ctx: Context, config: Config| async move {
        let remote = ctx
            .get(REMOTE)
            .ok_or_else(|| anyhow::anyhow!("remote is not provided"))?;
        let categories = Arc::new(config.categories);
        remote.call(&ctx, "storageUsage.measure", move |(): ()| {
            let categories = categories.clone();
            async move {
                // 工作树里的 node_modules 可能有几十万个文件，遍历放到阻塞线程上，不占宿主的异步线程
                tokio::task::spawn_blocking(move || measure(&categories))
                    .await
                    .map_err(|error| RemoteError::new("storage-usage/failed", error.to_string()))
            }
        })?;
        Ok(())
    })
    .inject(&[REMOTE.name()])
}
