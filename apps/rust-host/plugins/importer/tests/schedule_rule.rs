//! 定时任务的规则换算，由 0.12 的 `schedule-rule.test.ts` 翻译。

use ftai_plugin_importer::schedule_rule::{HOURLY_PHASE, Selector, schedule_rule};
use serde_json::{Value, json};

const TZ: &str = "Asia/Shanghai";

/// 换得过来时，建任务请求里的选择器（字段与值）；表达不了时是原因码。
fn selector(rrule: &str) -> Result<Value, &'static str> {
    schedule_rule(rrule, TZ).map(|rule| {
        let (field, value) = rule.selector.request_field();
        json!({ field: value })
    })
}

#[test]
fn the_rules_of_the_legacy_editor_all_convert() {
    assert_eq!(
        selector("FREQ=MINUTELY;INTERVAL=15;BYSECOND=0"),
        Ok(json!({ "every_seconds": 900 }))
    );
    assert_eq!(
        selector("FREQ=HOURLY;BYMINUTE=5;BYSECOND=0"),
        Ok(json!({ "cron": { "expression": "5 * * * *", "time_zone": TZ } }))
    );
    assert_eq!(
        selector("FREQ=HOURLY;INTERVAL=6;BYMINUTE=0;BYSECOND=0"),
        Ok(json!({ "cron": { "expression": "0 */6 * * *", "time_zone": TZ } }))
    );
    assert_eq!(
        selector("FREQ=DAILY;BYHOUR=9;BYMINUTE=30;BYSECOND=0"),
        Ok(json!({ "daily": { "time": "09:30:00", "time_zone": TZ } }))
    );
    assert_eq!(
        selector("FREQ=WEEKLY;BYDAY=FR,MO,WE;BYHOUR=18;BYMINUTE=0;BYSECOND=0"),
        Ok(json!({ "weekly": { "time": "18:00:00", "time_zone": TZ, "weekdays": [1, 3, 5] } }))
    );
    assert_eq!(
        selector("FREQ=MONTHLY;BYMONTHDAY=28,-1;BYSETPOS=1;BYHOUR=8;BYMINUTE=0;BYSECOND=0"),
        Ok(json!({ "cron": { "expression": "0 8 28 * *", "time_zone": TZ } }))
    );
    assert_eq!(
        selector(
            "FREQ=YEARLY;BYMONTH=4;BYMONTHDAY=30,-1;BYSETPOS=1;BYHOUR=8;BYMINUTE=0;BYSECOND=0"
        ),
        Ok(json!({ "cron": { "expression": "0 8 30 4 *", "time_zone": TZ } }))
    );
    // 种类同 schedule 记录的 `kind`
    let weekly = schedule_rule("FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0", TZ).unwrap();
    assert!(matches!(weekly.selector, Selector::Weekly { .. }));
    assert_eq!(weekly.selector.kind(), "weekly");
}

#[test]
fn every_few_hours_notes_the_phase_but_hourly_does_not() {
    let rule = |rrule: &str| schedule_rule(rrule, TZ).unwrap().note;
    assert_eq!(
        rule("FREQ=HOURLY;INTERVAL=6;BYMINUTE=0;BYSECOND=0"),
        Some(HOURLY_PHASE)
    );
    assert_eq!(rule("FREQ=HOURLY;BYMINUTE=5;BYSECOND=0"), None);
}

#[test]
fn rules_cron_cannot_express_or_with_other_clauses_are_not_imported() {
    let unsupported = Err("schedule-rule-unsupported");
    // 有的月份没有这一天：旧版回落到月底，cron 会跳过那个月
    assert_eq!(
        selector("FREQ=MONTHLY;BYMONTHDAY=31,-1;BYSETPOS=1;BYHOUR=8;BYMINUTE=0;BYSECOND=0"),
        unsupported
    );
    assert_eq!(
        selector(
            "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29,-1;BYSETPOS=1;BYHOUR=8;BYMINUTE=0;BYSECOND=0"
        ),
        unsupported
    );
    // 每 n 天、每 5 小时（不整除 24）
    assert_eq!(
        selector("FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0;BYSECOND=0"),
        unsupported
    );
    assert_eq!(
        selector("FREQ=HOURLY;INTERVAL=5;BYMINUTE=0;BYSECOND=0"),
        unsupported
    );
    assert_eq!(
        selector("FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=3"),
        unsupported
    );
    assert_eq!(
        selector("FREQ=WEEKLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0"),
        unsupported
    );
    assert_eq!(
        selector("FREQ=DAILY;FREQ=DAILY"),
        Err("schedule-rule-invalid")
    );
}
