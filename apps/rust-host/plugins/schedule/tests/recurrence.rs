//! 由 0.12 的 `packages/plugins/schedule/tests/recurrence.test.ts` 翻译：间隔重复的任务停机后只取最近一次到期的与之后的下一次，
//! 都锚在建任务时的目标上。
//!
//! fast-check 的属性测试改成固定种子的 300 组随机输入（与 0.12 的 `numRuns` 相同），外加三个参数各自取区间两端的 8 种组合。
//! 期望的时刻用 jiff 写成 `toISOString` 的格式，不借用被测的换算。
//!
//! 没翻的：同一用例里 `foldScheduleEvents` 重放 `create` 与 `dispatch` 事件的那一半，旧版会话事件 Rust 不移植。

use ftai_plugin_schedule::rules::{self, RecurringOccurrence, resolve_every};
use jiff::Timestamp;

/// `Date.parse('2000-01-01T00:00:00.000Z')`。
const BASE: i64 = 946_684_800_000;
const EVERY_SECONDS: (i64, i64) = (300, 86_400);
const SKIPPED: (i64, i64) = (0, 10_000);
const RAW_OFFSET: (i64, i64) = (0, 86_399_999);
const RUNS: usize = 300;

/// `new Date(ms).toISOString()`。
fn iso(ms: i64) -> String {
    let timestamp = Timestamp::from_millisecond(ms).unwrap();
    format!(
        "{}.{:03}Z",
        timestamp.strftime("%Y-%m-%dT%H:%M:%S"),
        ms.rem_euclid(1_000)
    )
}

/// SplitMix64：固定种子，每次运行抽到同一组输入。
struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// 闭区间上的整数。
    fn between(&mut self, (min, max): (i64, i64)) -> i64 {
        min + (self.next() % (max - min + 1) as u64) as i64
    }
}

fn check(every_seconds: i64, skipped: i64, raw_offset: i64) {
    let record = rules::create_every(
        "schedule-property",
        "property reminder",
        every_seconds as f64,
        BASE,
        "property reminder",
    )
    .unwrap();
    let interval = every_seconds * 1_000;
    let target = record.scheduled_ms();
    let accepted = target + skipped * interval + raw_offset % interval;
    let calculated = resolve_every(every_seconds, &record.scheduled_at, accepted).unwrap();
    assert_eq!(
        calculated,
        RecurringOccurrence {
            occurrence_at: iso(target + skipped * interval),
            next_scheduled_at: Some(iso(target + (skipped + 1) * interval)),
        },
        "everySeconds {every_seconds}, skipped {skipped}, rawOffset {raw_offset}"
    );
}

#[test]
fn keeps_latest_only_runtime_calculation_on_the_creation_anchor() {
    for every_seconds in [EVERY_SECONDS.0, EVERY_SECONDS.1] {
        for skipped in [SKIPPED.0, SKIPPED.1] {
            for raw_offset in [RAW_OFFSET.0, RAW_OFFSET.1] {
                check(every_seconds, skipped, raw_offset);
            }
        }
    }
    let mut random = SplitMix64(0x5EED_0012);
    for _ in 0..RUNS {
        let every_seconds = random.between(EVERY_SECONDS);
        let skipped = random.between(SKIPPED);
        let raw_offset = random.between(RAW_OFFSET);
        check(every_seconds, skipped, raw_offset);
    }
}
