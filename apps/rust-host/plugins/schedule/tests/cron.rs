//! 由 0.12 的 `packages/plugins/schedule/tests/cron.test.ts` 逐例翻译：cron 的解析与规范写法、目标的选择（夏令时的空缺与重叠、
//! 日与星期两段的「与」「或」、停机后只取最近一次）、存下的记录的解码，以及改成 cron 或从 cron 改走的时间修改。
//! 期望值、错误码与英文说明照抄 0.12；`toThrow(正则)` 换成「说明里含这段文字」。
//!
//! 没翻的：
//! - `rejects cron records from the legacy Session decoder`：旧版会话事件（`decodeScheduleChange`、`foldScheduleEvents`），Rust 不移植。
//! - `converts a walked date once while it lies beyond the decision`：唯一的断言是用 `vi.spyOn` 数 Temporal 的
//!   `toPlainDateTime` 调用次数，Rust 里没有对应的观测点。
//! - `stops an unsatisfiable rule at the documented horizon instead of the year ceiling` 只翻了结果；数 `add`/`subtract`
//!   调用次数的那部分同上，翻不了（400 年的上限在结果上看不出来：公历每 400 年重复一次，找不到的永远找不到）。
//! - `now`/`acceptedAt` 为 `NaN`、`0.5` 的输入：Rust 的时刻是 i64，表示不了。
//! - `Object.isFrozen` 与 `toBe` 的引用相等：JS 特有。
//!
//! 时区名只接受别名写法上的差异（0.12 按 ICU 把别名换成规范名，Rust 按 jiff 保留传入的名字），遇到的地方在注释里注明。

