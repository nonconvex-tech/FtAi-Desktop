//! 模型的文件工具 read、write、edit（0.12 的 `tool-fs`）：名字、说明、参数、校验、读取的窗口、给模型看的文本与 tool/result 的
//! `meta` 照搬。读写经文件服务（[`super::FileSystem`]），相对路径按会话当前的工作目录；读到、确认不在与改完之后发
//! `fs/observed`，改之前经 `fs/write-intent` / `fs/edit-intent` 取条件（默认的条件见 [`super::observation`]）。
//!
//! - read 返回带行号的窗口：默认与最多 2000 行，每行最多 2000 个字符，选中的行合计最多 50 KiB；行数照样数到文件末尾，
//!   页脚告诉模型从哪一行接着读。
//! - write 整份新建或替换，edit 按字面替换（默认要求恰好出现一次）。结果的 `meta` 带改动的各段（前后各 3 行上下文），给界面
//!   与本轮改动记录用，模型看不到。
//! - 沙箱：写入与编辑按会话的沙箱模式围住（crate::sandbox），被拒时告诉模型可以申请。两个工具因此多两个参数
//!   `sandbox_permissions`、`justification`，为这一次调用申请更宽的模式，批准之后才执行。不再每次都问用户。
//! - read_image（[`read_image`]）读图片交给模型，只在附件服务挂着时注册。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_ext::{
    FsEditIntentPoint, FsError, FsErrorCode, FsFileType, FsInfo, FsIntent, FsObservation,
    FsObserved, FsObservedPoint, FsTarget, FsWriteIntentPoint, ToolExecution, ToolSchema,
};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};
use similar::{ChangeTag, TextDiff};

use super::{FS, FileSystem, TextEdit};
use crate::args;
use crate::attachments::ATTACHMENTS;
use crate::registry::{Assemble, TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;
use crate::sandbox::{self, Policy};

mod read_image;

/// 一次 read 默认与最多返回的行数（0.12 的 `tool-fs` 的 readLimit）。
const READ_LIMIT: u64 = 2000;
/// 每行最多返回的字符数（readMaxLineLength；按 UTF-16 单元，同 JS 的字符串长度）。
const READ_MAX_LINE_LENGTH: usize = 2000;
/// 选中的行合计最多返回的字节数（readMaxBytes）。
const READ_MAX_BYTES: usize = 50 * 1024;
/// 改动各段的上下文行数（同 0.12 的 `tool-fs` 给 structuredPatch 的 context）。
const DIFF_CONTEXT: usize = 3;

/// 系统提示段的位置（0.12 的 `system-prompt` 的 TOOL_READ、TOOL_WRITE、TOOL_EDIT）。
const TOOL_READ_ORDER: i32 = 1100;
const TOOL_WRITE_ORDER: i32 = 1200;
const TOOL_EDIT_ORDER: i32 = 1300;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Read,
    Write,
    Edit,
}

impl Kind {
    fn schema(self) -> ToolSchema {
        let (name, description, parameters) = match self {
            Kind::Read => (
                "read",
                format!(
                    "Read a UTF-8 text file and return line-numbered content (max {READ_LIMIT} lines, {READ_MAX_LINE_LENGTH} chars per line, and 50 KiB per call)."
                ),
                json!({
                    "type": "object",
                    "properties": {
                        "file_path": { "type": "string", "description": "Path to read: absolute, or relative to the current working directory." },
                        "offset": { "type": "integer", "description": "1-based first line to return. Defaults to 1." },
                        "limit": { "type": "integer", "description": format!("Maximum number of lines to return. Defaults to {READ_LIMIT}; max {READ_LIMIT}.") }
                    },
                    "required": ["file_path"]
                }),
            ),
            Kind::Write => (
                "write",
                "Create or fully replace a UTF-8 text file (creates missing parent directories automatically).".to_owned(),
                with_escalation(json!({
                    "type": "object",
                    "properties": {
                        "file_path": { "type": "string", "description": "Path to write: absolute, or relative to the current working directory. Provide `file_path` before `content` in the arguments." },
                        "content": { "type": "string", "description": "Full UTF-8 text content to write." }
                    },
                    "required": ["file_path", "content"]
                })),
            ),
            Kind::Edit => (
                "edit",
                "Edit an existing UTF-8 text file by replacing literal text. Preserves existing CRLF line endings.".to_owned(),
                with_escalation(json!({
                    "type": "object",
                    "properties": {
                        "file_path": { "type": "string", "description": "Path to edit: absolute, or relative to the current working directory. Provide `file_path` before `old_string` and `new_string` in the arguments." },
                        "old_string": { "type": "string", "description": "Non-empty literal text to replace (must differ from new_string)." },
                        "new_string": { "type": "string", "description": "Literal replacement text (must differ from old_string; use \"\" to delete the match)." },
                        "replace_all": { "type": "boolean", "description": "Replace all matches. Defaults to false; when false, old_string must appear exactly once." }
                    },
                    "required": ["file_path", "old_string", "new_string"]
                })),
            ),
        };
        ToolSchema {
            name: name.into(),
            description,
            parameters,
        }
    }
}

