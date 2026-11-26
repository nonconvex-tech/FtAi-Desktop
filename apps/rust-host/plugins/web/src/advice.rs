//! web_fetch 的结果自己引导换路（联网工具的分工见 `docs/rust-host/web-tools.md`）：flash 级的模型对工具结果的反应远比对
//! 说明敏感，所以 HTTP 4xx、5xx 记成失败，说明里写明状态码与下一步，后面附上正文开头的一段（接口的错误说明常常就是修正
//! 方法或重试时间）；看起来要靠 JavaScript 才能显示的页面照常返回，在末尾
//! 提示改用浏览器。下一步只点名这一步看得到的工具：子 agent 与侧聊没有浏览器，`web_search` 按账号与会话开关出现。

use crate::fetch::Fetched;
use crate::markdown::{EXTERNAL_WEB_CONTENT_NOTICE, OMITTED};
use crate::policy::{BodyKind, utf16_len, utf16_prefix};

/// 这一步除 web_fetch 之外还看得到的换路工具。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Fallbacks {
    /// 内置浏览器（`browser_open`）。
    pub browser: bool,
    pub web_search: bool,
}

/// 地址不对（404、410）：不换路径接着猜，去找正确的地址。
pub const NOT_FOUND_CODE: &str = "WEB_HTTP_NOT_FOUND";
/// 站点不接受程序的请求（401、403、429）：要登录、反爬或限流，改用浏览器。
pub const REFUSED_CODE: &str = "WEB_HTTP_REFUSED";
/// 其余 4xx：参数不对（先读错误说明）或地址不对。
pub const REJECTED_CODE: &str = "WEB_HTTP_REJECTED";
/// 5xx：服务端出错，稍后再试或改用浏览器。
pub const SERVER_ERROR_CODE: &str = "WEB_HTTP_SERVER_ERROR";

/// HTTP 4xx、5xx 记成失败：返回给模型的说明与稳定的错误码。其余状态码照常返回正文（抓取本身不把非 2xx 当失败）。
pub fn http_failure(
    status: u16,
    url: &str,
    fallbacks: Fallbacks,
) -> Option<(String, &'static str)> {
    let (advice, code) = match status {
        404 | 410 => (not_found(fallbacks), NOT_FOUND_CODE),
        401 | 403 | 429 => (refused(fallbacks), REFUSED_CODE),
        400..=499 => (
            "the server rejected the request. Read the response below first: if the URL came from documentation or a web page, fix the parameters as it describes; do not guess undocumented URLs or paths.",
            REJECTED_CODE,
        ),
        500..=599 => (server_error(fallbacks), SERVER_ERROR_CODE),
        _ => return None,
    };
    Some((format!("HTTP {status} from {url}: {advice}"), code))
}

/// 失败说明后面附上的正文开头的长度上限（UTF-16 码元）：够放下接口的错误说明，不把整页灌给模型。
const ERROR_BODY_CHARS: usize = 500;

/// 错误状态的正文附在失败说明后面：纯文本与 JSON 取开头一段，照常标明是不可信的外部内容；HTML 错误页只给一句概括（多半是
/// 站点的通用错误页或挑战页，整页没用）；没有可读的正文时也说一句，免得下一步里「先读下面的说明」落空。
pub fn error_body(fetched: &Fetched) -> String {
    let body = fetched.content.trim();
    if body.is_empty() {
        return "\n\n(No readable response body.)".to_owned();
    }
    if fetched.kind == BodyKind::Html {
        return "\n\n(The response is an HTML page; it is not shown.)".to_owned();
    }
    let excerpt = utf16_prefix(body, ERROR_BODY_CHARS);
    let more = if utf16_len(excerpt) < utf16_len(body) {
        "…"
    } else {
        ""
    };
    format!("\n\n{EXTERNAL_WEB_CONTENT_NOTICE}\n\n{excerpt}{more}")
}

fn not_found(fallbacks: Fallbacks) -> &'static str {
    match (fallbacks.web_search, fallbacks.browser) {
        (true, true) => {
            "this URL does not exist. Do not try other paths or guess API URLs; find the right URL with web_search, or open the site with browser_open and look for the page there."
        }
        (true, false) => {
            "this URL does not exist. Do not try other paths or guess API URLs; find the right URL with web_search, or tell the user."
        }
        (false, true) => {
            "this URL does not exist. Do not try other paths or guess API URLs; open the site with browser_open and look for the page there."
        }
        (false, false) => {
            "this URL does not exist. Do not try other paths or guess API URLs; tell the user the page was not found."
        }
    }
}

fn refused(fallbacks: Fallbacks) -> &'static str {
    if fallbacks.browser {
        "the site refused this automated request (it needs a sign-in, blocks bots, or limits the request rate). Open the URL with browser_open instead of retrying web_fetch."
    } else if fallbacks.web_search {
        "the site refused this automated request (it needs a sign-in, blocks bots, or limits the request rate). Do not retry it; use another source from web_search, or tell the user."
    } else {
        "the site refused this automated request (it needs a sign-in, blocks bots, or limits the request rate). Do not retry it; tell the user the site refused the request."
    }
}

fn server_error(fallbacks: Fallbacks) -> &'static str {
    if fallbacks.browser {
        "the server had an error. Try again later, or open the URL with browser_open."
    } else {
        "the server had an error. Try again later; if it keeps failing, tell the user."
    }
}

/// 转好的正文里可见字符（不计空白）少于这个数，才可能是要靠 JavaScript 的页面：前端应用的空壳、挑战页只有一两句话，
/// 普通文章远多于此。
const SPARSE_TEXT_CHARS: usize = 200;

/// 页面看起来要靠 JavaScript 才能显示：HTML 转出的正文几乎为空，而且页面带脚本（前端应用的空壳、Cloudflare 等的挑战页），
/// 或者干脆什么都没有。判定从严：纯文本与 JSON、转不了的 HTML、正文稍多一点的页面都不算，宁可漏提示也不误导。
pub fn needs_javascript(fetched: &Fetched, rendered: &str) -> bool {
    if fetched.kind != BodyKind::Html || rendered == OMITTED {
        return false;
    }
    let visible = rendered.chars().filter(|ch| !ch.is_whitespace()).count();
    visible < SPARSE_TEXT_CHARS
        && (visible == 0 || fetched.content.to_ascii_lowercase().contains("<script"))
}

/// 要靠 JavaScript 的页面附在结果末尾的提示。
pub fn javascript_hint(fallbacks: Fallbacks) -> &'static str {
    if fallbacks.browser {
        "\n\n(Little or no text came back: this page probably needs JavaScript or a browser check, which web_fetch cannot run. Open it with browser_open instead of fetching it again.)"
    } else if fallbacks.web_search {
        "\n\n(Little or no text came back: this page probably needs JavaScript or a browser check, which web_fetch cannot run. Find another source with web_search, or tell the user.)"
    } else {
        "\n\n(Little or no text came back: this page probably needs JavaScript or a browser check, which web_fetch cannot run. Tell the user you could not read it.)"
    }
}
