//! 任务的规则与记录，逐项照 0.12 的 domain.ts：严格解码存下的记录、按六种规则建记录、算重复任务的「最近一次到期」与
//! 下一次、cron 的解析与规范写法，以及给模型的提醒文本。报错的码与英文说明照抄（模型与界面都看得到）。
//!
//! 与 0.12 的差别：
//! - 时区名按 jiff 读到的时区库规范，0.12 按 ICU（如 `Asia/Kolkata` 在 0.12 写成 `Asia/Calcutta`）；只差在别名的写法上。
//! - 旧版会话里的 `schedule/change` 事件不读（0.12 只为它打一条告警）：没有 `decodeScheduleChange` 与按事件重放。

use std::collections::BTreeSet;
use std::fmt;

use jiff::tz::TimeZone;
use serde::Serialize;
use serde_json::{Map, Value, json};
use ts_rs::TS;

use crate::time::{
    Date, MAX_FOUR_DIGIT_YEAR_MS, MAX_SAFE_INTEGER, MIN_FOUR_DIGIT_YEAR_MS, Time, iso, local_date,
    local_instant, local_label, local_time, parse_canonical_instant, safe_integer, zone,
};

/// 重复任务的最短间隔（秒）。
pub const MIN_EVERY_INTERVAL_SECONDS: i64 = 60;
/// 任务名的最长长度（按 UTF-16 码元数，同 JS 的 `length`）。
pub const MAX_TITLE_LENGTH: usize = 120;
/// cron 往前或往后找日期最远的年数：公历的闰年与星期每 400 年重复一次，找不到就是永远不会匹配。
pub const CRON_SEARCH_HORIZON_YEARS: i64 = 400;
pub const REQUIRED_TITLE_MESSAGE: &str = "title is required and must be non-empty after trimming.";
const SCHEDULED_MESSAGE_FRAMING: &str = "This is a scheduled message from the user. Follow each reminder prompt. For a simple reminder, just deliver it. For other tasks, check the requested outcome against available evidence before claiming success. If part is blocked, finish independent work and say what you could not do or verify and why. Do not expose schedule IDs or other internal fields.";
const TIME_ZONE_MESSAGE: &str = "time_zone must be UTC or a valid IANA Area/Location name.";

/// 0.12 的两种错误：模型或界面给的规则不对（`ScheduleInputError`，带公开的码），存下的数据坏了（`ScheduleLogError`）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ScheduleError {
    Input { code: &'static str, message: String },
    Log(String),
}

impl ScheduleError {
    pub fn input(code: &'static str, message: impl Into<String>) -> ScheduleError {
        ScheduleError::Input {
            code,
            message: message.into(),
        }
    }

    pub fn log(message: impl Into<String>) -> ScheduleError {
        ScheduleError::Log(message.into())
    }

    /// 存下的数据里的规则不合法时，把输入错误换成数据错误（0.12 的 `rethrowLogError`，说明是 `String(error)`）。
    fn into_log(self) -> ScheduleError {
        match self {
            ScheduleError::Input { message, .. } => {
                ScheduleError::Log(format!("ScheduleInputError: {message}"))
            }
            log => log,
        }
    }
}

impl fmt::Display for ScheduleError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            ScheduleError::Input { message, .. } | ScheduleError::Log(message) => {
                f.write_str(message)
            }
        }
    }
}

impl std::error::Error for ScheduleError {}

pub type Result<T> = std::result::Result<T, ScheduleError>;

/// 规则：两种一次性的、四种重复的。界面看到的是记录里按 `kind` 区分的字段（同 0.12）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(tag = "kind", rename_all = "lowercase")]
#[ts(rename = "ScheduleRule")]
pub enum Rule {
    /// 建任务时给的延迟（正的安全整数秒）。
    #[serde(rename_all = "camelCase")]
    After {
        after_seconds: i64,
    },
    At,
    /// 固定间隔（秒，不少于一分钟）。
    #[serde(rename_all = "camelCase")]
    Every {
        every_seconds: i64,
    },
    /// 每天的本地时刻（`HH:mm:ss.SSS`）与时区名。
    #[serde(rename_all = "camelCase")]
    Daily {
        time: String,
        time_zone: String,
    },
    /// 每周：本地时刻、时区名与 ISO 星期（周一 1 到周日 7，升序不重复）。
    #[serde(rename_all = "camelCase")]
    Weekly {
        time: String,
        time_zone: String,
        weekdays: Vec<u8>,
    },
    /// 五段 cron 表达式（规范写法）与时区名。
    #[serde(rename_all = "camelCase")]
    Cron {
        expression: String,
        time_zone: String,
    },
}

/// 运行会话的开关：只写出开启的值，旧记录与关闭的开关是同一种形状。「归档成功运行记录」只在「每次运行时都开启新聊天」开着时成立。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RunOptions {
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub new_chat_per_run: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub archive_successful_runs: bool,
}

/// 请求里给的开关改动：`None` 是没给，沿用原值。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct RunChange {
    pub new_chat_per_run: Option<bool>,
    pub archive_successful_runs: Option<bool>,
}

impl RunChange {
    /// 模型工具与建任务请求里的写法（snake_case 键）；不是布尔值的当作没给，schema 校验在前面。
    pub fn of_arguments(arguments: &Value) -> Self {
        Self {
            new_chat_per_run: arguments["new_chat_per_run"].as_bool(),
            archive_successful_runs: arguments["archive_successful_runs"].as_bool(),
        }
    }
}

impl RunOptions {
    pub const KEYS: [&str; 2] = ["newChatPerRun", "archiveSuccessfulRuns"];

    pub fn with(self, change: RunChange) -> Self {
        let new_chat_per_run = change.new_chat_per_run.unwrap_or(self.new_chat_per_run);
        Self {
            new_chat_per_run,
            archive_successful_runs: new_chat_per_run
                && change
                    .archive_successful_runs
                    .unwrap_or(self.archive_successful_runs),
        }
    }

    pub fn decode(object: &Map<String, Value>) -> Result<Self> {
        let boolean = |key: &str| {
            object
                .get(key)
                .map(|value| {
                    value
                        .as_bool()
                        .ok_or_else(|| ScheduleError::log(format!("{key} must be a boolean")))
                })
                .transpose()
        };
        Ok(Self::default().with(RunChange {
            new_chat_per_run: boolean(Self::KEYS[0])?,
            archive_successful_runs: boolean(Self::KEYS[1])?,
        }))
    }

    pub fn write(self, object: &mut Map<String, Value>) {
        for (key, enabled) in Self::KEYS
            .into_iter()
            .zip([self.new_chat_per_run, self.archive_successful_runs])
        {
            if enabled {
                object.insert(key.into(), Value::Bool(true));
            }
        }
    }
}

/// 一个任务的记录。`scheduledAt` 是下一次（重复任务是最早还没投递的那次）的 UTC 时刻。
// 宿主协议上的形状由 serde 产出（规则的字段并进记录）；存储文件与给模型的视图用 `to_json`（键序同 0.12），两者只差在
// 键序上。
#[derive(Debug, Clone, PartialEq, Eq, Serialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleRecord {
    pub id: String,
    /// 任务名：trim 过、非空、不超过 120 个字符。
    pub title: String,
    pub prompt: String,
    #[serde(flatten)]
    pub rule: Rule,
    /// 四位年份的 RFC 3339 UTC 时刻（三位毫秒）。
    pub scheduled_at: String,
    #[serde(flatten)]
    pub run: RunOptions,
}