use ftai_plugin_schedule::rules::{
    self, RecurringOccurrence, Rule, ScheduleError, ScheduleRecord, canonicalize_cron_expression,
    canonicalize_time_zone, parse_cron_input, recurring_batch_framing, resolve_recurring,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::update::{Content, UpdateOutcome, resolve_update};
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

const DAY_MS: i64 = 86_400_000;
/// `Date.parse('0000-12-31T23:59:59.999Z')`：四位年份之前的最后一毫秒。
const LAST_MS_OF_YEAR_ZERO: i64 = -62_135_596_800_001;
/// `Date.parse('+010000-01-01T00:00:00Z')`：四位年份之后的第一毫秒。
const FIRST_MS_OF_YEAR_10000: i64 = 253_402_300_800_000;

/// `Date.parse`：规范的 UTC 时刻，毫秒可以省略。
fn ms(text: &str) -> i64 {
    let canonical = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&canonical).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

#[track_caller]
fn input_error<T: std::fmt::Debug>(result: Result<T, ScheduleError>) -> (&'static str, String) {
    match result {
        Err(ScheduleError::Input { code, message }) => (code, message),
        other => panic!("expected ScheduleInputError, got {other:?}"),
    }
}

#[track_caller]
fn log_error<T: std::fmt::Debug>(result: Result<T, ScheduleError>) -> String {
    match result {
        Err(ScheduleError::Log(message)) => message,
        other => panic!("expected ScheduleLogError, got {other:?}"),
    }
}

/// `toThrow(正则)`：不论哪种错误，只看说明。
#[track_caller]
fn error_message<T: std::fmt::Debug>(result: Result<T, ScheduleError>) -> String {
    match result {
        Err(error) => error.to_string(),
        Ok(value) => panic!("expected an error, got {value:?}"),
    }
}

fn occurrence(at: &str, next: Option<&str>) -> RecurringOccurrence {
    RecurringOccurrence {
        occurrence_at: at.to_owned(),
        next_scheduled_at: next.map(str::to_owned),
    }
}

fn try_cron(now: &str, expression: &str, time_zone: &str) -> Result<ScheduleRecord, ScheduleError> {
    rules::create_cron(
        "cron",
        "  Cron reminder  ",
        &json!({ "expression": expression, "time_zone": time_zone }),
        ms(now),
        "Cron reminder",
    )
}

/// 0.12 测试里的 `cron(now, expression, timeZone = 'UTC')`。
fn cron(now: &str, expression: &str, time_zone: &str) -> ScheduleRecord {
    try_cron(now, expression, time_zone).unwrap()
}

fn decision(record: &ScheduleRecord, now: &str) -> Result<RecurringOccurrence, ScheduleError> {
    resolve_recurring(record, ms(now))
}

/// `{ ...record, expression }`。
fn with_expression(record: &ScheduleRecord, expression: &str) -> ScheduleRecord {
    let Rule::Cron { time_zone, .. } = &record.rule else {
        panic!("expected a cron record");
    };
    ScheduleRecord {
        rule: Rule::Cron {
            expression: expression.to_owned(),
            time_zone: time_zone.clone(),
        },
        ..record.clone()
    }
}

/// `{ ...record, ...fields }`，按 0.12 写出的 JSON 合并。
fn merged(record: &ScheduleRecord, fields: Value) -> Value {
    let mut object = record.to_json();
    for (key, value) in fields.as_object().unwrap() {
        object.insert(key.clone(), value.clone());
    }
    Value::Object(object)
}

// ── cron occurrence resolution across a DST fall-back ─────────────────────────

#[test]
fn keeps_the_repeated_dst_hour_as_the_latest_due_occurrence() {
    // 2026-11-01 America/New_York 的 01:00-01:59 走两遍：01:45 EDT 是 05:45Z，06:30Z 的决定时刻是第二遍的 01:30 EST。
    // 规则的 01:45 在墙钟上晚于这个 01:30，却落在较早的那一遍，所以已提交的目标早于上一个间隔时也照样到期。
    let record = cron("2026-10-25T05:45:00.000Z", "45 1 * * 0", "America/New_York");
    assert_eq!(
        decision(&record, "2026-11-01T06:30:00.000Z")
            .unwrap()
            .occurrence_at,
        "2026-11-01T05:45:00.000Z"
    );
}

// ── cron occurrence resolution when the due local date is not the UTC decision date ──

#[test]
fn resolves_a_due_local_date_one_day_after_the_utc_decision_date() {
    // Pacific/Kiritimati 是 UTC+14，11:00Z 时本地已是第二天：到期的本地 00:30 属于 UTC 决定日期的后一天，
    // 只从决定时刻的 UTC 日期往回找会找到前一天的。
    let zone_name = "Pacific/Kiritimati";
    let zone = TimeZone::get(zone_name).unwrap();
    let decision_at = ms("2026-01-01T11:00:00.000Z");
    let record = rules::create_cron(
        "date-line",
        "Date line",
        &json!({ "expression": "30 0 * * *", "time_zone": zone_name }),
        ms("2025-12-31T00:00:00.000Z"),
        "Date line",
    )
    .unwrap();
    let resolved = ms(&resolve_recurring(&record, decision_at)
        .unwrap()
        .occurrence_at);
    assert_eq!(resolved, ms("2026-01-01T10:30:00.000Z"));
    // 逐分钟扫一遍决定时刻前四天，找到的是同一次，且不是决定时刻本身：确实是找出来的
    let mut scanned = None;
    let mut at = decision_at - 4 * DAY_MS;
    while at <= decision_at {
        let local = Timestamp::from_millisecond(at)
            .unwrap()
            .to_zoned(zone.clone());
        if local.hour() == 0 && local.minute() == 30 && local.second() == 0 {
            scanned = Some(local.timestamp().as_millisecond());
        }
        at += 60_000;
    }
    assert_eq!(Some(resolved), scanned);
    assert_ne!(resolved, decision_at);
    // 只从 UTC 日期往回找会取到更早的一次，这个用例把两种做法区分开
    let utc_date = Timestamp::from_millisecond(decision_at)
        .unwrap()
        .to_zoned(TimeZone::UTC)
        .date();
    let bounded = utc_date
        .at(0, 30, 0, 0)
        .to_zoned(zone)
        .unwrap()
        .timestamp()
        .as_millisecond();
    assert!(bounded < resolved);
    assert!(bounded <= decision_at);
}

// ── cron expression parsing and canonicalization ──────────────────────────────

#[test]
fn canonicalizes_expressions_idempotently() {
    let cases = [
        ("0 0 * * *", "0 0 * * *"),
        ("*/15 9-17 * * 1-5", "*/15 9-17 * * 1-5"),
        ("30,10,20 * * * *", "10-30/10 * * * *"),
        ("20,30,10 * * * *", "10-30/10 * * * *"),
        ("0,0,30 * * * *", "0-30/30 * * * *"),
        ("*/1 * * * *", "* * * * *"),
        ("0 0 */2 * *", "0 0 */2 * *"),
        ("0-59/1 0 * * *", "0-59 0 * * *"),
        ("0-59 0-23 1-31 1-12 0-7", "0-59 0-23 1-31 1-12 0-6"),
        ("0 0 * * 0", "0 0 * * 0"),
        ("0 0 * * 7", "0 0 * * 0"),
        ("0 0 * * 1-2,3-4", "0 0 * * 1-4"),
        ("0 0 * * 5-7", "0 0 * * 0,5-6"),
        ("1,3,5 * * * *", "1-5/2 * * * *"),
        ("1-5/2 * * * *", "1-5/2 * * * *"),
        ("00 09 * * 5,4,3,2,1", "0 9 * * 1-5"),
        ("0 0 1-15/2 * *", "0 0 1-15/2 * *"),
        ("0 0 * * */7", "0 0 * * */7"),
        ("0 0 * * */3", "0 0 * * */3"),
        // 规范写法保留每段是否以 `*` 开头：以 `*` 开头的仍以 `*` 开头，不以 `*` 开头的不会变成以 `*` 开头，
        // 存下的规范写法因此保留日与星期两段的「与」「或」
        ("0 9 1-31 * */7", "0 9 1-31 * */7"),
        ("0 9 * * */7", "0 9 * * */7"),
        ("0 9 * * */2", "0 9 * * */2"),
        ("0 9 */31 * 1", "0 9 */31 * 1"),
        ("0 9 */2 * 1", "0 9 */2 * 1"),
        ("0 9 */2,4 * *", "0 9 */2,4 * *"),
        ("0 9 1-31/2 * 1", "0 9 1-31/2 * 1"),
        ("0 9 * * 1", "0 9 * * 1"),
        ("* * * * *", "* * * * *"),
    ];
    for (input, canonical) in cases {
        assert_eq!(
            canonicalize_cron_expression(input).unwrap(),
            canonical,
            "{input}"
        );
        assert_eq!(
            canonicalize_cron_expression(canonical).unwrap(),
            canonical,
            "{canonical}"
        );
    }
}

#[test]
fn keeps_the_unrestricted_star_distinct_from_an_explicit_full_range() {
    assert_eq!(
        canonicalize_cron_expression("* * * * *").unwrap(),
        "* * * * *"
    );
    assert_eq!(
        canonicalize_cron_expression("0-59 0-23 1-31 1-12 0-7").unwrap(),
        "0-59 0-23 1-31 1-12 0-6"
    );
    assert_eq!(
        canonicalize_cron_expression("*,5 0 * * *").unwrap(),
        "* 0 * * *"
    );
    assert_eq!(
        canonicalize_cron_expression("5,* 0 * * *").unwrap(),
        "0-59 0 * * *"
    );
}

#[test]
fn preserves_every_field_star_flag_and_idempotence_across_canonicalization() {
    let expressions = [
        "0 9 1-31 * */7",
        "0 9 */31 * 1",
        "0 9 */2 * 1",
        "0 9 * * */7",
        "0 9 * * 1",
        "*/1 * * * *",
        "0 9 */2,4 * *",
        "0 9 1-31/2 * 1",
        "0 9 * * */2",
        "0 9 */30 * *",
        "0,0,30 * * * *",
    ];
    for expression in expressions {
        let canonical = canonicalize_cron_expression(expression).unwrap();
        assert_eq!(canonicalize_cron_expression(&canonical).unwrap(), canonical);
        let fields: Vec<&str> = expression.split(' ').collect();
        let canonical_fields: Vec<&str> = canonical.split(' ').collect();
        assert_eq!(canonical_fields.len(), fields.len(), "{expression}");
        for (field, canonical_field) in fields.iter().zip(&canonical_fields) {
            assert_eq!(
                canonical_field.starts_with('*'),
                field.starts_with('*'),
                "{expression} -> {canonical}"
            );
        }
    }
}

#[test]
fn resolves_an_expression_exactly_like_its_stored_canonical_spelling() {
    let expressions = [
        "0 9 1-31 * */7",
        "0 9 */31 * 1",
        "0 9 */2 * 1",
        "0 9 * * */7",
        "0 9 * * 1",
        "0 9 */2,4 * *",
        "0 9 1-31/2 * 1",
        "0 9 * * */2",
        "0 0 1-31 * 5",
    ];
    let floors = [
        "2026-09-02T00:00:00Z",
        "2026-09-13T00:00:00Z",
        "2026-09-20T00:00:00Z",
    ];
    for expression in expressions {
        let canonical = canonicalize_cron_expression(expression).unwrap();
        for floor in floors {
            let record = cron(floor, expression, "UTC");
            let raw = with_expression(&record, expression);
            let stored = with_expression(&record, &canonical);
            let later = (ms(floor) + DAY_MS).max(record.scheduled_ms() + 1);
            assert_eq!(
                resolve_recurring(&raw, later),
                resolve_recurring(&stored, later),
                "{expression} from {floor}"
            );
        }
    }
}

#[test]
fn keeps_a_star_led_day_field_from_changing_the_day_rule_after_storage() {
    let star_led = cron("2026-09-01T00:00:00Z", "0 9 1-31 * */7", "UTC");
    let restricted = with_expression(&star_led, "0 9 1-31 * 0");
    let Rule::Cron { expression, .. } = &star_led.rule else {
        panic!("expected a cron record");
    };
    assert_eq!(expression, "0 9 1-31 * */7");
    assert_eq!(
        decision(&star_led, "2026-09-07T00:00:00Z")
            .unwrap()
            .next_scheduled_at
            .as_deref(),
        Some("2026-09-13T09:00:00.000Z")
    );
    assert_eq!(
        decision(&restricted, "2026-09-07T00:00:00Z")
            .unwrap()
            .next_scheduled_at
            .as_deref(),
        Some("2026-09-07T09:00:00.000Z")
    );
}

#[test]
fn rejects_malformed_expressions() {
    let cases = [
        ("six fields", "0 0 * * * *", "exactly five"),
        ("four fields", "0 0 * *", "exactly five"),
        ("a macro", "@daily", "exactly five"),
        ("last day", "0 0 L * *", "day-of-month"),
        ("nearest weekday", "0 0 15W * *", "day-of-month"),
        ("nth weekday", "0 0 * * 1#2", "day-of-week"),
        ("a month name", "0 0 * JAN *", "month"),
        ("a weekday name", "0 0 * * MON", "day-of-week"),
        (
            "minute above range",
            "60 0 * * *",
            "minute field value 60 is outside 0-59",
        ),
        (
            "hour above range",
            "0 24 * * *",
            "hour field value 24 is outside 0-23",
        ),
        (
            "day-of-month below range",
            "0 0 0 * *",
            "day-of-month field value 0 is outside 1-31",
        ),
        (
            "day-of-month above range",
            "0 0 32 * *",
            "day-of-month field value 32 is outside 1-31",
        ),
        (
            "month below range",
            "0 0 * 0 *",
            "month field value 0 is outside 1-12",
        ),
        (
            "month above range",
            "0 0 * 13 *",
            "month field value 13 is outside 1-12",
        ),
        (
            "weekday above range",
            "0 0 * * 8",
            "day-of-week field value 8 is outside 0-7",
        ),
        (
            "inverted day-of-month range",
            "0 0 20-10 * *",
            "day-of-month field range 20-10 is inverted",
        ),
        (
            "inverted month range",
            "0 0 * 12-1 *",
            "month field range 12-1 is inverted",
        ),
        (
            "zero step",
            "*/0 * * * *",
            "minute field step must be a positive integer",
        ),
        (
            "zero range step",
            "0-10/0 * * * *",
            "minute field step must be a positive integer",
        ),
        (
            "empty first element",
            "0,,1 * * * *",
            "minute field must not contain an empty list element",
        ),
        (
            "trailing comma",
            "0 0 * * 1,",
            "day-of-week field must not contain an empty list element",
        ),
        ("a bare step", "5/2 * * * *", "minute field element \"5/2\""),
        (
            "a bare star suffix",
            "*5 * * * *",
            "minute field element \"*5\"",
        ),
        (
            "a negative value",
            "-5 * * * *",
            "minute field element \"-5\"",
        ),
        (
            "leading whitespace",
            " 0 0 * * *",
            "non-empty trimmed string",
        ),
        (
            "trailing whitespace",
            "0 0 * * * ",
            "non-empty trimmed string",
        ),
        ("empty text", "", "non-empty trimmed string"),
        ("blank text", " ", "non-empty trimmed string"),
    ];
    for (label, expression, message) in cases {
        let (_, actual) = input_error(canonicalize_cron_expression(expression));
        assert!(actual.contains(message), "{label}: {actual}");
    }
}

#[test]
fn normalizes_a_cron_selector_without_calculating_a_target() {
    assert_eq!(
        parse_cron_input(
            &json!({ "expression": "*/15 9-17 * * 1-5", "time_zone": "Asia/Shanghai" })
        )
        .unwrap(),
        ("*/15 9-17 * * 1-5".to_owned(), "Asia/Shanghai".to_owned())
    );
    assert_eq!(
        parse_cron_input(&json!({ "expression": "00 09 * * 7", "time_zone": "US/Eastern" }))
            .unwrap(),
        (
            "0 9 * * 0".to_owned(),
            canonicalize_time_zone("US/Eastern").unwrap()
        )
    );
}

#[test]
fn rejects_malformed_cron_selectors() {
    let cases = [
        (json!(null), "invalid_rule"),
        (json!([]), "invalid_rule"),
        (json!({}), "invalid_rule"),
        (json!({ "expression": "0 0 * * *" }), "invalid_rule"),
        (json!({ "time_zone": "UTC" }), "invalid_rule"),
        (
            json!({ "expression": "0 0 * * *", "time_zone": "UTC", "extra": true }),
            "invalid_rule",
        ),
        (
            json!({ "expression": 7, "time_zone": "UTC" }),
            "invalid_rule",
        ),
        (
            json!({ "expression": "0 0 L * *", "time_zone": "UTC" }),
            "invalid_rule",
        ),
        (
            json!({ "expression": "0 0 * * *", "time_zone": 7 }),
            "invalid_time_zone",
        ),
        (
            json!({ "expression": "0 0 * * *", "time_zone": "+08:00" }),
            "invalid_time_zone",
        ),
        (
            json!({ "expression": "0 0 * * *", "time_zone": "Unknown/Zone" }),
            "invalid_time_zone",
        ),
    ];
    for (input, code) in cases {
        assert_eq!(input_error(parse_cron_input(&input)).0, code, "{input}");
    }
}

// ── cron target selection ─────────────────────────────────────────────────────

#[test]
fn chooses_the_first_strictly_future_matching_minute_in_the_rule_zone() {
    let record = cron("2026-09-16T00:00:00Z", "30 9 * * *", "Asia/Shanghai");
    assert_eq!(
        Value::Object(record.to_json()),
        json!({
            "id": "cron", "kind": "cron", "title": "Cron reminder", "prompt": "Cron reminder",
            "expression": "30 9 * * *", "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-16T01:30:00.000Z",
        })
    );
}

#[test]
fn selects_the_strictly_future_instant() {
    let cases = [
        ("2026-09-16T09:29:59.999Z", "2026-09-16T09:30:00.000Z"),
        ("2026-09-16T09:30:00.000Z", "2026-09-17T09:30:00.000Z"),
        ("2026-09-16T09:30:00.001Z", "2026-09-17T09:30:00.000Z"),
    ];
    for (now, scheduled_at) in cases {
        assert_eq!(
            cron(now, "30 9 * * *", "UTC").scheduled_at,
            scheduled_at,
            "{now}"
        );
    }
}

#[test]
fn selects_the_next_calendar_occurrence() {
    let cases = [
        (
            "2026-04-01T00:00:00Z",
            "0 0 31 * *",
            "2026-05-31T00:00:00.000Z",
        ),
        (
            "2026-01-01T00:00:00Z",
            "0 0 29 2 *",
            "2028-02-29T00:00:00.000Z",
        ),
        (
            "2026-09-16T00:00:00Z",
            "0 0 1 * *",
            "2026-10-01T00:00:00.000Z",
        ),
        (
            "2026-09-16T00:00:00Z",
            "0 0 * 1 *",
            "2027-01-01T00:00:00.000Z",
        ),
    ];
    for (now, expression, scheduled_at) in cases {
        assert_eq!(
            cron(now, expression, "UTC").scheduled_at,
            scheduled_at,
            "{expression} from {now}"
        );
    }
}

#[test]
fn skips_a_local_time_and_whole_date_that_fall_in_a_dst_gap() {
    let record = cron("2026-03-01T00:00:00Z", "30 2 * 3 0", "America/New_York");
    assert_eq!(record.scheduled_at, "2026-03-01T07:30:00.000Z");
    assert_eq!(
        decision(&record, "2026-03-08T12:00:00Z").unwrap(),
        occurrence("2026-03-01T07:30:00.000Z", Some("2026-03-15T06:30:00.000Z"))
    );
    assert_eq!(
        cron("2026-03-02T00:00:00Z", "30 2 * 3 0", "America/New_York").scheduled_at,
        "2026-03-15T06:30:00.000Z"
    );
    assert_eq!(
        decision(&record, "2026-03-15T06:30:00Z").unwrap(),
        occurrence("2026-03-15T06:30:00.000Z", Some("2026-03-22T06:30:00.000Z"))
    );
}

#[test]
fn uses_the_earlier_occurrence_of_a_dst_overlap_once_for_that_date() {
    let record = cron("2026-10-25T00:00:00Z", "30 1 * 11 0", "America/New_York");
    assert_eq!(record.scheduled_at, "2026-11-01T05:30:00.000Z");
    for now in [
        "2026-11-01T05:30:00Z",
        "2026-11-01T06:00:00Z",
        "2026-11-01T06:30:00Z",
    ] {
        assert_eq!(
            decision(&record, now).unwrap(),
            occurrence("2026-11-01T05:30:00.000Z", Some("2026-11-08T06:30:00.000Z")),
            "{now}"
        );
    }
}

#[test]
fn combines_day_of_month_and_day_of_week_like_vixie_cron() {
    let cases = [
        (
            "friday the 13th matches an earlier Friday",
            "2026-09-01T00:00:00Z",
            "0 0 13 * 5",
            "2026-09-04T00:00:00.000Z",
        ),
        (
            "friday the 13th matches the 13th alone",
            "2026-09-12T00:00:00Z",
            "0 0 13 * 5",
            "2026-09-13T00:00:00.000Z",
        ),
        (
            "a restricted day-of-month constrains alone",
            "2026-09-01T00:00:00Z",
            "0 0 13 * *",
            "2026-09-13T00:00:00.000Z",
        ),
        (
            "a restricted day-of-week constrains alone",
            "2026-09-01T00:00:00Z",
            "0 0 * * 5",
            "2026-09-04T00:00:00.000Z",
        ),
        (
            "two stars match every date",
            "2026-09-01T00:00:00Z",
            "0 0 * * *",
            "2026-09-02T00:00:00.000Z",
        ),
        (
            "an explicit full day-of-month stays restricted",
            "2026-09-01T00:00:00Z",
            "0 0 1-31 * 5",
            "2026-09-02T00:00:00.000Z",
        ),
        (
            "an explicit full day-of-week stays restricted",
            "2026-09-01T00:00:00Z",
            "0 0 13 * 0-7",
            "2026-09-02T00:00:00.000Z",
        ),
        (
            "a stepped day-of-month star accepts an odd matching Monday",
            "2026-09-01T00:00:00Z",
            "0 9 */2 * 1",
            "2026-09-07T09:00:00.000Z",
        ),
        (
            "a stepped day-of-month star rejects an even matching Monday",
            "2026-09-13T00:00:00Z",
            "0 9 */2 * 1",
            "2026-09-21T09:00:00.000Z",
        ),
        (
            "a stepped day-of-week star still requires its own match",
            "2026-09-02T00:00:00Z",
            "0 9 1-31 * */2",
            "2026-09-03T09:00:00.000Z",
        ),
        (
            "two stepped stars require both fields",
            "2026-09-02T00:00:00Z",
            "0 9 */2 * */2",
            "2026-09-03T09:00:00.000Z",
        ),
        (
            "a stepped day-of-month star with a bare day-of-week star",
            "2026-09-02T00:00:00Z",
            "0 9 */2 * *",
            "2026-09-03T09:00:00.000Z",
        ),
        (
            "a bare day-of-month star with a stepped day-of-week star",
            "2026-09-02T00:00:00Z",
            "0 9 * * */2",
            "2026-09-03T09:00:00.000Z",
        ),
        (
            "a bare day-of-month star keeps only the weekday restriction",
            "2026-09-13T00:00:00Z",
            "0 9 * * 1",
            "2026-09-14T09:00:00.000Z",
        ),
    ];
    for (label, now, expression, scheduled_at) in cases {
        assert_eq!(
            cron(now, expression, "UTC").scheduled_at,
            scheduled_at,
            "{label}"
        );
    }
}

#[test]
fn selects_only_the_latest_due_occurrence_after_downtime_including_a_same_date_later_time() {
    let record = cron("2026-09-15T00:00:00Z", "0 9,17 * * *", "UTC");
    assert_eq!(record.scheduled_at, "2026-09-15T09:00:00.000Z");
    assert_eq!(
        decision(&record, "2026-09-15T10:00:00Z").unwrap(),
        occurrence("2026-09-15T09:00:00.000Z", Some("2026-09-15T17:00:00.000Z"))
    );
    assert_eq!(
        decision(&record, "2026-09-15T20:00:00Z").unwrap(),
        occurrence("2026-09-15T17:00:00.000Z", Some("2026-09-16T09:00:00.000Z"))
    );
}

#[test]
fn honors_a_pinned_committed_target_and_never_repeats_a_same_date_occurrence() {
    let pinned = ScheduleRecord {
        scheduled_at: "2026-09-15T12:00:00.000Z".to_owned(),
        ..cron("2026-09-15T00:00:00Z", "0 9,17 * * *", "UTC")
    };
    assert_eq!(
        decision(&pinned, "2026-09-15T12:30:00Z").unwrap(),
        occurrence(&pinned.scheduled_at, Some("2026-09-15T17:00:00.000Z"))
    );
    assert_eq!(
        decision(&pinned, "2026-09-15T17:30:00Z").unwrap(),
        occurrence("2026-09-15T17:00:00.000Z", Some("2026-09-16T09:00:00.000Z"))
    );
}

#[test]
fn selects_only_the_latest_due_weekday_after_a_long_downtime() {
    let record = cron("2026-06-01T00:00:00Z", "0 9 * * 1-5", "UTC");
    assert_eq!(record.scheduled_at, "2026-06-01T09:00:00.000Z");
    assert_eq!(
        decision(&record, "2026-09-16T08:59:59Z").unwrap(),
        occurrence("2026-09-15T09:00:00.000Z", Some("2026-09-16T09:00:00.000Z"))
    );
    assert_eq!(
        decision(&record, "2026-09-16T09:00:00Z").unwrap(),
        occurrence("2026-09-16T09:00:00.000Z", Some("2026-09-17T09:00:00.000Z"))
    );
}

fn impossible_cron(id: &str, title: &str) -> ScheduleRecord {
    ScheduleRecord::decode(&json!({
        "id": id, "kind": "cron", "title": title, "prompt": title,
        "expression": "0 0 30 2 *", "timeZone": "UTC", "scheduledAt": "2026-09-15T00:00:00.000Z",
    }))
    .unwrap()
}

#[test]
fn retains_the_committed_target_when_no_local_occurrence_is_representable() {
    let impossible = impossible_cron("impossible", "Impossible cron");
    assert_eq!(
        decision(&impossible, "2026-09-16T00:00:00Z").unwrap(),
        occurrence(&impossible.scheduled_at, None)
    );
}

#[test]
fn stops_an_unsatisfiable_rule_with_only_the_committed_target() {
    // 0.12 还数了 Temporal 的 add/subtract 调用次数，证明只找了 400 年；Rust 没有对应的观测点，只比结果
    let impossible = impossible_cron("bounded", "Unsatisfiable cron");
    assert_eq!(
        decision(&impossible, "2026-09-16T00:00:00Z").unwrap(),
        occurrence(&impossible.scheduled_at, None)
    );
}

#[test]
fn rejects_a_decision_before_the_committed_target_or_outside_supported_instants() {
    let record = cron("2026-09-16T00:00:00Z", "0 9 * * *", "UTC");
    assert!(error_message(decision(&record, "2026-09-16T00:00:00Z")).contains("cannot precede"));
    for now in [LAST_MS_OF_YEAR_ZERO, FIRST_MS_OF_YEAR_10000] {
        assert!(
            error_message(resolve_recurring(&record, now)).contains("acceptedAt"),
            "{now}"
        );
    }
}

#[test]
fn resolves_local_dates_on_either_side_of_the_lowest_supported_utc_year() {
    assert_eq!(
        cron("0001-01-01T00:00:00Z", "30 0 * * *", "UTC").scheduled_at,
        "0001-01-01T00:30:00.000Z"
    );
    assert_eq!(
        cron("0001-01-01T00:00:00Z", "0 0 * * *", "Etc/GMT-1").scheduled_at,
        "0001-01-01T23:00:00.000Z"
    );
    // 这么早的决定时刻，往回找停在四位年份的下限上，而不是 400 年的上限
    assert_eq!(
        decision(
            &cron("0001-01-01T00:00:00Z", "0 0 * * *", "UTC"),
            "0001-01-02T00:00:00Z"
        )
        .unwrap(),
        occurrence("0001-01-02T00:00:00.000Z", Some("0001-01-03T00:00:00.000Z"))
    );
}

#[test]
fn resolves_a_negative_offset_due_minute_inside_the_floor_date_of_its_own_zone() {
    // 四位年份的下限是一个时刻：下限所在 UTC 日里的决定时刻，最近一次到期的分钟在本地是前一天
    let record = cron("0001-01-01T00:01:00Z", "* * * * *", "Etc/GMT+1");
    assert_eq!(
        decision(&record, "0001-01-01T00:30:00Z").unwrap(),
        occurrence("0001-01-01T00:30:00.000Z", Some("0001-01-01T00:31:00.000Z"))
    );
}

#[test]
fn retains_the_final_occurrence_and_reports_exhaustion_without_a_five_digit_target() {
    let record = cron("9999-12-31T23:00:00Z", "* * * * *", "UTC");
    assert_eq!(
        decision(&record, "9999-12-31T23:59:59.999Z").unwrap(),
        occurrence("9999-12-31T23:59:00.000Z", None)
    );
    assert_eq!(
        input_error(try_cron("9999-12-31T23:59:00Z", "* * * * *", "UTC")).0,
        "time_out_of_range"
    );
}

#[test]
fn rejects_an_impossible_schedule_and_an_unsupported_creation_instant() {
    assert!(
        error_message(try_cron("2026-01-01T00:00:00Z", "0 0 30 2 *", "UTC"))
            .contains("four-digit-year")
    );
    for now in [LAST_MS_OF_YEAR_ZERO, FIRST_MS_OF_YEAR_10000] {
        let result = rules::create_cron(
            "bad",
            "Reminder",
            &json!({ "expression": "0 0 * * *", "time_zone": "UTC" }),
            now,
            "Reminder",
        );
        assert_eq!(input_error(result).0, "time_out_of_range", "{now}");
    }
}

#[test]
fn rejects_empty_prompts_and_blank_fields_before_computing_a_target() {
    let selector = json!({ "expression": "0 0 * * *", "time_zone": "UTC" });
    assert!(
        error_message(rules::create_cron("bad", " ", &selector, 0, "Title")).contains("prompt")
    );
    assert!(
        error_message(rules::create_cron(
            "bad",
            "Reminder",
            &selector,
            0,
            &"x".repeat(121)
        ))
        .contains("title")
    );
}

// ── cron durable decoding ─────────────────────────────────────────────────────

fn durable_record() -> ScheduleRecord {
    cron("2026-09-15T00:00:00Z", "*/15 9-17 * * 1-5", "Asia/Shanghai")
}

#[test]
fn decodes_a_canonical_cron_record_from_current_host_storage() {
    let record = durable_record();
    let Rule::Cron { expression, .. } = &record.rule else {
        panic!("expected a cron record");
    };
    assert_eq!(expression, "*/15 9-17 * * 1-5");
    assert_eq!(
        ScheduleRecord::decode(&Value::Object(record.to_json())).unwrap(),
        record
    );
}

#[test]
fn preserves_a_stored_zone_alias_without_recomputing_the_committed_target() {
    let record = durable_record();
    let alias =
        ScheduleRecord::decode(&merged(&record, json!({ "timeZone": "US/Eastern" }))).unwrap();
    let Rule::Cron { time_zone, .. } = &alias.rule else {
        panic!("expected a cron record");
    };
    assert_eq!(time_zone, "US/Eastern");
    assert_eq!(alias.scheduled_at, record.scheduled_at);
}

#[test]
fn rejects_a_non_canonical_stored_expression_and_an_unparseable_one() {
    let record = durable_record();
    assert!(
        error_message(ScheduleRecord::decode(&merged(
            &record,
            json!({ "expression": "00 09 * * 1-5" })
        )))
        .contains("cron expression must be canonical")
    );
    log_error(ScheduleRecord::decode(&merged(
        &record,
        json!({ "expression": "0 0 L * *" }),
    )));
}

#[test]
fn rejects_malformed_durable_cron_fields() {
    let record = durable_record();
    let cases = [
        json!({ "kind": "daily" }),
        json!({ "kind": "after" }),
        json!({ "id": "" }),
        json!({ "id": " padded" }),
        json!({ "title": "" }),
        json!({ "title": " padded" }),
        json!({ "prompt": "" }),
        json!({ "prompt": " padded" }),
        json!({ "expression": 7 }),
        json!({ "timeZone": 7 }),
        json!({ "timeZone": "Unknown/Zone" }),
        json!({ "scheduledAt": "2026-09-15T01:00:00Z" }),
        json!({ "extra": true }),
    ];
    for fields in cases {
        log_error(ScheduleRecord::decode(&merged(&record, fields.clone())));
    }
}

#[test]
fn rejects_a_cron_record_missing_any_key() {
    let record = durable_record();
    for key in [
        "id",
        "kind",
        "title",
        "prompt",
        "expression",
        "timeZone",
        "scheduledAt",
    ] {
        let mut incomplete = record.to_json();
        incomplete.remove(key);
        log_error(ScheduleRecord::decode(&Value::Object(incomplete)));
    }
}

#[test]
fn shares_recurring_selection_and_batch_framing_with_the_existing_recurring_kinds() {
    let record = durable_record();
    let every =
        rules::create_every("every", "Every", 300.0, ms("2026-09-15T00:00:00Z"), "Every").unwrap();
    assert!(record.is_recurring());
    assert!(every.is_recurring());
    let once = rules::create_at(
        "at",
        "Once",
        &json!("2026-09-15T01:00:00Z"),
        ms("2026-09-15T00:00:00Z"),
        "Once",
    )
    .unwrap();
    assert!(!once.is_recurring());
    assert_eq!(
        resolve_recurring(&record, record.scheduled_ms()),
        decision(&record, &record.scheduled_at)
    );
    assert_eq!(
        recurring_batch_framing(&[(&record, record.scheduled_at.clone())]),
        [
            "[SCHEDULE REMINDER BATCH]".to_owned(),
            "This is a scheduled message from the user. Do what the reminder prompt asks and reply as you would to a normal request; do not mention the schedule id or the fields above.".to_owned(),
            format!(
                "reminders_json: [{{\"schedule_id\":\"cron\",\"occurrence_at\":\"{}\",\"reminder_prompt\":\"Cron reminder\"}}]",
                record.scheduled_at
            ),
        ]
        .join("\n")
    );
}

// ── cron timing edits ─────────────────────────────────────────────────────────

const EDIT_NOW: &str = "2026-09-16T00:00:00.125Z";
const EDIT_ID: &str = "timing";

fn edit_current() -> ScheduleRecord {
    rules::create_cron(
        EDIT_ID,
        "Keep prompt",
        &json!({ "expression": "0 9 * * 1-5", "time_zone": "US/Eastern" }),
        ms(EDIT_NOW),
        "Kept name",
    )
    .unwrap()
}

/// `resolveScheduleUpdate(current, current, change, acceptedAt)`。
fn update_of(current: &ScheduleRecord, change: &Value, accepted_at: i64) -> UpdateOutcome {
    resolve_update(
        current,
        &Value::Object(current.to_json()),
        Some(change),
        accepted_at,
        Content::default(),
    )
    .unwrap()
}

#[test]
fn is_a_no_op_for_an_equivalent_normalized_cron_rule() {
    let current = edit_current();
    // 改动带的是记录里存的规范时区名。别名写法的差异：0.12 存的是 ICU 规范的 America/New_York，Rust 按 jiff 存 US/Eastern；
    // 别名与规范名之间算不算同一规则见下一个用例
    let zone = canonicalize_time_zone("US/Eastern").unwrap();
    let result = update_of(
        &current,
        &json!({ "kind": "cron", "cron": { "expression": "00 09 * * 5,4,3,2,1", "time_zone": zone } }),
        ms(EDIT_NOW) + DAY_MS,
    );
    assert_eq!(
        result,
        UpdateOutcome::Record {
            updated: false,
            record: current
        }
    );
}

#[test]
fn is_a_no_op_for_the_stored_zone_alias_as_well_as_the_canonical_name() {
    let current = edit_current();
    let Rule::Cron { expression, .. } = &current.rule else {
        panic!("expected a cron record");
    };
    let aliased = ScheduleRecord {
        rule: Rule::Cron {
            expression: expression.clone(),
            time_zone: "US/Eastern".to_owned(),
        },
        ..current.clone()
    };
    let result = update_of(
        &aliased,
        &json!({ "kind": "cron", "cron": { "expression": "0 9 * * 1-5", "time_zone": "America/New_York" } }),
        ms(EDIT_NOW) + DAY_MS,
    );
    assert_eq!(
        result,
        UpdateOutcome::Record {
            updated: false,
            record: aliased
        }
    );
}

#[test]
fn reanchors_a_changed_cron_rule_at_the_accepted_save_sample() {
    let current = edit_current();
    let cases = [
        (
            json!({ "expression": "0 8 * * 2", "time_zone": "Asia/Shanghai" }),
            "2026-09-22T00:00:00.000Z",
        ),
        (
            json!({ "expression": "0 9 * * 1-5", "time_zone": "Asia/Shanghai" }),
            "2026-09-16T01:00:00.000Z",
        ),
        (
            json!({ "expression": "30 9 * * 1-5", "time_zone": "US/Eastern" }),
            "2026-09-16T13:30:00.000Z",
        ),
    ];
    for (input, scheduled_at) in cases {
        let result = update_of(
            &current,
            &json!({ "kind": "cron", "cron": input }),
            ms(EDIT_NOW) + 75_000,
        );
        let expected = ScheduleRecord::decode(&json!({
            "id": EDIT_ID, "kind": "cron", "title": "Kept name", "prompt": "Keep prompt",
            "expression": canonicalize_cron_expression(input["expression"].as_str().unwrap()).unwrap(),
            "timeZone": canonicalize_time_zone(input["time_zone"].as_str().unwrap()).unwrap(),
            "scheduledAt": scheduled_at,
        }))
        .unwrap();
        assert_eq!(
            result,
            UpdateOutcome::Record {
                updated: true,
                record: expected
            },
            "{input}"
        );
    }
}

#[test]
fn converts_a_stored_one_shot_fixed_rate_daily_or_weekly_record_into_cron_with_the_same_identity() {
    let now = ms(EDIT_NOW);
    let input = json!({ "expression": "0 7 * * 2,5", "time_zone": "Asia/Shanghai" });
    let others = [
        rules::create_at(
            EDIT_ID,
            "Keep prompt",
            &json!("2026-09-16T01:00:00.125Z"),
            now,
            "Keep prompt",
        ),
        rules::create_every(EDIT_ID, "Keep prompt", 300.0, now, "Keep prompt"),
        rules::create_daily(
            EDIT_ID,
            "Keep prompt",
            &json!({ "time": "09:00:00.125", "time_zone": "UTC" }),
            now,
            "Keep prompt",
        ),
        rules::create_weekly(
            EDIT_ID,
            "Keep prompt",
            &json!({ "time": "09:00:00.125", "time_zone": "UTC", "weekdays": [1] }),
            now,
            "Keep prompt",
        ),
    ];
    for other in others {
        let other = other.unwrap();
        assert_eq!(
            update_of(&other, &json!({ "kind": "cron", "cron": input }), now),
            UpdateOutcome::Record {
                updated: true,
                record: rules::create_cron(EDIT_ID, "Keep prompt", &input, now, "Keep prompt")
                    .unwrap(),
            },
            "{}",
            other.kind()
        );
    }
}

#[test]
fn converts_a_cron_record_into_each_other_timing_kind() {
    let current = edit_current();
    let changes = [
        json!({ "kind": "every", "every_seconds": 300 }),
        json!({ "kind": "daily", "daily": { "time": "09:00:00", "time_zone": "UTC" } }),
        json!({ "kind": "weekly", "weekly": { "time": "09:00:00", "time_zone": "UTC", "weekdays": [1] } }),
        json!({ "kind": "at", "at": "2026-09-16T10:00:00Z" }),
    ];
    for change in changes {
        let UpdateOutcome::Record { updated, record } = update_of(&current, &change, ms(EDIT_NOW))
        else {
            panic!("expected an updated record for {change}");
        };
        assert!(updated, "{change}");
        assert_eq!(record.id, EDIT_ID);
        assert_eq!(record.kind(), change["kind"]);
        assert_eq!(record.prompt, "Keep prompt");
    }
}

#[test]
fn returns_a_bounded_input_error_for_invalid_cron_timings() {
    let current = edit_current();
    let candidates = [
        json!({ "expression": "0 0 L * *", "time_zone": "UTC" }),
        json!({ "expression": "0 0 * * *", "time_zone": "+08:00" }),
        json!({ "expression": "0 0 30 2 *", "time_zone": "UTC" }),
        json!({ "expression": "0 0 * * *", "time_zone": "UTC", "extra": true }),
    ];
    for candidate in candidates {
        let result = update_of(
            &current,
            &json!({ "kind": "cron", "cron": candidate }),
            ms(EDIT_NOW),
        );
        let UpdateOutcome::Invalid { code, .. } = result else {
            panic!("expected a bounded input error for {candidate}, got {result:?}");
        };
        assert!(
            ["invalid_rule", "invalid_time_zone", "time_out_of_range"].contains(&code),
            "{candidate}: {code}"
        );
    }
}

#[test]
fn rejects_a_cron_change_carrying_extra_selector_keys() {
    let current = edit_current();
    let change = json!({ "kind": "cron", "cron": { "expression": "0 0 * * *", "time_zone": "UTC" }, "extra": true });
    let result = update_of(&current, &change, ms(EDIT_NOW));
    assert!(
        matches!(
            result,
            UpdateOutcome::Invalid {
                code: "invalid_rule",
                ..
            }
        ),
        "{result:?}"
    );
}
