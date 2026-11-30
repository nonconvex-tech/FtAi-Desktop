//! 由 0.12 的 `packages/plugins/schedule/tests/weekly.test.ts` 逐例翻译：星期集合的规范化、每周规则的建立、夏令时的空缺与重叠、
//! 只取最近一次的到期决定、已提交目标的保留、四位年份的边界、存下的记录的严格解码，以及改成或改离每周规则。期望值、错误码与
//! 英文说明照抄 0.12。
//!
//! 没翻的：
//! - `Object.isFrozen` 与 `not.toBe(input)`（返回的是新数组）的断言：JS 特有。
//! - 「rejects weekly records from the legacy Session decoder」：旧版会话事件（`decodeScheduleChange`、`foldScheduleEvents`）
//!   Rust 不移植。
//! - 星期集合里的 `NaN`、`Infinity`：JSON 表示不了（serde_json 的数没有这两个值）。非数组集合里的 `undefined` 在 JSON 里就是
//!   `null`，与已有的 `null` 同一例；`new Set([1])` 在 JSON 里只能是 `{}`，与已有的 `{}` 同一例。
//! - `now`/`acceptedAt` 为 `NaN`、`0.5` 的输入：Rust 的 i64 表示不了。年份越界的两个时刻写成毫秒常数照翻。
//! - `resolveWeeklyOccurrence` 与 `resolveRecurringOccurrence` 在 Rust 是同一个 `resolve_recurring`，「两者结果相同」那条照翻，
//!   只是自比。

use ftai_plugin_schedule::rules::{
    self, RecurringOccurrence, ScheduleError, ScheduleRecord, canonicalize_time_zone,
    normalize_weekdays, parse_weekly_input, recurring_batch_framing,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::update::{Content, resolve_update};
use serde_json::{Value, json};

/// `Date.parse('0000-12-31T23:59:59.999Z')`：四位年份之前的最后一毫秒。
const YEAR_ZERO_LAST_MS: i64 = -62_135_596_800_001;
/// `Date.parse('+010000-01-01T00:00:00Z')`：四位年份之后的第一毫秒。
const YEAR_TEN_THOUSAND_FIRST_MS: i64 = 253_402_300_800_000;

/// 测试里用到的 `Date.parse`：`…:ssZ` 或 `…:ss.sssZ`。
fn ms(text: &str) -> i64 {
    let full = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&full).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

fn weekly(now: &str, weekdays: &[u8], time: &str, time_zone: &str) -> ScheduleRecord {
    rules::create_weekly(
        "weekly",
        "  Weekly reminder  ",
        &json!({ "time": time, "time_zone": time_zone, "weekdays": weekdays }),
        ms(now),
        "Weekly reminder",
    )
    .unwrap()
}

/// 0.12 的 `weekly(now, weekdays)`：默认 09:00:00、UTC。
fn utc_weekly(now: &str, weekdays: &[u8]) -> ScheduleRecord {
    weekly(now, weekdays, "09:00:00", "UTC")
}

fn decision(record: &ScheduleRecord, now: &str) -> Result<RecurringOccurrence, ScheduleError> {
    rules::resolve_recurring(record, ms(now))
}

fn occurrence(at: &str, next: Option<&str>) -> RecurringOccurrence {
    RecurringOccurrence {
        occurrence_at: at.to_owned(),
        next_scheduled_at: next.map(str::to_owned),
    }
}

/// `{ ...record, ...fields }`（不解码）。
fn merged(record: &ScheduleRecord, fields: Value) -> Value {
    let mut object = record.to_json();
    for (key, value) in fields.as_object().unwrap() {
        object.insert(key.clone(), value.clone());
    }
    Value::Object(object)
}

/// `{ ...record, ...fields }` 再按存下的记录解码。
fn patched(record: &ScheduleRecord, fields: Value) -> ScheduleRecord {
    ScheduleRecord::decode(&merged(record, fields)).unwrap()
}

fn input_code<T: std::fmt::Debug>(result: Result<T, ScheduleError>) -> &'static str {
    match result {
        Err(ScheduleError::Input { code, .. }) => code,
        other => panic!("expected ScheduleInputError, got {other:?}"),
    }
}

