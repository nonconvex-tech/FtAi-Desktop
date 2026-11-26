//! 命令参数拼成一行（旧版 `shlex_join`，即 Rust shlex 1.3 的 `try_join`）：命令卡片显示的命令文本由它生成，导入后要与旧界面逐字
//! 一致，所以按字节照搬它的分段加引号规则（同 0.12 导入器的 `shlex.ts`）。

const UNQUOTED: u8 = 1;
const SINGLE: u8 = 2;
const DOUBLE: u8 = 4;

/// shlex 的 `unquoted_ok`：这些 ASCII 字符可以不加引号。
fn unquoted_ok(byte: u8) -> bool {
    byte.is_ascii_alphanumeric() || b"+-./:@]_".contains(&byte)
}

fn single_quoted_ok(byte: u8) -> bool {
    !matches!(byte, b'\'' | b'^' | b'\\')
}

fn double_quoted_ok(byte: u8) -> bool {
    !matches!(byte, b'`' | b'$' | b'!' | b'^')
}

/// 从 `from` 起能用同一种方式引起来的最长一段的终点，以及该用哪种方式。
fn strategy(bytes: &[u8], from: usize) -> (usize, u8) {
    let mut ok = UNQUOTED | SINGLE | DOUBLE;
    let mut index = from;
    if bytes[from] == b'^' {
        ok = SINGLE;
        index += 1;
    }
    while index < bytes.len() {
        let byte = bytes[index];
        let mut current = ok;
        if byte >= 0x80 {
            current &= !UNQUOTED;
        } else {
            if !unquoted_ok(byte) {
                current &= !UNQUOTED;
            }
            if !single_quoted_ok(byte) {
                current &= !SINGLE;
            }
            if !double_quoted_ok(byte) {
                current &= !DOUBLE;
            }
        }
        if current == 0 {
            break;
        }
        ok = current;
        index += 1;
    }
    let kind = if ok & UNQUOTED != 0 {
        UNQUOTED
    } else if ok & SINGLE != 0 {
        SINGLE
    } else {
        DOUBLE
    };
    (index, kind)
}

fn quote(word: &str) -> Option<String> {
    if word.is_empty() {
        return Some("''".to_owned());
    }
    let bytes = word.as_bytes();
    if bytes.contains(&0) {
        return None;
    }
    let mut out: Vec<u8> = Vec::new();
    let mut from = 0;
    while from < bytes.len() {
        let (end, kind) = strategy(bytes, from);
        if end == bytes.len() && kind == UNQUOTED && out.is_empty() {
            return Some(word.to_owned());
        }
        let chunk = &bytes[from..end];
        match kind {
            UNQUOTED => out.extend_from_slice(chunk),
            SINGLE => {
                out.push(b'\'');
                out.extend_from_slice(chunk);
                out.push(b'\'');
            }
            _ => {
                out.push(b'"');
                for &byte in chunk {
                    if matches!(byte, b'$' | b'`' | b'"' | b'\\') {
                        out.push(b'\\');
                    }
                    out.push(byte);
                }
                out.push(b'"');
            }
        }
        from = end;
    }
    Some(String::from_utf8_lossy(&out).into_owned())
}

/// 参数拼成一行；含 NUL 字节时与旧版一样给出固定的占位文本。
pub fn shlex_join(words: &[String]) -> String {
    let mut quoted = Vec::with_capacity(words.len());
    for word in words {
        match quote(word) {
            Some(value) => quoted.push(value),
            None => return "<command included NUL byte>".to_owned(),
        }
    }
    quoted.join(" ")
}
