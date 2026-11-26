//! 旧版 Rust `ftai-utils-path-uri` 的一小部分（同 0.12 导入器的 `path-uri.ts`）：rollout 里命令的 `cwd`（`PathUri`）还原成界面用的
//! 路径字符串，规则照 `PathUri` 的反序列化与 `LegacyAppPathString::from(PathUri)`。
//!
//! - 新版本写的是 `file://` URI，更早的版本写的是本机绝对路径，两种都认；
//! - 按 URI 推断路径风格（有主机名或首段是盘符为 Windows，否则 POSIX），逐段百分号解码后拼成本机写法；
//! - 坏路径的兜底 URI（`file:///%00/bad/path/<base64>`）解回原始字节；
//! - 渲染不了时退回 URI 原文，与 Rust 的 `inferred_native_path_string` 一致。

use base64::Engine;
use url::Url;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathConvention {
    Posix,
    Windows,
}

impl PathConvention {
    /// 本机的路径风格。
    pub fn native() -> PathConvention {
        if cfg!(windows) {
            PathConvention::Windows
        } else {
            PathConvention::Posix
        }
    }
}

const BAD_PATH_URI_PREFIX: &str = "file:///%00/bad/path/";

/// 解析后的 `PathUri`：`url` 为 `file:` URL；`opaque` 是坏路径兜底里的原始字节。
#[derive(Debug, Clone, PartialEq)]
pub struct PathUri {
    url: Url,
    opaque: Option<Vec<u8>>,
}

/// 同 JS 的 `encodeURIComponent`：字母数字与 `-_.!~*'()` 原样，其余按 UTF-8 逐字节编码。
fn encode_uri_component(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || b"-_.!~*'()".contains(&byte) {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{byte:02X}"));
        }
    }
    out
}

/// 逐段百分号解码，只解一次：`%252F` 得到字面的 `%2F`，不会再解成 `/`。不合法的 UTF-8 换成替换字符（同 Node 的 Buffer）。
fn decode_segment(segment: &str) -> String {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%'
            && index + 2 < bytes.len()
            && bytes[index + 1].is_ascii_hexdigit()
            && bytes[index + 2].is_ascii_hexdigit()
        {
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).expect("ascii hex digits");
            out.push(u8::from_str_radix(hex, 16).expect("hex digits"));
            index += 3;
        } else {
            out.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hostname(url: &Url) -> &str {
    url.host_str().unwrap_or("")
}

/// 路径的各段（`pathname` 去掉开头的 `/` 后按 `/` 切开）。
fn segments(url: &Url) -> Vec<&str> {
    url.path().split('/').skip(1).collect()
}

fn is_drive(value: &str) -> bool {
    let bytes = value.as_bytes();
    bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':'
}

fn is_windows_drive_segment(segment: &str) -> bool {
    is_drive(&decode_segment(segment))
}

fn is_separator(c: char) -> bool {
    c == '\\' || c == '/'
}

/// Windows 的绝对路径：`C:\`、`C:/`，或以两个分隔符开头（UNC）。
fn is_windows_absolute(value: &str) -> bool {
    let mut chars = value.chars();
    let (first, second, third) = (chars.next(), chars.next(), chars.next());
    match (first, second, third) {
        (Some(drive), Some(':'), Some(separator)) if drive.is_ascii_alphabetic() => {
            is_separator(separator)
        }
        (Some(a), Some(b), _) => is_separator(a) && is_separator(b),
        _ => false,
    }
}

/// 本机绝对路径转成 `file:` URL（Rust 的 `Url::from_file_path`）。
fn url_from_path(value: &str, convention: PathConvention) -> Option<Url> {
    match convention {
        PathConvention::Posix => {
            if !value.starts_with('/') {
                return None;
            }
            let mut url = Url::parse("file:///").ok()?;
            let path: Vec<String> = value.split('/').map(encode_uri_component).collect();
            url.set_path(&path.join("/"));
            Some(url)
        }
        PathConvention::Windows => {
            if !is_windows_absolute(value) {
                return None;
            }
            let parts: Vec<&str> = value.split(is_separator).collect();
            if is_drive(parts[0]) {
                let mut url = Url::parse("file:///").ok()?;
                let rest: Vec<String> = parts[1..]
                    .iter()
                    .map(|part| encode_uri_component(part))
                    .collect();
                url.set_path(&format!("/{}/{}", parts[0], rest.join("/")));
                return Some(url);
            }
            // UNC：`\\server\share\file`
            let host = parts.get(2).copied().filter(|host| !host.is_empty())?;
            let mut url = Url::parse(&format!("file://{host}/")).ok()?;
            let rest: Vec<String> = parts[3..]
                .iter()
                .map(|part| encode_uri_component(part))
                .collect();
            url.set_path(&format!("/{}", rest.join("/")));
            Some(url)
        }
    }
}

/// 以协议开头（`[A-Za-z][A-Za-z0-9+.-]*:`）。
fn has_scheme(value: &str) -> bool {
    let Some(colon) = value.find(':') else {
        return false;
    };
    let scheme = &value[..colon];
    let mut chars = scheme.chars();
    chars
        .next()
        .is_some_and(|first| first.is_ascii_alphabetic())
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '+' || c == '.' || c == '-')
}

