//! 请求前的检查与响应类型的归类（不联网的一半），照 0.12 web-fetch-http 的 policy.ts。

use url::Url;

/// 请求地址的长度上限（按 JS 字符串长度计）。
pub const WEB_FETCH_MAX_URL_LENGTH: usize = 2048;

/// 地址解析到非公网 IP 而被拦下。与 `WEB_BLOCKED_URL`（URL 里带凭据等）分开：拦下的原因不同，提供内网请求工具的
/// 插件可以按这个码在结果后补上下一步（`tools/post-execute`），不必匹配说明文字。
pub const PRIVATE_URL_CODE: &str = "WEB_PRIVATE_URL";

/// 抓取失败：说明与稳定的错误码（0.12 的 `web` 的 WebError），工具把它记成 `WebError` 与这个码。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WebError {
    pub message: String,
    pub code: &'static str,
}

impl WebError {
    pub fn new(message: impl Into<String>, code: &'static str) -> WebError {
        WebError {
            message: message.into(),
            code,
        }
    }
}

impl std::fmt::Display for WebError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} ({})", self.message, self.code)
    }
}

/// JS 字符串的长度（UTF-16 码元数）：0.12 的长度与截断都按它算。
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// 不超过 `limit` 个 UTF-16 码元的最长前缀（同 JS 的 `slice(0, limit)`，只是不把代理对切成两半）。
pub fn utf16_prefix(text: &str, limit: usize) -> &str {
    let mut units = 0;
    for (index, ch) in text.char_indices() {
        units += ch.len_utf16();
        if units > limit {
            return &text[..index];
        }
    }
    text
}

/// 解析请求地址，只收 http 与 https、不带账号密码。
pub fn parse_fetch_url(input: &str) -> Result<Url, WebError> {
    let url = Url::parse(input)
        .map_err(|_| WebError::new(format!("invalid URL: {input}"), "WEB_INVALID_URL"))?;
    if url.scheme() != "http" && url.scheme() != "https" {
        return Err(WebError::new(
            format!(
                "unsupported URL scheme \"{}:\" (only http and https are allowed)",
                url.scheme()
            ),
            "WEB_INVALID_URL",
        ));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(WebError::new(
            "credentials in URLs are not allowed",
            "WEB_BLOCKED_URL",
        ));
    }
    Ok(url)
}

/// 联网之前的全部检查：长度上限加 [`parse_fetch_url`]。公网地址的解析与钉住在这之后。
pub fn validate_fetch_url(input: &str) -> Result<Url, WebError> {
    if utf16_len(input) > WEB_FETCH_MAX_URL_LENGTH {
        return Err(WebError::new(
            format!("URL exceeds the maximum length of {WEB_FETCH_MAX_URL_LENGTH}"),
            "WEB_INVALID_URL",
        ));
    }
    parse_fetch_url(input)
}

/// 协议、主机与端口都相同。跨源的跳转不跟：每换一个源都要模型重新调一次工具、重新校验地址。
pub fn is_same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme() && a.host_str() == b.host_str() && a.port() == b.port()
}

/// 能解码的正文。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BodyKind {
    Html,
    Text,
}

impl BodyKind {
    pub fn as_str(self) -> &'static str {
        match self {
            BodyKind::Html => "html",
            BodyKind::Text => "text",
        }
    }
}

/// 按 `Content-Type` 归类；二进制等不支持的类型为 None。
pub fn classify_content_type(content_type: Option<&str>) -> Option<BodyKind> {
    let raw = content_type.unwrap_or_default();
    let mime = raw
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if mime == "text/html" || mime == "application/xhtml+xml" {
        return Some(BodyKind::Html);
    }
    if mime.starts_with("text/")
        || mime == "application/json"
        || mime == "application/xml"
        || mime.ends_with("+json")
        || mime.ends_with("+xml")
    {
        return Some(BodyKind::Text);
    }
    None
}

/// `Content-Type` 里的 charset 参数，小写；没有时为 None。同 0.12 的 `/;\s*charset\s*=\s*"?([^";]+)"?/i`。
pub fn parse_charset(content_type: Option<&str>) -> Option<String> {
    let raw = content_type?;
    let lower = raw.to_ascii_lowercase();
    let mut from = 0;
    while let Some(found) = lower[from..].find(';') {
        let start = from + found + 1;
        from = start;
        let rest = lower[start..].trim_start();
        let Some(rest) = rest.strip_prefix("charset") else {
            continue;
        };
        let Some(rest) = rest.trim_start().strip_prefix('=') else {
            continue;
        };
        let rest = rest.trim_start();
        let rest = rest.strip_prefix('"').unwrap_or(rest);
        let value: String = rest
            .chars()
            .take_while(|ch| *ch != '"' && *ch != ';')
            .collect();
        if value.is_empty() {
            continue;
        }
        return Some(value.trim().to_owned());
    }
    None
}

/// 声明的 charset 对应的编码，没有声明时为 UTF-8；认不出的 charset 报错，不把正文解成乱码（同 TextDecoder 的标签表）。
pub fn decoder_for_charset(
    charset: Option<&str>,
) -> Result<&'static encoding_rs::Encoding, WebError> {
    let Some(charset) = charset else {
        return Ok(encoding_rs::UTF_8);
    };
    encoding_rs::Encoding::for_label_no_replacement(charset.as_bytes()).ok_or_else(|| {
        WebError::new(
            format!("unsupported charset \"{charset}\""),
            "WEB_UNSUPPORTED_CONTENT_TYPE",
        )
    })
}