/// 申请提权的两个参数（同声明了可以申请提权的插件工具）。
fn with_escalation(mut parameters: Value) -> Value {
    let properties = parameters["properties"]
        .as_object_mut()
        .expect("tool properties");
    properties.extend(
        sandbox::file_escalation_parameters().map(|(name, value)| (name.to_owned(), value)),
    );
    parameters
}

const SUBJECT: &str = sandbox::FILE_SUBJECT;

/// 工具失败：普通异常（参数的取值不对）只有说明，文件服务与模型路由的失败带错误名与错误码（同 0.12 的 `tools` 只给
/// HarnessError 记 `error`）。
enum Failure {
    Plain(String),
    Fs(FsError),
    /// 0.12 的 `llm` 的 `LlmError`：说明与错误码。
    Llm(String, &'static str),
}

impl From<FsError> for Failure {
    fn from(error: FsError) -> Failure {
        Failure::Fs(error)
    }
}

impl Failure {
    fn into_result(self) -> ToolResult {
        match self {
            Failure::Plain(message) => ToolResult::error(&message),
            Failure::Fs(error) => {
                ToolResult::failed(&error.message, "FsError", error.code.as_str())
            }
            Failure::Llm(message, code) => ToolResult::failed(&message, "LlmError", code),
        }
    }
}

/// 一次调用要用到的东西。
struct Call<'a> {
    fs: &'a FileSystem,
    ctx: &'a Context,
    exec: &'a ToolExecution,
    cwd: &'a Path,
}

impl Call<'_> {
    async fn resolve(&self, path: &str) -> Result<FsTarget, FsError> {
        self.fs.resolve(path, Some(self.cwd)).await
    }

    fn intent(&self, target: &FsTarget) -> FsIntent {
        FsIntent {
            target: target.clone(),
            execution: Some(self.exec.clone()),
        }
    }

    async fn observe(&self, target: &FsTarget, observation: FsObservation) {
        self.ctx
            .emit::<FsObservedPoint>(FsObserved {
                target: target.clone(),
                observation,
                execution: Some(self.exec.clone()),
            })
            .await;
    }

    fn path(&self, target: &FsTarget) -> String {
        self.fs.process_path(target).to_string_lossy().into_owned()
    }

    /// 这次写入用的策略（0.12 的 `tool-fs` 的 resolvePolicy）以及会话是否允许申请审批提权：
    /// 先校验两个提权参数成对，没有申请时用会话的常设模式；申请了就在执行任何操作之前经审批定下这一次的模式。
    /// 可写根总是会话建立时的目录。
    async fn policy(&self, value: &Value) -> Result<(Policy, bool), Failure> {
        let escalation = sandbox::escalation_of(value).map_err(Failure::Plain)?;
        let engine = self
            .ctx
            .get(ENGINE)
            .ok_or_else(|| Failure::Plain("the agent core is gone".into()))?;
        let session = &self.exec.agent.id;
        let permissions = engine
            .permissions(session)
            .map_err(|error| Failure::Plain(format!("{error:#}")))?
            .ok_or_else(|| Failure::Plain(format!("session {session} is not open")))?;
        let escalation_available = permissions.escalation_available();
        let standing = permissions.sandbox();
        let Some(escalation) = escalation else {
            return Ok((standing, escalation_available));
        };
        let mode = sandbox::approve(&engine, self.exec, &escalation, standing.mode, SUBJECT)
            .await
            .map_err(Failure::Plain)?;
        Ok((Policy { mode, ..standing }, escalation_available))
    }
}

/// 写入围栏的拒绝换成给模型看的标记与提权提示（0.12 的 `tool-fs` 的 mapError），仍是 `FS_SANDBOX_DENIED`；
/// 保留给 `fs/api.rs` 使用，默认按可审批提权输出。
pub(super) fn sandbox_denial(error: FsError, policy: &Policy) -> FsError {
    sandbox_denial_for(error, policy, true)
}

/// 按当前会话是否允许审批提权构造 `FS_SANDBOX_DENIED` 说明；不可审批时抑制重试引导。
fn sandbox_denial_for(error: FsError, policy: &Policy, escalation_available: bool) -> FsError {
    if error.code != FsErrorCode::SandboxDenied {
        return error;
    }
    FsError::new(
        FsErrorCode::SandboxDenied,
        format!(
            "{}\n{}",
            sandbox::denial_marker(policy.mode),
            sandbox::escalation_hint_for(SUBJECT, escalation_available)
        ),
    )
}

struct FsTool {
    kind: Kind,
    fs: Arc<FileSystem>,
    ctx: Context,
}