fn message<T: std::fmt::Debug>(result: Result<T, ScheduleError>) -> String {
    match result {
        Err(error) => error.to_string(),
        Ok(value) => panic!("expected an error, got {value:?}"),
    }
}

fn assert_log_error<T: std::fmt::Debug>(result: Result<T, ScheduleError>, case: &str) {
    assert!(
        matches!(result, Err(ScheduleError::Log(_))),
        "{case}: {result:?}"
    );
}

/// vitest 的 `toMatchObject`：对象只比期望里有的键，数组逐项比。
fn assert_subset(actual: &Value, expected: &Value) {
    fn subset(actual: &Value, expected: &Value) -> bool {
        match (actual, expected) {
            (Value::Object(actual), Value::Object(expected)) => expected
                .iter()
                .all(|(key, value)| actual.get(key).is_some_and(|actual| subset(actual, value))),
            (Value::Array(actual), Value::Array(expected)) => {
                actual.len() == expected.len()
                    && actual
                        .iter()
                        .zip(expected)
                        .all(|(actual, expected)| subset(actual, expected))
            }
            _ => actual == expected,
        }
    }
    assert!(
        subset(actual, expected),
        "{actual} does not match {expected}"
    );
}

// ── weekly weekday normalization ────────────────────────────────────────────

#[test]
fn normalizes_weekdays_to_a_unique_ascending_set() {
    for (input, normalized) in [
        (json!([1]), vec![1]),
        (json!([7]), vec![7]),
        (json!([3, 1]), vec![1, 3]),
        (json!([7, 2, 5, 1]), vec![1, 2, 5, 7]),
        (json!([6, 4, 2, 1, 3, 5, 7]), vec![1, 2, 3, 4, 5, 6, 7]),
    ] {
        assert_eq!(normalize_weekdays(&input), Ok(normalized), "{input}");
    }
}

#[test]
fn rejects_empty_out_of_range_or_non_integer_weekday_sets() {
    for input in [
        json!([]),
        json!([0]),
        json!([8]),
        json!([-1]),
        json!([1.5]),
        json!(["1"]),
        json!([null]),
        json!([true]),
        json!([[1]]),
    ] {
        assert!(
            matches!(normalize_weekdays(&input), Err(ScheduleError::Input { .. })),
            "{input}"
        );
    }
}

#[test]
fn rejects_repeated_weekday_sets() {
    for input in [json!([2, 2]), json!([1, 3, 1]), json!([7, 7, 7])] {
        assert!(
            message(normalize_weekdays(&input)).contains("must not repeat weekday"),
            "{input}"
        );
    }
}

#[test]
fn rejects_non_array_weekday_sets() {
    for input in [
        json!(null),
        json!("1"),
        json!(1),
        json!({}),
        json!({ "0": 1 }),
    ] {
        assert!(
            message(normalize_weekdays(&input)).contains("non-empty array"),
            "{input}"
        );
    }
}

#[test]
fn normalizes_the_weekly_selector_weekday_set() {
    for (input, normalized) in [
        (json!([2, 4, 6]), vec![2, 4, 6]),
        (json!([6, 4, 2]), vec![2, 4, 6]),
    ] {
        let parsed = parse_weekly_input(
            &json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": input }),
        );
        assert_eq!(
            parsed,
            Ok(("09:00:00.000".to_owned(), "UTC".to_owned(), normalized)),
            "{input}"
        );
    }
}

#[test]
fn rejects_a_weekly_selector_that_repeats_a_weekday() {
    let parsed = parse_weekly_input(
        &json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [4, 2, 4] }),
    );
    assert!(message(parsed).contains("must not repeat weekday"));
}

