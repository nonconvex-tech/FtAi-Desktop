//! 模型的 `send_file`，照 0.12 的 `send-file.ts`：把本机文件单独交付给用户。界面按调用参数与结果显示：
//! 图片内嵌在对话里，其他文件显示成可在右栏预览的卡片。
//!
//! - 一次性交付：任何一个路径不合法都整次失败，免得用户看到一半文件、不知道其余为什么没发；失败的调用界面不显示。
//! - 只回路径、类型与大小，不回图片内容（图片由界面按路径读取）。
//! - 来源只能是普通对话或定时任务触发的一轮：子 agent 不能用（侧聊随侧聊一起补）。
//! - 路径的认法与界面的 Markdown 本机图片一致：绝对路径、不带主机名的 `file://`、相对于对话工作目录的路径；
//!   网址、网络共享路径与带主机名的 `file://` 一律不认，读取它们可能触发 SMB 登录并泄露凭据哈希。

use std::path::PathBuf;
use std::sync::Arc;

use ftai_agent::args;
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_ext::{ToolExecution, ToolSchema};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub const SEND_FILE_TOOL: &str = "send_file";
const MAX_PATHS: usize = 10;

/// 与界面 `IMAGE_MIME_BY_EXTENSION` 同一份清单：决定结果里的 kind，界面据此内嵌或显示卡片。
const IMAGE_EXTENSIONS: [&str; 8] = ["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico"];

/// 说明照 0.12，补了与 present、show_widget 的分工：讲清各自适用场景。
pub const DESCRIPTION: &str = concat!(
    "Deliver local files to the user on their own: images appear inline in the conversation, and other files appear as cards that open in the side-panel preview. ",
    "To show local images while explaining them in text, use Markdown image syntax with a path that actually exists instead; use send_file when delivering a file or image on its own. For inline interactive charts, diagrams, or widgets, use show_widget; for the finished deliverables of a task, such as a generated report or spreadsheet, use present instead. ",
    "All paths must be valid or nothing is sent. The result lists each file's path, kind, and size, not its content.",
);

/// 对模型可见的参数 schema（在 0.12 原文基础上明确仅拒绝 http/https URL）。
pub fn parameters() -> serde_json::Value {
    json!({
        "type": "object",
        "properties": {
            "paths": {
                "type": "array",
                "description": "Local file paths to send, 1–10 of them. Absolute paths, file:// URLs, and paths relative to the current conversation working directory are supported; http/https URLs are not.",
                "items": { "type": "string" },
            },
            "caption": { "type": "string", "description": "One sentence of explanation, shown above the files." },
        },
        "required": ["paths"],
    })
}

#[derive(Debug, Deserialize)]
struct Args {
    paths: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct SentFile {
    pub path: String,
    pub kind: &'static str,
    pub size: u64,
}

/// 按哪个平台的路径规则解释（测试里两种都验）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PathRules {
    Posix,
    Windows,
}

impl PathRules {
    pub fn host() -> PathRules {
        if cfg!(windows) {
            PathRules::Windows
        } else {
            PathRules::Posix
        }
    }
}

fn is_drive_path(text: &str) -> bool {
    let bytes = text.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'/' || bytes[2] == b'\\')
}

/// `scheme:` 开头（同 0.12 的 `/^[a-zA-Z][a-zA-Z\d+.-]*:/`）。
fn has_scheme(text: &str) -> bool {
    let mut chars = text.chars();
    if !chars.next().is_some_and(|c| c.is_ascii_alphabetic()) {
        return false;
    }
    for c in chars {
        if c == ':' {
            return true;
        }
        if !(c.is_ascii_alphanumeric() || c == '+' || c == '.' || c == '-') {
            return false;
        }
    }
    false
}

/// 同 JS 的 decodeURIComponent：`%XX` 按 UTF-8 解码，写法不对或不是合法 UTF-8 时为 None。
fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            let hex = text.get(index + 1..index + 3)?;
            decoded.push(u8::from_str_radix(hex, 16).ok()?);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

/// 按平台规则归一：去掉 `.`，按 `..` 回退，合并重复的分隔符（同 Node 的 `path.normalize`）。
fn normalize(path: &str, rules: PathRules) -> String {
    let (separator, path) = match rules {
        PathRules::Posix => ('/', path.to_owned()),
        PathRules::Windows => ('\\', path.replace('/', "\\")),
    };
    let (root, body) = if rules == PathRules::Windows && is_drive_path(&path) {
        (format!("{}\\", &path[..2]), &path[3..])
    } else if rules == PathRules::Posix && path.starts_with('/') {
        ("/".to_owned(), &path[1..])
    } else {
        (String::new(), path.as_str())
    };
    let mut parts: Vec<&str> = Vec::new();
    for part in body.split(separator) {
        match part {
            "" | "." => {}
            ".." => {
                if parts.last().is_some_and(|last| *last != "..") {
                    parts.pop();
                } else if root.is_empty() {
                    parts.push("..");
                }
            }
            part => parts.push(part),
        }
    }
    format!("{root}{}", parts.join(&separator.to_string()))
}

