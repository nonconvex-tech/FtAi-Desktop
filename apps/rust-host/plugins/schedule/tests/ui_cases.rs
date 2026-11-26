//! 界面根测试用的期望值（tests/fixtures/ui-cases.json）：按界面编辑器给出的规则建出的记录，以及到点投递时给模型的提醒。
//! 根测试（tests/schedule-timing.test.ts、tests/chat-events.test.ts）读这份文件当宿主的行为，宿主的规则或提醒格式一变，
//! 这里先失败。改了之后运行
//! `UPDATE_GENERATED=1 cargo test --manifest-path apps/rust-host/Cargo.toml -p ftai-plugin-schedule --test ui_cases` 重新写出。

use std::path::PathBuf;

use ftai_plugin_schedule::rules::{
    ScheduleRecord, create_at, create_cron, create_daily, create_every, create_weekly,
    recurring_batch_framing, reminder_framing,
};
use ftai_plugin_schedule::time::parse_canonical_instant;
use serde_json::{Map, Value, json};

/// 编辑器各种重复方式给出的规则（界面 `scheduleTiming` 的输出，任务时区 Asia/Shanghai），以及模型建的任务用到的、表单
/// 没有的写法（`every-90s`、`at-instant`）与别的时区（`daily-london`）。
fn timings() -> Vec<(&'static str, Value)> {
    vec![
        (
            "interval",
            json!({ "kind": "every", "every_seconds": 2700 }),
        ),
        (
            "hourly",
            json!({ "kind": "cron", "cron": { "expression": "5 * * * *", "time_zone": "Asia/Shanghai" } }),
        ),
        (
            "daily",
            json!({ "kind": "daily", "daily": { "time": "08:30:00", "time_zone": "Asia/Shanghai" } }),
        ),
        (
            "weekdays",
            json!({ "kind": "weekly", "weekly": { "time": "09:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1, 2, 3, 4, 5] } }),
        ),
        (
            "weekly",
            json!({ "kind": "weekly", "weekly": { "time": "16:00:00", "time_zone": "Asia/Shanghai", "weekdays": [1, 5] } }),
        ),
        (
            "once",
            json!({ "kind": "at", "at": { "date": "2026-10-20", "time": "07:15:00", "time_zone": "Asia/Shanghai" } }),
        ),
        (
            "cron",
            json!({ "kind": "cron", "cron": { "expression": "*/15 9-17 * * 1-5", "time_zone": "Asia/Shanghai" } }),
        ),
        ("every-90s", json!({ "kind": "every", "every_seconds": 90 })),
        (
            "every-30m",
            json!({ "kind": "every", "every_seconds": 1800 }),
        ),
        (
            "at-instant",
            json!({ "kind": "at", "at": "2026-10-16T03:30:00Z" }),
        ),
        (
            "daily-london",
            json!({ "kind": "daily", "daily": { "time": "09:00:00", "time_zone": "Europe/London" } }),
        ),
    ]
}

/// 宿主按规则建出的记录（与创建任务同一套解析）。
fn record_of(timing: &Value, now: i64) -> ScheduleRecord {
    let (id, prompt, title) = ("schedule-x", "p", "t");
    let rule = &timing[timing["kind"].as_str().unwrap()];
    match timing["kind"].as_str().unwrap() {
        "every" => create_every(
            id,
            prompt,
            timing["every_seconds"].as_f64().unwrap(),
            now,
            title,
        ),
        "at" => create_at(id, prompt, rule, now, title),
        "daily" => create_daily(id, prompt, rule, now, title),
        "weekly" => create_weekly(id, prompt, rule, now, title),
        "cron" => create_cron(id, prompt, rule, now, title),
        other => panic!("unknown timing {other}"),
    }
    .unwrap()
}

fn cases() -> Value {
    let now = parse_canonical_instant("2026-10-16T02:00:00.000Z").unwrap();
    let mut records = Map::new();
    for (name, timing) in timings() {
        let record = record_of(&timing, now);
        records.insert(name.into(), json!({ "timing": timing, "record": record }));
    }
    // 提醒：一次性任务的一条，以及同时到点的两个重复任务合成的一条
    let delivered = parse_canonical_instant("2026-10-16T00:00:00.000Z").unwrap();
    let once = create_at(
        "schedule-a",
        "看看\n\"构建\"",
        &json!("2026-10-17T00:00:00Z"),
        delivered,
        "构建",
    )
    .unwrap();
    let first = create_every("schedule-b", "第一", 300.0, delivered, "一").unwrap();
    let second = create_every("schedule-c", "第二", 600.0, delivered, "二").unwrap();
    let batch = recurring_batch_framing(&[
        (&first, first.scheduled_at.clone()),
        (&second, second.scheduled_at.clone()),
    ]);
    json!({
        "now": "2026-10-16T02:00:00.000Z",
        "records": records,
        "reminders": {
            "once": reminder_framing(&once, &once.scheduled_at),
            "batch": batch,
        },
    })
}

#[test]
fn ui_cases_are_current() {
    // 运行时的路径：CI 的编译目录在几份检出之间共用，编译期的路径可能指向另一份检出
    let manifest = std::env::var_os("CARGO_MANIFEST_DIR").expect("run under cargo test");
    let path = PathBuf::from(manifest).join("tests/fixtures/ui-cases.json");
    let rendered = format!("{}\n", serde_json::to_string_pretty(&cases()).unwrap());
    if std::env::var_os("UPDATE_GENERATED").is_some() {
        std::fs::write(&path, rendered).unwrap();
        return;
    }
    let current = std::fs::read_to_string(&path)
        .unwrap_or_else(|error| panic!("cannot read {}: {error}", path.display()));
    assert!(
        current == rendered,
        "{} is out of date; rerun with UPDATE_GENERATED=1",
        path.display()
    );
}