#[test]
fn rejects_malformed_weekly_selectors() {
    for input in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "time": "09:00:00" }),
        json!({ "time": "09:00:00", "time_zone": "UTC" }),
        json!({ "time": "09:00:00", "weekdays": [1] }),
        json!({ "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1], "extra": true }),
        json!({ "time": "09:00:00", "time_zone": "Unknown/Zone", "weekdays": [1] }),
        json!({ "time": "24:00:00", "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": "09:00:00Z", "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": 9, "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": 9, "weekdays": [1] }),
    ] {
        let parsed = parse_weekly_input(&input);
        assert!(
            matches!(parsed, Err(ScheduleError::Input { .. })),
            "{input}: {parsed:?}"
        );
    }
}

// ── weekly target selection ─────────────────────────────────────────────────

#[test]
fn chooses_the_first_strictly_future_weekday_in_the_rule_zone() {
    let record = weekly("2026-09-14T00:00:00Z", &[3], "09:00:00", "Asia/Shanghai");
    assert_eq!(
        Value::Object(record.to_json()),
        json!({
            "id": "weekly", "kind": "weekly", "title": "Weekly reminder", "prompt": "Weekly reminder",
            "time": "09:00:00.000", "timeZone": "Asia/Shanghai", "weekdays": [3],
            "scheduledAt": "2026-09-16T01:00:00.000Z",
        })
    );
}

#[test]
fn selects_the_strictly_future_monday_instant() {
    for (now, scheduled_at) in [
        ("2026-09-14T00:00:00Z", "2026-09-14T09:00:00.000Z"),
        ("2026-09-14T09:00:00.000Z", "2026-09-21T09:00:00.000Z"),
        ("2026-09-14T09:00:00.001Z", "2026-09-21T09:00:00.000Z"),
    ] {
        assert_eq!(
            utc_weekly(now, &[1]).scheduled_at,
            scheduled_at,
            "now {now}"
        );
    }
}

#[test]
fn selects_the_earliest_weekday_of_a_multi_day_set_rather_than_the_first_listed() {
    assert_eq!(
        weekly("2026-09-14T00:00:00Z", &[5, 2], "09:00:00", "Europe/Paris").scheduled_at,
        "2026-09-15T07:00:00.000Z"
    );
}

#[test]
fn retains_fractional_seconds_without_losing_precision() {
    for (time, normalized) in [
        ("09:00:00.1", "09:00:00.100"),
        ("09:00:00.12", "09:00:00.120"),
        ("09:00:00.123", "09:00:00.123"),
    ] {
        let record = weekly("2026-09-14T00:00:00Z", &[1], time, "UTC");
        assert_eq!(record.to_json()["time"], normalized);
        assert_eq!(record.scheduled_at, format!("2026-09-14T{normalized}Z"));
        assert_eq!(
            weekly(&record.scheduled_at, &[1], time, "UTC").scheduled_at,
            format!("2026-09-21T{normalized}Z")
        );
    }
}

#[test]
fn canonicalizes_creation_time_zone_aliases_while_retaining_the_weekly_rule() {
    let record = weekly("2026-09-14T00:00:00Z", &[1], "09:00:00", "US/Eastern");
    let fields = record.to_json();
    assert_eq!(
        fields["timeZone"],
        canonicalize_time_zone("US/Eastern").unwrap()
    );
    assert_eq!(fields["kind"], "weekly");
    assert_eq!(fields["scheduledAt"], "2026-09-14T13:00:00.000Z");
}

#[test]
fn rejects_empty_prompts_unsupported_creation_instants_and_exhausted_future_dates() {
    let input = json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1] });
    assert!(message(rules::create_weekly("bad", " ", &input, 0, "Title")).contains("prompt"));
    for now in [YEAR_ZERO_LAST_MS, YEAR_TEN_THOUSAND_FIRST_MS] {
        assert_eq!(
            input_code(rules::create_weekly(
                "bad", "Reminder", &input, now, "Reminder"
            )),
            "time_out_of_range",
            "now {now}"
        );
    }
    assert_eq!(
        input_code(rules::create_weekly(
            "bad",
            "Reminder",
            &json!({ "time": "23:59:59.999", "time_zone": "UTC", "weekdays": [5] }),
            ms("9999-12-31T23:59:59.999Z"),
            "Reminder",
        )),
        "time_out_of_range"
    );
}

