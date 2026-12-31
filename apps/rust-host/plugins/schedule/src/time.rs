//! 时间的换算，对应 0.12 用到的 JS `Date` 与 Temporal（ISO 日历）：
//! - 毫秒时间戳与公历日期、一天里的时刻互换，年份不设限（规则的搜索会走到 10000-01-01）。
//! - 时区只经 jiff 取某一时刻的 UTC 偏移；本地时间换成时刻照 Temporal 的做法，取前后一天的两个偏移试算再回验。
//!   jiff 的时间戳只到 9999-12-30T22:00Z，超出的时刻按边界上的偏移算（年末两天没有时区切换）。
//! - 时刻的文本是 `toISOString` 的格式：`YYYY-MM-DDTHH:mm:ss.sssZ`，0 到 9999 年之外带符号写六位年份。

use jiff::Timestamp;
use jiff::tz::TimeZone;

pub const DAY_MS: i64 = 86_400_000;
/// `Number.MAX_SAFE_INTEGER`。
pub const MAX_SAFE_INTEGER: i64 = 9_007_199_254_740_991;
/// 0001-01-01T00:00:00.000Z
pub const MIN_FOUR_DIGIT_YEAR_MS: i64 = -62_135_596_800_000;
/// 9999-12-31T23:59:59.999Z
pub const MAX_FOUR_DIGIT_YEAR_MS: i64 = 253_402_300_799_999;

/// 一个数是不是安全整数（`Number.isSafeInteger`）；是的话给出它的整数值。
pub fn safe_integer(value: f64) -> Option<i64> {
    (value.is_finite() && value.fract() == 0.0 && value.abs() <= MAX_SAFE_INTEGER as f64)
        .then_some(value as i64)
}

/// 公历日期（Temporal 的 PlainDate），年份可以是任意整数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Date {
    pub year: i64,
    pub month: u8,
    pub day: u8,
}

pub fn is_leap(year: i64) -> bool {
    year.rem_euclid(4) == 0 && (year.rem_euclid(100) != 0 || year.rem_euclid(400) == 0)
}