impl ScheduleRecord {
    pub fn kind(&self) -> &'static str {
        match self.rule {
            Rule::After { .. } => "after",
            Rule::At => "at",
            Rule::Every { .. } => "every",
            Rule::Daily { .. } => "daily",
            Rule::Weekly { .. } => "weekly",
            Rule::Cron { .. } => "cron",
        }
    }

    pub fn is_recurring(&self) -> bool {
        !matches!(self.rule, Rule::After { .. } | Rule::At)
    }

    /// 下一次的毫秒时间戳（记录解码时已校验过）。
    pub fn scheduled_ms(&self) -> i64 {
        parse_canonical_instant(&self.scheduled_at)
            .expect("decoded records carry canonical instants")
    }

    /// 0.12 写出的 JSON：键的顺序同 0.12 建记录时的对象字面量。
    pub fn to_json(&self) -> Map<String, Value> {
        let mut object = self.timing_json();
        self.run.write(&mut object);
        object
    }

    pub(crate) fn timing_json(&self) -> Map<String, Value> {
        let mut object = Map::new();
        object.insert("id".into(), self.id.clone().into());
        object.insert("kind".into(), self.kind().into());
        object.insert("title".into(), self.title.clone().into());
        object.insert("prompt".into(), self.prompt.clone().into());
        match &self.rule {
            Rule::After { after_seconds } => {
                object.insert("afterSeconds".into(), (*after_seconds).into());
            }
            Rule::At => {}
            Rule::Every { every_seconds } => {
                object.insert("everySeconds".into(), (*every_seconds).into());
            }
            Rule::Daily { time, time_zone } => {
                object.insert("time".into(), time.clone().into());
                object.insert("timeZone".into(), time_zone.clone().into());
            }
            Rule::Weekly {
                time,
                time_zone,
                weekdays,
            } => {
                object.insert("time".into(), time.clone().into());
                object.insert("timeZone".into(), time_zone.clone().into());
                object.insert("weekdays".into(), json!(weekdays));
            }
            Rule::Cron {
                expression,
                time_zone,
            } => {
                object.insert("expression".into(), expression.clone().into());
                object.insert("timeZone".into(), time_zone.clone().into());
            }
        }
        object.insert("scheduledAt".into(), self.scheduled_at.clone().into());
        object
    }

    /// 解码存下的记录（0.12 的 `decodeScheduleRecord`）：形状、键集合与每个字段都要合规，不合规时是数据错误。
    pub fn decode(value: &Value) -> Result<ScheduleRecord> {
        if let Some(object) = value.as_object()
            && RunOptions::KEYS.iter().any(|key| object.contains_key(*key))
        {
            let run = RunOptions::decode(object)?;
            let mut object = object.clone();
            for key in RunOptions::KEYS {
                object.shift_remove(key);
            }
            return Ok(Self {
                run,
                ..Self::decode_timing(&Value::Object(object))?
            });
        }
        Self::decode_timing(value)
    }

    pub(crate) fn decode_timing(value: &Value) -> Result<ScheduleRecord> {
        match value.get("kind").and_then(Value::as_str) {
            Some("daily") if value.is_object() => return decode_daily(object_of(value)),
            Some("weekly") if value.is_object() => return decode_weekly(object_of(value)),
            Some("cron") if value.is_object() => return decode_cron(object_of(value)),
            _ => {}
        }
        let Some(object) = value.as_object() else {
            return Err(ScheduleError::log("schedule record must be an object"));
        };
        let (record, title) = match object.get("kind").and_then(Value::as_str) {
            Some("after") => decode_after(object)?,
            Some("at") => decode_at(object)?,
            Some("every") => decode_every(object)?,
            _ => {
                return Err(ScheduleError::log(
                    "v1 schedule kind must be \"after\", \"at\", or \"every\"",
                ));
            }
        };
        // 只有旧版会话事件里的一次性记录可以没有标题，宿主的任务都有
        if title.is_none() {
            return Err(ScheduleError::log(REQUIRED_TITLE_MESSAGE));
        }
        Ok(record)
    }
}

fn object_of(value: &Value) -> &Map<String, Value> {
    value.as_object().expect("checked to be an object")
}

/// JS 的 `trim` 去掉的空白（与正则的 `\s` 相同）：与 Rust 的 `char::is_whitespace` 差在 U+0085 与 U+FEFF。
pub fn is_js_whitespace(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_whitespace)
}

/// JS 字符串的长度（UTF-16 码元数）。
pub fn js_length(text: &str) -> usize {
    text.encode_utf16().count()
}

fn has_exact_keys(object: &Map<String, Value>, expected: &[&str]) -> bool {
    expected.iter().all(|key| object.contains_key(*key))
        && object.keys().all(|key| expected.contains(&key.as_str()))
}

// ── 标题、id 与时刻 ─────────────────────────────────────────────────────────

/// 建任务时给的标题：必填，trim 之后不能为空，不超过 120 个字符；返回 trim 之后的。
pub fn schedule_title(title: &str) -> Result<String> {
    let normalized = js_trim(title);
    if normalized.is_empty() {
        return Err(ScheduleError::input(
            "invalid_prompt",
            REQUIRED_TITLE_MESSAGE,
        ));
    }
    if js_length(normalized) > MAX_TITLE_LENGTH {
        return Err(ScheduleError::input(
            "invalid_prompt",
            format!("title must be at most {MAX_TITLE_LENGTH} characters."),
        ));
    }
    Ok(normalized.to_owned())
}

/// 存下的标题：必须已是规范写法（非空、trim 过、不超长）。
pub fn decode_stored_title(value: Option<&Value>) -> Result<String> {
    let Some(title) = value
        .and_then(Value::as_str)
        .filter(|title| !js_trim(title).is_empty())
    else {
        return Err(ScheduleError::log(REQUIRED_TITLE_MESSAGE));
    };
    if js_length(title) > MAX_TITLE_LENGTH {
        return Err(ScheduleError::log(format!(
            "title must be at most {MAX_TITLE_LENGTH} characters"
        )));
    }
    if js_trim(title) != title {
        return Err(ScheduleError::log("title must be a trimmed string"));
    }
    Ok(title.to_owned())
}

fn decode_record_title(
    object: &Map<String, Value>,
    expected: &[&str],
    message: &str,
) -> Result<String> {
    let title = decode_stored_title(object.get("title"))?;
    if !has_exact_keys(object, expected) {
        return Err(ScheduleError::log(message));
    }
    Ok(title)
}

/// 旧版一次性记录的标题：可以没有，有就要合规。
fn decode_historical_title(
    object: &Map<String, Value>,
    expected: &[&str],
    message: &str,
) -> Result<Option<String>> {
    let required: Vec<&str> = expected
        .iter()
        .copied()
        .filter(|key| *key != "title")
        .collect();
    let fits = required.iter().all(|key| object.contains_key(*key))
        && object
            .keys()
            .all(|key| key == "title" || required.contains(&key.as_str()));
    if !fits {
        return Err(ScheduleError::log(message));
    }
    match object.get("title") {
        None => Ok(None),
        title => decode_stored_title(title).map(Some),
    }
}

fn decode_id(value: Option<&Value>) -> Result<String> {
    match value.and_then(Value::as_str) {
        Some(id) if !id.is_empty() && js_trim(id) == id => Ok(id.to_owned()),
        _ => Err(ScheduleError::log(
            "schedule id must be a non-empty string without surrounding whitespace",
        )),
    }
}

/// 规范的四位年份 UTC 时刻的形状（0.12 的 `UTC_INSTANT` 正则）。
fn instant_shape(value: &str) -> bool {
    let bytes = value.as_bytes();
    let digit = |index: usize| bytes[index].is_ascii_digit();
    let number = |range: std::ops::Range<usize>| value[range].parse::<u32>().unwrap_or(u32::MAX);
    bytes.len() == 24
        && [0, 1, 2, 3, 5, 6, 8, 9, 11, 12, 14, 15, 17, 18, 20, 21, 22]
            .into_iter()
            .all(digit)
        && [
            (4, b'-'),
            (7, b'-'),
            (10, b'T'),
            (13, b':'),
            (16, b':'),
            (19, b'.'),
            (23, b'Z'),
        ]
        .iter()
        .all(|(index, byte)| bytes[*index] == *byte)
        && &value[0..4] != "0000"
        && (1..=12).contains(&number(5..7))
        && (1..=31).contains(&number(8..10))
        && number(11..13) <= 23
        && number(14..16) <= 59
        && number(17..19) <= 59
}

fn decode_instant(value: Option<&Value>) -> Result<String> {
    let Some(text) = value
        .and_then(Value::as_str)
        .filter(|text| instant_shape(text))
    else {
        return Err(ScheduleError::log(
            "scheduledAt must be a canonical four-digit-year RFC 3339 UTC instant",
        ));
    };
    if parse_canonical_instant(text).is_none() {
        return Err(ScheduleError::log(
            "scheduledAt is not a real UTC calendar instant",
        ));
    }
    Ok(text.to_owned())
}