impl ToolExecutor for FsTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (kind, fs, ctx) = (self.kind, self.fs.clone(), self.ctx.clone());
        async move {
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&kind.schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let call = Call {
                fs: &fs,
                ctx: &ctx,
                exec: &exec,
                cwd: &cwd,
            };
            let outcome = match kind {
                Kind::Read => read(&call, &value).await,
                Kind::Write => write(&call, &value).await,
                Kind::Edit => edit(&call, &value).await,
            };
            outcome.unwrap_or_else(Failure::into_result)
        }
        .boxed()
    }

    /// 只读的 read 与相邻的只读调用一起跑（0.12 的 `tool-fs` 的 isConcurrencySafe）。
    fn concurrency_safe(&self, _arguments: &str) -> bool {
        self.kind == Kind::Read
    }
}

fn file_path(value: &Value) -> Result<&str, Failure> {
    let path = value["file_path"].as_str().unwrap_or_default();
    if path.trim().is_empty() {
        return Err(Failure::Plain(
            "file_path must be a non-empty string".into(),
        ));
    }
    Ok(path)
}

/// 正整数参数（schema 只能说是数，这里补上整数与范围）。
fn positive_integer(value: &Value, name: &str) -> Result<Option<u64>, Failure> {
    let Some(number) = value.get(name).and_then(Value::as_f64) else {
        return Ok(None);
    };
    if number < 1.0 || number.fract() != 0.0 || !number.is_finite() {
        return Err(Failure::Plain(format!("{name} must be a positive integer")));
    }
    Ok(Some(number as u64))
}

/// 读之前定位并确认是普通文件（0.12 的 `tool-fs` 的 resolveRegularReadTarget）：不在时先发 `fs/observed`（不在）再报
/// `FS_NOT_FOUND`。read 与 read_image 共用。
async fn regular_target(call: &Call<'_>, path: &str) -> Result<(FsTarget, FsInfo), Failure> {
    let target = call.resolve(path).await?;
    let Some(info) = call.fs.stat(&target).await? else {
        call.observe(&target, FsObservation::Absent).await;
        return Err(FsError::new(
            FsErrorCode::NotFound,
            format!("cannot read \"{}\": not found", target.display_path),
        )
        .into());
    };
    if info.kind != FsFileType::File {
        return Err(FsError::new(
            FsErrorCode::NotRegularFile,
            format!(
                "cannot read \"{}\": not a regular file",
                target.display_path
            ),
        )
        .into());
    }
    Ok((target, info))
}

async fn read(call: &Call<'_>, value: &Value) -> Result<ToolResult, Failure> {
    let path = file_path(value)?;
    let offset = positive_integer(value, "offset")?.unwrap_or(1);
    let limit = positive_integer(value, "limit")?.unwrap_or(READ_LIMIT);
    if limit > READ_LIMIT {
        return Err(Failure::Plain(format!(
            "limit must be less than or equal to {READ_LIMIT}"
        )));
    }
    let (target, info) = regular_target(call, path).await?;
    let window = call
        .fs
        .scan_text(&target, Window::new(offset, limit), |window, chunk| {
            window.push(chunk)
        })
        .await?
        .finish(&target.display_path)?;
    let path = call.path(&target);
    call.observe(
        &target,
        FsObservation::Present {
            version: info.version,
        },
    )
    .await;
    let meta = json!({
        "path": path,
        "offset": offset,
        "lines": window.lines.iter().map(|(number, text)| json!({ "number": number, "text": text })).collect::<Vec<_>>(),
        "totalLines": window.total,
    });
    let meta = match lang_hint(&path) {
        Some(lang) => {
            let mut meta = meta;
            meta["lang"] = json!(lang);
            meta
        }
        None => meta,
    };
    Ok(ToolResult::ok(render_read(&path, offset, limit, &window)).with_meta(meta))
}

/// 读取的窗口（0.12 的 `tool-fs` 的 buildWindow）：逐块接收文本、按行切开，一边数总行数一边收下选中的行。当前行只留到上限多一个
/// 字符，没有换行的超长行也不会占满内存。
struct Window {
    offset: u64,
    limit: u64,
    lines: Vec<(u64, String)>,
    total: u64,
    bytes: usize,
    capped: bool,
    /// 当前行与它按 JS 计的长度（UTF-16 单元，最多到上限加一）。
    line: String,
    units: usize,
}

impl Window {
    fn new(offset: u64, limit: u64) -> Window {
        Window {
            offset,
            limit,
            lines: Vec::new(),
            total: 0,
            bytes: 0,
            capped: false,
            line: String::new(),
            units: 0,
        }
    }

    fn push(&mut self, chunk: &str) {
        let mut rest = chunk;
        while let Some(newline) = rest.find('\n') {
            self.append(&rest[..newline]);
            self.flush();
            rest = &rest[newline + 1..];
        }
        self.append(rest);
    }

    fn append(&mut self, segment: &str) {
        let cap = READ_MAX_LINE_LENGTH + 1;
        for ch in segment.chars() {
            if self.units >= cap {
                return;
            }
            // 放不下整个字符（代理对跨过上限）时只记长度：JS 会留下半个代理对，长度照样到上限
            if self.units + ch.len_utf16() > cap {
                self.units = cap;
                return;
            }
            self.units += ch.len_utf16();
            self.line.push(ch);
        }
    }

