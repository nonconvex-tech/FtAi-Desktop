//! 由 0.12 的 `packages/plugins/schedule/tests/daily.test.ts` 逐例翻译：每天规则的建立、夏令时的空缺与重叠、只取最近一次的
//! 到期决定、已提交目标的保留，以及四位年份的边界。期望值、错误码与英文说明照抄 0.12。
//!
//! 没翻的：
//! - `Object.isFrozen` 的断言：JS 特有。
//! - 「keeps Daily out of historical events and folds…」里 `decodeScheduleChange` 与 `foldScheduleEvents` 两条：旧版会话事件
//!   （`schedule/change`）Rust 不移植；同一用例里宿主解码的那条照翻。
//! - `now`/`acceptedAt` 为 `NaN`、`0.5` 的输入：Rust 的 i64 表示不了。年份越界的两个时刻（`0000-12-31T23:59:59.999Z`、
//!   `+010000-01-01T00:00:00Z`）写成毫秒常数照翻。
//! - `resolveDailyOccurrence` 与 `resolveRecurringOccurrence` 在 Rust 是同一个 `resolve_recurring`，「两者结果相同」那条照翻，
//!   只是自比。

use ftai_plugin_schedule::rules::{
    self, RecurringOccurrence, ScheduleError, ScheduleRecord, canonicalize_time_zone,
    recurring_batch_framing, schedule_view,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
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

fn try_daily(now: &str, time: &str, time_zone: &str) -> Result<ScheduleRecord, ScheduleError> {
    rules::create_daily(
        "daily",
        "  Daily reminder  ",
        &json!({ "time": time, "time_zone": time_zone }),
        ms(now),
        "Daily reminder",
    )
}

fn daily(now: &str, time: &str, time_zone: &str) -> ScheduleRecord {
    try_daily(now, time, time_zone).unwrap()
}

/// 0.12 的 `daily(now)`：默认 23:00:00、Asia/Shanghai。
fn shanghai(now: &str) -> ScheduleRecord {
    daily(now, "23:00:00", "Asia/Shanghai")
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

/// `{ ...record, ...fields }` 再按存下的记录解码。
fn patched(record: &ScheduleRecord, fields: Value) -> ScheduleRecord {
    let mut object = record.to_json();
    for (key, value) in fields.as_object().unwrap() {
        object.insert(key.clone(), value.clone());
    }
    ScheduleRecord::decode(&Value::Object(object)).unwrap()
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

// ── daily wall-clock creation ───────────────────────────────────────────────

#[test]
fn creation_selects_the_strictly_future_shanghai_date() {
    for (now, scheduled_at) in [
        ("2026-09-16T14:59:59.999Z", "2026-09-16T15:00:00.000Z"),
        ("2026-09-16T15:00:00.000Z", "2026-09-17T15:00:00.000Z"),
        ("2026-09-16T15:00:00.001Z", "2026-09-17T15:00:00.000Z"),
    ] {
        let record = shanghai(now);
        let expected = json!({
            "id": "daily", "kind": "daily", "title": "Daily reminder", "prompt": "Daily reminder",
            "time": "23:00:00.000", "timeZone": "Asia/Shanghai", "scheduledAt": scheduled_at,
        });
        assert_eq!(Value::Object(record.to_json()), expected, "now {now}");
        let mut view = expected.clone();
        view["state"] = "scheduled".into();
        view["deliveryMode"] = "host".into();
        assert_eq!(schedule_view(&record, ms(now)), view, "now {now}");
        assert_eq!(
            schedule_view(&record, ms(scheduled_at))["state"],
            "overdue",
            "now {now}"
        );
    }
}

#[test]
fn creation_normalizes_fractional_seconds_without_losing_precision() {
    for (time, normalized) in [
        ("23:00:00.1", "23:00:00.100"),
        ("23:00:00.12", "23:00:00.120"),
        ("23:00:00.123", "23:00:00.123"),
    ] {
        let record = daily("2026-09-16T15:00:00.000Z", time, "Asia/Shanghai");
        let millis = &normalized[normalized.len() - 3..];
        assert_eq!(record.to_json()["time"], normalized);
        assert_eq!(
            record.scheduled_at,
            format!("2026-09-16T15:00:00.{millis}Z")
        );
        assert_eq!(
            daily(&record.scheduled_at, time, "Asia/Shanghai").scheduled_at,
            format!("2026-09-17T15:00:00.{millis}Z")
        );
    }
}

#[test]
fn creation_canonicalizes_zone_aliases_while_retaining_a_daily_rule() {
    let record = daily("2026-09-16T00:00:00Z", "23:00:00", "US/Eastern");
    let fields = record.to_json();
    assert_eq!(
        fields["timeZone"],
        canonicalize_time_zone("US/Eastern").unwrap()
    );
    assert_eq!(fields["kind"], "daily");
    assert_eq!(fields["time"], "23:00:00.000");
    assert_eq!(fields["scheduledAt"], "2026-09-16T03:00:00.000Z");
}

#[test]
fn creation_increments_calendar_dates() {
    for (now, next) in [
        ("2024-02-28T23:00:00Z", "2024-02-29T23:00:00.000Z"),
        ("2025-02-28T23:00:00Z", "2025-03-01T23:00:00.000Z"),
        ("2000-02-28T23:00:00Z", "2000-02-29T23:00:00.000Z"),
        ("2100-02-28T23:00:00Z", "2100-03-01T23:00:00.000Z"),
        ("2026-04-30T23:00:00Z", "2026-05-01T23:00:00.000Z"),
        ("2026-12-31T23:00:00Z", "2027-01-01T23:00:00.000Z"),
    ] {
        assert_eq!(
            daily(now, "23:00:00", "UTC").scheduled_at,
            next,
            "now {now}"
        );
    }
}

#[test]
fn creation_rejects_loose_or_impossible_daily_times() {
    for time in [
        "23:00",
        "3:00:00",
        "23:0:00",
        "23:00:0",
        "24:00:00",
        "23:60:00",
        "23:59:60",
        "23:00:00.",
        "23:00:00.1234",
        "23:00:00Z",
        "23:00:00+08:00",
        " 23:00:00",
        "23:00:00 ",
        "",
    ] {
        input_code(try_daily("2026-09-16T00:00:00Z", time, "Asia/Shanghai"));
    }
}

#[test]
fn creation_rejects_malformed_daily_json_input() {
    for input in [
        json!(null),
        json!([]),
        json!({}),
        json!({ "time": "23:00:00" }),
        json!({ "time_zone": "UTC" }),
        json!({ "time": 23, "time_zone": "UTC" }),
        json!({ "time": "23:00:00", "time_zone": null }),
        json!({ "time": "23:00:00", "time_zone": "UTC", "date": "2026-09-16" }),
        json!({ "time": "23:00:00", "time_zone": "Unknown/Zone" }),
        json!({ "time": "23:00:00", "time_zone": "CST" }),
        json!({ "time": "23:00:00", "time_zone": "+08:00" }),
    ] {
        let result = rules::create_daily(
            "bad",
            "Reminder",
            &input,
            ms("2026-09-16T00:00:00Z"),
            "Reminder",
        );
        assert!(
            matches!(result, Err(ScheduleError::Input { .. })),
            "{input}: {result:?}"
        );
    }
}

#[test]
fn creation_rejects_empty_prompts_and_unsupported_creation_instants() {
    let input = json!({ "time": "23:00:00", "time_zone": "UTC" });
    assert!(message(rules::create_daily("bad", " ", &input, 0, "Title")).contains("prompt"));
    for now in [YEAR_ZERO_LAST_MS, YEAR_TEN_THOUSAND_FIRST_MS] {
        assert_eq!(
            input_code(rules::create_daily(
                "bad", "Reminder", &input, now, "Reminder"
            )),
            "time_out_of_range",
            "now {now}"
        );
    }
}

// ── daily transition rules ──────────────────────────────────────────────────

#[test]
fn follows_new_york_wall_time_across_transitions() {
    for (now, next, hours) in [
        ("2026-03-07T17:00:00Z", "2026-03-08T16:00:00.000Z", 23),
        ("2026-10-31T16:00:00Z", "2026-11-01T17:00:00.000Z", 25),
    ] {
        let record = daily(now, "12:00:00", "America/New_York");
        assert_eq!(record.scheduled_at, next);
        assert_eq!(ms(next) - ms(now), hours * 3_600_000);
    }
}

#[test]
fn skips_a_missing_new_york_0230_date_at_creation_and_when_advancing() {
    let record = daily("2026-03-07T00:00:00Z", "02:30:00", "America/New_York");
    assert_eq!(record.scheduled_at, "2026-03-07T07:30:00.000Z");
    assert_eq!(
        decision(&record, &record.scheduled_at),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-03-09T06:30:00.000Z")
        ))
    );
    assert_eq!(
        daily("2026-03-08T05:00:00Z", "02:30:00", "America/New_York").scheduled_at,
        "2026-03-09T06:30:00.000Z"
    );
    assert_eq!(
        decision(&record, "2026-03-08T12:00:00Z"),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-03-09T06:30:00.000Z")
        ))
    );
}