// ── weekly gap and overlap resolution ───────────────────────────────────────

#[test]
fn skips_a_weekly_date_whose_local_time_falls_in_a_dst_gap() {
    let record = weekly("2026-03-07T00:00:00Z", &[7], "02:30:00", "America/New_York");
    assert_eq!(record.scheduled_at, "2026-03-15T06:30:00.000Z");
    assert_eq!(
        decision(&record, &record.scheduled_at),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-03-22T06:30:00.000Z")
        ))
    );
    assert_eq!(
        weekly("2026-03-09T00:00:00Z", &[7], "02:30:00", "America/New_York").scheduled_at,
        "2026-03-15T06:30:00.000Z"
    );
}

#[test]
fn resolves_the_gap_date_through_the_next_selected_weekday_when_created_after_the_gap() {
    let record = weekly(
        "2026-03-09T00:00:00Z",
        &[1, 7],
        "02:30:00",
        "America/New_York",
    );
    assert_eq!(record.scheduled_at, "2026-03-09T06:30:00.000Z");
    assert_eq!(
        decision(&record, &record.scheduled_at)
            .unwrap()
            .next_scheduled_at
            .as_deref(),
        Some("2026-03-15T06:30:00.000Z")
    );
    assert_eq!(
        decision(&record, "2026-03-15T07:00:00Z"),
        Ok(occurrence(
            "2026-03-15T06:30:00.000Z",
            Some("2026-03-16T06:30:00.000Z")
        ))
    );
}

#[test]
fn uses_the_earlier_occurrence_of_a_weekly_overlap_once_for_that_date() {
    let record = weekly("2026-10-26T00:00:00Z", &[7], "01:30:00", "America/New_York");
    assert_eq!(record.scheduled_at, "2026-11-01T05:30:00.000Z");
    for now in [
        "2026-11-01T05:30:00Z",
        "2026-11-01T06:00:00Z",
        "2026-11-01T06:30:00Z",
    ] {
        assert_eq!(
            decision(&record, now),
            Ok(occurrence(
                &record.scheduled_at,
                Some("2026-11-08T06:30:00.000Z")
            )),
            "now {now}"
        );
    }
    assert_eq!(
        weekly("2026-11-01T06:00:00Z", &[7], "01:30:00", "America/New_York").scheduled_at,
        "2026-11-08T06:30:00.000Z"
    );
}

#[test]
fn moves_to_the_next_selected_weekday_after_the_overlap_instead_of_repeating_the_same_date() {
    let record = weekly(
        "2026-10-27T00:00:00Z",
        &[1, 7],
        "01:30:00",
        "America/New_York",
    );
    assert_eq!(record.scheduled_at, "2026-11-01T05:30:00.000Z");
    assert_eq!(
        decision(&record, &record.scheduled_at),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-11-02T06:30:00.000Z")
        ))
    );
}

#[test]
fn uses_the_earlier_lord_howe_overlap() {
    let overlap = weekly(
        "2026-03-30T00:00:00Z",
        &[7],
        "01:45:00",
        "Australia/Lord_Howe",
    );
    assert_eq!(overlap.scheduled_at, "2026-04-04T14:45:00.000Z");
    assert_eq!(
        decision(&overlap, "2026-04-04T15:10:00Z"),
        Ok(occurrence(
            &overlap.scheduled_at,
            Some("2026-04-11T15:15:00.000Z")
        ))
    );
}

// ── weekly latest-only decisions and durable targets ────────────────────────

