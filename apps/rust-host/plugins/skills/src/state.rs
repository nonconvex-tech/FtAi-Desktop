//! 开关文件：用户关掉的条目，`FTAI_HOST_HOME/skills.json`（Skill，照 0.12 的 state.ts）与 `FTAI_HOST_HOME/packs.json`（能力包）同一种格式。
//!
//! ```json
//! { "disabled": ["/Users/me/.ftai/skills/foo/SKILL.md", "builtin:skill-creator"] }
//! ```
//!
//! 默认都开着，只记关掉的（同旧版：打开就是删掉那一条）。写入只经本插件串行进行，每次先读再改，不认识的顶层键原样保留。
//! 文件读不了或不是合法 JSON 时按「没有关掉的」读，拒绝写入，免得覆盖用户手改的内容。

use std::collections::BTreeSet;
use std::io::ErrorKind;
use std::path::Path;

use ftai_atomic_write::{WriteOptions, write_file_atomic};
use serde_json::{Map, Value};

/// 读出的开关状态。
#[derive(Debug, Default)]
pub struct DisabledState {
    pub disabled: BTreeSet<String>,
    /// 文件存在却读不了时的原因。
    pub error: Option<String>,
}

/// 写开关失败：文件存在却读不了（不写），或写不进去。
#[derive(Debug)]
pub enum StateWriteError {
    Unreadable(String),
    Write(std::io::Error),
}

/// 文件存在却读不了，或不是合法的 JSON 对象。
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

/// 读开关状态；读不了时按全部开着，原因在 `error`。
pub fn read_disabled(path: &Path) -> DisabledState {
    match read_raw(path) {
        Ok(raw) => DisabledState {
            disabled: disabled_of(&raw).into_iter().collect(),
            error: None,
        },
        Err(error) => DisabledState {
            disabled: BTreeSet::new(),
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

/// 打开（去掉这一条）或关掉（加上）一项；文件读不了时不写。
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
    // 已有的键留在原位（同 `{ ...raw, disabled }`），排序同 0.12 的 `.sort()`
    raw.insert("disabled".into(), Value::from_iter(disabled));
    write(path, raw)
}

/// 去掉一组开关记录（卸载能力包时清掉它的 Skill 的记录）；文件读不了时不写。
pub fn forget_ids(path: &Path, matches: impl Fn(&str) -> bool) -> Result<(), StateWriteError> {
    let mut raw = read_raw(path).map_err(StateWriteError::Unreadable)?;
    let disabled = disabled_of(&raw);
    let kept: Vec<String> = disabled.iter().filter(|id| !matches(id)).cloned().collect();
    if kept.len() == disabled.len() {
        return Ok(());
    }
    raw.insert("disabled".into(), Value::from_iter(kept));
    write(path, raw)
}
