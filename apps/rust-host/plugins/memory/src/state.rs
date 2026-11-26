//! `FTAI_HOST_HOME/memories.json`：记忆开关、定期整理开关与各记忆库的整理计数（兼容 0.12 的 state.ts）。
//!
//! ```json
//! {
//!   "enabled": true,
//!   "autoConsolidate": true,
//!   "consolidation": {
//!     "<scope-key>": {
//!       "lastConsolidatedAt": 1730000000000,
//!       "writesSinceLastConsolidation": 3,
//!       "lastSummary": "..."
//!     }
//!   }
//! }
//! ```
//!
//! 没有这个文件或没写 `enabled` / `autoConsolidate` 时均为开着。写入只经本插件串行进行，每次先读再改，
//! 不认识的顶层键原样保留；文件读不了或写错时拒绝写入。

use std::collections::HashMap;
use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// `memories.json` 存在却读不了，或不是合法的 JSON 对象。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryStateError(pub String);

impl std::fmt::Display for MemoryStateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for MemoryStateError {}

/// 单个记忆库的整理统计，用于后台定期整理门禁。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScopeConsolidationStats {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_consolidated_at: Option<u64>,
    #[serde(default)]
    pub writes_since_last_consolidation: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_summary: Option<String>,
}

/// `memories.json` 中解析出的状态快照。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MemoryState {
    pub enabled: bool,
    pub auto_consolidate: bool,
    pub consolidation: HashMap<String, ScopeConsolidationStats>,
}

impl Default for MemoryState {
    fn default() -> Self {
        Self {
            enabled: true,
            auto_consolidate: true,
            consolidation: HashMap::new(),
        }
    }
}

fn read_raw(path: &Path) -> Result<Map<String, Value>, MemoryStateError> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => {
            return Err(MemoryStateError(format!(
                "cannot read {}: {error}",
                path.display()
            )));
        }
    };
    let value: Value = serde_json::from_str(&text).map_err(|error| {
        MemoryStateError(format!("{} is not valid JSON: {error}", path.display()))
    })?;
    let Value::Object(map) = value else {
        return Err(MemoryStateError(format!(
            "{} must contain a JSON object",
            path.display()
        )));
    };
    if map
        .get("enabled")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(MemoryStateError(format!(
            "{}: enabled must be a boolean",
            path.display()
        )));
    }
    if map
        .get("autoConsolidate")
        .is_some_and(|enabled| !enabled.is_boolean())
    {
        return Err(MemoryStateError(format!(
            "{}: autoConsolidate must be a boolean",
            path.display()
        )));
    }
    Ok(map)
}

fn write_raw(path: &Path, raw: &Map<String, Value>) -> anyhow::Result<()> {
    let text = format!("{}\n", serde_json::to_string_pretty(raw)?);
    write_file_atomic(
        path,
        text.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )?;
    Ok(())
}

fn parse_consolidation(raw: &Map<String, Value>) -> HashMap<String, ScopeConsolidationStats> {
    let Some(Value::Object(map)) = raw.get("consolidation") else {
        return HashMap::new();
    };
    map.iter()
        .filter_map(|(key, value)| {
            serde_json::from_value::<ScopeConsolidationStats>(value.clone())
                .ok()
                .map(|stats| (key.clone(), stats))
        })
        .collect()
}

/// 读完整记忆状态。
pub fn read_memory_state(path: &Path) -> Result<MemoryState, MemoryStateError> {
    let raw = read_raw(path)?;
    Ok(MemoryState {
        enabled: raw.get("enabled") != Some(&Value::Bool(false)),
        auto_consolidate: raw.get("autoConsolidate") != Some(&Value::Bool(false)),
        consolidation: parse_consolidation(&raw),
    })
}

/// 读开关。
pub fn read_memory_enabled(path: &Path) -> Result<bool, MemoryStateError> {
    Ok(read_memory_state(path)?.enabled)
}

/// 打开或关掉记忆。文件读不了时不写（[`MemoryStateError`]），写不进去时是其他错误。
pub fn write_memory_enabled(path: &Path, enabled: bool) -> anyhow::Result<()> {
    let mut raw = read_raw(path)?;
    if raw.get("enabled") == Some(&Value::Bool(enabled)) {
        return Ok(());
    }
    raw.insert("enabled".to_owned(), Value::Bool(enabled));
    write_raw(path, &raw)
}

/// 打开或关掉后台定期整理记忆。
pub fn write_auto_consolidate(path: &Path, enabled: bool) -> anyhow::Result<()> {
    let mut raw = read_raw(path)?;
    if raw.get("autoConsolidate") == Some(&Value::Bool(enabled)) {
        return Ok(());
    }
    raw.insert("autoConsolidate".to_owned(), Value::Bool(enabled));
    write_raw(path, &raw)
}

/// 记录某记忆库发生一次写入（用于统计距上次整理以来的变动次数）。
pub fn record_scope_write(path: &Path, scope_key: &str) -> anyhow::Result<ScopeConsolidationStats> {
    let mut raw = read_raw(path)?;
    let mut all = parse_consolidation(&raw);
    let entry = all.entry(scope_key.to_owned()).or_default();
    entry.writes_since_last_consolidation = entry.writes_since_last_consolidation.saturating_add(1);
    let updated = entry.clone();
    raw.insert("consolidation".to_owned(), serde_json::to_value(&all)?);
    write_raw(path, &raw)?;
    Ok(updated)
}

/// 记录某记忆库完成一次整理（清零变动计数，更新时间戳与摘要）。
pub fn record_scope_consolidated(
    path: &Path,
    scope_key: &str,
    now_ms: u64,
    summary: &str,
) -> anyhow::Result<ScopeConsolidationStats> {
    let mut raw = read_raw(path)?;
    let mut all = parse_consolidation(&raw);
    let entry = ScopeConsolidationStats {
        last_consolidated_at: Some(now_ms),
        writes_since_last_consolidation: 0,
        last_summary: (!summary.trim().is_empty()).then(|| summary.trim().to_owned()),
    };
    all.insert(scope_key.to_owned(), entry.clone());
    raw.insert("consolidation".to_owned(), serde_json::to_value(&all)?);
    write_raw(path, &raw)?;
    Ok(entry)
}
