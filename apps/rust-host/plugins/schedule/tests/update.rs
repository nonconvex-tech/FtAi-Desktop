//! 由 0.12 的 `packages/plugins/schedule/tests/update.test.ts` 逐例翻译：修改任务的时间（种类可以变，目标同新建一样从保存时刻
//! 算；与现在等价的规则不动已提交的目标）、名字与指令，乐观并发的核对（调用方看到的整份记录），以及输入错误的码与说明。
//! 结果都按 `UpdateOutcome::into_result(id)` 写成的 JSON（0.12 的 `ScheduleUpdateResult` 形状）比对，期望值照抄 0.12。
//!
//! 没翻的：
//! - 「does not turn programming failures in decoding or timing calculation into public input results」：用 `vi.spyOn` 让
//!   `decodeScheduleRecord`、`parseAtInput` 抛出意外的异常，断言异常原样抛出、不变成输入错误。Rust 里没有能注入失败的地方，
//!   这两个函数也只返回 `ScheduleError`；「数据错误原样返回、不当作输入错误」由 `resolve_update` 的返回类型
//!   （`Result<UpdateOutcome, ScheduleError>`）表达，从合法的记录走不到数据错误，没有可用结果表达的等价断言。
//! - `toBe(current)`（返回的是同一个对象）：JS 特有，只比内容。