#[test]
fn selects_only_the_latest_due_weekday_after_a_long_downtime() {
    let record = weekly("2026-08-01T00:00:00Z", &[1], "09:00:00", "UTC");
    assert_eq!(record.scheduled_at, "2026-08-03T09:00:00.000Z");
    assert_eq!(
        decision(&record, "2026-09-14T08:59:59Z"),
        Ok(occurrence(
            "2026-09-07T09:00:00.000Z",
            Some("2026-09-14T09:00:00.000Z")
        ))
    );
    assert_eq!(
        decision(&record, "2026-09-14T09:00:00Z"),
        Ok(occurrence(
            "2026-09-14T09:00:00.000Z",
            Some("2026-09-21T09:00:00.000Z")
        ))
    );
}

#[test]
fn honors_a_pinned_committed_target_and_does_not_resend_a_same_date_occurrence() {
    let pinned = patched(
        &utc_weekly("2026-09-14T00:00:00Z", &[1]),
        json!({ "scheduledAt": "2026-09-14T12:00:00.000Z" }),
    );
    assert_eq!(
        decision(&pinned, "2026-09-14T13:00:00Z"),
        Ok(occurrence(
            &pinned.scheduled_at,
            Some("2026-09-21T09:00:00.000Z")
        ))
    );
    assert_eq!(
        decision(&pinned, "2026-09-28T00:00:00Z"),
        Ok(occurrence(
            "2026-09-21T09:00:00.000Z",
            Some("2026-09-28T09:00:00.000Z")
        ))
    );
}

#[test]
fn stays_due_when_current_zone_data_would_resolve_the_rule_to_an_earlier_instant() {
    let pinned = ScheduleRecord::decode(&json!({
        "id": "pinned", "kind": "weekly", "title": "Pinned weekly", "prompt": "Pinned weekly",
        "time": "09:00:00.000", "timeZone": "US/Eastern", "weekdays": [2],
        "scheduledAt": "2026-09-15T14:00:00.000Z",
    }))
    .unwrap();
    assert_eq!(
        decision(&pinned, "2026-09-15T15:00:00Z"),
        Ok(occurrence(
            &pinned.scheduled_at,
            Some("2026-09-22T13:00:00.000Z")
        ))
    );
}

#[test]
fn rejects_a_decision_before_the_committed_target_or_outside_supported_instants() {
    let record = utc_weekly("2026-09-14T00:00:00Z", &[1]);
    assert!(message(decision(&record, "2026-09-14T08:59:59.999Z")).contains("cannot precede"));
    for now in [YEAR_ZERO_LAST_MS, YEAR_TEN_THOUSAND_FIRST_MS] {
        assert!(
            message(rules::resolve_recurring(&record, now)).contains("acceptedAt"),
            "now {now}"
        );
    }
}

// ── weekly four-digit UTC limits ────────────────────────────────────────────

#[test]
fn handles_local_dates_on_either_side_of_the_lowest_supported_utc_year() {
    assert_eq!(
        weekly("0001-01-01T00:00:00Z", &[1], "00:00:00", "Etc/GMT+1").scheduled_at,
        "0001-01-01T01:00:00.000Z"
    );
    let local_year_zero = weekly("0001-01-01T00:00:00Z", &[1], "00:00:00", "Etc/GMT-1");
    assert_eq!(local_year_zero.scheduled_at, "0001-01-07T23:00:00.000Z");
    assert_eq!(
        decision(&local_year_zero, &local_year_zero.scheduled_at),
        Ok(occurrence(
            &local_year_zero.scheduled_at,
            Some("0001-01-14T23:00:00.000Z")
        ))
    );
    assert_eq!(
        weekly("0001-01-01T00:00:00Z", &[1], "23:30:00", "Etc/GMT+1").scheduled_at,
        "0001-01-02T00:30:00.000Z"
    );
}

#[test]
fn retains_the_final_occurrence_and_reports_exhaustion_without_a_five_digit_target() {
    let record = weekly("9999-12-27T00:00:00Z", &[5], "23:59:59.999", "UTC");
    assert_eq!(record.scheduled_at, "9999-12-31T23:59:59.999Z");
    assert_eq!(
        decision(&record, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence("9999-12-31T23:59:59.999Z", None))
    );
    let west = weekly("9999-12-20T00:00:00Z", &[1], "23:30:00", "Etc/GMT+1");
    assert_eq!(
        decision(&west, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence("9999-12-28T00:30:00.000Z", None))
    );
}