/// 反序列化一个 `PathUri`；不是合法的 `file:` URI 或绝对路径时为 None（Rust 会因此丢弃整行）。
pub fn parse_path_uri(value: &str) -> Option<PathUri> {
    if has_scheme(value) {
        let Ok(url) = Url::parse(value) else {
            return None;
        };
        if url.scheme() == "file" {
            if let Some(encoded) = value.strip_prefix(BAD_PATH_URI_PREFIX) {
                let opaque = base64::engine::general_purpose::URL_SAFE_NO_PAD
                    .decode(encoded.trim_end_matches('='))
                    .unwrap_or_default();
                return Some(PathUri {
                    url,
                    opaque: Some(opaque),
                });
            }
            return Some(PathUri { url, opaque: None });
        }
        // 其他协议（包括被当成协议 `c:` 的 `C:\`）给一次按绝对路径解析的机会
    }
    let convention = if is_windows_absolute(value) {
        PathConvention::Windows
    } else if value.starts_with('/') {
        PathConvention::Posix
    } else {
        return None;
    };
    url_from_path(value, convention).map(|url| PathUri { url, opaque: None })
}

/// UTF-16LE 解码（不合法的换成替换字符，同 Node 的 `toString('utf16le')`）。
fn utf16le(bytes: &[u8]) -> String {
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
        .collect();
    String::from_utf16_lossy(&units)
}

fn infer_opaque_convention(bytes: &[u8]) -> Option<PathConvention> {
    if bytes.first() == Some(&b'/') {
        return Some(PathConvention::Posix);
    }
    if bytes.len() % 2 == 0 && bytes.len() >= 4 && is_windows_absolute(&utf16le(bytes)) {
        return Some(PathConvention::Windows);
    }
    None
}

/// 推断路径风格（Rust 的 `infer_path_convention`）。
pub fn infer_convention(uri: &PathUri) -> Option<PathConvention> {
    if let Some(opaque) = &uri.opaque {
        return infer_opaque_convention(opaque);
    }
    if !hostname(&uri.url).is_empty() {
        return Some(PathConvention::Windows);
    }
    let first = segments(&uri.url)
        .into_iter()
        .find(|segment| !segment.is_empty());
    Some(if first.is_some_and(is_windows_drive_segment) {
        PathConvention::Windows
    } else {
        PathConvention::Posix
    })
}

fn render(uri: &PathUri, convention: PathConvention) -> Option<String> {
    if let Some(opaque) = &uri.opaque {
        return match convention {
            PathConvention::Posix => (opaque.first() == Some(&b'/'))
                .then(|| String::from_utf8_lossy(opaque).into_owned()),
            PathConvention::Windows => {
                if opaque.len() % 2 != 0 {
                    return None;
                }
                let wide = utf16le(opaque);
                is_windows_absolute(&wide).then_some(wide)
            }
        };
    }
    let parts = segments(&uri.url);
    let host = hostname(&uri.url);
    match convention {
        PathConvention::Posix => {
            if !host.is_empty() {
                return None;
            }
            Some(
                parts
                    .iter()
                    .map(|segment| format!("/{}", decode_segment(segment)))
                    .collect(),
            )
        }
        PathConvention::Windows => {
            let mut rendered;
            if !host.is_empty() {
                let share = decode_segment(parts.first().copied().unwrap_or(""));
                if share.is_empty() {
                    return None;
                }
                rendered = format!("\\\\{host}\\{share}");
            } else {
                let drive = decode_segment(parts.first().copied().unwrap_or(""));
                if !is_drive(&drive) {
                    return None;
                }
                rendered = drive;
            }
            for segment in parts.iter().skip(1) {
                rendered.push('\\');
                rendered.push_str(&decode_segment(segment));
            }
            if rendered.chars().count() == 2 && rendered.ends_with(':') {
                rendered.push('\\');
            }
            Some(rendered)
        }
    }
}

/// 转成界面用的路径字符串（Rust 的 `LegacyAppPathString::from(PathUri)`）。
pub fn legacy_path_string(uri: &PathUri) -> String {
    infer_convention(uri)
        .and_then(|convention| render(uri, convention))
        .unwrap_or_else(|| uri.url.as_str().to_owned())
}

/// 本机的绝对路径（Rust 的 `PathUri::to_abs_path`）：只在 URI 的风格与本机一致时有。
pub fn native_absolute_path(uri: &PathUri, native: PathConvention) -> Option<String> {
    (infer_convention(uri) == Some(native))
        .then(|| render(uri, native))
        .flatten()
}

/// `AbsolutePathBuf::join`：相对路径按基准目录解析，绝对路径照原样，两者都去掉 `.` 与 `..`（同 Node 的 `path.posix.resolve` 与
/// `path.win32.resolve`，基准目录是绝对路径）。
pub fn join_absolute(base: &str, path: &str, convention: PathConvention) -> String {
    match convention {
        PathConvention::Posix => {
            let expanded = if path == "~" || path.starts_with("~/") {
                format!("{}{}", home_dir(), &path[1..])
            } else {
                path.to_owned()
            };
            posix_resolve(base, &expanded)
        }
        PathConvention::Windows => win32_resolve(base, path),
    }
}

