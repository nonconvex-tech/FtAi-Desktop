//! 修改任务的名字、指令与时间（0.12 的 update.ts）：先核对调用方看到的整份记录，再按改动算新记录，不碰会话。
//! 只改名字或指令时不重算目标；时间改成与现在等价的规则时也不重算（时区按是不是同一个时区比，别名也算）。

use serde_json::Value;

use crate::rules::{
    self, Rule, RunChange, ScheduleError, ScheduleRecord, canonicalize_cron_expression,
    decode_stored_title, js_trim, parse_at_input, parse_cron_input, parse_daily_input,
    parse_weekly_input, schedule_title,
};
use crate::time::same_zone;
use crate::types::{ScheduleMissCode, ScheduleToolError, ScheduleUpdateResult};

/// 一次修改的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum UpdateOutcome {
    /// 新记录；`updated` 为 false 时记录与原来的完全相同（什么都没改）。
    Record {
        updated: bool,
        record: ScheduleRecord,
    },
    /// 没改成：找不到（`schedule_not_found`）、已结束（`schedule_ended`）或调用方看到的记录已经不是现在的
    /// （`schedule_conflict`）。
    Miss(ScheduleMissCode),
    /// 输入不对（`{code, message}`，同模型工具的错误）。
    Invalid { code: &'static str, message: String },
}

impl UpdateOutcome {
    /// 宿主协议上的结果（0.12 的 `ScheduleUpdateResult`），`id` 是改的那个任务。
    pub fn into_result(self, id: &str) -> ScheduleUpdateResult {
        let id = id.to_owned();
        match self {
            UpdateOutcome::Record { updated, record } => ScheduleUpdateResult::Record {
                id,
                updated,
                record,
            },
            UpdateOutcome::Miss(code) => ScheduleUpdateResult::Miss {
                id,
                updated: false,
                code,
            },
            UpdateOutcome::Invalid { code, message } => {
                ScheduleUpdateResult::Invalid(ScheduleToolError { code, message })
            }
        }
    }
}

/// 改成的时间规则：恰好 `kind` 加上与它对应的那个选择器。
fn timing_selector(kind: &str) -> Option<&'static str> {
    match kind {
        "at" => Some("at"),
        "every" => Some("every_seconds"),
        "daily" => Some("daily"),
        "weekly" => Some("weekly"),
        "cron" => Some("cron"),
        _ => None,
    }
}

fn validate_change(value: &Value) -> rules::Result<(&str, &Value)> {
    let Some(change) = value.as_object() else {
        return Err(ScheduleError::input(
            "invalid_rule",
            "Timing change must be an object with exactly one supported timing selector.",
        ));
    };
    let kind = change
        .get("kind")
        .and_then(Value::as_str)
        .unwrap_or_default();
    match timing_selector(kind) {
        Some(selector) if change.len() == 2 && change.contains_key(selector) => {
            Ok((kind, &change[selector]))
        }
        _ => Err(ScheduleError::input(
            "invalid_rule",
            "Timing change must contain exactly kind and its matching timing selector.",
        )),
    }
}

/// 换上名字与指令，规则与目标不动；两样都没变时原样返回（`false`）。
fn with_content(current: &ScheduleRecord, title: String, prompt: String) -> (bool, ScheduleRecord) {
    if title == current.title && prompt == current.prompt {
        return (false, current.clone());
    }
    let record = ScheduleRecord {
        title,
        prompt,
        ..current.clone()
    };
    (true, record)
}

