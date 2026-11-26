//! 旧版的会话 goal（`~/.ftai/goals_1.sqlite` 的 `thread_goals`，一个 thread 最多一个；同 0.12 导入器的 `goals.ts`）。只导进行中的：
//! 暂停、受阻、超限与完成的新版没有对应的接续方式，不导入。

use std::collections::HashMap;

use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy_files::LegacyFiles;

pub const GOALS_PATH: &str = "goals_1.sqlite";

#[derive(Debug, Clone, PartialEq)]
pub struct LegacyGoal {
    pub thread_id: String,
    pub goal_id: String,
    pub objective: String,
    pub created_at: f64,
    pub updated_at: f64,
}

/// 读进行中的 goal：thread id（小写）→ goal。库不存在时为空，库已损坏时为 None；其他读不了的情况报错（会话这一类记为失败，下次
/// 再导）。
pub async fn read_active_goals(
    legacy: &LegacyFiles,
) -> Result<Option<HashMap<String, LegacyGoal>>, ImportError> {
    let rows = match legacy
        .query_rows(
            GOALS_PATH,
            "SELECT thread_id, goal_id, objective, created_at_ms, updated_at_ms FROM thread_goals WHERE status = 'active'",
        )
        .await
    {
        Ok(rows) => rows,
        // 损坏的库下次读还是坏的，照常报错的话会话这一类每次都失败、永远导不进来：只放弃 goal
        Err(error) if error.code == "legacy-malformed" => return Ok(None),
        Err(error) => return Err(error),
    };
    let mut goals = HashMap::new();
    for row in rows {
        let text = |key: &str| row.get(key).and_then(Value::as_str).map(str::to_owned);
        let (Some(thread_id), Some(goal_id), Some(objective)) =
            (text("thread_id"), text("goal_id"), text("objective"))
        else {
            continue;
        };
        // 同 JS 的 `Number(值)`：null 是 0，缺失是 NaN，字符串按数字读
        let number = |key: &str| match row.get(key) {
            Some(Value::Number(number)) => number.as_f64().unwrap_or(f64::NAN),
            Some(Value::Null) => 0.0,
            Some(Value::String(text)) if text.trim().is_empty() => 0.0,
            Some(Value::String(text)) => text.trim().parse().unwrap_or(f64::NAN),
            _ => f64::NAN,
        };
        goals.insert(
            thread_id.to_lowercase(),
            LegacyGoal {
                thread_id,
                goal_id,
                objective,
                created_at: number("created_at_ms"),
                updated_at: number("updated_at_ms"),
            },
        );
    }
    Ok(Some(goals))
}