#[test]
fn uses_the_earlier_overlap_once_including_creation_between_its_two_instants() {
    let record = daily("2026-11-01T04:00:00Z", "01:30:00", "America/New_York");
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
                Some("2026-11-02T06:30:00.000Z")
            )),
            "now {now}"
        );
    }
    assert_eq!(
        daily("2026-11-01T06:00:00Z", "01:30:00", "America/New_York").scheduled_at,
        "2026-11-02T06:30:00.000Z"
    );
}

#[test]
fn uses_lord_howe_half_hour_transitions() {
    for (now, next) in [
        ("2026-04-04T01:00:00Z", "2026-04-05T01:30:00.000Z"),
        ("2026-10-03T01:30:00Z", "2026-10-04T01:00:00.000Z"),
    ] {
        assert_eq!(
            daily(now, "12:00:00", "Australia/Lord_Howe").scheduled_at,
            next,
            "now {now}"
        );
    }
}

#[test]
fn skips_lord_howe_gaps_and_uses_its_earlier_half_hour_overlap() {
    assert_eq!(
        daily("2026-10-03T15:00:00Z", "02:15:00", "Australia/Lord_Howe").scheduled_at,
        "2026-10-04T15:15:00.000Z"
    );
    let overlap = daily("2026-04-04T13:00:00Z", "01:45:00", "Australia/Lord_Howe");
    assert_eq!(overlap.scheduled_at, "2026-04-04T14:45:00.000Z");
    assert_eq!(
        decision(&overlap, "2026-04-04T15:10:00Z"),
        Ok(occurrence(
            &overlap.scheduled_at,
            Some("2026-04-05T15:15:00.000Z")
        ))
    );
}