fn home_dir() -> String {
    std::env::var("HOME").unwrap_or_default()
}

/// 按 `/` 切开后规整 `.` 与 `..`（越过根的 `..` 丢掉）。
fn normalize<'a>(parts: impl Iterator<Item = &'a str>) -> Vec<&'a str> {
    let mut out: Vec<&str> = Vec::new();
    for part in parts {
        match part {
            "" | "." => {}
            ".." => {
                out.pop();
            }
            part => out.push(part),
        }
    }
    out
}

fn posix_resolve(base: &str, path: &str) -> String {
    let joined = if path.starts_with('/') {
        path.to_owned()
    } else {
        format!("{base}/{path}")
    };
    format!("/{}", normalize(joined.split('/')).join("/"))
}

/// Windows 路径的设备部分（`C:` 或 `\\server\share`）、是否从根开始，与其余部分。
fn win32_split(path: &str) -> (String, bool, &str) {
    let bytes = path.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        let rest = &path[2..];
        let rooted = rest.starts_with(is_separator);
        return (path[..2].to_owned(), rooted, rest);
    }
    if path.starts_with(is_separator) && path[1..].starts_with(is_separator) {
        let parts: Vec<&str> = path[2..].splitn(3, is_separator).collect();
        if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
            let device = format!("\\\\{}\\{}", parts[0], parts[1]);
            let rest_start = 2 + parts[0].len() + 1 + parts[1].len();
            return (device, true, &path[rest_start..]);
        }
    }
    (String::new(), path.starts_with(is_separator), path)
}

fn win32_resolve(base: &str, path: &str) -> String {
    let (base_device, _, base_rest) = win32_split(base);
    let (device, rooted, rest) = win32_split(path);
    let (device, tail) = if !device.is_empty() && rooted {
        (device, rest.to_owned())
    } else if !device.is_empty() {
        // 盘符相对路径：同一个盘时接在基准目录后，否则从那个盘的根算
        if device.eq_ignore_ascii_case(&base_device) {
            (base_device, format!("{base_rest}\\{rest}"))
        } else {
            (device, rest.to_owned())
        }
    } else if rooted {
        (base_device, rest.to_owned())
    } else {
        (base_device, format!("{base_rest}\\{path}"))
    };
    let parts = normalize(tail.split(is_separator));
    format!("{device}\\{}", parts.join("\\"))
}

/// 本机的 `path.isAbsolute`：Windows 上以斜杠开头的（相对当前盘的根）也算。
pub fn is_absolute_native(path: &str) -> bool {
    match PathConvention::native() {
        PathConvention::Posix => path.starts_with('/'),
        PathConvention::Windows => {
            let bytes = path.as_bytes();
            path.starts_with(is_separator)
                || (bytes.len() >= 3
                    && bytes[0].is_ascii_alphabetic()
                    && bytes[1] == b':'
                    && is_separator(char::from(bytes[2])))
        }
    }
}

/// 本机的 `path.resolve(base, path)`：`path` 是绝对路径时就是它，否则接在 `base` 后；都规整 `.` 与 `..`，不展开 `~`。
pub fn resolve_native_from(base: &str, path: &str) -> String {
    if is_absolute_native(path) {
        return resolve_native(path);
    }
    let separator = match PathConvention::native() {
        PathConvention::Posix => '/',
        PathConvention::Windows => '\\',
    };
    resolve_native(&format!("{base}{separator}{path}"))
}

/// 本机的 `path.relative(from, to)` 落在 `from` 里面时的相对路径（斜杠分隔）；相同、在外面时为 None。Windows 上不分大小写（同
/// Node）。
pub fn relative_inside(from: &str, to: &str) -> Option<String> {
    let (from, to) = (resolve_native(from), resolve_native(to));
    let windows = PathConvention::native() == PathConvention::Windows;
    let parts = |path: &str| -> Vec<String> {
        path.split(|c: char| c == '/' || (windows && c == '\\'))
            .filter(|part| !part.is_empty())
            .map(str::to_owned)
            .collect()
    };
    let (base, target) = (parts(&from), parts(&to));
    let same = |a: &String, b: &String| {
        if windows {
            a.eq_ignore_ascii_case(b)
        } else {
            a == b
        }
    };
    (target.len() > base.len() && base.iter().zip(&target).all(|(a, b)| same(a, b)))
        .then(|| target[base.len()..].join("/"))
}

/// 本机的 `path.resolve`（只有一个参数）：相对路径按当前目录解析，规整 `.` 与 `..`。
pub fn resolve_native(path: &str) -> String {
    let cwd = std::env::current_dir()
        .map(|cwd| cwd.to_string_lossy().into_owned())
        .unwrap_or_else(|_| "/".to_owned());
    match PathConvention::native() {
        PathConvention::Posix => posix_resolve(&cwd, path),
        PathConvention::Windows => win32_resolve(&cwd, path),
    }
}