/// 存下的指令：非空、已 trim。
fn decode_prompt(object: &Map<String, Value>, kind: &str) -> Result<String> {
    match object.get("prompt").and_then(Value::as_str) {
        Some(prompt) if !prompt.is_empty() && js_trim(prompt) == prompt => Ok(prompt.to_owned()),
        _ => Err(ScheduleError::log(format!(
            "{kind} prompt must be non-empty and already trimmed"
        ))),
    }
}

/// 一个值是不是安全整数（`Number.isSafeInteger`）。
pub fn safe_integer_value(value: Option<&Value>) -> Option<i64> {
    value.and_then(Value::as_f64).and_then(safe_integer)
}

// ── 解码存下的记录 ──────────────────────────────────────────────────────────

fn decode_after(object: &Map<String, Value>) -> Result<(ScheduleRecord, Option<String>)> {
    let title = decode_historical_title(
        object,
        &[
            "id",
            "kind",
            "title",
            "prompt",
            "afterSeconds",
            "scheduledAt",
        ],
        "after schedule must contain exactly id, kind, title, prompt, afterSeconds, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "after")?;
    let after_seconds = safe_integer_value(object.get("afterSeconds"))
        .filter(|seconds| *seconds > 0)
        .ok_or_else(|| ScheduleError::log("afterSeconds must be a positive safe integer"))?;
    let record = ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title: title.clone().unwrap_or_default(),
        prompt,
        rule: Rule::After { after_seconds },
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    };
    Ok((record, title))
}

fn decode_at(object: &Map<String, Value>) -> Result<(ScheduleRecord, Option<String>)> {
    let title = decode_historical_title(
        object,
        &["id", "kind", "title", "prompt", "scheduledAt"],
        "at schedule must contain exactly id, kind, title, prompt, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "at")?;
    let record = ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title: title.clone().unwrap_or_default(),
        prompt,
        rule: Rule::At,
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    };
    Ok((record, title))
}

fn decode_every(object: &Map<String, Value>) -> Result<(ScheduleRecord, Option<String>)> {
    let title = decode_historical_title(
        object,
        &[
            "id",
            "kind",
            "title",
            "prompt",
            "everySeconds",
            "scheduledAt",
        ],
        "every schedule must contain exactly id, kind, title, prompt, everySeconds, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "every")?;
    let every_seconds = safe_integer_value(object.get("everySeconds"))
        .filter(|seconds| {
            *seconds >= MIN_EVERY_INTERVAL_SECONDS
                && seconds
                    .checked_mul(1_000)
                    .is_some_and(|ms| ms <= MAX_SAFE_INTEGER)
        })
        .ok_or_else(|| {
            ScheduleError::log(format!(
                "everySeconds must be a safe integer of at least {MIN_EVERY_INTERVAL_SECONDS}"
            ))
        })?;
    let record = ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title: title.clone().unwrap_or_default(),
        prompt,
        rule: Rule::Every { every_seconds },
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    };
    Ok((record, title))
}

/// 本地时刻与时区两个字段：都要是字符串。
fn time_and_zone<'a>(
    object: &'a Map<String, Value>,
    first: &str,
    kind: &str,
    message: &str,
) -> Result<(&'a str, &'a str)> {
    match (
        object.get(first).and_then(Value::as_str),
        object.get("timeZone").and_then(Value::as_str),
    ) {
        (Some(first), Some(zone)) => Ok((first, zone)),
        _ => Err(ScheduleError::log(format!("{kind} {message}"))),
    }
}

fn decode_daily(object: &Map<String, Value>) -> Result<ScheduleRecord> {
    let title = decode_record_title(
        object,
        &[
            "id",
            "kind",
            "title",
            "prompt",
            "time",
            "timeZone",
            "scheduledAt",
        ],
        "daily schedule must contain exactly id, kind, title, prompt, time, timeZone, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "daily")?;
    let (time, time_zone) =
        time_and_zone(object, "time", "daily", "time and timeZone must be strings")?;
    let normalized = daily_time(time)
        .map_err(ScheduleError::into_log)?
        .normalized();
    canonicalize_time_zone(time_zone).map_err(ScheduleError::into_log)?;
    if time != normalized {
        return Err(ScheduleError::log(
            "daily time must be normalized to HH:mm:ss.SSS",
        ));
    }
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title,
        prompt,
        rule: Rule::Daily {
            time: time.to_owned(),
            time_zone: time_zone.to_owned(),
        },
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    })
}

fn decode_weekly(object: &Map<String, Value>) -> Result<ScheduleRecord> {
    let title = decode_record_title(
        object,
        &[
            "id",
            "kind",
            "title",
            "prompt",
            "time",
            "timeZone",
            "weekdays",
            "scheduledAt",
        ],
        "weekly schedule must contain exactly id, kind, title, prompt, time, timeZone, weekdays, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "weekly")?;
    let (time, time_zone) = time_and_zone(
        object,
        "time",
        "weekly",
        "time and timeZone must be strings",
    )?;
    canonicalize_time_zone(time_zone).map_err(ScheduleError::into_log)?;
    let normalized = weekly_time(time)
        .map_err(ScheduleError::into_log)?
        .normalized();
    if time != normalized {
        return Err(ScheduleError::log(
            "weekly time must be normalized to HH:mm:ss.SSS",
        ));
    }
    let stored = object.get("weekdays").unwrap_or(&Value::Null);
    let weekdays = normalize_weekdays(stored).map_err(ScheduleError::into_log)?;
    let unchanged = stored.as_array().is_some_and(|stored| {
        weekdays
            .iter()
            .zip(stored)
            .all(|(weekday, stored)| stored.as_f64() == Some(f64::from(*weekday)))
    });
    if !unchanged {
        return Err(ScheduleError::log(
            "weekly weekdays must be normalized to unique ascending ISO weekday numbers",
        ));
    }
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title,
        prompt,
        rule: Rule::Weekly {
            time: time.to_owned(),
            time_zone: time_zone.to_owned(),
            weekdays,
        },
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    })
}

fn decode_cron(object: &Map<String, Value>) -> Result<ScheduleRecord> {
    let title = decode_record_title(
        object,
        &[
            "id",
            "kind",
            "title",
            "prompt",
            "expression",
            "timeZone",
            "scheduledAt",
        ],
        "cron schedule must contain exactly id, kind, title, prompt, expression, timeZone, and scheduledAt",
    )?;
    let prompt = decode_prompt(object, "cron")?;
    let (expression, time_zone) = time_and_zone(
        object,
        "expression",
        "cron",
        "expression and timeZone must be strings",
    )?;
    canonicalize_time_zone(time_zone).map_err(ScheduleError::into_log)?;
    let canonical = parse_cron_expression(expression)
        .map_err(ScheduleError::into_log)?
        .expression;
    if expression != canonical {
        return Err(ScheduleError::log("cron expression must be canonical"));
    }
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: decode_id(object.get("id"))?,
        title,
        prompt,
        rule: Rule::Cron {
            expression: expression.to_owned(),
            time_zone: time_zone.to_owned(),
        },
        scheduled_at: decode_instant(object.get("scheduledAt"))?,
    })
}

// ── 时区与本地时刻 ──────────────────────────────────────────────────────────

/// 0.12 的 `IANA_ZONE`：`Area/Location`（至少一个斜杠）。
fn iana_shape(value: &str) -> bool {
    let allowed = |c: char| c.is_ascii_alphanumeric() || matches!(c, '_' | '+' | '.' | '-');
    let mut parts = value.split('/');
    let first = parts.next().unwrap_or_default();
    let rest: Vec<&str> = parts.collect();
    first.starts_with(|c: char| c.is_ascii_alphabetic())
        && first.chars().all(allowed)
        && !rest.is_empty()
        && rest
            .iter()
            .all(|part| !part.is_empty() && part.chars().all(allowed))
}

/// 校验时区名并给出规范的写法：`UTC` 或 IANA 的 `Area/Location`。
pub fn canonicalize_time_zone(value: &str) -> Result<String> {
    if value.is_empty() || js_trim(value) != value || (value != "UTC" && !iana_shape(value)) {
        return Err(ScheduleError::input("invalid_time_zone", TIME_ZONE_MESSAGE));
    }
    // jiff 把 `Etc/Unknown` 当作「未知时区」的占位，ICU 不认它
    let zone = TimeZone::get(value)
        .ok()
        .filter(|zone| !zone.is_unknown())
        .ok_or_else(|| ScheduleError::input("invalid_time_zone", TIME_ZONE_MESSAGE))?;
    let canonical = zone.iana_name().unwrap_or(value).to_owned();
    if canonical != "UTC" && !iana_shape(&canonical) {
        return Err(ScheduleError::input(
            "invalid_time_zone",
            "time_zone must resolve to UTC or an IANA Area/Location name.",
        ));
    }
    Ok(canonical)
}