#[test]
fn skips_apia_december_30_without_converting_the_rule_to_a_utc_interval() {
    let record = daily("2011-12-29T21:59:59Z", "12:00:00", "Pacific/Apia");
    assert_eq!(record.scheduled_at, "2011-12-29T22:00:00.000Z");
    assert_eq!(
        decision(&record, &record.scheduled_at),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2011-12-30T22:00:00.000Z")
        ))
    );
    assert_eq!(
        daily(&record.scheduled_at, "12:00:00", "Pacific/Apia").scheduled_at,
        "2011-12-30T22:00:00.000Z"
    );
    let gap = rules::create_at(
        "at",
        "Gap",
        &json!({ "date": "2011-12-30", "time": "12:00:00", "time_zone": "Pacific/Apia" }),
        ms("2011-12-29T00:00:00Z"),
        "Gap",
    );
    assert!(message(gap).contains("does not exist"));
}

// ── daily latest-only decisions and durable targets ─────────────────────────

#[test]
fn selects_only_the_latest_due_date_after_centuries_of_downtime() {
    let record = shanghai("1800-01-01T00:00:00Z");
    assert_eq!(
        decision(&record, "2026-09-16T14:59:59Z"),
        Ok(occurrence(
            "2026-09-15T15:00:00.000Z",
            Some("2026-09-16T15:00:00.000Z")
        ))
    );
    assert_eq!(
        decision(&record, "2026-09-16T15:00:00Z"),
        Ok(occurrence(
            "2026-09-16T15:00:00.000Z",
            Some("2026-09-17T15:00:00.000Z")
        ))
    );
}