#[test]
fn resolves_local_weekdays_whose_instants_stay_inside_the_four_digit_utc_years() {
    assert_eq!(
        weekly("9999-12-20T00:00:00Z", &[7], "00:30:00", "Etc/GMT-1").scheduled_at,
        "9999-12-25T23:30:00.000Z"
    );
    assert_eq!(
        weekly("9999-12-20T00:00:00Z", &[2], "00:30:00", "Etc/GMT-1").scheduled_at,
        "9999-12-20T23:30:00.000Z"
    );
}

// ── weekly durable decoding ─────────────────────────────────────────────────

fn durable() -> ScheduleRecord {
    weekly("2026-09-14T00:00:00Z", &[3, 1], "09:00:00", "Asia/Shanghai")
}

#[test]
fn decodes_a_weekly_record_from_current_host_storage() {
    let record = durable();
    assert_eq!(record.to_json()["weekdays"], json!([1, 3]));
    assert_eq!(
        ScheduleRecord::decode(&Value::Object(record.to_json())),
        Ok(record)
    );
}

#[test]
fn rejects_malformed_durable_weekly_fields() {
    let record = durable();
    // `{ weekdays: undefined }` 在 JSON 里写成 null：键在、值不是数组
    for fields in [
        json!({ "kind": "daily" }),
        json!({ "weekdays": null }),
        json!({ "weekdays": [] }),
        json!({ "weekdays": [3, 1] }),
        json!({ "weekdays": [3, 3] }),
        json!({ "weekdays": [9] }),
        json!({ "weekdays": [1, 1] }),
        json!({ "weekdays": [1.5] }),
        json!({ "weekdays": "1" }),
        json!({ "time": "09:00:00" }),
        json!({ "time": "09:00:00.1" }),
        json!({ "timeZone": "Unknown/Zone" }),
        json!({ "scheduleAt": "2026-09-14T01:00:00.000Z" }),
    ] {
        assert_log_error(
            ScheduleRecord::decode(&merged(&record, fields.clone())),
            &fields.to_string(),
        );
    }
}

#[test]
fn rejects_a_weekly_record_missing_any_field() {
    let record = durable();
    for key in [
        "id",
        "kind",
        "title",
        "prompt",
        "time",
        "timeZone",
        "weekdays",
        "scheduledAt",
    ] {
        let mut incomplete = record.to_json();
        incomplete.remove(key);
        assert_log_error(ScheduleRecord::decode(&Value::Object(incomplete)), key);
    }
}

#[test]
fn keeps_weekly_separate_from_the_existing_stored_kinds() {
    let record = durable();
    let daily = rules::create_daily(
        "daily",
        "Daily",
        &json!({ "time": "09:00:00", "time_zone": "UTC" }),
        ms("2026-09-14T00:00:00Z"),
        "Daily",
    )
    .unwrap();
    assert_eq!(
        ScheduleRecord::decode(&Value::Object(daily.to_json())),
        Ok(daily.clone())
    );
    assert_log_error(
        ScheduleRecord::decode(&merged(&daily, json!({ "weekdays": [1] }))),
        "daily with weekdays",
    );
    assert_log_error(
        ScheduleRecord::decode(&merged(&record, json!({ "kind": "after" }))),
        "weekly as after",
    );
}