/// 取一个已校验过的时区；取不到时按数据错误处理（时区库里没有了）。
fn time_zone_of(name: &str) -> Result<TimeZone> {
    zone(name).map_err(|error| ScheduleError::log(error.to_string()))
}

/// 严格的本地时刻 `HH:mm:ss`，可带 1 到 3 位小数，不认闰秒与 24:00。
fn local_clock_time(value: &str, selector: &str) -> Result<Time> {
    let invalid = || {
        ScheduleError::input(
            "invalid_rule",
            format!(
                "{selector}.time must use HH:mm:ss with optional 1-3 fractional digits, without leap seconds or 24:00."
            ),
        )
    };
    let bytes = value.as_bytes();
    if !(bytes.len() == 8 || (10..=12).contains(&bytes.len())) {
        return Err(invalid());
    }
    let digits = |range: std::ops::Range<usize>| {
        bytes[range.clone()]
            .iter()
            .all(u8::is_ascii_digit)
            .then(|| value[range].parse::<i64>().ok())
            .flatten()
    };
    if bytes[2] != b':' || bytes[5] != b':' || (bytes.len() > 8 && bytes[8] != b'.') {
        return Err(invalid());
    }
    let (Some(hour), Some(minute), Some(second)) = (digits(0..2), digits(3..5), digits(6..8))
    else {
        return Err(invalid());
    };
    let fraction = if bytes.len() > 8 {
        let text = &value[9..];
        if !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return Err(invalid());
        }
        format!("{text:0<3}")
            .parse::<i64>()
            .map_err(|_| invalid())?
    } else {
        0
    };
    if hour > 23 || minute > 59 || second > 59 {
        return Err(invalid());
    }
    Ok(Time::new(hour, minute, second, fraction))
}

pub fn daily_time(value: &str) -> Result<Time> {
    local_clock_time(value, "daily")
}

pub fn weekly_time(value: &str) -> Result<Time> {
    local_clock_time(value, "weekly")
}

/// 规范的星期集合：1（周一）到 7（周日），不重复，升序。
pub fn normalize_weekdays(weekdays: &Value) -> Result<Vec<u8>> {
    let Some(items) = weekdays.as_array().filter(|items| !items.is_empty()) else {
        return Err(ScheduleError::input(
            "invalid_rule",
            "weekly.weekdays must be a non-empty array of ISO weekday numbers.",
        ));
    };
    let mut unique = BTreeSet::new();
    for item in items {
        let weekday = item
            .as_f64()
            .filter(|value| value.fract() == 0.0 && (1.0..=7.0).contains(value))
            .ok_or_else(|| {
                ScheduleError::input(
                    "invalid_rule",
                    "Each weekly.weekdays entry must be an integer from 1 (Monday) through 7 (Sunday).",
                )
            })? as u8;
        if !unique.insert(weekday) {
            return Err(ScheduleError::input(
                "invalid_rule",
                format!("weekly.weekdays must not repeat weekday {weekday}."),
            ));
        }
    }
    Ok(unique.into_iter().collect())
}

// ── 一次性时刻 ──────────────────────────────────────────────────────────────

struct CalendarParts {
    year: i64,
    month: i64,
    day: i64,
    hour: i64,
    minute: i64,
    second: i64,
    millisecond: i64,
}

/// 日历字段换成 UTC 毫秒数，不接受会被进位的值（如 2 月 30 日）。
fn calendar_epoch(parts: &CalendarParts) -> Result<i64> {
    let invalid = || {
        ScheduleError::input(
            "invalid_rule",
            "The at value must be a real ISO calendar date and time.",
        )
    };
    if !(1..=12).contains(&parts.month)
        || parts.day < 1
        || parts.day > i64::from(crate::time::days_in_month(parts.year, parts.month as u8))
    {
        return Err(invalid());
    }
    let date = Date {
        year: parts.year,
        month: parts.month as u8,
        day: parts.day as u8,
    };
    Ok(crate::time::civil_ms(
        date,
        Time::new(parts.hour, parts.minute, parts.second, parts.millisecond),
    ))
}

/// 读固定位置上的若干位数字。
fn fixed_digits(text: &str, start: usize, len: usize) -> Option<i64> {
    let slice = text.get(start..start + len)?;
    slice
        .bytes()
        .all(|byte| byte.is_ascii_digit())
        .then(|| slice.parse().ok())
        .flatten()
}

/// 可选的 1 到 3 位小数秒（`.fff`）：返回毫秒数与读掉的长度。
fn fraction_at(text: &str, start: usize) -> (Option<i64>, usize) {
    let Some(rest) = text.get(start..) else {
        return (None, 0);
    };
    let Some(digits) = rest.strip_prefix('.') else {
        return (Some(0), 0);
    };
    let count = digits.bytes().take_while(u8::is_ascii_digit).count();
    if !(1..=3).contains(&count) {
        return (None, 0);
    }
    (format!("{:0<3}", &digits[..count]).parse().ok(), count + 1)
}

/// 带显式偏移的 RFC 3339 时刻：`YYYY-MM-DDTHH:mm:ss[.fff](Z|±HH:mm)`。
fn parse_offset_instant(value: &str) -> Result<i64> {
    let shape = || {
        ScheduleError::input(
            "invalid_rule",
            "at must use YYYY-MM-DDTHH:mm:ss with optional 1-3 digit fractional seconds and an explicit Z or numeric offset.",
        )
    };
    let bytes = value.as_bytes();
    let separators_ok = bytes.len() >= 20
        && bytes[4] == b'-'
        && bytes[7] == b'-'
        && bytes[10] == b'T'
        && bytes[13] == b':'
        && bytes[16] == b':';
    if !separators_ok {
        return Err(shape());
    }
    let (Some(year), Some(month), Some(day), Some(hour), Some(minute), Some(second)) = (
        fixed_digits(value, 0, 4),
        fixed_digits(value, 5, 2),
        fixed_digits(value, 8, 2),
        fixed_digits(value, 11, 2),
        fixed_digits(value, 14, 2),
        fixed_digits(value, 17, 2),
    ) else {
        return Err(shape());
    };
    let (Some(millisecond), used) = fraction_at(value, 19) else {
        return Err(shape());
    };
    let zone = &value[19 + used..];
    let offset = if zone == "Z" {
        None
    } else {
        let zone_bytes = zone.as_bytes();
        let (Some(offset_hour), Some(offset_minute)) =
            (fixed_digits(zone, 1, 2), fixed_digits(zone, 4, 2))
        else {
            return Err(shape());
        };
        if zone_bytes.len() != 6 || !matches!(zone_bytes[0], b'+' | b'-') || zone_bytes[3] != b':' {
            return Err(shape());
        }
        Some((zone_bytes[0] == b'+', offset_hour, offset_minute))
    };
    if year == 0 || hour > 23 || minute > 59 || second > 59 {
        return Err(ScheduleError::input(
            "invalid_rule",
            "The at value must be a real ISO calendar date and time.",
        ));
    }
    let local = calendar_epoch(&CalendarParts {
        year,
        month,
        day,
        hour,
        minute,
        second,
        millisecond,
    })?;
    let Some((positive, offset_hour, offset_minute)) = offset else {
        return Ok(local);
    };
    if offset_hour > 23
        || offset_minute > 59
        || (!positive && offset_hour == 0 && offset_minute == 0)
    {
        return Err(ScheduleError::input(
            "invalid_rule",
            "The at numeric offset is invalid.",
        ));
    }
    let direction = if positive { 1 } else { -1 };
    Ok(local - direction * (offset_hour * 60 + offset_minute) * 60_000)
}