/// 按改动算新记录：规则与现在等价时只换名字与指令，否则像新建一样从 `now` 算目标（种类可以变）。
fn changed_record(
    current: &ScheduleRecord,
    title: String,
    prompt: String,
    change: Option<&Value>,
    now: i64,
) -> rules::Result<(bool, ScheduleRecord)> {
    let Some(change) = change else {
        return Ok(with_content(current, title, prompt));
    };
    let (kind, selector) = validate_change(change)?;
    let id = current.id.as_str();
    let record = match kind {
        "at" => {
            if matches!(current.rule, Rule::After { .. } | Rule::At)
                && parse_at_input(selector)? == current.scheduled_ms()
            {
                return Ok(with_content(current, title, prompt));
            }
            rules::create_at(id, &prompt, selector, now, &title)?
        }
        "every" => {
            let seconds = selector.as_f64().unwrap_or(f64::NAN);
            if let Rule::Every { every_seconds } = current.rule
                && seconds == every_seconds as f64
            {
                return Ok(with_content(current, title, prompt));
            }
            rules::create_every(id, &prompt, seconds, now, &title)?
        }
        "daily" => {
            if let Rule::Daily { time, time_zone } = &current.rule {
                let (new_time, new_zone) = parse_daily_input(selector)?;
                if &new_time == time && same_zone(&new_zone, time_zone) {
                    return Ok(with_content(current, title, prompt));
                }
            }
            rules::create_daily(id, &prompt, selector, now, &title)?
        }
        "weekly" => {
            if let Rule::Weekly {
                time,
                time_zone,
                weekdays,
            } = &current.rule
            {
                let (new_time, new_zone, new_weekdays) = parse_weekly_input(selector)?;
                if &new_time == time && same_zone(&new_zone, time_zone) && &new_weekdays == weekdays
                {
                    return Ok(with_content(current, title, prompt));
                }
            }
            rules::create_weekly(id, &prompt, selector, now, &title)?
        }
        _ => {
            if let Rule::Cron {
                expression,
                time_zone,
            } = &current.rule
            {
                let (new_expression, new_zone) = parse_cron_input(selector)?;
                if new_expression == canonicalize_cron_expression(expression)?
                    && same_zone(&new_zone, time_zone)
                {
                    return Ok(with_content(current, title, prompt));
                }
            }
            rules::create_cron(id, &prompt, selector, now, &title)?
        }
    };
    Ok((true, record))
}

/// 新的名字、指令（`None` 是没给，保留原来的）。值不是字符串时与空串同样处理（0.12 按「必填」报错）。
#[derive(Debug, Clone, Default)]
pub struct Content<'a> {
    pub title: Option<&'a Value>,
    pub prompt: Option<&'a Value>,
    pub run: RunChange,
}

/// 核对 `expected` 与现在的记录，按改动算出结果（0.12 的 `resolveScheduleUpdate`）。数据错误（现在的记录本身坏了）
/// 原样返回给调用方，不当作输入错误。
pub fn resolve_update(
    current: &ScheduleRecord,
    expected: &Value,
    change: Option<&Value>,
    now: i64,
    content: Content<'_>,
) -> Result<UpdateOutcome, ScheduleError> {
    let Ok(decoded) = ScheduleRecord::decode(expected) else {
        return Ok(UpdateOutcome::Invalid {
            code: "invalid_rule",
            message: "expected must be a complete valid Schedule record.".into(),
        });
    };
    if &decoded != current {
        return Ok(UpdateOutcome::Miss(ScheduleMissCode::ScheduleConflict));
    }
    let resolved = (|| {
        let title = match content.title {
            None => decode_stored_title(Some(&Value::String(current.title.clone())))?,
            Some(title) => schedule_title(title.as_str().unwrap_or_default())?,
        };
        let prompt = match content.prompt {
            None => current.prompt.clone(),
            Some(prompt) => {
                let prompt = js_trim(prompt.as_str().unwrap_or_default());
                if prompt.is_empty() {
                    return Err(ScheduleError::input(
                        "invalid_prompt",
                        "prompt must be non-empty after trimming.",
                    ));
                }
                prompt.to_owned()
            }
        };
        changed_record(current, title, prompt, change, now)
    })();
    match resolved {
        Ok((updated, mut record)) => {
            // 改时间可能重建记录；没给的开关必须沿用原值。
            record.run = current.run.with(content.run);
            Ok(UpdateOutcome::Record {
                updated: updated || record.run != current.run,
                record,
            })
        }
        Err(ScheduleError::Input { code, message }) => Ok(UpdateOutcome::Invalid { code, message }),
        Err(log) => Err(log),
    }
}