#[test]
fn shares_recurring_selection_and_batch_framing_with_the_existing_recurring_kinds() {
    let record = durable();
    let every =
        rules::create_every("every", "Every", 300.0, ms("2026-09-14T00:00:00Z"), "Every").unwrap();
    assert!(record.is_recurring());
    assert!(every.is_recurring());
    let once = rules::create_at(
        "at",
        "Once",
        &json!("2026-09-14T01:00:00Z"),
        ms("2026-09-14T00:00:00Z"),
        "Once",
    )
    .unwrap();
    assert!(!once.is_recurring());
    assert_eq!(
        rules::resolve_recurring(&record, record.scheduled_ms()),
        decision(&record, &record.scheduled_at)
    );
    assert_eq!(
        recurring_batch_framing(&[(&record, record.scheduled_at.clone())]),
        [
            "[SCHEDULE REMINDER BATCH]".to_owned(),
            "This is a scheduled message from the user. Do what the reminder prompt asks and reply as you would to a normal request; do not mention the schedule id or the fields above.".to_owned(),
            format!(
                r#"reminders_json: [{{"schedule_id":"weekly","occurrence_at":"{}","reminder_prompt":"Weekly reminder"}}]"#,
                record.scheduled_at
            ),
        ]
        .join("\n")
    );
}

// ── weekly timing edits ─────────────────────────────────────────────────────

const ID: &str = "timing";

fn edit_now() -> i64 {
    ms("2026-09-14T00:00:00.125Z")
}

fn timing_current() -> ScheduleRecord {
    rules::create_weekly(
        ID,
        "Keep prompt",
        &json!({ "time": "09:00:00.125", "time_zone": "US/Eastern", "weekdays": [3, 1] }),
        edit_now(),
        "Kept name",
    )
    .unwrap()
}

/// `resolveScheduleUpdate(current, current, change, acceptedAt)` 的结果（0.12 的 `ScheduleUpdateResult` 形状）。
fn update_of(current: &ScheduleRecord, change: &Value, accepted_at: i64) -> Value {
    json!(
        resolve_update(
            current,
            &Value::Object(current.to_json()),
            Some(change),
            accepted_at,
            Content::default(),
        )
        .unwrap()
        .into_result(&current.id)
    )
}

#[test]
fn is_a_no_op_for_an_equivalent_normalized_weekly_rule() {
    let current = timing_current();
    let result = update_of(
        &current,
        &json!({
            "kind": "weekly",
            "weekly": { "time": "09:00:00.125", "time_zone": "America/New_York", "weekdays": [1, 3] },
        }),
        edit_now() + 86_400_000,
    );
    assert_eq!(
        result,
        json!({ "id": ID, "updated": false, "record": current })
    );
}

#[test]
fn is_a_no_op_for_the_stored_zone_alias_as_well_as_the_canonical_name() {
    let aliased = patched(&timing_current(), json!({ "timeZone": "US/Eastern" }));
    let result = update_of(
        &aliased,
        &json!({
            "kind": "weekly",
            "weekly": { "time": "09:00:00.125", "time_zone": "America/New_York", "weekdays": [1, 3] },
        }),
        edit_now() + 86_400_000,
    );
    assert_eq!(
        result,
        json!({ "id": ID, "updated": false, "record": aliased })
    );
}

#[test]
fn reanchors_a_changed_weekly_rule_at_the_accepted_save_sample_preserving_the_stored_title() {
    let result = update_of(
        &timing_current(),
        &json!({
            "kind": "weekly",
            "weekly": { "time": "08:00:00.125", "time_zone": "Asia/Shanghai", "weekdays": [2] },
        }),
        edit_now() + 75_000,
    );
    assert_eq!(
        result,
        json!({
            "id": ID, "updated": true, "record": {
                "id": ID, "kind": "weekly", "title": "Kept name", "prompt": "Keep prompt", "time": "08:00:00.125",
                "timeZone": "Asia/Shanghai", "weekdays": [2], "scheduledAt": "2026-09-15T00:00:00.125Z",
            },
        })
    );
}