/// 本地的 `{date, time}`：`YYYY-MM-DD` 与 `HH:mm:ss[.fff]`。
fn parse_local_at(date: &str, time: &str) -> Result<CalendarParts> {
    let shape = || {
        ScheduleError::input(
            "invalid_rule",
            "Local at requires date YYYY-MM-DD and time HH:mm:ss with optional one-to-three digit milliseconds.",
        )
    };
    let date_bytes = date.as_bytes();
    if date_bytes.len() != 10 || date_bytes[4] != b'-' || date_bytes[7] != b'-' {
        return Err(shape());
    }
    let (Some(year), Some(month), Some(day)) = (
        fixed_digits(date, 0, 4),
        fixed_digits(date, 5, 2),
        fixed_digits(date, 8, 2),
    ) else {
        return Err(shape());
    };
    let time_bytes = time.as_bytes();
    if time_bytes.len() < 8 || time_bytes[2] != b':' || time_bytes[5] != b':' {
        return Err(shape());
    }
    let (Some(hour), Some(minute), Some(second)) = (
        fixed_digits(time, 0, 2),
        fixed_digits(time, 3, 2),
        fixed_digits(time, 6, 2),
    ) else {
        return Err(shape());
    };
    let (Some(millisecond), used) = fraction_at(time, 8) else {
        return Err(shape());
    };
    if 8 + used != time.len() {
        return Err(shape());
    }
    let parts = CalendarParts {
        year,
        month,
        day,
        hour,
        minute,
        second,
        millisecond,
    };
    if parts.year == 0 || parts.hour > 23 || parts.minute > 59 || parts.second > 59 {
        return Err(ScheduleError::input(
            "invalid_rule",
            "The local at value must be a real ISO calendar date and time.",
        ));
    }
    calendar_epoch(&parts)?;
    Ok(parts)
}

/// `at` 给的时刻（不要求在将来）：带偏移的字符串，或本地的 `{date, time, time_zone}`。
pub fn parse_at_input(at: &Value) -> Result<i64> {
    match at {
        Value::String(text) => parse_offset_instant(text),
        Value::Object(object) => {
            if !has_exact_keys(object, &["date", "time", "time_zone"]) {
                return Err(ScheduleError::input(
                    "invalid_rule",
                    "Local at must contain exactly date, time, and time_zone.",
                ));
            }
            let (Some(date), Some(time)) = (object["date"].as_str(), object["time"].as_str())
            else {
                return Err(ScheduleError::input(
                    "invalid_rule",
                    "Local at date and time must be strings.",
                ));
            };
            let Some(raw_zone) = object["time_zone"].as_str() else {
                return Err(ScheduleError::input(
                    "invalid_time_zone",
                    "time_zone must be a string.",
                ));
            };
            let parts = parse_local_at(date, time)?;
            let zone = time_zone_of(&canonicalize_time_zone(raw_zone)?)?;
            let date = Date {
                year: parts.year,
                month: parts.month as u8,
                day: parts.day as u8,
            };
            let time = Time::new(parts.hour, parts.minute, parts.second, parts.millisecond);
            local_instant(date, time, &zone).ok_or_else(|| {
                ScheduleError::input(
                    "invalid_rule",
                    "The local at time does not exist in the selected time zone.",
                )
            })
        }
        _ => Err(ScheduleError::input(
            "invalid_rule",
            "at must be an explicit-offset string or local calendar object.",
        )),
    }
}

/// 要求一个可表示的、严格在将来的 UTC 时刻。
fn future_instant(epoch: i128, now: i64) -> Result<String> {
    if epoch < i128::from(MIN_FOUR_DIGIT_YEAR_MS) || epoch > i128::from(MAX_FOUR_DIGIT_YEAR_MS) {
        return Err(ScheduleError::input(
            "time_out_of_range",
            "The scheduled time must be representable as a four-digit-year RFC 3339 UTC instant.",
        ));
    }
    if epoch <= i128::from(now) {
        return Err(ScheduleError::input(
            "not_future",
            "The scheduled time must be strictly in the future.",
        ));
    }
    Ok(iso(epoch as i64))
}

fn trimmed_prompt(prompt: &str) -> Result<String> {
    let normalized = js_trim(prompt);
    if normalized.is_empty() {
        return Err(ScheduleError::input(
            "invalid_prompt",
            "prompt must be non-empty after trimming.",
        ));
    }
    Ok(normalized.to_owned())
}

// ── 建记录 ──────────────────────────────────────────────────────────────────

pub fn create_after(
    id: &str,
    prompt: &str,
    after_seconds: f64,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let after_seconds = safe_integer(after_seconds)
        .filter(|seconds| *seconds > 0)
        .ok_or_else(|| {
            ScheduleError::input(
                "invalid_rule",
                "after_seconds must be a positive safe integer.",
            )
        })?;
    let title = schedule_title(title)?;
    let target = i128::from(now) + i128::from(after_seconds) * 1_000;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title,
        prompt,
        rule: Rule::After { after_seconds },
        scheduled_at: future_instant(target, now)?,
    })
}

pub fn create_at(
    id: &str,
    prompt: &str,
    at: &Value,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let title = schedule_title(title)?;
    let target = parse_at_input(at)?;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title,
        prompt,
        rule: Rule::At,
        scheduled_at: future_instant(i128::from(target), now)?,
    })
}

pub fn create_every(
    id: &str,
    prompt: &str,
    every_seconds: f64,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let Some(every_seconds) = safe_integer(every_seconds) else {
        return Err(ScheduleError::input(
            "invalid_rule",
            "every_seconds must be a safe integer.",
        ));
    };
    if every_seconds < MIN_EVERY_INTERVAL_SECONDS {
        return Err(ScheduleError::input(
            "frequency_too_high",
            format!("every_seconds must be at least {MIN_EVERY_INTERVAL_SECONDS}."),
        ));
    }
    let title = schedule_title(title)?;
    let target = i128::from(now) + i128::from(every_seconds) * 1_000;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title,
        prompt,
        rule: Rule::Every { every_seconds },
        scheduled_at: future_instant(target, now)?,
    })
}

/// 建本地时刻规则时的当前时刻要在四位年份之内。
fn creation_now(now: i64, kind: &str) -> Result<()> {
    if (MIN_FOUR_DIGIT_YEAR_MS..=MAX_FOUR_DIGIT_YEAR_MS).contains(&now) {
        return Ok(());
    }
    Err(ScheduleError::input(
        "time_out_of_range",
        format!("{kind} creation time must be a representable four-digit-year UTC instant."),
    ))
}

fn no_future(kind: &str) -> ScheduleError {
    ScheduleError::input(
        "time_out_of_range",
        format!("No future {kind} occurrence is representable as a four-digit-year UTC instant."),
    )
}

pub fn create_daily(
    id: &str,
    prompt: &str,
    daily: &Value,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let (time, time_zone) = parse_daily_input(daily)?;
    creation_now(now, "Daily")?;
    let zone = time_zone_of(&time_zone)?;
    let scheduled_at = next_matching_target(daily_time(&time)?, &zone, now, &|_| true, None)
        .ok_or_else(|| no_future("daily"))?;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title: schedule_title(title)?,
        prompt,
        rule: Rule::Daily { time, time_zone },
        scheduled_at,
    })
}

pub fn create_weekly(
    id: &str,
    prompt: &str,
    weekly: &Value,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let (time, time_zone, weekdays) = parse_weekly_input(weekly)?;
    creation_now(now, "Weekly")?;
    let zone = time_zone_of(&time_zone)?;
    let scheduled_at = next_matching_target(
        weekly_time(&time)?,
        &zone,
        now,
        &weekday_set(&weekdays),
        None,
    )
    .ok_or_else(|| no_future("weekly"))?;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title: schedule_title(title)?,
        prompt,
        rule: Rule::Weekly {
            time,
            time_zone,
            weekdays,
        },
        scheduled_at,
    })
}

pub fn create_cron(
    id: &str,
    prompt: &str,
    cron: &Value,
    now: i64,
    title: &str,
) -> Result<ScheduleRecord> {
    let prompt = trimmed_prompt(prompt)?;
    let (expression, time_zone) = parse_cron_input(cron)?;
    creation_now(now, "Cron")?;
    let zone = time_zone_of(&time_zone)?;
    let scheduled_at = next_cron_target(&parse_cron_expression(&expression)?, &zone, now)
        .ok_or_else(|| no_future("cron"))?;
    Ok(ScheduleRecord {
        run: RunOptions::default(),
        id: id.to_owned(),
        title: schedule_title(title)?,
        prompt,
        rule: Rule::Cron {
            expression,
            time_zone,
        },
        scheduled_at,
    })
}

