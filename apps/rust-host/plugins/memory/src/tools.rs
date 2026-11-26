//! 模型的两个记忆工具，照 0.12 的 tools.ts（旧版 `memories.read` / `memories.write`）：`memory_read` / `memory_write`，
//! `memory_write` 的参数摊平成 `operation` 加字段，按操作在这里校验。输入不合规等错误照旧版把说明交给模型
//! （一般的执行失败，模型看到 `Error: <说明>`）。不审批（同旧版）：只读写本应用数据目录里这个项目的记忆。

use std::path::{Path, PathBuf};
use std::sync::Arc;

use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_ext::{ToolExecution, ToolSchema};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Deserialize;
use serde_json::Value;

use crate::format::{MemoryError, MemoryType};
use crate::manage::MemoryScope;
use crate::store::{MemoryStore, ReadMemoryRequest, WriteMemoryRequest};

pub const READ_TOOL: &str = "memory_read";
pub const WRITE_TOOL: &str = "memory_write";

/// 对模型可见的参数 schema（支持 `scope`: `project` / `account`，默认 `project`）。
const READ_PARAMETERS: &str = r#"{"type":"object","properties":{"scope":{"type":"string","description":"Memory scope: `project` (default) for repository-specific memory, or `account` for cross-project user memory.","enum":["project","account"]},"path":{"type":"string","description":"`MEMORY.md` or one flat `<name>.md` memory file."},"line_offset":{"type":"integer","description":"1-indexed line to start from. Defaults to 1."},"max_lines":{"type":"integer","description":"Maximum number of lines to return."}},"required":["path"]}"#;
const WRITE_PARAMETERS: &str = r#"{"type":"object","properties":{"scope":{"type":"string","description":"Memory scope: `project` (default) for repository-specific memory, or `account` for cross-project user preferences and general feedback.","enum":["project","account"]},"operation":{"type":"string","description":"`upsert` creates or replaces a memory; `delete` removes a wrong, stale, or no longer useful memory using only `name` (extra fields are ignored).","enum":["upsert","delete"]},"name":{"type":"string","description":"Lowercase kebab-case filename stem without `.md` (1-80 bytes, ASCII letters/digits/single hyphens; `memory` is reserved)."},"title":{"type":"string","description":"Single-line title without `[` or `]` (<= 200 bytes) for MEMORY.md (required for upsert)."},"description":{"type":"string","description":"One-line relevance hook (<= 512 bytes) for deciding when to read this memory (required for upsert)."},"memory_type":{"type":"string","description":"Memory category (required for upsert).","enum":["user","feedback","project","reference"]},"content":{"type":"string","description":"Durable Markdown body (<= 32 KiB; required for upsert)."},"why":{"type":"string","description":"Why this matters (<= 8 KiB; required for feedback and project)."},"how_to_apply":{"type":"string","description":"How future agents should apply it (<= 8 KiB; required for feedback and project)."}},"required":["operation","name"]}"#;

const READ_DESCRIPTION: &str = "Read a memory file by relative path (`MEMORY.md` or one flat `<name>.md` linked from the index) in the `project` (default) or `account` scope, optionally starting at a 1-indexed line offset and limiting returned lines (output over 80,000 bytes is truncated).";
const WRITE_DESCRIPTION: &str = "Create, update, or delete one durable memory immediately in `project` (default) or `account` scope (256 KiB per-store limit; `delete` uses only `name` and ignores extra fields). Check the target index first to update an existing memory instead of duplicating. Save corrections, positive confirmations, non-obvious constraints, negative results, and external references; never save transient task state, secrets, or unrequested sensitive personal data.";

/// 调用方会话在给定作用域下的记忆目录。
pub type RootOf = Arc<dyn Fn(&ToolExecution, &Path, MemoryScope) -> PathBuf + Send + Sync>;
/// 写入成功之后：刷新索引并通知后台整理调度。
pub type Written = Arc<dyn Fn(MemoryScope, PathBuf) -> BoxFuture<'static, ()> + Send + Sync>;

