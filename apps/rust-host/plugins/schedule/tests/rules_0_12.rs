//! 与 0.12 逐例比对规则：`fixtures/rules-0.12.json` 是 0.12 的 domain.ts 在 Electron 自带的 Node 与 ICU 下算出的结果
//! （生成时的 ICU 与时区库版本记在文件里）。覆盖时区名的规范写法、cron 的规范写法、`at` 的解析，以及每天、每周、cron 与
//! 间隔重复的规则在 17 个时区（含夏令时的重叠与空缺、半小时的夏令时、跳过一天的 Pacific/Apia）里建记录，再连续投递几次
//! （每次在到期之后不同的延迟决定），逐步比对最近一次到期与下一次。
//!
//! 只接受时区名在别名写法上的差异：两边都认这个时区，只是规范名不同（0.12 按 ICU，如 `Asia/Kolkata` 写成 `Asia/Calcutta`），
//! 且两个名字在一组时刻上的偏移完全相同。其余必须逐字相同。

use ftai_plugin_schedule::rules::{
    self, ScheduleError, ScheduleRecord, canonicalize_cron_expression, canonicalize_time_zone,
    parse_at_input, resolve_recurring,
};
use ftai_plugin_schedule::time::{offset_ms, parse_canonical_instant, zone};
use serde_json::{Value, json};

fn outcome<T: Into<Value>>(result: Result<T, ScheduleError>) -> Value {
    match result {
        Ok(value) => json!({ "ok": value.into() }),
        Err(ScheduleError::Input { code, message }) => json!({ "input": [code, message] }),
        Err(ScheduleError::Log(message)) => json!({ "log": message }),
    }
}

fn ms(text: &str) -> i64 {
    parse_canonical_instant(text).unwrap()
}

/// 建好的记录只比规则字段与目标（id、标题、指令是固定的）。
fn created(result: Result<ScheduleRecord, ScheduleError>) -> (Value, Option<ScheduleRecord>) {
    match result {
        Ok(record) => {
            let mut fields = record.to_json();
            for key in ["id", "kind", "title", "prompt"] {
                fields.remove(key);
            }
            (json!({ "ok": fields }), Some(record))
        }
        Err(error) => (outcome::<Value>(Err(error)), None),
    }
}

/// 规则随时区库版本变过的时区：结果取决于本机的时区库（0.12 用 Electron 自带 ICU 的，Rust 读系统的，Windows 用 jiff
/// 自带的），差异只打印、不算失败。Africa/Casablanca：时区库 2026 年的版本改了摩洛哥的规则，2025c 里 2026 年 9 月是 +01，
/// 新版里是 +00。
const TZDATA_SENSITIVE: &[&str] = &["Africa/Casablanca"];

const DELAYS: [i64; 4] = [0, 3_600_000, 2 * 86_400_000 + 17, 40 * 86_400_000];

/// 连续投递：每一步在目标之后的不同延迟决定，下一步从下一次接着走。
fn chain(record: Option<ScheduleRecord>) -> Value {
    let Some(mut current) = record else {
        return json!([]);
    };
    let mut steps = Vec::new();
    for delay in DELAYS {
        let accepted_at = current.scheduled_ms() + delay;
        match resolve_recurring(&current, accepted_at) {
            Ok(occurrence) => {
                let next = occurrence.next_scheduled_at.as_deref().map(ms);
                steps.push(json!([accepted_at, ms(&occurrence.occurrence_at), next]));
                let Some(next) = occurrence.next_scheduled_at else {
                    break;
                };
                current.scheduled_at = next;
            }
            Err(error) => {
                steps.push(json!([accepted_at, outcome::<Value>(Err(error))]));
                break;
            }
        }
    }
    Value::Array(steps)
}