/// `daily` 选择器：规范的本地时刻与规范的时区名。
pub fn parse_daily_input(daily: &Value) -> Result<(String, String)> {
    let object = daily
        .as_object()
        .filter(|object| has_exact_keys(object, &["time", "time_zone"]))
        .filter(|object| object["time"].is_string())
        .ok_or_else(|| {
            ScheduleError::input(
                "invalid_rule",
                "daily must contain exactly time and time_zone, with time HH:mm:ss and optional 1-3 fractional digits.",
            )
        })?;
    let Some(zone) = object["time_zone"].as_str() else {
        return Err(ScheduleError::input(
            "invalid_time_zone",
            "time_zone must be a string.",
        ));
    };
    let time = daily_time(object["time"].as_str().unwrap_or_default())?.normalized();
    Ok((time, canonicalize_time_zone(zone)?))
}

/// `weekly` 选择器：规范的本地时刻、时区名与星期集合。
pub fn parse_weekly_input(weekly: &Value) -> Result<(String, String, Vec<u8>)> {
    let object = weekly
        .as_object()
        .filter(|object| has_exact_keys(object, &["time", "time_zone", "weekdays"]))
        .filter(|object| object["time"].is_string())
        .ok_or_else(|| {
            ScheduleError::input(
                "invalid_rule",
                "weekly must contain exactly time, time_zone, and weekdays, with time HH:mm:ss and optional 1-3 fractional digits.",
            )
        })?;
    let Some(zone) = object["time_zone"].as_str() else {
        return Err(ScheduleError::input(
            "invalid_time_zone",
            "time_zone must be a string.",
        ));
    };
    let time = weekly_time(object["time"].as_str().unwrap_or_default())?.normalized();
    let zone = canonicalize_time_zone(zone)?;
    Ok((time, zone, normalize_weekdays(&object["weekdays"])?))
}

/// `cron` 选择器：规范的表达式与时区名。
pub fn parse_cron_input(cron: &Value) -> Result<(String, String)> {
    let object = cron
        .as_object()
        .filter(|object| has_exact_keys(object, &["expression", "time_zone"]))
        .filter(|object| object["expression"].is_string())
        .ok_or_else(|| {
            ScheduleError::input(
                "invalid_rule",
                "cron must contain exactly expression and time_zone, with a five-field cron expression.",
            )
        })?;
    let Some(zone) = object["time_zone"].as_str() else {
        return Err(ScheduleError::input(
            "invalid_time_zone",
            "time_zone must be a string.",
        ));
    };
    let expression =
        parse_cron_expression(object["expression"].as_str().unwrap_or_default())?.expression;
    Ok((expression, canonicalize_time_zone(zone)?))
}

// ── 重复任务的到期与下一次 ──────────────────────────────────────────────────

/// 一次投递的决定：到期的最近一次，以及下一次（没有可表示的下一次时为 None，任务随之结束）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RecurringOccurrence {
    pub occurrence_at: String,
    pub next_scheduled_at: Option<String>,
}

impl RecurringOccurrence {
    fn new(occurrence: i64, next: Option<String>) -> RecurringOccurrence {
        RecurringOccurrence {
            occurrence_at: iso(occurrence),
            next_scheduled_at: next,
        }
    }
}

/// 按间隔重复：不逐个补投错过的，只取最近一次到期的与之后的下一次。
pub fn resolve_every(
    every_seconds: i64,
    scheduled_at: &str,
    accepted_at: i64,
) -> Result<RecurringOccurrence> {
    let target = parse_canonical_instant(scheduled_at)
        .ok_or_else(|| ScheduleError::log("every scheduledAt must be a canonical instant"))?;
    if !(MIN_FOUR_DIGIT_YEAR_MS..=MAX_FOUR_DIGIT_YEAR_MS).contains(&accepted_at) {
        return Err(ScheduleError::log(
            "every acceptedAt must be a representable four-digit-year instant",
        ));
    }
    let interval = every_seconds
        .checked_mul(1_000)
        .filter(|interval| *interval > 0 && *interval <= MAX_SAFE_INTEGER)
        .ok_or_else(|| {
            ScheduleError::log("every interval milliseconds must be a positive safe integer")
        })?;
    if accepted_at < target {
        return Err(ScheduleError::log(
            "every dispatch cannot precede the active scheduledAt",
        ));
    }
    let occurrence = target + (accepted_at - target) / interval * interval;
    let next = occurrence + interval;
    let next = (next <= MAX_FOUR_DIGIT_YEAR_MS).then(|| iso(next));
    Ok(RecurringOccurrence::new(occurrence, next))
}

/// 一个本地日期选不选（每天的都选；每周的按星期；cron 按月、日与星期）。
type DateMatch<'a> = dyn Fn(Date) -> bool + 'a;

fn weekday_set(weekdays: &[u8]) -> impl Fn(Date) -> bool + '_ {
    move |date: Date| weekdays.contains(&date.weekday())
}

/// 搜索的上限：10000-01-01（四位年份最后一天的后一天，偏移为正的时区里这天的早上还在四位年份之内）。
fn ceiling_date() -> Date {
    Date {
        year: 10_000,
        month: 1,
        day: 1,
    }
}

/// 在 `now` 之后（给了 `after_date` 时还要在那天之后）第一个真实存在的本地时刻。
fn next_matching_target(
    time: Time,
    zone: &TimeZone,
    now: i64,
    matches: &DateMatch<'_>,
    after_date: Option<Date>,
) -> Option<String> {
    let mut date = local_date(now, zone);
    if let Some(after) = after_date
        && date <= after
    {
        date = after.add_days(1);
    }
    while date <= ceiling_date() {
        if matches(date)
            && let Some(target) = local_instant(date, time, zone)
        {
            if target > MAX_FOUR_DIGIT_YEAR_MS {
                return None;
            }
            if target >= MIN_FOUR_DIGIT_YEAR_MS && target > now {
                return Some(iso(target));
            }
        }
        date = date.add_days(1);
    }
    None
}

/// 决定时刻及以前最近一次真实存在的本地时刻，不早于已提交的目标。
fn latest_due_occurrence(
    zone: &TimeZone,
    matches: &DateMatch<'_>,
    time: Time,
    accepted_at: i64,
    saved_target: i64,
) -> i64 {
    // 偏移不到 24 小时：从 UTC 日期的后一天往回找，日界线两侧的时区都覆盖到
    let mut date = Date::from_days(accepted_at.div_euclid(crate::time::DAY_MS)).add_days(1);
    loop {
        if matches(date)
            && let Some(candidate) = local_instant(date, time, zone)
            && candidate <= accepted_at
        {
            // 已提交的目标即使按现在的时区数据落在规则之前，也照样到期
            return candidate.max(saved_target);
        }
        date = date.add_days(-1);
    }
}

/// 决定时刻要在四位年份之内。
fn accepted_decision(selector: &str, accepted_at: i64) -> Result<i64> {
    if (MIN_FOUR_DIGIT_YEAR_MS..=MAX_FOUR_DIGIT_YEAR_MS).contains(&accepted_at) {
        return Ok(accepted_at);
    }
    Err(ScheduleError::log(format!(
        "{selector} acceptedAt must be a representable four-digit-year instant"
    )))
}

/// 每天或每周：最近一次到期的，与它之后另一天的下一次。
fn resolve_wall_clock(
    selector: &str,
    record: &ScheduleRecord,
    time: Time,
    zone_name: &str,
    matches: &DateMatch<'_>,
    accepted_at: i64,
) -> Result<RecurringOccurrence> {
    let decision = accepted_decision(selector, accepted_at)?;
    let saved_target = record.scheduled_ms();
    if decision < saved_target {
        return Err(ScheduleError::log(format!(
            "{selector} dispatch cannot precede the active scheduledAt"
        )));
    }
    let zone = time_zone_of(zone_name)?;
    let occurrence = latest_due_occurrence(&zone, matches, time, decision, saved_target);
    let next = next_matching_target(
        time,
        &zone,
        decision,
        matches,
        Some(local_date(occurrence, &zone)),
    );
    Ok(RecurringOccurrence::new(occurrence, next))
}