    fn flush(&mut self) {
        let mut line = std::mem::take(&mut self.line);
        let mut units = std::mem::take(&mut self.units);
        if line.ends_with('\r') {
            line.pop();
            units -= 1;
        }
        self.total += 1;
        if self.capped || self.total < self.offset || self.lines.len() as u64 >= self.limit {
            return;
        }
        let text = if units > READ_MAX_LINE_LENGTH {
            let mut kept = 0;
            let cut: String = line
                .chars()
                .take_while(|ch| {
                    kept += ch.len_utf16();
                    kept <= READ_MAX_LINE_LENGTH
                })
                .collect();
            format!("{cut}... (line truncated to {READ_MAX_LINE_LENGTH} chars)")
        } else {
            line
        };
        let bytes = text.len() + usize::from(!self.lines.is_empty());
        if self.bytes + bytes > READ_MAX_BYTES {
            self.capped = true;
            return;
        }
        self.bytes += bytes;
        self.lines.push((self.total, text));
    }

    /// 收尾：最后一行没有换行也算一行；起始行超出文件时报 `FS_NOT_FOUND`（空文件从第 1 行读不算超出）。
    fn finish(mut self, display: &str) -> Result<Window, FsError> {
        if !self.line.is_empty() {
            self.flush();
        }
        if !self.capped && self.offset > self.total && !(self.total == 0 && self.offset == 1) {
            return Err(FsError::new(
                FsErrorCode::NotFound,
                format!(
                    "offset {} is out of range for \"{display}\" ({} lines)",
                    self.offset, self.total
                ),
            ));
        }
        Ok(self)
    }
}

/// 给模型看的读取结果（0.12 的 `tool-fs` 的 formatReadOutput；是否被字节上限截断按结果推出，同它的 render）。
fn render_read(path: &str, offset: u64, limit: u64, window: &Window) -> String {
    let end = window
        .lines
        .last()
        .map_or(offset.saturating_sub(1), |(number, _)| *number);
    let capped = (window.lines.len() as u64) < limit && end < window.total;
    let footer = if capped {
        format!(
            "(Output capped. Showing lines {offset}-{end}. Use offset={} to continue.)",
            end + 1
        )
    } else if end < window.total {
        format!(
            "(Showing lines {offset}-{end} of {}. Use offset={} to continue.)",
            window.total,
            end + 1
        )
    } else {
        format!("(End of file - total {} lines)", window.total)
    };
    let body = if window.lines.is_empty() {
        footer
    } else {
        let numbered: Vec<String> = window
            .lines
            .iter()
            .map(|(number, text)| format!("{number}: {text}"))
            .collect();
        format!("{}\n\n{footer}", numbered.join("\n"))
    };
    format!("<path>{path}</path>\n<type>file</type>\n<content>\n{body}\n</content>")
}

/// 写入与编辑的失败换成给模型的说法（0.12 的 `tool-fs` 的 remediateFsError）：没读过的告诉它先读，版本冲突的告诉它重读；
/// 文件已不存在时不追加「重读再重试」，免得引导模型去读一个已被删掉的文件。
fn remediate(error: FsError, display: &str) -> FsError {
    match error.code {
        FsErrorCode::NotObserved => FsError::new(
            FsErrorCode::NotObserved,
            format!(
                "cannot modify \"{display}\": file has not been read — read the file, then retry"
            ),
        ),
        FsErrorCode::StaleVersion if error.message.ends_with("file no longer exists") => error,
        FsErrorCode::StaleVersion => FsError::new(
            FsErrorCode::StaleVersion,
            format!("{} — re-read the file, then retry", error.message),
        ),
        _ => error,
    }
}

async fn write(call: &Call<'_>, value: &Value) -> Result<ToolResult, Failure> {
    let path = file_path(value)?;
    let content = value["content"].as_str().unwrap_or_default();
    let (policy, escalation_available) = call.policy(value).await?;
    let target = call.resolve(path).await?;
    // 同 0.12：取条件这一步的失败原样交给模型，只有写入本身的失败换说法
    let intent = call
        .ctx
        .waterfall::<FsWriteIntentPoint, _, _>(call.intent(&target), |_| async { Ok(None) })
        .await?;
    let outcome = call
        .fs
        .write_text(&target, content, intent, &policy)
        .await
        .map_err(|error| {
            remediate(
                sandbox_denial_for(error, &policy, escalation_available),
                &target.display_path,
            )
        })?;
    call.observe(
        &target,
        FsObservation::Present {
            version: outcome.version,
        },
    )
    .await;
    let path = call.path(&target);
    let verb = if outcome.created {
        "Created"
    } else {
        "Updated"
    };
    let diffs = outcome
        .before
        .as_deref()
        .map_or_else(Vec::new, |before| hunks(&path, before, &outcome.after));
    let meta = json!({
        "operation": if outcome.created { "create" } else { "update" },
        "path": path,
        "diffs": diffs,
    });
    Ok(ToolResult::ok(format!(
        "<path>{path}</path>\n<type>file</type>\n<content>\n{verb} file\n</content>"
    ))
    .with_meta(meta))
}