#[derive(Deserialize)]
struct ReadArgs {
    #[serde(default)]
    scope: MemoryScope,
    path: String,
    line_offset: Option<i64>,
    max_lines: Option<i64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Operation {
    Upsert,
    Delete,
}

#[derive(Deserialize)]
struct WriteArgs {
    #[serde(default)]
    scope: MemoryScope,
    operation: Operation,
    name: String,
    title: Option<String>,
    description: Option<String>,
    memory_type: Option<MemoryType>,
    content: Option<String>,
    why: Option<String>,
    how_to_apply: Option<String>,
}

fn required<T>(value: Option<T>, field: &str) -> Result<T, MemoryError> {
    value.ok_or_else(|| MemoryError(format!("upsert requires {field}")))
}

impl WriteArgs {
    fn into_request(self) -> Result<WriteMemoryRequest, MemoryError> {
        Ok(match self.operation {
            Operation::Delete => WriteMemoryRequest::Delete { name: self.name },
            Operation::Upsert => WriteMemoryRequest::Upsert {
                name: self.name,
                title: required(self.title, "title")?,
                description: required(self.description, "description")?,
                memory_type: required(self.memory_type, "memory_type")?,
                content: required(self.content, "content")?,
                why: self.why,
                how_to_apply: self.how_to_apply,
            },
        })
    }
}

/// 失败交给模型：记忆的错误是给模型看的说明，其余（读写文件失败等）带上原因链。0.12 抛的都是普通 Error
/// （`MemoryError` 也是），0.12 只给 HarnessError 记错误名与错误码，所以这里也不带。
fn failed(error: anyhow::Error) -> ToolResult {
    let message = match error.downcast_ref::<MemoryError>() {
        Some(error) => error.0.clone(),
        None => format!("{error:#}"),
    };
    ToolResult::error(&message)
}

fn invalid_args(detail: &str) -> ToolResult {
    ToolResult::failed(
        &format!("invalid arguments: {detail}"),
        "ToolArgsError",
        "INVALID_ARGS",
    )
}

/// 先按声明的参数 schema 校验入参，不合规时返回 `INVALID_ARGS`，再反序列化具体结构。
fn parse_validated<T: for<'de> Deserialize<'de>>(
    parameters: &str,
    arguments: &str,
) -> Result<T, ToolResult> {
    let schema: Value = serde_json::from_str(parameters).expect("valid schema");
    let value = ftai_agent::args::parse(arguments);
    let violations = ftai_agent::args::violations(&schema, &value);
    if !violations.is_empty() {
        return Err(invalid_args(&violations.join("; ")));
    }
    serde_json::from_value(value).map_err(|error| ToolResult::error(&error.to_string()))
}

struct ReadTool {
    store: Arc<MemoryStore>,
    root_of: RootOf,
}

impl ToolExecutor for ReadTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let store = self.store.clone();
        let root_of = self.root_of.clone();
        async move {
            let args: ReadArgs = match parse_validated(READ_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => return result,
            };
            let root = (root_of)(&exec, &cwd, args.scope);
            let request = ReadMemoryRequest {
                path: args.path,
                line_offset: args.line_offset.unwrap_or(1),
                max_lines: args.max_lines,
            };
            match store.read(root, request).await {
                Ok(result) => ToolResult::ok(serde_json::to_string(&result).expect("serializable")),
                Err(error) => failed(error),
            }
        }
        .boxed()
    }

    /// 只读，与相邻的并发安全调用一起跑（同 0.12 的 `isConcurrencySafe`）。
    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

struct WriteTool {
    store: Arc<MemoryStore>,
    root_of: RootOf,
    written: Written,
}

impl ToolExecutor for WriteTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let store = self.store.clone();
        let root_of = self.root_of.clone();
        let written = self.written.clone();
        async move {
            let args: WriteArgs = match parse_validated(WRITE_PARAMETERS, &exec.arguments) {
                Ok(args) => args,
                Err(result) => return result,
            };
            let scope = args.scope;
            let root = (root_of)(&exec, &cwd, scope);
            let outcome = async {
                let request = args.into_request()?;
                let result = store.write(root.clone(), request).await?;
                written(scope, root).await;
                Ok::<_, anyhow::Error>(result)
            }
            .await;
            match outcome {
                Ok(result) => ToolResult::ok(serde_json::to_string(&result).expect("serializable")),
                Err(error) => failed(error),
            }
        }
        .boxed()
    }
}

fn schema(name: &str, description: &str, parameters: &str) -> ToolSchema {
    ToolSchema {
        name: name.to_owned(),
        description: description.to_owned(),
        parameters: serde_json::from_str::<Value>(parameters).expect("valid schema"),
    }
}

/// 两个工具。
pub fn memory_tools(store: Arc<MemoryStore>, root_of: RootOf, written: Written) -> [Tool; 2] {
    [
        Tool {
            schema: schema(READ_TOOL, READ_DESCRIPTION, READ_PARAMETERS),
            executor: Arc::new(ReadTool {
                store: store.clone(),
                root_of: root_of.clone(),
            }),
            needs_approval: false,
        },
        Tool {
            schema: schema(WRITE_TOOL, WRITE_DESCRIPTION, WRITE_PARAMETERS),
            executor: Arc::new(WriteTool {
                store,
                root_of,
                written,
            }),
            needs_approval: false,
        },
    ]
}