use ftai_plugin_schedule::rules::{
    self, MAX_TITLE_LENGTH, ScheduleError, ScheduleRecord, decode_stored_title,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
use ftai_plugin_schedule::update::{Content, resolve_update};
use serde_json::{Map, Value, json};

const ID: &str = "timing";
const PROMPT: &str = "Keep exact prompt\nwith details";
/// 每个存下的记录都带的标题：指令的第一行，建任务时给的。
const STORED_TITLE: &str = "Keep exact prompt";

/// 测试里用到的 `Date.parse`：`…:ssZ` 或 `…:ss.sssZ`。
fn ms(text: &str) -> i64 {
    let full = if text.len() == 20 {
        format!("{}.000Z", &text[..19])
    } else {
        text.to_owned()
    };
    parse_canonical_instant(&full).unwrap_or_else(|| panic!("not a canonical instant: {text}"))
}

fn now() -> i64 {
    ms("2026-09-16T00:00:00.125Z")
}

fn after() -> ScheduleRecord {
    rules::create_after(ID, PROMPT, 60.0, now(), STORED_TITLE).unwrap()
}

fn at() -> ScheduleRecord {
    rules::create_at(
        ID,
        PROMPT,
        &json!("2026-09-16T01:00:00.125Z"),
        now(),
        STORED_TITLE,
    )
    .unwrap()
}

fn every() -> ScheduleRecord {
    rules::create_every(ID, PROMPT, 300.0, now(), STORED_TITLE).unwrap()
}

fn daily() -> ScheduleRecord {
    rules::create_daily(
        ID,
        PROMPT,
        &json!({ "time": "09:00:00.125", "time_zone": "US/Eastern" }),
        now(),
        STORED_TITLE,
    )
    .unwrap()
}

fn weekly() -> ScheduleRecord {
    rules::create_weekly(
        ID,
        PROMPT,
        &json!({ "time": "09:00:00.125", "time_zone": "US/Eastern", "weekdays": [1, 3] }),
        now(),
        STORED_TITLE,
    )
    .unwrap()
}

fn cron() -> ScheduleRecord {
    rules::create_cron(
        ID,
        PROMPT,
        &json!({ "expression": "0 9 * * 1-5", "time_zone": "US/Eastern" }),
        now(),
        STORED_TITLE,
    )
    .unwrap()
}

fn stored_records() -> Vec<ScheduleRecord> {
    vec![after(), at(), every(), daily(), weekly(), cron()]
}

/// 覆盖每种可选时间规则的改动。
fn target_changes() -> Vec<(&'static str, Value)> {
    vec![
        (
            "at",
            json!({ "kind": "at", "at": "2026-09-20T10:30:00.321+08:00" }),
        ),
        ("every", json!({ "kind": "every", "every_seconds": 600 })),
        (
            "daily",
            json!({ "kind": "daily", "daily": { "time": "08:00:00.125", "time_zone": "Asia/Shanghai" } }),
        ),
        (
            "weekly",
            json!({
                "kind": "weekly",
                "weekly": { "time": "07:00:00.125", "time_zone": "Asia/Shanghai", "weekdays": [2, 5] },
            }),
        ),
        (
            "cron",
            json!({ "kind": "cron", "cron": { "expression": "0 7 * * 2,5", "time_zone": "Asia/Shanghai" } }),
        ),
    ]
}

fn target_change(kind: &str) -> Value {
    target_changes()
        .into_iter()
        .find(|(name, _)| *name == kind)
        .map(|(_, change)| change)
        .unwrap()
}

/// 同一保存时刻下新建会得到的记录。
fn created_from(change: &Value) -> ScheduleRecord {
    let now = now();
    match change["kind"].as_str().unwrap() {
        "at" => rules::create_at(ID, PROMPT, &change["at"], now, STORED_TITLE),
        "every" => rules::create_every(
            ID,
            PROMPT,
            change["every_seconds"].as_f64().unwrap(),
            now,
            STORED_TITLE,
        ),
        "daily" => rules::create_daily(ID, PROMPT, &change["daily"], now, STORED_TITLE),
        "weekly" => rules::create_weekly(ID, PROMPT, &change["weekly"], now, STORED_TITLE),
        _ => rules::create_cron(ID, PROMPT, &change["cron"], now, STORED_TITLE),
    }
    .unwrap()
}

fn record_json(record: &ScheduleRecord) -> Value {
    Value::Object(record.to_json())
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

/// `resolveScheduleUpdate(current, expected, change, now, content)` 的结果。
fn resolve(
    current: &ScheduleRecord,
    expected: &Value,
    change: Option<&Value>,
    now: i64,
    content: Content<'_>,
) -> Value {
    json!(
        resolve_update(current, expected, change, now, content)
            .unwrap()
            .into_result(&current.id)
    )
}

/// `update(current, change, acceptedAt)`：调用方看到的就是现在的记录。
fn update_of(current: &ScheduleRecord, change: &Value, accepted_at: i64) -> Value {
    resolve(
        current,
        &record_json(current),
        Some(change),
        accepted_at,
        Content::default(),
    )
}

fn conflict() -> Value {
    json!({ "id": ID, "updated": false, "code": "schedule_conflict" })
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

#[test]
fn converts_each_task_kind_to_each_rule_with_the_creation_target_identity_and_prompt() {
    for current in stored_records() {
        for (kind, change) in target_changes() {
            let case = format!("{} -> {kind}", current.kind());
            let result = update_of(&current, &change, now());
            assert_eq!(
                result,
                json!({ "id": ID, "updated": true, "record": created_from(&change) }),
                "{case}"
            );
            assert_subset(
                &result["record"],
                &json!({ "id": ID, "prompt": PROMPT, "kind": kind }),
            );
            assert!(
                ms(result["record"]["scheduledAt"].as_str().unwrap()) > now(),
                "{case}: {result}"
            );
        }
    }
}

#[test]
fn does_not_treat_a_cross_kind_change_to_the_committed_instant_as_a_no_op() {
    for current in [every(), daily(), weekly(), cron()] {
        let target = json!(current.scheduled_at);
        let expected = rules::create_at(ID, PROMPT, &target, now(), STORED_TITLE).unwrap();
        assert_eq!(
            update_of(&current, &json!({ "kind": "at", "at": target }), now()),
            json!({ "id": ID, "updated": true, "record": expected }),
            "{}",
            current.kind()
        );
    }
}

#[test]
fn refuses_a_stale_snapshot_before_applying_a_cross_kind_timing_change() {
    let every = every();
    assert_eq!(
        resolve(
            &every,
            &merged(&every, json!({ "everySeconds": 600 })),
            Some(&target_change("daily")),
            now(),
            Content::default(),
        ),
        conflict()
    );
    assert_eq!(
        resolve(
            &every,
            &record_json(&daily()),
            Some(&target_change("weekly")),
            now(),
            Content::default(),
        ),
        conflict()
    );
}

#[test]
fn converts_changed_one_shot_targets_to_at_without_changing_identity_or_prompt() {
    let expected = json!({
        "id": ID, "updated": true,
        "record": { "id": ID, "kind": "at", "title": STORED_TITLE, "prompt": PROMPT, "scheduledAt": "2026-09-16T02:30:00.321Z" },
    });
    for current in [after(), at()] {
        assert_eq!(
            update_of(
                &current,
                &json!({ "kind": "at", "at": "2026-09-16T10:30:00.321+08:00" }),
                now()
            ),
            expected,
            "{}",
            current.kind()
        );
        assert_eq!(
            update_of(
                &current,
                &json!({
                    "kind": "at",
                    "at": { "date": "2026-09-16", "time": "10:30:00.321", "time_zone": "Asia/Shanghai" },
                }),
                now(),
            ),
            expected,
            "{}",
            current.kind()
        );
    }
}

#[test]
fn retains_original_one_shot_fields_when_the_equivalent_target_is_already_due() {
    for current in [after(), at()] {
        let local_time = if current.kind() == "after" {
            "08:01:00.125"
        } else {
            "09:00:00.125"
        };
        for input in [
            json!(current.scheduled_at),
            json!(format!("2026-09-16T{local_time}+08:00")),
            json!({ "date": "2026-09-16", "time": local_time, "time_zone": "Asia/Shanghai" }),
        ] {
            assert_eq!(
                update_of(
                    &current,
                    &json!({ "kind": "at", "at": input }),
                    ms("2026-09-17T00:00:00Z")
                ),
                json!({ "id": ID, "updated": false, "record": current }),
                "{} {input}",
                current.kind()
            );
        }
    }
}

#[test]
fn reanchors_changed_every_intervals_at_the_save_sample_but_never_moves_an_unchanged_interval() {
    let every = every();
    assert_eq!(
        update_of(
            &every,
            &json!({ "kind": "every", "every_seconds": 600 }),
            now() + 75_000
        ),
        json!({
            "id": ID, "updated": true,
            "record": merged(&every, json!({ "everySeconds": 600, "scheduledAt": "2026-09-16T00:11:15.125Z" })),
        })
    );
    assert_eq!(
        update_of(
            &every,
            &json!({ "kind": "every", "every_seconds": 300 }),
            now() + 900_000
        ),
        json!({ "id": ID, "updated": false, "record": every })
    );
}

#[test]
fn changes_daily_time_and_zone_preserving_milliseconds_and_choosing_the_first_strictly_future_date()
{
    assert_eq!(
        update_of(
            &daily(),
            &json!({ "kind": "daily", "daily": { "time": "08:00:00.125", "time_zone": "Asia/Shanghai" } }),
            now(),
        ),
        json!({
            "id": ID, "updated": true, "record": {
                "id": ID, "kind": "daily", "title": STORED_TITLE, "prompt": PROMPT, "time": "08:00:00.125",
                "timeZone": "Asia/Shanghai", "scheduledAt": "2026-09-17T00:00:00.125Z",
            },
        })
    );
}

#[test]
fn changes_daily_time_or_zone_independently_without_changing_identity() {
    for (input, scheduled_at) in [
        (
            json!({ "time": "10:00:00.125", "time_zone": "America/New_York" }),
            "2026-09-16T14:00:00.125Z",
        ),
        (
            json!({ "time": "09:00:00.125", "time_zone": "UTC" }),
            "2026-09-16T09:00:00.125Z",
        ),
    ] {
        assert_subset(
            &update_of(&daily(), &json!({ "kind": "daily", "daily": input }), now()),
            &json!({
                "id": ID, "updated": true,
                "record": { "id": ID, "kind": "daily", "prompt": PROMPT, "scheduledAt": scheduled_at },
            }),
        );
    }
}

#[test]
fn keeps_exact_stored_zone_spelling_and_committed_target_for_equivalent_daily_selectors() {
    let current = patched(
        &daily(),
        json!({ "timeZone": "US/Eastern", "time": "09:00:00.100", "scheduledAt": at().scheduled_at }),
    );
    assert_eq!(
        update_of(
            &current,
            &json!({ "kind": "daily", "daily": { "time": "09:00:00.1", "time_zone": "America/New_York" } }),
            now() + 86_400_000,
        ),
        json!({ "id": ID, "updated": false, "record": current })
    );
}

#[test]
fn uses_existing_gap_and_overlap_semantics() {
    for (accepted_at, time, scheduled_at) in [
        (
            "2026-03-08T00:00:00Z",
            "02:30:00",
            "2026-03-09T06:30:00.000Z",
        ),
        (
            "2026-11-01T00:00:00Z",
            "01:30:00",
            "2026-11-01T05:30:00.000Z",
        ),
    ] {
        assert_subset(
            &update_of(
                &daily(),
                &json!({ "kind": "daily", "daily": { "time": time, "time_zone": "America/New_York" } }),
                ms(accepted_at),
            ),
            &json!({ "updated": true, "record": { "scheduledAt": scheduled_at } }),
        );
    }
}

#[test]
fn accepts_reordered_expected_keys_while_comparing_every_field() {
    let daily = daily();
    let reordered: Map<String, Value> = daily.to_json().into_iter().rev().collect();
    assert_subset(
        &resolve(
            &daily,
            &Value::Object(reordered),
            Some(&json!({ "kind": "daily", "daily": { "time": "10:00:00", "time_zone": "UTC" } })),
            now(),
            Content::default(),
        ),
        &json!({ "updated": true }),
    );
    let fields = daily.to_json();
    let same_rule = json!({ "kind": "daily", "daily": { "time": fields["time"], "time_zone": fields["timeZone"] } });
    for expected in [
        merged(&daily, json!({ "prompt": "Different prompt" })),
        merged(&daily, json!({ "id": "other" })),
        merged(&daily, json!({ "scheduledAt": at().scheduled_at })),
        merged(&daily, json!({ "timeZone": "UTC" })),
        merged(&daily, json!({ "time": "10:00:00.125" })),
    ] {
        assert_eq!(
            resolve(
                &daily,
                &expected,
                Some(&same_rule),
                now(),
                Content::default()
            ),
            conflict(),
            "{expected}"
        );
    }
}

#[test]
fn returns_a_fixed_public_error_for_malformed_expected_json() {
    let daily = daily();
    let mut untitled = daily.to_json();
    untitled.remove("title");
    for expected in [
        json!(null),
        json!([]),
        json!({}),
        merged(&daily, json!({ "private": "must not appear" })),
        merged(&daily, json!({ "time": "bad" })),
        Value::Object(untitled),
    ] {
        assert_eq!(
            resolve(
                &daily,
                &expected,
                Some(
                    &json!({ "kind": "daily", "daily": { "time": "10:00:00", "time_zone": "UTC" } })
                ),
                now(),
                Content::default(),
            ),
            json!({ "code": "invalid_rule", "message": "expected must be a complete valid Schedule record." }),
            "{expected}"
        );
    }
}

#[test]
fn rejects_invalid_timing_with_strict_wire_validation() {
    let (at, every, daily) = (at(), every(), daily());
    let invalid_changes = [
        (&at, json!(null), "invalid_rule"),
        (&at, json!([]), "invalid_rule"),
        (&at, json!("at"), "invalid_rule"),
        (&at, json!({}), "invalid_rule"),
        (
            &at,
            json!({ "kind": "after", "after_seconds": 60 }),
            "invalid_rule",
        ),
        (
            &at,
            json!({ "kind": "at", "at": at.scheduled_at, "prompt": "Overwrite" }),
            "invalid_rule",
        ),
        (
            &at,
            json!({ "kind": "at", "every_seconds": 300 }),
            "invalid_rule",
        ),
        (&at, json!({ "at": at.scheduled_at }), "invalid_rule"),
        (&at, json!({ "kind": "at" }), "invalid_rule"),
        (
            &at,
            json!({ "kind": "at", "at": "invalid" }),
            "invalid_rule",
        ),
        (
            &at,
            json!({ "kind": "at", "at": "2026-02-30T00:00:00Z" }),
            "invalid_rule",
        ),
        (
            &at,
            json!({ "kind": "at", "at": "2026-09-15T00:00:00Z" }),
            "not_future",
        ),
        (
            &at,
            json!({ "kind": "at", "at": "0001-01-01T00:00:00+01:00" }),
            "time_out_of_range",
        ),
        (
            &at,
            json!({ "kind": "at", "at": { "date": "2026-09-16", "time": "12:00:00", "time_zone": "Invalid/Zone" } }),
            "invalid_time_zone",
        ),
        (
            &at,
            json!({
                "kind": "at",
                "at": { "date": "2026-09-16", "time": "12:00:00", "time_zone": "UTC", "extra": true },
            }),
            "invalid_rule",
        ),
        (
            &at,
            json!({
                "kind": "at",
                "at": { "date": "2027-03-14", "time": "02:30:00", "time_zone": "America/New_York" },
            }),
            "invalid_rule",
        ),
        (
            &every,
            json!({ "kind": "every", "every_seconds": 59 }),
            "frequency_too_high",
        ),
        (
            &every,
            json!({ "kind": "every", "every_seconds": "300" }),
            "invalid_rule",
        ),
        (
            &every,
            json!({ "kind": "every", "every_seconds": 300.5 }),
            "invalid_rule",
        ),
        (
            &every,
            json!({ "kind": "every", "every_seconds": 9_007_199_254_740_991_i64 }),
            "time_out_of_range",
        ),
        (
            &daily,
            json!({ "kind": "daily", "daily": { "time": "24:00:00", "time_zone": "UTC" } }),
            "invalid_rule",
        ),
        (
            &daily,
            json!({ "kind": "daily", "daily": { "time": "10:00:00", "time_zone": "+08:00" } }),
            "invalid_time_zone",
        ),
        (
            &daily,
            json!({ "kind": "daily", "daily": { "time": "10:00:00", "time_zone": "UTC", "extra": true } }),
            "invalid_rule",
        ),
    ];
    for (current, change, code) in invalid_changes {
        let result = update_of(current, &change, now());
        assert_eq!(result["code"], code, "{change}: {result}");
        assert!(result["message"].is_string(), "{change}: {result}");
    }
}

#[test]
fn rejects_daily_exhaustion_using_the_actual_acceptance_clock() {
    assert_subset(
        &update_of(
            &daily(),
            &json!({ "kind": "daily", "daily": { "time": "00:00:00", "time_zone": "UTC" } }),
            ms("9999-12-31T23:59:59.999Z"),
        ),
        &json!({ "code": "time_out_of_range" }),
    );
}

#[test]
fn compares_every_interval_and_delayed_one_shot_metadata_rather_than_only_their_target() {
    let (after, every) = (after(), every());
    for (current, expected) in [
        (&every, merged(&every, json!({ "everySeconds": 600 }))),
        (&after, merged(&after, json!({ "afterSeconds": 61 }))),
        (
            &after,
            json!({ "id": ID, "kind": "at", "title": STORED_TITLE, "prompt": PROMPT, "scheduledAt": after.scheduled_at }),
        ),
    ] {
        assert_eq!(
            resolve(
                current,
                &expected,
                Some(&json!({ "kind": "at", "at": at().scheduled_at })),
                now(),
                Content::default(),
            ),
            conflict(),
            "{expected}"
        );
    }
}

#[test]
fn preserves_the_stored_title_through_a_timing_edit() {
    let daily = daily();
    let result = update_of(
        &daily,
        &json!({ "kind": "every", "every_seconds": 600 }),
        now(),
    );
    assert_eq!(result["record"]["title"], STORED_TITLE, "{result}");
}

#[test]
fn applies_a_replacement_name_and_instruction_without_moving_the_committed_target() {
    let (title, prompt) = (json!("Renamed"), json!("New instruction"));
    for current in stored_records() {
        let result = resolve(
            &current,
            &record_json(&current),
            None,
            now(),
            Content {
                title: Some(&title),
                prompt: Some(&prompt),
                ..Content::default()
            },
        );
        assert_eq!(
            result,
            json!({
                "id": ID, "updated": true,
                "record": merged(&current, json!({ "title": "Renamed", "prompt": "New instruction" })),
            }),
            "{}",
            current.kind()
        );
        assert_eq!(
            result["record"]["scheduledAt"],
            current.scheduled_at.as_str()
        );
        assert_eq!(result["record"]["kind"], current.kind());
    }
}

#[test]
fn applies_a_single_content_change_while_keeping_the_other_content_and_the_committed_target() {
    let (name, instruction) = (json!("Only the name"), json!("Only the instruction"));
    let cases = [
        (
            "name",
            Content {
                title: Some(&name),
                prompt: None,
                ..Content::default()
            },
            json!({ "title": "Only the name", "prompt": PROMPT }),
        ),
        (
            "instruction",
            Content {
                title: None,
                prompt: Some(&instruction),
                ..Content::default()
            },
            json!({ "title": STORED_TITLE, "prompt": "Only the instruction" }),
        ),
    ];
    for (field, content, expected) in cases {
        for current in stored_records() {
            let result = resolve(
                &current,
                &record_json(&current),
                None,
                now(),
                content.clone(),
            );
            assert_eq!(
                result,
                json!({ "id": ID, "updated": true, "record": merged(&current, expected.clone()) }),
                "{field} {}",
                current.kind()
            );
            assert_eq!(
                result["record"]["scheduledAt"],
                current.scheduled_at.as_str()
            );
        }
    }
}

#[test]
fn applies_name_instruction_and_a_changed_rule_together_with_the_creation_target() {
    let every = every();
    let weekly =
        json!({ "time": "07:00:00.125", "time_zone": "Asia/Shanghai", "weekdays": [2, 5] });
    let (title, prompt) = (json!("Renamed"), json!("New instruction"));
    let expected = rules::create_weekly(ID, "New instruction", &weekly, now(), "Renamed").unwrap();
    assert_eq!(
        resolve(
            &every,
            &record_json(&every),
            Some(&json!({ "kind": "weekly", "weekly": weekly })),
            now(),
            Content {
                title: Some(&title),
                prompt: Some(&prompt),
                ..Content::default()
            },
        ),
        json!({ "id": ID, "updated": true, "record": expected })
    );
}

#[test]
fn keeps_the_committed_target_when_an_equivalent_rule_change_also_edits_content() {
    let (every, after) = (every(), after());
    let (title, prompt) = (json!("Renamed"), json!("New instruction"));
    let renamed = Content {
        title: Some(&title),
        prompt: None,
        ..Content::default()
    };
    assert_eq!(
        resolve(
            &every,
            &record_json(&every),
            Some(&json!({ "kind": "every", "every_seconds": 300 })),
            now() + 900_000,
            renamed.clone(),
        ),
        json!({ "id": ID, "updated": true, "record": merged(&every, json!({ "title": "Renamed" })) })
    );
    assert_eq!(
        resolve(
            &after,
            &record_json(&after),
            Some(&json!({ "kind": "at", "at": after.scheduled_at })),
            now(),
            Content {
                title: None,
                prompt: Some(&prompt),
                ..Content::default()
            },
        ),
        json!({ "id": ID, "updated": true, "record": merged(&after, json!({ "prompt": "New instruction" })) })
    );
    let alias = patched(
        &daily(),
        json!({ "time": "09:00:00.100", "timeZone": "US/Eastern" }),
    );
    assert_eq!(
        resolve(
            &alias,
            &record_json(&alias),
            Some(
                &json!({ "kind": "daily", "daily": { "time": "09:00:00.1", "time_zone": "America/New_York" } })
            ),
            now() + 86_400_000,
            renamed,
        ),
        json!({ "id": ID, "updated": true, "record": merged(&alias, json!({ "title": "Renamed" })) })
    );
}

#[test]
fn writes_nothing_when_trimmed_content_already_matches_every_stored_value() {
    for current in stored_records() {
        assert_eq!(
            resolve(
                &current,
                &record_json(&current),
                None,
                now(),
                Content::default()
            ),
            json!({ "id": ID, "updated": false, "record": current }),
            "{}",
            current.kind()
        );
        let (title, prompt) = (
            json!(format!("  {}  ", current.title)),
            json!(format!("  {}  ", current.prompt)),
        );
        assert_eq!(
            resolve(
                &current,
                &record_json(&current),
                None,
                now(),
                Content {
                    title: Some(&title),
                    prompt: Some(&prompt),
                    ..Content::default()
                },
            ),
            json!({ "id": ID, "updated": false, "record": current }),
            "{} padded",
            current.kind()
        );
    }
}

#[test]
fn rejects_an_invalid_replacement_with_its_stable_message() {
    let daily = daily();
    let (blank, long, blank_prompt) = (
        json!("   "),
        json!("x".repeat(MAX_TITLE_LENGTH + 1)),
        json!(" \n "),
    );
    let cases = [
        (
            Content {
                title: Some(&blank),
                prompt: None,
                ..Content::default()
            },
            "title is required and must be non-empty after trimming.",
        ),
        (
            Content {
                title: Some(&long),
                prompt: None,
                ..Content::default()
            },
            "title must be at most 120 characters.",
        ),
        (
            Content {
                title: None,
                prompt: Some(&blank_prompt),
                ..Content::default()
            },
            "prompt must be non-empty after trimming.",
        ),
    ];
    for (content, message) in cases {
        assert_eq!(
            resolve(&daily, &record_json(&daily), None, now(), content),
            json!({ "code": "invalid_prompt", "message": message })
        );
    }
}

#[test]
fn rejects_a_non_string_replacement_at_the_wire_boundary() {
    let daily = daily();
    let seven = json!(7);
    for content in [
        Content {
            title: Some(&seven),
            prompt: None,
            ..Content::default()
        },
        Content {
            title: None,
            prompt: Some(&seven),
            ..Content::default()
        },
    ] {
        assert_subset(
            &resolve(&daily, &record_json(&daily), None, now(), content),
            &json!({ "code": "invalid_prompt" }),
        );
    }
}

#[test]
fn refuses_a_stale_snapshot_before_applying_a_content_edit_or_reporting_invalid_content() {
    let every = every();
    let (renamed, new_prompt, blank) = (json!("Renamed"), json!("New"), json!("  "));
    for expected in [
        merged(&every, json!({ "everySeconds": 600 })),
        record_json(&daily()),
    ] {
        assert_eq!(
            resolve(
                &every,
                &expected,
                None,
                now(),
                Content {
                    title: Some(&renamed),
                    prompt: None,
                    ..Content::default()
                },
            ),
            conflict(),
            "{expected}"
        );
        assert_eq!(
            resolve(
                &every,
                &expected,
                Some(&target_change("weekly")),
                now(),
                Content {
                    title: Some(&renamed),
                    prompt: Some(&new_prompt),
                    ..Content::default()
                },
            ),
            conflict(),
            "{expected}"
        );
        assert_eq!(
            resolve(
                &every,
                &expected,
                None,
                now(),
                Content {
                    title: Some(&blank),
                    prompt: None,
                    ..Content::default()
                },
            ),
            conflict(),
            "{expected}"
        );
    }
}

#[test]
fn returns_the_stored_title_and_refuses_a_record_without_a_valid_one() {
    let daily = daily();
    assert_eq!(
        decode_stored_title(Some(&json!(daily.title))),
        Ok(STORED_TITLE.to_owned())
    );
    for title in [
        "   ".to_owned(),
        format!(" {STORED_TITLE}"),
        "x".repeat(MAX_TITLE_LENGTH + 1),
    ] {
        assert!(
            matches!(
                decode_stored_title(Some(&json!(title))),
                Err(ScheduleError::Log(_))
            ),
            "{title:?}"
        );
    }
}
