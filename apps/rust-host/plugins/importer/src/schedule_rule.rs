//! 旧定时任务的 RRULE 换成新版 schedule 的规则（同 0.12 导入器的 `schedule-rule.ts`）。
//! 纯函数。
//!
//! 旧版编辑器只生成几种无限重复的 RRULE（main 的 `automationScheduleToRRule`），模型经工具建的也只能是这几种以内；这里只认表里
//! 能原样表达的，其余（带 COUNT、UNTIL 等子句的，cron 表达不了的间隔与日期）返回原因码、不导入，免得导进来的任务和旧版跑的时刻
//! 不一样。

use std::collections::HashMap;

use serde_json::{Value, json};

use crate::legacy::js::trim;

/// 规则部分（不含任务名与内容）：建任务请求里的一个选择器。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Selector {
    Every {
        seconds: u64,
    },
    Daily {
        time: String,
        time_zone: String,
    },
    Weekly {
        time: String,
        time_zone: String,
        weekdays: Vec<u8>,
    },
    Cron {
        expression: String,
        time_zone: String,
    },
}

impl Selector {
    /// 建成的任务的种类（schedule 记录的 `kind`）。
    pub fn kind(&self) -> &'static str {
        match self {
            Selector::Every { .. } => "every",
            Selector::Daily { .. } => "daily",
            Selector::Weekly { .. } => "weekly",
            Selector::Cron { .. } => "cron",
        }
    }

    /// 建任务请求里的字段与值（同 schedule 的 `create` 请求）。
    pub fn request_field(&self) -> (&'static str, Value) {
        match self {
            Selector::Every { seconds } => ("every_seconds", json!(seconds)),
            Selector::Daily { time, time_zone } => {
                ("daily", json!({ "time": time, "time_zone": time_zone }))
            }
            Selector::Weekly {
                time,
                time_zone,
                weekdays,
            } => (
                "weekly",
                json!({ "time": time, "time_zone": time_zone, "weekdays": weekdays }),
            ),
            Selector::Cron {
                expression,
                time_zone,
            } => (
                "cron",
                json!({ "expression": expression, "time_zone": time_zone }),
            ),
        }
    }
}

/// 换算的结果：`note` 是换算后与旧版不完全一样、报告里要注明的地方（原因码）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleRule {
    pub selector: Selector,
    pub note: Option<&'static str>,
}

/// 每 n 小时的起算时刻可能与旧版不同。
pub const HOURLY_PHASE: &str = "schedule-hourly-phase";
const INVALID: &str = "schedule-rule-invalid";
const UNSUPPORTED: &str = "schedule-rule-unsupported";

const WEEKDAYS: [(&str, u8); 7] = [
    ("MO", 1),
    ("TU", 2),
    ("WE", 3),
    ("TH", 4),
    ("FR", 5),
    ("SA", 6),
    ("SU", 7),
];

/// 每月各月最少的天数（2 月按平年）：日期不超过它的，每年每月都有这一天，cron 不会跳过。
const MONTH_DAYS: [u32; 12] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/// 只由 ASCII 数字组成、在范围内的整数（同 `/^\d+$/` 加 `Number`）。
fn integer(value: Option<&str>, min: u32, max: u32) -> Option<u32> {
    let value = value?;
    if value.is_empty() || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    // 位数多到放不下的同样超出范围
    let number: u32 = value.parse().ok()?;
    (min..=max).contains(&number).then_some(number)
}

/// 拆成子句（键与值都转成大写）；同一子句出现两次、格式不对时为 None。
fn clauses(rrule: &str) -> Option<HashMap<String, String>> {
    let text = trim(rrule);
    let text = match text.get(..6) {
        Some(prefix) if prefix.eq_ignore_ascii_case("RRULE:") => &text[6..],
        _ => text,
    };
    let mut map = HashMap::new();
    for part in text.split(';') {
        // 同 `/^([A-Z]+)=(.+)$/`：键只有字母，值非空、不跨行
        let part = trim(part).to_uppercase();
        let (key, value) = part.split_once('=')?;
        let valid_key = !key.is_empty() && key.bytes().all(|byte| byte.is_ascii_uppercase());
        let valid_value =
            !value.is_empty() && !value.contains(['\n', '\r', '\u{2028}', '\u{2029}']);
        if !valid_key || !valid_value || map.contains_key(key) {
            return None;
        }
        map.insert(key.to_owned(), value.to_owned());
    }
    Some(map)
}

