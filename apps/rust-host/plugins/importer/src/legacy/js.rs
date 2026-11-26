//! 照搬旧界面 TS 代码时要用的几处 JS 语义：真假值、`??`、按 UTF-16 码元的长度与截取、数字写回 JSON。旧界面的消息是 JSON 对象，
//! 字段按需读写，键的顺序随写入（同 JS 对象）；值为 undefined 的字段写盘时消失，这里一律不放进对象。

use serde_json::{Map, Value};

/// JS 的真值：null、false、0、NaN、空字符串为假，对象与数组为真。
pub fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(value)) => *value,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|n| n != 0.0 && !n.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(_) | Value::Object(_)) => true,
    }
}

/// `a ?? b`：a 不是 null 也不是 undefined 时取 a，否则取 b（b 是什么就是什么）。
pub fn coalesce(a: Option<&Value>, b: Option<&Value>) -> Option<Value> {
    match a {
        Some(value) if !value.is_null() => Some(value.clone()),
        _ => b.cloned(),
    }
}

/// 写一个字段：有值时写入（已有的键原位更新，同 JS 赋值），undefined 时去掉（写盘时本来就会消失）。
pub fn set(object: &mut Map<String, Value>, key: &str, value: Option<Value>) {
    match value {
        Some(value) => {
            object.insert(key.to_owned(), value);
        }
        None => {
            object.shift_remove(key);
        }
    }
}

/// 字符串字段。
pub fn str_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

/// 是普通对象（不是 null、不是数组）。
pub fn is_record(value: Option<&Value>) -> bool {
    matches!(value, Some(Value::Object(_)))
}

/// 数字字段（JS 的 number）。
pub fn number_of(value: &Value, key: &str) -> Option<f64> {
    value.get(key).and_then(Value::as_f64)
}

/// 数字写回 JSON：整数照整数写（同 `JSON.stringify`），其余照小数写。
pub fn number(value: f64) -> Value {
    if value.fract() == 0.0 && value.abs() < 9.007_199_254_740_992e15 {
        Value::from(value as i64)
    } else {
        serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
    }
}

/// `JSON.parse` 读出的值：整数值的小数（文件里写成 `1.0`）在 JS 里就是整数，写回时也照整数写，这里换成整数，免得写回的日志与
/// 0.12 的差一个 `.0`。
pub fn normalize_numbers(value: &mut Value) {
    match value {
        Value::Number(number) if number.is_f64() => {
            *value = number.as_f64().map_or(Value::Null, self::number);
        }
        Value::Array(items) => items.iter_mut().for_each(normalize_numbers),
        Value::Object(fields) => fields.values_mut().for_each(normalize_numbers),
        _ => {}
    }
}

/// `String(value)`：字符串原样，数字照 JS 的写法（整数不带小数点），其余照 JSON。
pub fn to_js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".into(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Number(number)) => number
            .as_f64()
            .map_or_else(|| number.to_string(), |n| self::number(n).to_string()),
        Some(Value::Null) => "null".into(),
        Some(Value::Bool(flag)) => flag.to_string(),
        Some(Value::Array(_) | Value::Object(_)) => "[object Object]".into(),
    }
}

/// JS 字符串的长度（UTF-16 码元数）。
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// 前 `units` 个 UTF-16 码元（同 `slice(0, units)`；落在代理对中间时少取这一个字符）。
pub fn utf16_prefix(text: &str, units: usize) -> &str {
    let mut count = 0;
    for (index, c) in text.char_indices() {
        count += c.len_utf16();
        if count > units {
            return &text[..index];
        }
    }
    text
}

/// JS 的 `trim()`：去掉两端的空白（含 U+FEFF）。
pub fn trim(text: &str) -> &str {
    text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// JS 的 `trimEnd()`。
pub fn trim_end(text: &str) -> &str {
    text.trim_end_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
}

/// `Date.parse` 对 ISO 8601 日期时间的读法（rollout 每行的 `timestamp`，旧版 Rust 总写成带 `Z` 的 UTC）：
/// `YYYY-MM-DDTHH:mm:ss[.小数][Z|±HH:mm]`，小数秒只取到毫秒（截断）。没写时区时 JS 按本地时间算，这里按 UTC（旧数据里没有这种写法）。
/// 认不出时为 None（JS 得 NaN）。
pub fn date_parse(text: &str) -> Option<f64> {
    let bytes = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let part = text.get(range)?;
        (!part.is_empty() && part.bytes().all(|b| b.is_ascii_digit())).then(|| part.parse().ok())?
    };
    if bytes.len() < 19
        || bytes[4] != b'-'
        || bytes[7] != b'-'
        || !matches!(bytes[10], b'T' | b't')
        || bytes[13] != b':'
        || bytes[16] != b':'
    {
        return None;
    }
    let (year, month, day) = (digits(0..4)?, digits(5..7)?, digits(8..10)?);
    let (hour, minute, second) = (digits(11..13)?, digits(14..16)?, digits(17..19)?);
    if !(1..=12).contains(&month)
        || !(1..=31).contains(&day)
        || hour > 24
        || minute > 59
        || second > 59
    {
        return None;
    }
    let mut index = 19;
    let mut millis = 0;
    if bytes.get(index) == Some(&b'.') {
        let start = index + 1;
        let mut end = start;
        while end < bytes.len() && bytes[end].is_ascii_digit() {
            end += 1;
        }
        if end == start {
            return None;
        }
        let fraction = &text[start..end];
        let padded: String = fraction
            .chars()
            .chain(std::iter::repeat('0'))
            .take(3)
            .collect();
        millis = padded.parse::<i64>().ok()?;
        index = end;
    }
    let offset_minutes = match bytes.get(index) {
        None => 0,
        Some(b'Z' | b'z') if index + 1 == bytes.len() => 0,
        Some(sign @ (b'+' | b'-')) if bytes.len() == index + 6 && bytes[index + 3] == b':' => {
            let minutes = digits(index + 1..index + 3)? * 60 + digits(index + 4..index + 6)?;
            if *sign == b'+' { minutes } else { -minutes }
        }
        _ => return None,
    };
    // 公历日期到 1970-01-01 起的天数（Howard Hinnant 的 days_from_civil）
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (month + 9) % 12;
    let doy = (153 * mp + 2) / 5 + day - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    let seconds = days * 86_400 + hour * 3600 + minute * 60 + second - offset_minutes * 60;
    Some((seconds * 1000 + millis) as f64)
}