#[test]
fn selects_the_latest_earlier_occurrence_across_anchorage_historical_date_line_rollback() {
    let record = daily("1867-10-17T00:00:00Z", "12:00:00", "America/Anchorage");
    assert_eq!(record.scheduled_at, "1867-10-17T21:59:36.000Z");
    assert_eq!(
        decision(&record, "1867-10-19T06:00:00Z"),
        Ok(occurrence(
            "1867-10-18T21:59:36.000Z",
            Some("1867-10-20T21:59:36.000Z")
        ))
    );
}

#[test]
fn honors_a_pinned_target_when_current_rules_produce_no_candidate_after_it() {
    let pinned = patched(
        &daily("2026-11-01T04:00:00Z", "01:30:00", "America/New_York"),
        json!({ "timeZone": "US/Eastern", "scheduledAt": "2026-11-01T06:30:00.000Z" }),
    );
    assert_eq!(pinned.to_json()["timeZone"], "US/Eastern");
    assert_eq!(pinned.scheduled_at, "2026-11-01T06:30:00.000Z");
    assert_eq!(
        decision(&pinned, "2026-11-01T06:45:00Z"),
        Ok(occurrence(
            &pinned.scheduled_at,
            Some("2026-11-02T06:30:00.000Z")
        ))
    );
    assert_eq!(
        decision(&pinned, "2026-11-03T12:00:00Z"),
        Ok(occurrence(
            "2026-11-03T06:30:00.000Z",
            Some("2026-11-04T06:30:00.000Z")
        ))
    );
}

#[test]
fn does_not_send_a_second_same_date_occurrence_after_a_pinned_earlier_target() {
    let record = patched(
        &shanghai("2026-09-16T00:00:00Z"),
        json!({ "scheduledAt": "2026-09-16T14:00:00.000Z" }),
    );
    assert_eq!(
        decision(&record, "2026-09-16T14:30:00Z"),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-09-17T15:00:00.000Z")
        ))
    );
}

#[test]
fn rejects_a_decision_before_the_committed_target_or_outside_supported_instants() {
    let record = shanghai("2026-09-16T00:00:00Z");
    assert!(message(decision(&record, "2026-09-16T14:59:59.999Z")).contains("cannot precede"));
    for now in [YEAR_ZERO_LAST_MS, YEAR_TEN_THOUSAND_FIRST_MS] {
        assert!(
            message(rules::resolve_recurring(&record, now)).contains("acceptedAt"),
            "now {now}"
        );
    }
}

#[test]
fn current_host_decoding_accepts_a_daily_record() {
    let record = shanghai("2026-09-16T00:00:00Z");
    assert_eq!(
        ScheduleRecord::decode(&Value::Object(record.to_json())),
        Ok(record)
    );
}

