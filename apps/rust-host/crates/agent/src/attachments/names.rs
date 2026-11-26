//! 文件名的清洗（0.12 的 `attachment-local` 的 `fileLeafName`）。清洗结果写进文件引用，也是存储对象的叶子名；0.12 打开会话时
//! 要求引用里的名字清洗后不变，所以这里与 0.12 逐字一致，包括 JS `trim()` 认的空白。

/// 把调用方给的显示名清洗成在每个支持的文件系统上都能用的叶子名。两种分隔符都按分隔符去掉前面的部分：POSIX 上 `\` 是
/// 普通字符，Windows 客户端给的完整路径否则会留进引用与会话日志。Windows 不允许的字符换成 `_`，设备名前加 `_`，按 UTF-8
/// 截到 255 字节；空了就是 `file`。
pub fn file_leaf_name(value: Option<&str>) -> String {
    let Some(value) = value else {
        return "file".to_owned();
    };
    let leaf = &value[value.rfind(['/', '\\']).map_or(0, |index| index + 1)..];
    let replaced: String = leaf
        .chars()
        .filter(|character| !matches!(character, '\u{0}'..='\u{1f}' | '\u{7f}'))
        .map(|character| {
            if matches!(character, '<' | '>' | ':' | '"' | '|' | '?' | '*') {
                '_'
            } else {
                character
            }
        })
        .collect();
    let mut clean = trim_trailing_dots(js_trim(&replaced)).to_owned();
    if is_windows_device_name(&clean) {
        clean.insert(0, '_');
    }
    let clean = trim_trailing_dots(utf8_prefix(&clean, 255));
    if clean.is_empty() {
        "file".to_owned()
    } else {
        clean.to_owned()
    }
}

/// JS `String.prototype.trim`。
pub(super) fn js_trim(value: &str) -> &str {
    value.trim_matches(is_js_whitespace)
}

/// JS `String.prototype.trim` 去掉的字符：Unicode 的 White_Space 少了 U+0085，多了 U+FEFF。
fn is_js_whitespace(character: char) -> bool {
    (character.is_whitespace() && character != '\u{85}') || character == '\u{feff}'
}

/// 去掉末尾的点与空格（Windows 会静默去掉它们，两个名字就指到同一个文件）。
fn trim_trailing_dots(value: &str) -> &str {
    value.trim_end_matches(['.', ' '])
}

/// 第一个点之前的部分（去掉末尾的空格）是 Windows 的保留设备名。0.12 的正则带 `iu`，但 Unicode 大小写折叠里没有别的字符
/// 折到这些字母上，按 ASCII 比较即可。
fn is_windows_device_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name);
    let stem = trim_trailing_dots(stem).to_ascii_lowercase();
    match stem.as_bytes() {
        b"con" | b"prn" | b"aux" | b"nul" => true,
        [b'c', b'o', b'm', digit] | [b'l', b'p', b't', digit] => matches!(digit, b'1'..=b'9'),
        _ => false,
    }
}

/// 不超过 `max_bytes` 字节的最长字符前缀。
fn utf8_prefix(value: &str, max_bytes: usize) -> &str {
    let mut end = 0;
    for (index, character) in value.char_indices() {
        if index + character.len_utf8() > max_bytes {
            break;
        }
        end = index + character.len_utf8();
    }
    &value[..end]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_are_cleaned_like_0_12() {
        assert_eq!(file_leaf_name(None), "file");
        assert_eq!(file_leaf_name(Some("C:\\Users\\a\\报告.pdf")), "报告.pdf");
        assert_eq!(file_leaf_name(Some("/tmp/a/b.txt")), "b.txt");
        assert_eq!(
            file_leaf_name(Some("a<b>:c\"d|e?f*.txt")),
            "a_b__c_d_e_f_.txt"
        );
        assert_eq!(file_leaf_name(Some("\u{feff} x.txt. . ")), "x.txt");
        assert_eq!(file_leaf_name(Some("\u{85}x")), "\u{85}x");
        assert_eq!(file_leaf_name(Some("CON.txt")), "_CON.txt");
        assert_eq!(file_leaf_name(Some("lpt9 .tar.gz")), "_lpt9 .tar.gz");
        assert_eq!(file_leaf_name(Some("com0")), "com0");
        assert_eq!(file_leaf_name(Some("..")), "file");
        assert_eq!(file_leaf_name(Some("dir/")), "file");
        let long = "字".repeat(100);
        assert_eq!(file_leaf_name(Some(&long)), "字".repeat(85));
    }
}