async fn edit(call: &Call<'_>, value: &Value) -> Result<ToolResult, Failure> {
    let path = file_path(value)?;
    let old_string = value["old_string"].as_str().unwrap_or_default();
    let new_string = value["new_string"].as_str().unwrap_or_default();
    if old_string.is_empty() {
        return Err(Failure::Plain(
            "old_string must be a non-empty string".into(),
        ));
    }
    if old_string == new_string {
        return Err(Failure::Plain(
            "old_string and new_string must differ".into(),
        ));
    }
    let replace_all = value["replace_all"].as_bool().unwrap_or(false);
    let (policy, escalation_available) = call.policy(value).await?;
    let target = call.resolve(path).await?;
    let edited = async {
        let expected = call
            .ctx
            .waterfall::<FsEditIntentPoint, _, _>(call.intent(&target), |_| async { Ok(None) })
            .await?;
        let edit = TextEdit {
            old_string: old_string.to_owned(),
            new_string: new_string.to_owned(),
            replace_all,
        };
        call.fs.edit_text(&target, edit, expected, &policy).await
    }
    .await
    .map_err(|error| {
        remediate(
            sandbox_denial_for(error, &policy, escalation_available),
            &target.display_path,
        )
    })?;
    call.observe(
        &target,
        FsObservation::Present {
            version: edited.version,
        },
    )
    .await;
    let path = call.path(&target);
    let text = if replace_all {
        format!("The file {path} has been updated. All occurrences were successfully replaced.")
    } else {
        format!("The file {path} has been updated successfully.")
    };
    let meta = json!({ "path": path, "diffs": hunks(&path, &edited.before, &edited.after) });
    Ok(ToolResult::ok(text).with_meta(meta))
}

/// 改动的各段（0.12 的 `tool-fs` 的 computeHunkDiffs）：每段是改动连同前后 3 行上下文，旧的一侧没有任何行（纯插入）时
/// `oldText` 为 null。
fn hunks(path: &str, before: &str, after: &str) -> Vec<Value> {
    let diff = TextDiff::from_lines(before, after);
    diff.grouped_ops(DIFF_CONTEXT)
        .iter()
        .map(|group| {
            let (mut old, mut new) = (Vec::new(), Vec::new());
            for op in group {
                for change in diff.iter_changes(op) {
                    let line = change.value();
                    let line = line.strip_suffix('\n').unwrap_or(line);
                    match change.tag() {
                        ChangeTag::Equal => {
                            old.push(line);
                            new.push(line);
                        }
                        ChangeTag::Delete => old.push(line),
                        ChangeTag::Insert => new.push(line),
                    }
                }
            }
            json!({
                "path": path,
                "oldText": if old.is_empty() { Value::Null } else { json!(old.join("\n")) },
                "newText": new.join("\n"),
            })
        })
        .collect()
}

/// read 卡片的语言提示（0.12 的 `util-code-language` 的 readLangHintForPath）：扩展名映射到语言的短名，认不出的没有。
fn lang_hint(path: &str) -> Option<&'static str> {
    let base = path.rsplit(['/', '\\']).next().unwrap_or(path);
    let (_, extension) = base.rsplit_once('.')?;
    let lang = match extension.to_lowercase().as_str() {
        // 这几个后缀以自己的名字为准（已记下的会话里就是这样）
        "tsx" => "tsx",
        "jsx" => "jsx",
        "tf" => "tf",
        "tfvars" => "tfvars",
        "gradle" => "gradle",
        "ts" | "mts" | "cts" => "ts",
        "js" | "mjs" | "cjs" => "js",
        "sh" | "bash" | "zsh" => "sh",
        "fish" => "fish",
        "json" | "jsonc" | "jsonl" | "ndjson" | "ipynb" => "json",
        "csv" => "csv",
        "py" | "pyw" | "pyi" => "py",
        "rb" | "rake" | "gemspec" => "rb",
        "go" => "go",
        "rs" => "rs",
        "java" => "java",
        "c" | "h" => "c",
        "cc" | "cpp" | "cxx" | "hh" | "hpp" | "hxx" => "cpp",
        "cs" => "cs",
        "kt" | "kts" => "kotlin",
        "swift" => "swift",
        "php" => "php",
        "yaml" | "yml" => "yaml",
        "toml" => "toml",
        "ini" | "conf" | "cfg" | "properties" => "ini",
        "env" => "env",
        "log" => "log",
        "diff" | "patch" => "diff",
        "http" => "http",
        "md" | "markdown" => "md",
        "mdx" => "mdx",
        "rst" => "rst",
        "tex" | "sty" | "cls" => "tex",
        "bib" => "bib",
        "adoc" => "adoc",
        "html" | "htm" | "xhtml" => "html",
        "css" => "css",
        "scss" => "scss",
        "less" => "less",
        "sql" => "sql",
        "xml" | "xsd" | "xsl" | "xslt" | "plist" | "svg" => "xml",
        "lua" => "lua",
        "bat" | "cmd" => "bat",
        "ps1" | "psm1" | "psd1" => "ps1",
        "r" => "r",
        "jl" => "jl",
        "dart" => "dart",
        "scala" => "scala",
        "clj" | "cljs" | "edn" => "clj",
        "erl" | "hrl" => "erl",
        "ex" | "exs" => "ex",
        "hs" => "hs",
        "fs" | "fsi" | "fsx" => "fs",
        "vb" => "vb",
        "pl" | "pm" => "pl",
        "v" => "v",
        "sv" | "svh" => "sv",
        "graphql" | "gql" => "graphql",
        "proto" => "proto",
        "hcl" => "hcl",
        "nix" => "nix",
        "vue" => "vue",
        "svelte" => "svelte",
        "makefile" | "mk" => "make",
        "cmake" => "cmake",
        "groovy" => "groovy",
        _ => return None,
    };
    Some(lang)
}