#[test]
fn reanchors_a_weekly_rule_after_a_rule_change() {
    let current = timing_current();
    for (input, case) in [
        (
            json!({ "time": "09:00:00.125", "time_zone": "US/Eastern", "weekdays": [1] }),
            "changed weekday set",
        ),
        (
            json!({ "time": "09:00:00.125", "time_zone": "US/Eastern", "weekdays": [3, 1, 5] }),
            "added weekday",
        ),
        (
            json!({ "time": "10:00:00.125", "time_zone": "US/Eastern", "weekdays": [1, 3] }),
            "changed time",
        ),
        (
            json!({ "time": "09:00:00.125", "time_zone": "UTC", "weekdays": [1, 3] }),
            "changed zone",
        ),
    ] {
        let result = update_of(
            &current,
            &json!({ "kind": "weekly", "weekly": input }),
            edit_now() + 75_000,
        );
        assert_eq!(result["id"], ID, "{case}");
        assert_eq!(result["updated"], true, "{case}: {result}");
    }
}

#[test]
fn converts_other_kinds_into_weekly_with_the_same_identity() {
    let now = edit_now();
    let others = [
        rules::create_at(
            ID,
            "Keep prompt",
            &json!("2026-09-14T01:00:00.125Z"),
            now,
            "Keep prompt",
        )
        .unwrap(),
        rules::create_every(ID, "Keep prompt", 300.0, now, "Keep prompt").unwrap(),
        rules::create_daily(
            ID,
            "Keep prompt",
            &json!({ "time": "09:00:00.125", "time_zone": "UTC" }),
            now,
            "Keep prompt",
        )
        .unwrap(),
    ];
    let weekly = json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1] });
    for other in others {
        assert_ne!(other.kind(), "weekly");
        let expected =
            rules::create_weekly(ID, "Keep prompt", &weekly, now, "Keep prompt").unwrap();
        assert_eq!(
            update_of(&other, &json!({ "kind": "weekly", "weekly": weekly }), now),
            json!({ "id": ID, "updated": true, "record": expected }),
            "{}",
            other.kind()
        );
    }
}

#[test]
fn converts_a_weekly_record_into_each_other_timing_kind() {
    let current = timing_current();
    for change in [
        json!({ "kind": "every", "every_seconds": 300 }),
        json!({ "kind": "daily", "daily": { "time": "09:00:00", "time_zone": "UTC" } }),
        json!({ "kind": "at", "at": "2026-09-14T10:00:00Z" }),
    ] {
        assert_subset(
            &update_of(&current, &change, edit_now()),
            &json!({
                "id": ID, "updated": true,
                "record": { "id": ID, "kind": change["kind"], "prompt": "Keep prompt" },
            }),
        );
    }
}

#[test]
fn returns_a_bounded_input_error_for_invalid_weekly_timings() {
    let current = timing_current();
    for candidate in [
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [0] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [8] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1, 1] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1.5] }),
        json!({ "time": "24:00:00", "time_zone": "UTC", "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": "+08:00", "weekdays": [1] }),
        json!({ "time": "09:00:00", "time_zone": "UTC", "weekdays": [1], "extra": true }),
    ] {
        let result = update_of(
            &current,
            &json!({ "kind": "weekly", "weekly": candidate }),
            edit_now(),
        );
        let code = result["code"]
            .as_str()
            .unwrap_or_else(|| panic!("{candidate}: {result}"));
        assert!(
            ["invalid_rule", "invalid_time_zone"].contains(&code),
            "{candidate}: {result}"
        );
    }
}

#[test]
fn rejects_a_weekly_change_carrying_extra_selector_keys() {
    let change = json!({
        "kind": "weekly", "weekly": { "time": "09:00:00", "time_zone": "UTC", "weekdays": [1] }, "extra": true,
    });
    assert_subset(
        &update_of(&timing_current(), &change, edit_now()),
        &json!({ "code": "invalid_rule" }),
    );
}

#[test]
fn rejects_weekly_exhaustion_using_the_actual_acceptance_clock() {
    let change = json!({ "kind": "weekly", "weekly": { "time": "00:00:00", "time_zone": "UTC", "weekdays": [5] } });
    assert_subset(
        &update_of(&timing_current(), &change, ms("9999-12-31T23:59:59.999Z")),
        &json!({ "code": "time_out_of_range" }),
    );
}