/// 换算一条 RRULE。`time_zone` 是旧任务的 IANA 时区（按日期的规则带上它，由 schedule 插件校验）；表达不了时返回原因码。
pub fn schedule_rule(rrule: &str, time_zone: &str) -> Result<ScheduleRule, &'static str> {
    let mut parts = clauses(rrule).ok_or(INVALID)?;
    // 编辑器总写 BYSECOND=0；其余子句按频率逐个认，多出的就是表达不了
    if parts.remove("BYSECOND").is_some_and(|second| second != "0") {
        return Err(UNSUPPORTED);
    }
    let frequency = parts.remove("FREQ");
    let every = match parts.remove("INTERVAL") {
        None => 1,
        Some(interval) => integer(Some(&interval), 1, 999).ok_or(INVALID)?,
    };
    let minute = integer(parts.remove("BYMINUTE").as_deref(), 0, 59);
    let time_zone = time_zone.to_owned();
    let mut note = None;
    let selector = match frequency.as_deref() {
        Some("MINUTELY") => {
            if minute.is_some() {
                return Err(UNSUPPORTED);
            }
            Selector::Every {
                seconds: u64::from(every) * 60,
            }
        }
        Some("HOURLY") => {
            // 每 n 小时：cron 从 0 点起算，n 要整除 24 才能每天同样的时刻（旧版从创建时刻起算，相位可能不同）
            let Some(minute) = minute.filter(|_| 24 % every == 0) else {
                return Err(UNSUPPORTED);
            };
            if every > 1 {
                note = Some(HOURLY_PHASE);
            }
            let hours = if every == 1 {
                "*".to_owned()
            } else {
                format!("*/{every}")
            };
            Selector::Cron {
                expression: format!("{minute} {hours} * * *"),
                time_zone,
            }
        }
        Some(frequency @ ("DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY")) => {
            let hour = integer(parts.remove("BYHOUR").as_deref(), 0, 23);
            // cron 没有「每 n 天、周、月、年」
            let (Some(hour), Some(minute), 1) = (hour, minute, every) else {
                return Err(UNSUPPORTED);
            };
            let time = format!("{hour:02}:{minute:02}:00");
            match frequency {
                "DAILY" => Selector::Daily { time, time_zone },
                "WEEKLY" => {
                    let days = parts.remove("BYDAY").ok_or(UNSUPPORTED)?;
                    let mut weekdays = days
                        .split(',')
                        .map(|day| {
                            WEEKDAYS
                                .iter()
                                .find(|(name, _)| *name == day)
                                .map(|(_, number)| *number)
                        })
                        .collect::<Option<Vec<u8>>>()
                        .ok_or(UNSUPPORTED)?;
                    weekdays.sort_unstable();
                    weekdays.dedup();
                    Selector::Weekly {
                        time,
                        time_zone,
                        weekdays,
                    }
                }
                _ => {
                    // 旧版的「每月 d 日」写成 BYMONTHDAY=d,-1;BYSETPOS=1（这个月没有 d 日时取最后一天），cron 只能表达每月都有的
                    // 日期
                    let month = if frequency == "YEARLY" {
                        Some(
                            integer(parts.remove("BYMONTH").as_deref(), 1, 12)
                                .ok_or(UNSUPPORTED)?,
                        )
                    } else {
                        None
                    };
                    let day_clause = parts.remove("BYMONTHDAY");
                    let day = day_clause
                        .as_deref()
                        .and_then(|clause| clause.strip_suffix(",-1"));
                    let day = integer(day, 1, 31);
                    let set_position = parts.remove("BYSETPOS");
                    let (Some(day), Some("1")) = (day, set_position.as_deref()) else {
                        return Err(UNSUPPORTED);
                    };
                    let shortest = month.map_or(28, |month| MONTH_DAYS[month as usize - 1]);
                    if day > shortest {
                        return Err(UNSUPPORTED);
                    }
                    let month = month.map_or_else(|| "*".to_owned(), |month| month.to_string());
                    Selector::Cron {
                        expression: format!("{minute} {hour} {day} {month} *"),
                        time_zone,
                    }
                }
            }
        }
        _ => return Err(UNSUPPORTED),
    };
    if !parts.is_empty() {
        return Err(UNSUPPORTED);
    }
    Ok(ScheduleRule { selector, note })
}
