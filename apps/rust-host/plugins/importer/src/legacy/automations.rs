//! 旧版的定时任务（`~/.ftai/desktop/automations.json`，同 0.12 导入器的 `legacy/automations.ts`，main 的
//! `src/types/automation.ts`）：版本 1 只能挂到已有会话，版本 2 的目标是已有会话或「每次新开会话」。运行记录与通知设置不导入，
//! 这里不读。
//!
//! 文件不是认得的形状时旧版整个列表读不出来，这里同样报错、整类记为失败；单个任务缺字段的跳过（旧版也显示不出来）。

use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy::js::{is_record, str_of};
use crate::legacy_files::LegacyFiles;

#[derive(Debug, Clone, PartialEq)]
pub enum LegacyAutomationTarget {
    ExistingChat {
        session_id: String,
    },
    NewChat {
        project_id: Option<String>,
        provider_name: String,
        model: String,
        /// 原样（旧版可能没写或写了别的类型），换成模型选择时再核对。
        reasoning_effort: Option<Value>,
    },
}

#[derive(Debug, Clone, PartialEq)]
pub struct LegacyAutomation {
    pub id: String,
    pub name: String,
    pub prompt: String,
    pub target: LegacyAutomationTarget,
    pub rrule: String,
    pub timezone: String,
    pub paused: bool,
    /// 建立时间（毫秒）；「每次新开会话」的任务用它作承载会话的创建时间。旧文件里没有时为 0。
    pub created_at: u64,
}

const PATH: &str = "desktop/automations.json";

/// JS 的 `Number.MAX_SAFE_INTEGER`。
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

fn target_of(entry: &Value) -> Option<LegacyAutomationTarget> {
    // 版本 1 只记目标会话
    if let Some(session_id) = str_of(entry, "targetSessionId") {
        return Some(LegacyAutomationTarget::ExistingChat {
            session_id: session_id.to_owned(),
        });
    }
    let target = entry
        .get("target")
        .filter(|target| is_record(Some(target)))?;
    match str_of(target, "kind") {
        Some("existing_chat") => Some(LegacyAutomationTarget::ExistingChat {
            session_id: str_of(target, "sessionId")?.to_owned(),
        }),
        Some("new_chat") => Some(LegacyAutomationTarget::NewChat {
            project_id: str_of(target, "projectId").map(str::to_owned),
            provider_name: str_of(target, "providerName")?.to_owned(),
            model: str_of(target, "model")?.to_owned(),
            reasoning_effort: target.get("reasoningEffort").cloned(),
        }),
        _ => None,
    }
}

fn automation_of(entry: &Value) -> Option<LegacyAutomation> {
    let text = |key: &str| str_of(entry, key).map(str::to_owned);
    let created_at = entry
        .get("createdAt")
        .and_then(Value::as_f64)
        .filter(|value| value.fract() == 0.0 && (0.0..=MAX_SAFE_INTEGER).contains(value))
        .map_or(0, |value| value as u64);
    Some(LegacyAutomation {
        target: target_of(entry)?,
        id: text("id")?,
        name: text("name")?,
        prompt: text("prompt")?,
        rrule: text("rrule")?,
        timezone: text("timezone")?,
        paused: str_of(entry, "status") == Some("paused"),
        created_at,
    })
}

/// 读旧版的定时任务，顺序同文件；文件不存在时为空。
pub async fn read_legacy_automations(
    legacy: &LegacyFiles,
) -> Result<Vec<LegacyAutomation>, ImportError> {
    let Some(value) = legacy.read_json(PATH).await? else {
        return Ok(Vec::new());
    };
    let version = value.get("version").and_then(Value::as_f64);
    let automations = match value.get("automations") {
        Some(Value::Array(automations)) if version == Some(1.0) || version == Some(2.0) => {
            automations
        }
        _ => {
            return Err(ImportError::new(
                "legacy-malformed",
                format!("{PATH} is not a version 1 or 2 automation list"),
            ));
        }
    };
    Ok(automations.iter().filter_map(automation_of).collect())
}
