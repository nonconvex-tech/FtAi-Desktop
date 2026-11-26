//! 设置页「管理记忆」：按作用域（账号全局或本机项目）列出、查看、删除与整理记忆
//! （宿主协议 `ftaiMemory.list`、`read`、`delete`、`clear`、`accountInfo`、
//! `previewConsolidation`、`applyConsolidation`、`cancelConsolidation`）。
//!
//! 项目由界面给出它的文件夹路径，按 [`crate::slug::memory_root`] 找到记忆目录；账号全局记忆按
//! [`crate::slug::account_memory_root`] 找到当前账号（未登录时落入 `local`）的目录。
//! 删除与整理经 [`crate::store::MemoryStore`] 写入，与模型的 `memory_write` 同一把锁；不受自动记忆开关影响。

use std::path::Path;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::format::IndexEntry;
use crate::store::{check_root, read_entries};

/// 记忆作用域：按项目隔离或按账号全局共享。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum MemoryScope {
    #[default]
    Project,
    Account,
}

/// 当前账号级全局记忆槽位信息，用于设置页展示来源与状态。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryAccountInfo {
    /// 目录槽位名（`local` 或 `u-<userId>`）。
    pub slot: String,
    /// 当前是否已登录 FtAi 账号（未登录时使用本地默认槽 `local`）。
    pub signed_in: bool,
}

/// 记忆索引里的一条。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryEntry {
    /// 文件名去掉 `.md`，查看与删除时用它指代这一条。
    pub name: String,
    pub title: String,
    pub description: String,
}

/// 一条记忆的正文：去掉文件开头的 YAML 头（名字、说明与类型已在列表里），超长时截断。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct MemoryContent {
    pub content: String,
    pub truncated: bool,
}

/// 整理预览中的一条新增或更新操作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationUpsertPreview {
    pub name: String,
    /// `"create"` 或 `"update"`。
    pub action: String,
    pub title: String,
    pub description: String,
    pub memory_type: String,
    pub content: String,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub how_to_apply: Option<String>,
}

/// 整理预览中的一条删除操作。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationDeletePreview {
    pub name: String,
    #[ts(optional)]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    pub reason: String,
}

/// 手动整理预览结果，供用户在设置页审阅后再确认应用。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationPreview {
    pub preview_id: String,
    pub scope: MemoryScope,
    pub summary: String,
    pub upserts: Vec<ConsolidationUpsertPreview>,
    pub deletes: Vec<ConsolidationDeletePreview>,
    pub unchanged_count: usize,
    pub has_changes: bool,
}

/// 应用整理方案后的结果统计。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ConsolidationApplyResult {
    pub created: usize,
    pub updated: usize,
    pub deleted: usize,
    pub summary: String,
}

impl From<IndexEntry> for MemoryEntry {
    fn from(entry: IndexEntry) -> Self {
        MemoryEntry {
            name: entry.name,
            title: entry.title,
            description: entry.description,
        }
    }
}

/// 一个记忆目录的索引；目录或索引还没有时为空。索引写坏了时报错（同 `memory_write`，不按目录猜）。
pub fn list(root: &Path) -> anyhow::Result<Vec<MemoryEntry>> {
    if !check_root(root)? {
        return Ok(Vec::new());
    }
    let (entries, _) = read_entries(root)?;
    Ok(entries.into_iter().map(MemoryEntry::from).collect())
}

/// 去掉 `---` 包起来的开头一段；没有这样的头（手改过的文件）时原样返回。
pub fn strip_front_matter(text: &str) -> &str {
    let Some(rest) = text.strip_prefix("---\n") else {
        return text;
    };
    match rest.find("\n---\n") {
        Some(end) => rest[end + "\n---\n".len()..].trim_start_matches('\n'),
        None => text,
    }
}