/// 一次到期的投递决定：按规则算最近一次与下一次。
pub fn resolve_recurring(record: &ScheduleRecord, accepted_at: i64) -> Result<RecurringOccurrence> {
    match &record.rule {
        Rule::Every { every_seconds } => {
            resolve_every(*every_seconds, &record.scheduled_at, accepted_at)
        }
        Rule::Daily { time, time_zone } => {
            let time = daily_time(time)?;
            resolve_wall_clock("daily", record, time, time_zone, &|_| true, accepted_at)
        }
        Rule::Weekly {
            time,
            time_zone,
            weekdays,
        } => {
            let time = weekly_time(time)?;
            let weekdays = normalize_weekdays(&json!(weekdays))?;
            resolve_wall_clock(
                "weekly",
                record,
                time,
                time_zone,
                &weekday_set(&weekdays),
                accepted_at,
            )
        }
        Rule::Cron {
            expression,
            time_zone,
        } => {
            let decision = accepted_decision("cron", accepted_at)?;
            let saved_target = record.scheduled_ms();
            if decision < saved_target {
                return Err(ScheduleError::log(
                    "cron dispatch cannot precede the active scheduledAt",
                ));
            }
            let parsed = parse_cron_expression(expression)?;
            let zone = time_zone_of(time_zone)?;
            let occurrence = latest_cron_occurrence(&parsed, &zone, decision, saved_target);
            Ok(RecurringOccurrence::new(
                occurrence,
                next_cron_target(&parsed, &zone, decision),
            ))
        }
        Rule::After { .. } | Rule::At => Err(ScheduleError::log("one-shot schedules do not recur")),
    }
}

// ── cron ────────────────────────────────────────────────────────────────────

/// 一段 cron 字段的范围；星期接受 0 与 7 两种周日，规范后只留 0。
struct CronField {
    name: &'static str,
    min: i64,
    max: i64,
    canonical_max: i64,
}

const CRON_FIELDS: [CronField; 5] = [
    CronField {
        name: "minute",
        min: 0,
        max: 59,
        canonical_max: 59,
    },
    CronField {
        name: "hour",
        min: 0,
        max: 23,
        canonical_max: 23,
    },
    CronField {
        name: "day-of-month",
        min: 1,
        max: 31,
        canonical_max: 31,
    },
    CronField {
        name: "month",
        min: 1,
        max: 12,
        canonical_max: 12,
    },
    CronField {
        name: "day-of-week",
        min: 0,
        max: 7,
        canonical_max: 6,
    },
];

/// 解析好的 cron：规范写法与每段匹配的值，以及日与星期两段是不是以 `*` 开头（Vixie 的 DOM_STAR、DOW_STAR）。
#[derive(Debug, Clone)]
pub struct ParsedCron {
    pub expression: String,
    minutes: Vec<i64>,
    hours: Vec<i64>,
    days_of_month: Vec<i64>,
    months: Vec<i64>,
    days_of_week: Vec<i64>,
    day_of_month_star: bool,
    day_of_week_star: bool,
}

fn invalid_cron_field(field: &CronField, element: &str) -> ScheduleError {
    ScheduleError::input(
        "invalid_rule",
        format!(
            "cron.expression {} field element {} must be *, a value, a-b, */n, a-b/n, or a comma-separated list of those.",
            field.name,
            serde_json::to_string(element).unwrap_or_default()
        ),
    )
}

/// 一个十进制数字串的值；超出安全整数时为 None。
fn decimal(text: &str) -> Option<i64> {
    text.parse::<i64>()
        .ok()
        .filter(|value| *value <= MAX_SAFE_INTEGER)
}

fn cron_value(text: &str, field: &CronField) -> Result<i64> {
    decimal(text)
        .filter(|value| (field.min..=field.max).contains(value))
        .ok_or_else(|| {
            ScheduleError::input(
                "invalid_rule",
                format!(
                    "cron.expression {} field value {text} is outside {}-{}.",
                    field.name, field.min, field.max
                ),
            )
        })
}

fn cron_step(text: &str, field: &CronField) -> Result<i64> {
    decimal(text).filter(|step| *step >= 1).ok_or_else(|| {
        ScheduleError::input(
            "invalid_rule",
            format!(
                "cron.expression {} field step must be a positive integer.",
                field.name
            ),
        )
    })
}

fn all_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// 一段字段里逗号分开的各项展开成匹配的值（周日的 7 并到 0），升序不重复。
fn cron_field_values(raw: &str, field: &CronField) -> Result<Vec<i64>> {
    let mut matched = BTreeSet::new();
    let walk = |matched: &mut BTreeSet<i64>, start: i64, end: i64, step: i64| {
        let mut value = start;
        while value <= end {
            matched.insert(value);
            value += step;
        }
    };
    for element in raw.split(',') {
        if element.is_empty() {
            return Err(ScheduleError::input(
                "invalid_rule",
                format!(
                    "cron.expression {} field must not contain an empty list element.",
                    field.name
                ),
            ));
        }
        if element == "*" {
            walk(&mut matched, field.min, field.max, 1);
            continue;
        }
        if let Some(rest) = element.strip_prefix('*') {
            let Some(step) = rest.strip_prefix('/').filter(|step| all_digits(step)) else {
                return Err(invalid_cron_field(field, element));
            };
            walk(&mut matched, field.min, field.max, cron_step(step, field)?);
            continue;
        }
        let (range, step) = match element.split_once('/') {
            Some((range, step)) => (range, Some(step)),
            None => (element, None),
        };
        let (start, end) = match range.split_once('-') {
            Some((start, end)) => (start, Some(end)),
            None => (range, None),
        };
        let well_formed =
            all_digits(start) && end.is_none_or(all_digits) && step.is_none_or(all_digits);
        if !well_formed {
            return Err(invalid_cron_field(field, element));
        }
        let start = cron_value(start, field)?;
        let Some(end) = end else {
            if step.is_some() {
                return Err(invalid_cron_field(field, element));
            }
            matched.insert(start);
            continue;
        };
        let last = cron_value(end, field)?;
        if start > last {
            return Err(ScheduleError::input(
                "invalid_rule",
                format!(
                    "cron.expression {} field range {start}-{last} is inverted.",
                    field.name
                ),
            ));
        }
        let step = match step {
            Some(step) => cron_step(step, field)?,
            None => 1,
        };
        walk(&mut matched, start, last, step);
    }
    let folded: BTreeSet<i64> = matched
        .into_iter()
        .map(|value| {
            if field.canonical_max != field.max && value == field.max {
                field.min
            } else {
                value
            }
        })
        .collect();
    Ok(folded.into_iter().collect())
}

/// 最短的等价写法，不以 `*` 开头：单个值、`a-b`、`a-b/n`，或连续段的逗号列表。
fn encode_cron_field(values: &[i64]) -> String {
    let first = values[0];
    if values.len() == 1 {
        return first.to_string();
    }
    let last = values[values.len() - 1];
    let step = values[1] - first;
    if values.windows(2).all(|pair| pair[1] - pair[0] == step) {
        return if step == 1 {
            format!("{first}-{last}")
        } else {
            format!("{first}-{last}/{step}")
        };
    }
    let mut parts = Vec::new();
    let mut run_start = first;
    for pair in values.windows(2) {
        if pair[1] == pair[0] + 1 {
            continue;
        }
        parts.push(if run_start == pair[0] {
            run_start.to_string()
        } else {
            format!("{run_start}-{}", pair[0])
        });
        run_start = pair[1];
    }
    parts.push(if run_start == last {
        run_start.to_string()
    } else {
        format!("{run_start}-{last}")
    });
    parts.join(",")
}

/// 从最小值起按步长走一遍，同解析时那样把周日的 7 并到 0。
fn star_walk(field: &CronField, step: i64) -> Vec<i64> {
    let mut walked = BTreeSet::new();
    let mut value = field.min;
    while value <= field.max {
        walked.insert(if field.canonical_max != field.max && value == field.max {
            field.min
        } else {
            value
        });
        value += step;
    }
    walked.into_iter().collect()
}

/// 以 `*` 开头的字段的规范写法：全部值是 `*`，否则取覆盖最多的 `*/n`，剩下的值接在后面。保留 `*` 开头才能保留
/// 日与星期两段「与」还是「或」的选择。
fn encode_star_cron_field(values: &[i64], field: &CronField) -> String {
    if values.len() as i64 == field.canonical_max - field.min + 1 {
        return "*".into();
    }
    let present: BTreeSet<i64> = values.iter().copied().collect();
    let mut best: Option<(i64, Vec<i64>)> = None;
    for step in 1..=field.max - field.min + 1 {
        let walk = star_walk(field, step);
        let longer = best
            .as_ref()
            .is_none_or(|(_, best)| walk.len() > best.len());
        if longer && walk.iter().all(|value| present.contains(value)) {
            best = Some((step, walk));
        }
    }
    let (step, walk) =
        best.expect("the widest step yields the minimum, which a `*` field always matches");
    let remaining: Vec<i64> = values
        .iter()
        .copied()
        .filter(|value| !walk.contains(value))
        .collect();
    if remaining.is_empty() {
        format!("*/{step}")
    } else {
        format!("*/{step},{}", encode_cron_field(&remaining))
    }
}