#[test]
fn shares_recurring_selection_and_escaped_batch_framing_without_accepting_one_shots() {
    let record = shanghai("2026-09-16T00:00:00Z");
    let every = rules::create_every(
        "every",
        "line\n\"quoted\"",
        300.0,
        record.scheduled_ms() - 300_000,
        "line",
    )
    .unwrap();
    assert!(record.is_recurring());
    assert!(every.is_recurring());
    let once = rules::create_at(
        "at",
        "Once",
        &json!(record.scheduled_at),
        record.scheduled_ms() - 1,
        "Once",
    )
    .unwrap();
    assert!(!once.is_recurring());
    assert_eq!(
        rules::resolve_recurring(&record, record.scheduled_ms()),
        decision(&record, &record.scheduled_at)
    );
    assert_eq!(
        rules::resolve_recurring(&every, every.scheduled_ms()),
        Ok(occurrence(
            &record.scheduled_at,
            Some("2026-09-16T15:05:00.000Z")
        ))
    );
    assert_eq!(
        recurring_batch_framing(&[
            (&record, record.scheduled_at.clone()),
            (&every, every.scheduled_at.clone()),
        ]),
        [
            "[SCHEDULE REMINDER BATCH]",
            "This is a scheduled message from the user. Do what the reminder prompt asks and reply as you would to a normal request; do not mention the schedule id or the fields above.",
            r#"reminders_json: [{"schedule_id":"daily","occurrence_at":"2026-09-16T15:00:00.000Z","reminder_prompt":"Daily reminder"},{"schedule_id":"every","occurrence_at":"2026-09-16T15:00:00.000Z","reminder_prompt":"line\n\"quoted\""}]"#,
        ]
        .join("\n")
    );
}

// ── daily four-digit UTC limits ─────────────────────────────────────────────

#[test]
fn handles_local_dates_on_either_side_of_the_lowest_supported_utc_year() {
    assert_eq!(
        daily("0001-01-01T00:00:00Z", "00:00:00", "Etc/GMT+1").scheduled_at,
        "0001-01-01T01:00:00.000Z"
    );
    assert_eq!(
        daily("0001-01-01T00:00:00Z", "00:00:00", "Etc/GMT-1").scheduled_at,
        "0001-01-01T23:00:00.000Z"
    );
    let local_year_zero = daily("0001-01-01T00:00:00Z", "23:30:00", "Etc/GMT+1");
    assert_eq!(local_year_zero.scheduled_at, "0001-01-01T00:30:00.000Z");
    assert_eq!(
        decision(&local_year_zero, &local_year_zero.scheduled_at),
        Ok(occurrence(
            &local_year_zero.scheduled_at,
            Some("0001-01-02T00:30:00.000Z")
        ))
    );
    let pinned = patched(
        &daily("0001-01-01T00:00:00Z", "00:00:00", "Etc/GMT+1"),
        json!({ "scheduledAt": "0001-01-01T00:00:00.000Z" }),
    );
    assert_eq!(
        decision(&pinned, &pinned.scheduled_at),
        Ok(occurrence(
            &pinned.scheduled_at,
            Some("0001-01-01T01:00:00.000Z")
        ))
    );
}

#[test]
fn retains_the_final_occurrence_and_reports_exhaustion_without_a_five_digit_target() {
    let record = daily("9999-12-30T23:59:59.998Z", "23:59:59.999", "UTC");
    assert_eq!(
        decision(&record, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence("9999-12-31T23:59:59.999Z", None))
    );
    for (time, zone, now) in [
        ("23:59:59.999", "UTC", "9999-12-31T23:59:59.999Z"),
        ("23:59:59.999", "Etc/GMT+1", "9999-12-31T22:00:00Z"),
        ("23:59:59.999", "Etc/GMT-1", "9999-12-31T23:59:59.999Z"),
    ] {
        assert_eq!(
            input_code(try_daily(now, time, zone)),
            "time_out_of_range",
            "{zone} {now}"
        );
    }
    let local_year_ten_thousand = daily("9999-12-31T23:00:00Z", "00:30:00", "Etc/GMT-1");
    assert_eq!(
        local_year_ten_thousand.scheduled_at,
        "9999-12-31T23:30:00.000Z"
    );
    assert_eq!(
        decision(&local_year_ten_thousand, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence(&local_year_ten_thousand.scheduled_at, None))
    );
    let east = daily("9999-12-31T00:00:00Z", "23:00:00", "Etc/GMT-1");
    assert_eq!(
        decision(&east, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence("9999-12-31T22:00:00.000Z", None))
    );
    let west = daily("9999-12-30T00:00:00Z", "23:30:00", "Etc/GMT+1");
    assert_eq!(
        decision(&west, "9999-12-31T23:59:59.999Z"),
        Ok(occurrence("9999-12-31T00:30:00.000Z", None))
    );
}