pub fn days_in_month(year: i64, month: u8) -> u8 {
    match month {
        2 if is_leap(year) => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

impl Date {
    /// 1970-01-01 起的天数换成日期（Howard Hinnant 的 civil_from_days）。
    pub fn from_days(days: i64) -> Date {
        let z = days + 719_468;
        let era = z.div_euclid(146_097);
        let doe = z - era * 146_097;
        let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
        let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
        let mp = (5 * doy + 2) / 153;
        let day = (doy - (153 * mp + 2) / 5 + 1) as u8;
        let month = if mp < 10 { mp + 3 } else { mp - 9 } as u8;
        let year = yoe + era * 400 + i64::from(month <= 2);
        Date { year, month, day }
    }

    /// 日期换成 1970-01-01 起的天数（days_from_civil）。
    pub fn days(self) -> i64 {
        let year = if self.month <= 2 {
            self.year - 1
        } else {
            self.year
        };
        let era = year.div_euclid(400);
        let yoe = year - era * 400;
        let mp = (i64::from(self.month) + 9) % 12;
        let doy = (153 * mp + 2) / 5 + i64::from(self.day) - 1;
        let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
        era * 146_097 + doe - 719_468
    }

    pub fn add_days(self, days: i64) -> Date {
        Date::from_days(self.days() + days)
    }

    /// ISO 的星期几：1 是周一，7 是周日。
    pub fn weekday(self) -> u8 {
        // 1970-01-01 是周四
        ((self.days() + 3).rem_euclid(7) + 1) as u8
    }

    /// 下个月的一号（Temporal 的 `add({ months: 1 }).with({ day: 1 })`）。
    pub fn first_of_next_month(self) -> Date {
        if self.month == 12 {
            Date {
                year: self.year + 1,
                month: 1,
                day: 1,
            }
        } else {
            Date {
                year: self.year,
                month: self.month + 1,
                day: 1,
            }
        }
    }

    /// 上个月的最后一天（Temporal 的 `with({ day: 1 }).subtract({ days: 1 })`）。
    pub fn last_of_previous_month(self) -> Date {
        Date {
            year: self.year,
            month: self.month,
            day: 1,
        }
        .add_days(-1)
    }

    /// 加减整年，日子超过那个月的天数时取月末（Temporal 的默认 `constrain`）。
    pub fn add_years(self, years: i64) -> Date {
        let year = self.year + years;
        Date {
            year,
            month: self.month,
            day: self.day.min(days_in_month(year, self.month)),
        }
    }
}

/// 一天里的时刻（Temporal 的 PlainTime，精确到毫秒），存成当天零点起的毫秒数。
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Time(pub i64);

impl Time {
    pub fn new(hour: i64, minute: i64, second: i64, millisecond: i64) -> Time {
        Time(((hour * 60 + minute) * 60 + second) * 1_000 + millisecond)
    }

    /// `HH:mm:ss.SSS`（Temporal 的 `toString({ fractionalSecondDigits: 3 })`）。
    pub fn normalized(self) -> String {
        let ms = self.0;
        format!(
            "{:02}:{:02}:{:02}.{:03}",
            ms / 3_600_000,
            ms / 60_000 % 60,
            ms / 1_000 % 60,
            ms % 1_000
        )
    }
}

/// 把日期与时刻当作 UTC 的毫秒数。
pub fn civil_ms(date: Date, time: Time) -> i64 {
    date.days() * DAY_MS + time.0
}

/// 时刻的 `toISOString`。
pub fn iso(ms: i64) -> String {
    let date = Date::from_days(ms.div_euclid(DAY_MS));
    let time = ms.rem_euclid(DAY_MS);
    let year = if (0..=9_999).contains(&date.year) {
        format!("{:04}", date.year)
    } else if date.year < 0 {
        format!("-{:06}", -date.year)
    } else {
        format!("+{:06}", date.year)
    };
    format!(
        "{year}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        date.month,
        date.day,
        time / 3_600_000,
        time / 60_000 % 60,
        time / 1_000 % 60,
        time % 1_000
    )
}

/// 解析规范的四位年份 UTC 时刻（`YYYY-MM-DDTHH:mm:ss.sssZ`，年份不能是 0000），并要求它是真实的日历时刻：
/// 格式合规且按它算出的时刻写回去与原文相同。0.12 的 `decodeInstant`。
pub fn parse_canonical_instant(value: &str) -> Option<i64> {
    let bytes = value.as_bytes();
    if bytes.len() != 24 {
        return None;
    }
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        bytes[range.clone()]
            .iter()
            .all(u8::is_ascii_digit)
            .then(|| value[range].parse().ok())
            .flatten()
    };
    let separators = [
        (4, b'-'),
        (7, b'-'),
        (10, b'T'),
        (13, b':'),
        (16, b':'),
        (19, b'.'),
        (23, b'Z'),
    ];
    if separators
        .iter()
        .any(|(index, byte)| bytes[*index] != *byte)
    {
        return None;
    }
    let year = digits(0..4)?;
    let month = digits(5..7)?;
    let day = digits(8..10)?;
    let hour = digits(11..13)?;
    let minute = digits(14..16)?;
    let second = digits(17..19)?;
    let millisecond = digits(20..23)?;
    // 同 0.12 的正则：月 01–12、日 01–31、时 00–23、分秒 00–59
    if year == 0
        || !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 23
        || minute > 59
        || second > 59
    {
        return None;
    }
    let date = Date::from_days(
        Date {
            year,
            month: month as u8,
            day: 1,
        }
        .days()
            + day
            - 1,
    );
    let ms = civil_ms(date, Time::new(hour, minute, second, millisecond));
    (iso(ms) == value).then_some(ms)
}

/// 某一时刻在时区里的 UTC 偏移（毫秒）。偏移与切换都在整秒上，按所在的那一秒取；超出 jiff 范围的按边界那一秒取。
pub fn offset_ms(zone: &TimeZone, ms: i64) -> i64 {
    let second = ms
        .div_euclid(1_000)
        .clamp(Timestamp::MIN.as_second(), Timestamp::MAX.as_second());
    let timestamp = Timestamp::from_second(second).expect("clamped into jiff's range");
    i64::from(zone.to_offset(timestamp).seconds()) * 1_000
}

/// 两个时区名是不是同一个时区：名字相同，或者从最早到 2200 年的偏移与每一次切换都相同。0.12 的 ICU 把别名规范成同一个
/// 名字（`US/Eastern` 写成 `America/New_York`），jiff 不解析链接，所以比规则本身。
pub fn same_zone(left: &str, right: &str) -> bool {
    if left == right {
        return true;
    }
    let (Ok(left), Ok(right)) = (zone(left), zone(right)) else {
        return false;
    };
    // 2200-01-01T00:00:00Z：之后是时区库里的固定规则，两边规则相同则一直相同
    let horizon = Timestamp::from_second(7_258_118_400).expect("in jiff's range");
    let transitions = |zone: &TimeZone| -> Vec<(Timestamp, i32)> {
        zone.following(Timestamp::MIN)
            .take_while(|transition| transition.timestamp() < horizon)
            .map(|transition| (transition.timestamp(), transition.offset().seconds()))
            .collect()
    };
    left.to_offset(Timestamp::MIN) == right.to_offset(Timestamp::MIN)
        && transitions(&left) == transitions(&right)
}

/// 时刻在时区里的本地日期（Temporal 的 `toZonedDateTimeISO(zone).toPlainDate()`）。
pub fn local_date(ms: i64, zone: &TimeZone) -> Date {
    Date::from_days((ms + offset_ms(zone, ms)).div_euclid(DAY_MS))
}

/// 时刻在时区里的本地时刻。
pub fn local_time(ms: i64, zone: &TimeZone) -> Time {
    Time((ms + offset_ms(zone, ms)).rem_euclid(DAY_MS))
}

/// 时刻在时区里的写法，带星期，如 `2026-12-30 18:00:00 Wednesday`。
pub fn local_label(ms: i64, zone: &TimeZone) -> String {
    const WEEKDAYS: [&str; 7] = [
        "Monday",
        "Tuesday",
        "Wednesday",
        "Thursday",
        "Friday",
        "Saturday",
        "Sunday",
    ];
    let date = local_date(ms, zone);
    format!(
        "{}-{:02}-{:02} {} {}",
        date.year,
        date.month,
        date.day,
        &local_time(ms, zone).normalized()[..8],
        WEEKDAYS[usize::from(date.weekday()) - 1]
    )
}

/// 本地日期与时刻对应的时刻：重叠时取早的那个，不存在（夏令时跳过的那段）时为 None。
/// 同 0.12 的 `localInstant`（Temporal 的 `disambiguation: 'earlier'` 再回验本地字段）。
pub fn local_instant(date: Date, time: Time, zone: &TimeZone) -> Option<i64> {
    let local = civil_ms(date, time);
    let before = local - offset_ms(zone, local - DAY_MS);
    let after = local - offset_ms(zone, local + DAY_MS);
    [before, after]
        .into_iter()
        .filter(|candidate| candidate + offset_ms(zone, *candidate) == local)
        .min()
}

/// 取时区（名字已校验过）。
pub fn zone(name: &str) -> anyhow::Result<TimeZone> {
    TimeZone::get(name).map_err(|error| anyhow::anyhow!("unknown time zone {name}: {error}"))
}