/// 检查工具是否在当前步已直接加载并可见（resident 或已按需加载）。
fn has_active_tool(input: &Assemble<'_>, name: &str) -> bool {
    input.tools.iter().any(|tool| tool.schema.name == name)
}

/// 检查工具是否对当前 agent 可用（包含尚未按需加载的 deferred 工具），用于跨工具路由提示。
fn has_available_tool(input: &Assemble<'_>, name: &str) -> bool {
    input
        .tools
        .iter()
        .chain(input.deferred.iter())
        .any(|tool| tool.schema.name == name)
}

/// 生成 `write` 与 `edit` 共用的先读后改与动态路由说明（跨工具路由覆盖当前步已加载与 deferred 工具）。
fn modify_guidance(input: &Assemble<'_>, has_write: bool, has_edit: bool) -> String {
    let mut text = match (has_write, has_edit) {
        (true, true) => "Read an existing file before modifying it with write or edit (modifying an unread file is rejected), unless you created or modified it earlier in this session. Prefer edit over write for targeted changes to existing files.".to_owned(),
        (true, false) => "Read an existing file before overwriting it with write (overwriting an unread file is rejected), unless you created or modified it earlier in this session.".to_owned(),
        (false, true) => "Read a file before editing it with edit (editing an unread file is rejected), unless you created or modified it earlier in this session.".to_owned(),
        (false, false) => return String::new(),
    };
    match (
        has_available_tool(input, "documents_create"),
        has_available_tool(input, "documents_update"),
    ) {
        (true, true) => text.push_str(
            " For Office documents and PDFs, use documents_create or documents_update instead.",
        ),
        (true, false) => {
            text.push_str(" To create Office documents, use documents_create instead.");
        }
        (false, true) => {
            text.push_str(" To modify Office documents or PDFs, use documents_update instead.");
        }
        (false, false) => {}
    }
    if has_available_tool(input, "memory_write") {
        text.push_str(" For project memory files, use memory_write instead.");
    }
    text
}

/// 生成 `read` 的系统提示段（对已加载或 deferred 的图片/文档读取工具与 shell 工具做跨工具路由）。
fn read_guidance(input: &Assemble<'_>) -> String {
    if !has_active_tool(input, "read") {
        return String::new();
    }
    let shell_hint = if has_available_tool(input, "bash") {
        " — not shell commands like cat —"
    } else if has_available_tool(input, "pwsh") {
        " — not shell commands like Get-Content —"
    } else {
        ""
    };
    let mut text = format!(
        "Use the read tool{shell_hint} to inspect text files. Use offset and limit to continue reading large files."
    );
    // 仅当目标工具对当前 agent 可用（已加载或 deferred）时才做跨工具路由，避免提及被过滤掉的工具
    if has_available_tool(input, "read_image") {
        text.push_str(" For PNG, JPEG, WebP, or GIF images, use read_image instead.");
    }
    if has_available_tool(input, "documents_read") {
        text.push_str(" For Office documents and PDFs, use documents_read instead.");
    }
    text
}

/// 生成 `write` 的系统提示段；`edit` 同时可用时把先读后改规则合并到这一段。
fn write_guidance(input: &Assemble<'_>) -> String {
    if !has_active_tool(input, "write") {
        return String::new();
    }
    modify_guidance(input, true, has_available_tool(input, "edit"))
}

/// 生成 `edit` 的系统提示段；`write` 已直接可见时返回空串，避免重复说明先读后改。
fn edit_guidance(input: &Assemble<'_>) -> String {
    if !has_active_tool(input, "edit") || has_active_tool(input, "write") {
        return String::new();
    }
    modify_guidance(input, false, true)
}