/// 解析一个五段的 cron 表达式（分 时 日 月 星期）并给出规范写法。
pub fn parse_cron_expression(expression: &str) -> Result<ParsedCron> {
    if expression.is_empty() || js_trim(expression) != expression {
        return Err(ScheduleError::input(
            "invalid_rule",
            "cron.expression must be a non-empty trimmed string.",
        ));
    }
    let fields: Vec<&str> = expression
        .split(is_js_whitespace)
        .filter(|field| !field.is_empty())
        .collect();
    if fields.len() != 5 {
        return Err(ScheduleError::input(
            "invalid_rule",
            "cron.expression must contain exactly five whitespace-separated fields: minute hour day-of-month month day-of-week.",
        ));
    }
    let mut values = Vec::new();
    let mut canonical = Vec::new();
    let mut stars = Vec::new();
    for (raw, field) in fields.iter().zip(&CRON_FIELDS) {
        let matched = cron_field_values(raw, field)?;
        let star = raw.starts_with('*');
        canonical.push(if star {
            encode_star_cron_field(&matched, field)
        } else {
            encode_cron_field(&matched)
        });
        values.push(matched);
        stars.push(star);
    }
    let mut values = values.into_iter();
    Ok(ParsedCron {
        expression: canonical.join(" "),
        minutes: values.next().unwrap_or_default(),
        hours: values.next().unwrap_or_default(),
        days_of_month: values.next().unwrap_or_default(),
        months: values.next().unwrap_or_default(),
        days_of_week: values.next().unwrap_or_default(),
        day_of_month_star: stars[2],
        day_of_week_star: stars[4],
    })
}

pub fn canonicalize_cron_expression(expression: &str) -> Result<String> {
    Ok(parse_cron_expression(expression)?.expression)
}

impl ParsedCron {
    /// Vixie 的日与星期：两段都不以 `*` 开头时任一段匹配即可，否则两段都要匹配。
    fn matches(&self, date: Date) -> bool {
        if !self.months.contains(&i64::from(date.month)) {
            return false;
        }
        let day_of_month = self.days_of_month.contains(&i64::from(date.day));
        let day_of_week = self.days_of_week.contains(&i64::from(date.weekday() % 7));
        if !self.day_of_month_star && !self.day_of_week_star {
            day_of_month || day_of_week
        } else {
            day_of_month && day_of_week
        }
    }

    fn has_month(&self, date: Date) -> bool {
        self.months.contains(&i64::from(date.month))
    }

    /// 一天里的各个时刻，按墙钟升序。
    fn times(&self) -> Vec<Time> {
        self.hours
            .iter()
            .flat_map(|hour| {
                self.minutes
                    .iter()
                    .map(move |minute| Time::new(*hour, *minute, 0, 0))
            })
            .collect()
    }
}

/// `floor` 之后第一次匹配的时刻；最远找 400 年，找不到就是永远不会匹配。
fn next_cron_target(parsed: &ParsedCron, zone: &TimeZone, floor: i64) -> Option<String> {
    let times = parsed.times();
    let first_date = local_date(floor, zone);
    let floor_time = local_time(floor, zone);
    let last_date = first_date
        .add_years(CRON_SEARCH_HORIZON_YEARS)
        .min(ceiling_date());
    let mut date = first_date;
    while date <= last_date {
        if !parsed.has_month(date) {
            date = date.first_of_next_month();
            continue;
        }
        if parsed.matches(date) {
            for time in &times {
                // 第一天只看还能晚于 floor 的时刻
                if date == first_date && *time < floor_time {
                    continue;
                }
                let Some(target) = local_instant(date, *time, zone) else {
                    continue;
                };
                if target > MAX_FOUR_DIGIT_YEAR_MS {
                    return None;
                }
                if target >= MIN_FOUR_DIGIT_YEAR_MS && target > floor {
                    return Some(iso(target));
                }
            }
        }
        date = date.add_days(1);
    }
    None
}

/// 决定时刻及以前最近一次匹配的时刻，不早于已提交的目标；往回最远找 400 年，找不到就用已提交的目标。
fn latest_cron_occurrence(
    parsed: &ParsedCron,
    zone: &TimeZone,
    decision: i64,
    saved_target: i64,
) -> i64 {
    let times = parsed.times();
    let mut date = Date::from_days(decision.div_euclid(crate::time::DAY_MS)).add_days(1);
    let floor_date = local_date(MIN_FOUR_DIGIT_YEAR_MS, zone);
    let first_date = date.add_years(-CRON_SEARCH_HORIZON_YEARS).max(floor_date);
    while date >= first_date {
        if !parsed.has_month(date) {
            date = date.last_of_previous_month();
            continue;
        }
        if parsed.matches(date) {
            // 这天最早的（存在的）时刻已晚于决定时刻，这天的其余时刻也都更晚
            let earliest = times
                .iter()
                .find_map(|time| local_instant(date, *time, zone));
            if earliest.is_some_and(|earliest| earliest > decision) {
                date = date.add_days(-1);
                continue;
            }
            for time in times.iter().rev() {
                let Some(candidate) = local_instant(date, *time, zone) else {
                    continue;
                };
                if candidate > decision || candidate < MIN_FOUR_DIGIT_YEAR_MS {
                    continue;
                }
                return candidate.max(saved_target);
            }
        }
        date = date.add_days(-1);
    }
    saved_target
}

// ── 给模型的文本 ────────────────────────────────────────────────────────────

/// 工具结果里的任务视图：记录加上 `state`（到没到期）、`deliveryMode` 与
/// `scheduledLocal`：下一次的当地时间与星期，按任务的时区（没有时区的规则按本机），模型据此答复用户，不必自己从 UTC 换算。
pub fn schedule_view(record: &ScheduleRecord, now: i64) -> Value {
    let mut view = record.to_json();
    let state = if now >= record.scheduled_ms() {
        "overdue"
    } else {
        "scheduled"
    };
    view.insert("state".into(), state.into());
    view.insert("deliveryMode".into(), "host".into());
    let zone = match &record.rule {
        Rule::Daily { time_zone, .. }
        | Rule::Weekly { time_zone, .. }
        | Rule::Cron { time_zone, .. } => {
            zone(time_zone).expect("decoded records carry valid zones")
        }
        Rule::After { .. } | Rule::At | Rule::Every { .. } => TimeZone::system(),
    };
    view.insert(
        "scheduledLocal".into(),
        local_label(record.scheduled_ms(), &zone).into(),
    );
    Value::Object(view)
}

fn json_string(text: &str) -> String {
    serde_json::to_string(text).expect("strings always serialize")
}

/// 一次性任务到期时给模型的提醒。`occurrence_at` 是这次的时刻（到点投递是记录的时刻，立即运行是现在）。
pub fn reminder_framing(record: &ScheduleRecord, occurrence_at: &str) -> String {
    [
        "[SCHEDULE REMINDER]".to_owned(),
        SCHEDULED_MESSAGE_FRAMING.to_owned(),
        format!("schedule_id_json: {}", json_string(&record.id)),
        format!("occurrence_at: {occurrence_at}"),
        format!("reminder_prompt_json: {}", json_string(&record.prompt)),
    ]
    .join("\n")
}

/// 同一会话里一起到期的重复任务合成一条提醒，按给出的顺序。
pub fn recurring_batch_framing(reminders: &[(&ScheduleRecord, String)]) -> String {
    let payload: Vec<Value> = reminders
        .iter()
        .map(|(record, occurrence_at)| {
            json!({
                "schedule_id": record.id,
                "occurrence_at": occurrence_at,
                "reminder_prompt": record.prompt,
            })
        })
        .collect();
    [
        "[SCHEDULE REMINDER BATCH]".to_owned(),
        SCHEDULED_MESSAGE_FRAMING.to_owned(),
        format!("reminders_json: {}", Value::Array(payload)),
    ]
    .join("\n")
}