/// 把模型给的路径解析成本机绝对路径；认不出时为 None。
pub fn resolve_local_path(source: &str, cwd: &str, rules: PathRules) -> Option<String> {
    let raw = source.trim();
    let windows = rules == PathRules::Windows;
    // 网址、协议相对地址与 Windows 网络共享路径在任何平台都不认
    if raw.is_empty() || raw.starts_with("//") || raw.starts_with("\\\\") {
        return None;
    }
    if raw.len() >= 5 && raw[..5].eq_ignore_ascii_case("file:") {
        let body = &raw[5..];
        // 只有 file:///... 这种没有主机名的写法才是本机路径
        if !body.starts_with("///") {
            return None;
        }
        let decoded = percent_decode(&body[2..])?;
        let drive = decoded.starts_with('/') && is_drive_path(&decoded[1..]);
        // POSIX 下 file:///C:/... 是别的系统的盘符写法；Windows 下没有盘符的 file:/// 也认不出
        if drive != windows {
            return None;
        }
        return Some(normalize(
            if windows { &decoded[1..] } else { &decoded },
            rules,
        ));
    }
    if windows {
        if is_drive_path(raw) {
            return Some(normalize(raw, rules));
        }
        // Windows 规则下 POSIX 绝对路径（会落到当前盘的根）与其他协议都不认
        if raw.starts_with('/') || raw.starts_with('\\') || has_scheme(raw) {
            return None;
        }
        return Some(normalize(&format!("{cwd}\\{raw}"), rules));
    }
    if raw.starts_with('/') {
        return Some(normalize(raw, rules));
    }
    if has_scheme(raw) {
        return None;
    }
    Some(normalize(&format!("{cwd}/{raw}"), rules))
}

fn failure(code: &str, detail: &str) -> String {
    format!("{code}: {detail}; no files were sent")
}

/// 来源对话不能发送文件的原因；可以时为 None。
pub type SourceRefusal = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// 执行一次 `send_file`：成功时给模型与界面的是 `{"status":"ok","files":[…]}`。
pub fn send_files(arguments: &str, cwd: &str, rules: PathRules) -> Result<Vec<SentFile>, String> {
    let args: Args = serde_json::from_str(arguments)
        .map_err(|error| failure("send_file_invalid_arguments", &error.to_string()))?;
    if args.paths.is_empty() || args.paths.len() > MAX_PATHS {
        return Err(failure(
            "send_file_invalid_arguments",
            &format!("give 1–{MAX_PATHS} paths"),
        ));
    }
    let mut files = Vec::new();
    for path in &args.paths {
        let resolved = resolve_local_path(path, cwd, rules).ok_or_else(|| {
            failure(
                "send_file_invalid_path",
                &format!("\"{path}\" is not a local file path"),
            )
        })?;
        // 跟随符号链接：链接指向普通文件即可发送。目录、管道、设备都不是可交付的普通文件
        let info = std::fs::metadata(&resolved).map_err(|_| {
            failure(
                "send_file_not_found",
                &format!("\"{resolved}\" does not exist"),
            )
        })?;
        if !info.is_file() {
            return Err(failure(
                "send_file_not_a_file",
                &format!("\"{resolved}\" is not a regular file"),
            ));
        }
        let extension = std::path::Path::new(&resolved)
            .extension()
            .map(|extension| extension.to_string_lossy().to_lowercase())
            .unwrap_or_default();
        files.push(SentFile {
            kind: if IMAGE_EXTENSIONS.contains(&extension.as_str()) {
                "image"
            } else {
                "file"
            },
            path: resolved,
            size: info.len(),
        });
    }
    Ok(files)
}

struct SendFile {
    refusal: SourceRefusal,
}

impl ToolExecutor for SendFile {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let violations = args::violations(&parameters(), &args::parse(&exec.arguments));
        if !violations.is_empty() {
            let message = format!("invalid arguments: {}", violations.join("; "));
            return async move { ToolResult::failed(&message, "ToolArgsError", "INVALID_ARGS") }
                .boxed();
        }
        let refusal = (self.refusal)(&exec.agent.id);
        async move {
            let outcome = match refusal {
                Some(refusal) => Err(refusal),
                None => {
                    let cwd = cwd.to_string_lossy().into_owned();
                    tokio::task::spawn_blocking(move || {
                        send_files(&exec.arguments, &cwd, PathRules::host())
                    })
                    .await
                    .unwrap_or_else(|error| Err(error.to_string()))
                }
            };
            // 0.12 抛出普通 Error：模型看到 `Error: <消息>`，0.12 只给 HarnessError 记错误名与错误码
            match outcome {
                Ok(files) => ToolResult::ok(json!({ "status": "ok", "files": files }).to_string()),
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

/// 不需要审批（只读本机文件的元数据、不出网，同 0.12）。
pub fn send_file_tool(refusal: SourceRefusal) -> Tool {
    Tool {
        schema: ToolSchema {
            name: SEND_FILE_TOOL.into(),
            description: DESCRIPTION.into(),
            parameters: parameters(),
        },
        executor: Arc::new(SendFile { refusal }),
        needs_approval: false,
    }
}