/// 三个工具与它们的系统提示段作为一个核心插件注册（0.12 组合里的 tool-fs）。提示段只在这一步有对应的工具时出现。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("tool-fs", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let fs = ctx
            .get(FS)
            .ok_or_else(|| anyhow::anyhow!("file system is gone"))?;
        for kind in [Kind::Read, Kind::Write, Kind::Edit] {
            registry.register(
                &ctx,
                None,
                Tool {
                    schema: kind.schema(),
                    executor: Arc::new(FsTool {
                        kind,
                        fs: fs.clone(),
                        ctx: ctx.clone(),
                    }),
                    needs_approval: false,
                },
            )?;
        }
        // 同 0.12 的 `tool-fs`：附件服务挂着时才有 read_image，撤下时随子作用域撤销
        let image_fs = fs.clone();
        ctx.inject(&[ATTACHMENTS.name()], move |image_ctx: Context| {
            let tool = Tool {
                schema: read_image::schema(),
                executor: Arc::new(read_image::ReadImageTool {
                    fs: image_fs.clone(),
                    ctx: image_ctx.clone(),
                }),
                needs_approval: false,
            };
            if let Some(registry) = image_ctx.get(TOOLS)
                && let Err(error) = registry.register(&image_ctx, None, tool)
            {
                tracing::warn!("tool-fs: read_image was not registered: {error}");
            }
        });
        registry.section_with(
            &ctx,
            None,
            "tool:read",
            TOOL_READ_ORDER,
            Arc::new(read_guidance),
        );
        registry.section_with(
            &ctx,
            None,
            "tool:write",
            TOOL_WRITE_ORDER,
            Arc::new(write_guidance),
        );
        registry.section_with(
            &ctx,
            None,
            "tool:edit",
            TOOL_EDIT_ORDER,
            Arc::new(edit_guidance),
        );
        Ok(())
    })
    .inject(&[TOOLS.name(), FS.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn window(text: &str, offset: u64, limit: u64) -> Result<Window, FsError> {
        let mut window = Window::new(offset, limit);
        window.push(text);
        window.finish("f")
    }

    #[test]
    fn the_window_numbers_lines_and_tells_where_to_continue() {
        let read = window("a\r\nb\n\nc", 1, 2).unwrap();
        assert_eq!(read.total, 4);
        assert_eq!(
            render_read("/f", 1, 2, &read),
            "<path>/f</path>\n<type>file</type>\n<content>\n1: a\n2: b\n\n(Showing lines 1-2 of 4. Use offset=3 to continue.)\n</content>"
        );
        let tail = window("a\nb\n", 2, 2000).unwrap();
        assert_eq!(
            render_read("/f", 2, 2000, &tail),
            "<path>/f</path>\n<type>file</type>\n<content>\n2: b\n\n(End of file - total 2 lines)\n</content>"
        );
        let empty = window("", 1, 2000).unwrap();
        assert_eq!(
            render_read("/f", 1, 2000, &empty),
            "<path>/f</path>\n<type>file</type>\n<content>\n(End of file - total 0 lines)\n</content>"
        );
        assert_eq!(
            window("a\n", 3, 10).err().unwrap().message,
            "offset 3 is out of range for \"f\" (1 lines)"
        );
    }

    #[test]
    fn long_lines_and_the_byte_cap_truncate() {
        let long = "é".repeat(READ_MAX_LINE_LENGTH + 5);
        let read = window(&long, 1, 10).unwrap();
        assert_eq!(
            read.lines[0].1,
            format!(
                "{}... (line truncated to 2000 chars)",
                "é".repeat(READ_MAX_LINE_LENGTH)
            )
        );
        // 每行约 1 KiB，50 KiB 装不下 60 行
        let lines = format!("{}\n", "x".repeat(1023)).repeat(60);
        let capped = window(&lines, 1, 2000).unwrap();
        assert_eq!(capped.total, 60);
        assert_eq!(capped.lines.len(), 50);
        assert!(render_read("/f", 1, 2000, &capped).ends_with(
            "(Output capped. Showing lines 1-50. Use offset=51 to continue.)\n</content>"
        ));
    }

    #[test]
    fn hunks_carry_three_lines_of_context() {
        let before = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n";
        let after = "1\n2\n3\n4\nfive\n6\n7\n8\n9\n10\n";
        assert_eq!(
            hunks("/f", before, after),
            [
                json!({ "path": "/f", "oldText": "2\n3\n4\n5\n6\n7\n8", "newText": "2\n3\n4\nfive\n6\n7\n8" })
            ]
        );
        assert_eq!(
            hunks("/f", "", "new\n"),
            [json!({ "path": "/f", "oldText": null, "newText": "new" })]
        );
        assert!(hunks("/f", "same", "same").is_empty());
    }

    #[test]
    fn language_hints_follow_0_12() {
        assert_eq!(lang_hint("/a/b.TSX"), Some("tsx"));
        assert_eq!(lang_hint("C:\\a\\main.ps1"), Some("ps1"));
        assert_eq!(lang_hint("/a/.env"), Some("env"));
        assert_eq!(lang_hint("/a/main.tf"), Some("tf"));
        assert_eq!(lang_hint("/a/x.hcl"), Some("hcl"));
        assert_eq!(lang_hint("/a/.gitignore"), None);
        assert_eq!(lang_hint("/a/Makefile"), None);
    }

    struct StubExecutor;
    impl ToolExecutor for StubExecutor {
        fn execute(&self, _exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
            async { ToolResult::ok("") }.boxed()
        }
    }

    fn dummy_tools(names: &[&str]) -> Vec<Tool> {
        let exec = Arc::new(StubExecutor);
        names
            .iter()
            .map(|name| Tool {
                schema: ToolSchema {
                    name: (*name).to_owned(),
                    description: String::new(),
                    parameters: json!({ "type": "object", "properties": {} }),
                },
                executor: exec.clone(),
                needs_approval: false,
            })
            .collect()
    }

    #[test]
    fn tool_sections_route_dynamically_and_deduplicate_read_before_modify() {
        fn assemble_with(tools: &[Tool]) -> Assemble<'_> {
            Assemble {
                session_id: "s1",
                cwd: Path::new("/w"),
                events: &[],
                tools,
                deferred: &[],
            }
        }

        // 仅核心工具（无 read_image、documents_*、memory_write）
        let basic_tools = dummy_tools(&["read", "write", "edit", "pwsh"]);
        let basic = assemble_with(&basic_tools);
        let read_text = read_guidance(&basic);
        assert!(read_text.contains("Get-Content"));
        assert!(!read_text.contains("read_image"));
        assert!(!read_text.contains("documents_read"));
        let write_text = write_guidance(&basic);
        assert!(write_text.contains("unless you created or modified it earlier in this session"));
        assert!(write_text.contains("Prefer edit over write"));
        assert!(!write_text.contains("documents_create"));
        assert!(!write_text.contains("memory_write"));
        assert_eq!(edit_guidance(&basic), "");

        // 全部辅助工具都在时按需路由
        let full_tools = dummy_tools(&[
            "read",
            "write",
            "edit",
            "bash",
            "read_image",
            "documents_read",
            "documents_create",
            "documents_update",
            "memory_write",
        ]);
        let full = assemble_with(&full_tools);
        let full_read = read_guidance(&full);
        assert!(full_read.contains("cat"));
        assert!(full_read.contains("read_image"));
        assert!(full_read.contains("documents_read"));
        let full_write = write_guidance(&full);
        assert!(full_write.contains("documents_create or documents_update"));
        assert!(full_write.contains("memory_write"));
        assert_eq!(edit_guidance(&full), "");

        // 只有 edit 没有 write 时由 tool:edit 输出规则
        let edit_only_tools = dummy_tools(&["edit", "documents_update"]);
        let edit_only = assemble_with(&edit_only_tools);
        assert_eq!(write_guidance(&edit_only), "");
        let edit_text = edit_guidance(&edit_only);
        assert!(edit_text.contains("unless you created or modified it earlier in this session"));
        assert!(edit_text.contains("documents_update"));

        // 目标路由工具落在 deferred 中时，跨工具路由同样生效
        let core_active = dummy_tools(&["read", "write", "edit"]);
        let deferred_targets = dummy_tools(&[
            "bash",
            "read_image",
            "documents_read",
            "documents_create",
            "documents_update",
            "memory_write",
        ]);
        let with_deferred = Assemble {
            session_id: "s1",
            cwd: Path::new("/w"),
            events: &[],
            tools: &core_active,
            deferred: &deferred_targets,
        };
        let deferred_read = read_guidance(&with_deferred);
        assert!(deferred_read.contains("cat"));
        assert!(deferred_read.contains("read_image"));
        assert!(deferred_read.contains("documents_read"));
        let deferred_write = write_guidance(&with_deferred);
        assert!(deferred_write.contains("documents_create or documents_update"));
        assert!(deferred_write.contains("memory_write"));
    }

    #[test]
    fn fs_schemas_document_types_bounds_and_crlf() {
        let read = Kind::Read.schema();
        assert!(read.description.contains("2000 lines"));
        assert!(read.description.contains("2000 chars"));
        assert!(read.description.contains("50 KiB"));
        assert_eq!(read.parameters["properties"]["offset"]["type"], "integer");
        assert_eq!(read.parameters["properties"]["limit"]["type"], "integer");
        assert!(
            read.parameters["properties"]["limit"]["description"]
                .as_str()
                .unwrap()
                .contains("max 2000")
        );

        let write = Kind::Write.schema();
        assert!(write.description.contains("parent directories"));

        let edit = Kind::Edit.schema();
        assert!(edit.description.contains("CRLF"));
        assert!(
            edit.parameters["properties"]["old_string"]["description"]
                .as_str()
                .unwrap()
                .contains("Non-empty")
        );
    }

    #[test]
    fn remediate_skips_reread_hint_when_file_no_longer_exists() {
        let missing = remediate(
            FsError::new(
                FsErrorCode::StaleVersion,
                "cannot write \"a.rs\": file no longer exists",
            ),
            "a.rs",
        );
        assert_eq!(missing.code, FsErrorCode::StaleVersion);
        assert_eq!(
            missing.message,
            "cannot write \"a.rs\": file no longer exists"
        );

        let changed = remediate(
            FsError::new(
                FsErrorCode::StaleVersion,
                "cannot edit \"a.rs\": file changed since it was read",
            ),
            "a.rs",
        );
        assert_eq!(
            changed.message,
            "cannot edit \"a.rs\": file changed since it was read — re-read the file, then retry"
        );
    }
}
