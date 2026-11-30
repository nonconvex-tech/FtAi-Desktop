//! 能力包状态文件（`FTAI_HOST_HOME/packs.json`）：
//!
//! ```json
//! {
//!   "disabled": ["notion@market"],
//!   "preinstalled": ["notion"]
//! }
//! ```
//!
//! - `disabled` 保持与 `skills/src/state.rs` 完全一致的格式：默认都启用，只记停用的能力包 id；
//! - `preinstalled` 记录已经自动预装过（或检查时本机已有同名包）的能力包 `name`（合法段名，去重保序），
//!   卸载 `<name>@market` 时只从 `disabled` 清除、不从 `preinstalled` 删除，避免被后台重新装回；
//! - 写入串行由调用方持有队列锁保证，每次先读再改，不认识的顶层键原样保留；
//! - **安全守卫**：当 `packs.json` 存在但损坏或不可读时绝不覆写文件，读返回错误原因，写返回 [`StateWriteError::Unreadable`]。

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde_json::{Map, Value};

use crate::manifest::is_valid_segment;

/// 读出的能力包状态。
#[derive(Debug, Default)]
pub struct PacksState {
    pub disabled: BTreeSet<String>,
    pub preinstalled: Vec<String>,
    /// 文件存在却读不了或结构不合法时的原因。
    pub error: Option<String>,
}

/// 写状态失败：文件存在却读不了（拒绝覆写），或落盘失败。
#[derive(Debug)]
pub enum StateWriteError {
    Unreadable(String),
    Write(std::io::Error),
}

/// 读原始 JSON 对象；文件不存在时视为空对象，损坏或字段类型错误时返回错误原因。
fn read_raw(path: &Path) -> Result<Map<String, Value>, String> {
    let text = match std::fs::read_to_string(path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Map::new()),
        Err(error) => return Err(format!("cannot read {}: {error}", path.display())),
    };
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| format!("{} is not valid JSON: {error}", path.display()))?;
    let Value::Object(value) = value else {
        return Err(format!("{} must contain a JSON object", path.display()));
    };
    match value.get("disabled") {
        None => {}
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {}
        Some(_) => {
            return Err(format!(
                "{}: disabled must be an array of strings",
                path.display()
            ));
        }
    }
    match value.get("preinstalled") {
        None => {}
        Some(Value::Array(items)) if items.iter().all(Value::is_string) => {}
        Some(_) => {
            return Err(format!(
                "{}: preinstalled must be an array of strings",
                path.display()
            ));
        }
    }
    Ok(value)
}

fn disabled_of(raw: &Map<String, Value>) -> Vec<String> {
    raw.get("disabled")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

/// 提取 `preinstalled` 列表：只保留合法段名、去重并保持原有顺序。
fn preinstalled_of(raw: &Map<String, Value>) -> Vec<String> {
    let mut names = Vec::new();
    for name in raw
        .get("preinstalled")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if is_valid_segment(name) && !names.iter().any(|seen| seen == name) {
            names.push(name.to_owned());
        }
    }
    names
}

/// 读状态文件；文件读不了或损坏时返回 `error: Some(...)`，由调用方决定跳过预装或拒绝列表。
pub fn read_state(path: &Path) -> PacksState {
    match read_raw(path) {
        Ok(raw) => PacksState {
            disabled: disabled_of(&raw).into_iter().collect(),
            preinstalled: preinstalled_of(&raw),
            error: None,
        },
        Err(error) => PacksState {
            disabled: BTreeSet::new(),
            preinstalled: Vec::new(),
            error: Some(error),
        },
    }
}

fn write(path: &Path, raw: Map<String, Value>) -> Result<(), StateWriteError> {
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(&Value::Object(raw)).expect("serializable")
    );
    write_file_atomic(
        path,
        text.as_bytes(),
        WriteOptions {
            mode: 0o600,
            dir_mode: Some(0o700),
        },
    )
    .map_err(StateWriteError::Write)
}

/// 打开（从 `disabled` 移除）或关掉（加入 `disabled`）一个能力包；文件读不了时绝不覆写。
pub fn write_enabled(path: &Path, id: &str, enabled: bool) -> Result<(), StateWriteError> {
    let mut raw = read_raw(path).map_err(StateWriteError::Unreadable)?;
    let mut disabled: BTreeSet<String> = disabled_of(&raw).into_iter().collect();
    if enabled == !disabled.contains(id) {
        return Ok(());
    }
    if enabled {
        disabled.remove(id);
    } else {
        disabled.insert(id.to_owned());
    }
    raw.insert("disabled".into(), Value::from_iter(disabled));
    write(path, raw)
}

/// 批量追加记录为已预装的能力包名（仅收合法段名、去重保序）；保留 `disabled` 与其余顶层键，文件损坏时不覆写。
pub fn mark_preinstalled(path: &Path, names: &[String]) -> Result<(), StateWriteError> {
    let mut raw = read_raw(path).map_err(StateWriteError::Unreadable)?;
    let mut preinstalled = preinstalled_of(&raw);
    let mut changed = false;
    for name in names {
        if is_valid_segment(name) && !preinstalled.iter().any(|seen| seen == name) {
            preinstalled.push(name.clone());
            changed = true;
        }
    }
    if !changed {
        return Ok(());
    }
    raw.insert("preinstalled".into(), Value::from_iter(preinstalled));
    write(path, raw)
}