/// 两个时区名是不是同一个时区：在一组时刻上偏移都相同。
fn same_zone(left: &str, right: &str) -> bool {
    let (Ok(left), Ok(right)) = (zone(left), zone(right)) else {
        return false;
    };
    let instants = (1900..=2040).step_by(7).flat_map(|year| {
        ["01-15", "04-15", "07-15", "10-15"].map(move |day| format!("{year}-{day}T12:00:00.000Z"))
    });
    instants.into_iter().all(|instant| {
        let at = ms(&instant);
        offset_ms(&left, at) == offset_ms(&right, at)
    })
}

#[test]
fn every_rule_case_matches_what_0_12_computes() {
    let fixture: Value = serde_json::from_str(include_str!("fixtures/rules-0.12.json")).unwrap();
    let cases = fixture["cases"].as_array().unwrap();
    let mut mismatches = Vec::new();
    let mut aliases = Vec::new();
    let mut tzdata = Vec::new();
    for case in cases {
        let (actual, steps) = match case["op"].as_str().unwrap() {
            "zone" => (
                outcome(canonicalize_time_zone(case["input"].as_str().unwrap())),
                None,
            ),
            "cron" => (
                outcome(canonicalize_cron_expression(
                    case["input"].as_str().unwrap(),
                )),
                None,
            ),
            "at" => (outcome(parse_at_input(&case["input"])), None),
            "every" => {
                let (out, record) = created(rules::create_every(
                    "s",
                    "p",
                    case["seconds"].as_f64().unwrap(),
                    case["now"].as_i64().unwrap(),
                    "t",
                ));
                (out, Some(chain(record)))
            }
            op => {
                let zone = &case["zone"];
                let now = case["now"].as_i64().unwrap();
                let result = match op {
                    "daily" => rules::create_daily(
                        "s",
                        "p",
                        &json!({ "time": case["time"], "time_zone": zone }),
                        now,
                        "t",
                    ),
                    "weekly" => rules::create_weekly(
                        "s",
                        "p",
                        &json!({ "time": case["time"], "time_zone": zone, "weekdays": case["weekdays"] }),
                        now,
                        "t",
                    ),
                    _ => rules::create_cron(
                        "s",
                        "p",
                        &json!({ "expression": case["expression"], "time_zone": zone }),
                        now,
                        "t",
                    ),
                };
                let (out, record) = created(result);
                (out, Some(chain(record)))
            }
        };
        let mut actual = actual;
        // 时区名（单独比的，与建好的记录里的）只差在别名写法上
        let names = if case["op"] == "zone" {
            (actual["ok"].as_str(), case["out"]["ok"].as_str())
        } else {
            (
                actual["ok"]["timeZone"].as_str(),
                case["out"]["ok"]["timeZone"].as_str(),
            )
        };
        if let (Some(ours), Some(theirs)) = names
            && ours != theirs
            && same_zone(ours, theirs)
        {
            let alias = format!("0.12 {theirs}，Rust {ours}");
            if !aliases.contains(&alias) {
                aliases.push(alias);
            }
            let theirs = Value::from(theirs);
            if case["op"] == "zone" {
                actual["ok"] = theirs;
            } else {
                actual["ok"]["timeZone"] = theirs;
            }
        }
        if actual != case["out"] || steps.as_ref().is_some_and(|steps| steps != &case["steps"]) {
            let line = format!(
                "{case}\n  Rust: {actual} {}",
                steps.map(|steps| steps.to_string()).unwrap_or_default()
            );
            if case["zone"]
                .as_str()
                .is_some_and(|zone| TZDATA_SENSITIVE.contains(&zone))
            {
                tzdata.push(line);
            } else {
                mismatches.push(line);
            }
        }
    }
    println!("别名写法不同（接受）：\n{}", aliases.join("\n"));
    println!(
        "时区库版本不同（0.12 是 ICU {} 的 {}）：\n{}",
        fixture["icu"],
        fixture["tz"],
        tzdata.join("\n")
    );
    assert!(
        mismatches.is_empty(),
        "{} of {} cases differ from 0.12:\n{}",
        mismatches.len(),
        cases.len(),
        mismatches.join("\n")
    );
}
