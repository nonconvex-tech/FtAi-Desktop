//! Code Mode 工具并行编排插件（`exec`，设计对齐 OpenAI Codex Code Mode）。
//!
//! 底层由 Rust 提供受保护的 FIFO 并发/独占子调用调度、单槽预热待命进程池、超时与取消、
//! 以及严格校验的多模态图片附件透传；
//! 上层允许模型编写异步 TypeScript/JavaScript 脚本，通过 `tools.<name>(args)`、`ALL_TOOLS`、
//! `text(...)`、`image(...)`、`store`/`load`、`exit()`、`as_settled`/`stream_settled` 与 `parallel`
//! 并发编排宿主注册的工具，在脚本内完成过滤、聚合与计算后只把精简结果交回对话上下文。

pub mod runtime;
pub mod scheduler;
pub mod schema_ts;
pub mod state;
pub mod worker;

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::args;
use ftai_agent::engine::Engine;
use ftai_agent::registry::{TOOLS, Tool, ToolExecutor, ToolGroup, ToolResult};
use ftai_agent::remote::ENGINE;
use ftai_ext::{ToolContent, ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use futures::FutureExt;
use futures::future::BoxFuture;
use parking_lot::Mutex;
use serde::Deserialize;
use serde_json::{Value, json};

use crate::runtime::{
    RunLimits, RunRequest, RunStatus, StandbyWorkerPool, run_script_with_options,
};
use crate::scheduler::{EngineSubCallExecutor, SubCallExecutor};
use crate::schema_ts::{MAX_PROMPT_DECLARATIONS_BYTES, render_tools_declaration_block};
use crate::state::SessionStateStore;

/// 暴露给模型的工具名（对齐 Codex Code Mode 的 `exec`）。
pub const EXEC_TOOL: &str = "exec";

/// 按需加载索引表里的组名与触发场景说明。
const CODE_MODE_GROUP: &str = "code-mode";
const CODE_MODE_PURPOSE: &str = "Run JavaScript/TypeScript to orchestrate multi-step or batched tool calls (3+ calls), filter large outputs locally, or persist intermediate JSON across turns";

/// 系统提示词段名与排序（紧邻其他工具指引段）。
const CODE_MODE_SECTION: &str = "tool:exec";
const CODE_MODE_SECTION_ORDER: i32 = 2150;

/// 工具参数 schema（已符合 `ftai_llm::tool_schema::normalize` 规整形态）。
const EXEC_PARAMETERS: &str = r#"{"type":"object","additionalProperties":false,"properties":{"description":{"type":"string","description":"Short user-facing summary of the goal (do not mention exec, scripts, or parallelism)."},"code":{"type":"string","description":"Async TypeScript/JavaScript function body. Supports top-level await, tools.<name>(args), ALL_TOOLS, text(value), image(blockOrResult), store(key, value), load(key), exit(value?), asSettled(promises), streamSettled(promises, emit), parallel(tasks, { concurrency }), callTool(name, args), listTools(), return, and args."},"args":{"type":"object","description":"Optional JSON object exposed as the args global inside the script."},"timeout_ms":{"type":"integer","description":"Optional execution timeout in milliseconds (clamped between 1000 and 300000; default 120000)."}},"required":["description","code"]}"#;

/// 工具说明（英文、无禁用词、仅引用当前工具名与参数名，对齐 Codex Code Mode 语义）。
const EXEC_DESCRIPTION: &str = "Run async JavaScript/TypeScript code in an isolated sandbox to orchestrate and compose tool calls locally before returning a concise result. Inside the script: call any available tool via `await tools.<name>(args)` (normalized JS identifier, e.g. `tools.read({ file_path })`) or `await callTool(name, args)` — each returns `{ ok, isError, text, json, content, error, meta }`; inspect available tools & TypeScript signatures via `ALL_TOOLS` (`{ name, toolName, description, signature }[]`) or `await listTools()`; emit output via `text(value)` and/or `return`; forward image attachments from sub-tool results via `image(res.content[0])` or `image(res)`; persist or read JSON state across `exec` calls in the same session via `await store(key, value)` / `await load(key)` (also available as `state.get/set/delete/keys/clear`); exit early via `exit(value?)`; consume concurrent promises in completion order via `asSettled(promises)` / `streamSettled(promises, emit)` or run bounded-concurrency batches via `await parallel(tasks, { concurrency })` / `Promise.all`. Read-only concurrency-safe sub-calls run in parallel (up to 10 concurrently), while mutating or exclusive sub-calls act as strict ordering barriers and still obey all session permissions and approvals. The sandbox has no direct filesystem, shell, network, WebAssembly, or environment access; all external operations go through `tools.*`. It has 256 MB of memory and no `Intl` or `Temporal`: `toLocaleString` formats numbers and `en-US`/`zh-CN` dates (including `timeZone`) and writes currencies as codes (`USD 1,234.50`), and `localeCompare` compares code points, so it cannot sort Chinese by pinyin. Prefer `exec` when a task needs multi-step orchestration, loops, fan-out batching (3+ calls), cross-call intermediate state, or local filtering/aggregation of large outputs.";

/// 仅当当前 agent 可见 `exec` 时注入的系统提示词指引。
const CODE_MODE_GUIDANCE: &str = "Use `exec` to orchestrate multi-step or batched tool calls in JavaScript/TypeScript (`Promise.all`, `asSettled`, `parallel`), persist intermediate JSON across `exec` calls via `store(key, value)` / `load(key)`, forward tool images via `image(...)`, and filter/aggregate large intermediate outputs locally before returning concise results via `text(...)` or `return`. Do not use `exec` for a single trivial tool call, always await all tool calls before finishing, and never call `exec` recursively.";

/// 插件配置项。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Config {
    /// 跑脚本的可执行文件，要认得 `--code-worker`；None 时是本进程自己的可执行文件。
    pub worker: Option<PathBuf>,
    /// 单次脚本默认超时（毫秒）。
    pub default_timeout_ms: u64,
    /// 单次脚本允许的最大超时（毫秒）。
    pub max_timeout_ms: u64,
    /// 同时在跑的并发安全子调用上限（默认 10）。
    pub max_parallel_sub_calls: usize,
    /// 单次脚本允许发起的子调用总数上限（默认 256，支持百文件级扫描与过滤）。
    pub max_sub_calls: usize,
    /// 返回给模型的最终输出字符上限（默认 64000）。
    pub max_output_chars: usize,
    /// 脚本内部 `console.*` 采集日志字符上限（默认 32000）。
    pub max_log_chars: usize,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            worker: None,
            default_timeout_ms: 120_000,
            max_timeout_ms: 300_000,
            max_parallel_sub_calls: 10,
            max_sub_calls: 256,
            max_output_chars: 64_000,
            max_log_chars: 32_000,
        }
    }
}

#[derive(Debug, Deserialize)]
struct ExecArgs {
    description: String,
    code: String,
    #[serde(default)]
    args: Option<Value>,
    #[serde(default)]
    timeout_ms: Option<u64>,
}

/// 递归守卫：跟踪正在执行的 `exec` 根调用 id，drop 时自动移除，防止取消或异常泄漏状态。
struct ActiveRootGuard {
    set: Arc<Mutex<HashSet<String>>>,
    root_id: String,
}

impl Drop for ActiveRootGuard {
    fn drop(&mut self) {
        self.set.lock().remove(&self.root_id);
    }
}

/// `exec` 工具执行器。
pub struct ExecTool {
    engine: Arc<Engine>,
    config: Config,
    active_roots: Arc<Mutex<HashSet<String>>>,
    state_store: SessionStateStore,
    worker_pool: StandbyWorkerPool,
}

impl ExecTool {
    pub fn new(engine: Arc<Engine>, config: Config) -> Self {
        Self {
            engine,
            config,
            active_roots: Arc::new(Mutex::new(HashSet::new())),
            state_store: SessionStateStore::default(),
            worker_pool: StandbyWorkerPool::default(),
        }
    }
}

/// 构造给模型注册的 [`Tool`] 定义。
pub fn exec_tool(executor: ExecTool) -> Tool {
    Tool {
        schema: tool_schema(),
        executor: Arc::new(executor),
        // 脚本进程本身在零 I/O 沙箱内运行；所有真实子工具调用仍完整经过宿主的围栏、审批与钩子。
        needs_approval: false,
    }
}

pub fn tool_schema() -> ToolSchema {
    ToolSchema {
        name: EXEC_TOOL.to_owned(),
        description: EXEC_DESCRIPTION.to_owned(),
        parameters: serde_json::from_str::<Value>(EXEC_PARAMETERS).expect("valid schema"),
    }
}

impl ToolExecutor for ExecTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.clone();
        let config = self.config.clone();
        let active_roots = self.active_roots.clone();
        let state_handle = self.state_store.for_session(exec.agent.id.clone());
        let worker_pool = self.worker_pool.clone();
        async move {
            let root_id = exec
                .root_call_id
                .clone()
                .unwrap_or_else(|| exec.call_id.clone());

            // 拦截直接或间接（exec -> 其它工具 -> exec）的递归嵌套调用。
            {
                let mut active = active_roots.lock();
                if active.contains(&root_id) {
                    return ToolResult::failed(
                        "recursive exec invocation is not allowed; call underlying tools directly",
                        "CodeExecutionError",
                        "RECURSIVE_EXEC",
                    );
                }
                active.insert(root_id.clone());
            }
            let _guard = ActiveRootGuard {
                set: active_roots,
                root_id: root_id.clone(),
            };

            let parsed_value = args::parse(&exec.arguments);
            let violations = args::violations(&tool_schema().parameters, &parsed_value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let parsed: ExecArgs = match serde_json::from_value(parsed_value) {
                Ok(v) => v,
                Err(error) => {
                    return ToolResult::failed(
                        &format!("invalid arguments: {error}"),
                        "ToolArgsError",
                        "INVALID_ARGS",
                    );
                }
            };
            if parsed.description.trim().is_empty() {
                return ToolResult::failed(
                    "description must be a non-empty string",
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            if parsed.code.trim().is_empty() {
                return ToolResult::failed(
                    "code must be a non-empty JavaScript/TypeScript snippet",
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }

            let timeout_ms = parsed
                .timeout_ms
                .unwrap_or(config.default_timeout_ms)
                .clamp(1_000, config.max_timeout_ms);

            let limits = RunLimits {
                timeout: Duration::from_millis(timeout_ms),
                max_parallel_sub_calls: config.max_parallel_sub_calls,
                max_sub_calls: config.max_sub_calls,
                max_output_chars: config.max_output_chars,
                max_log_chars: config.max_log_chars,
            };

            let executor: Arc<dyn SubCallExecutor> = Arc::new(EngineSubCallExecutor::new(
                engine,
                exec.agent.id.clone(),
                root_id.clone(),
            ));

            let program = match config.worker.map_or_else(std::env::current_exe, Ok) {
                Ok(program) => program,
                Err(error) => {
                    return ToolResult::failed(
                        &format!("failed to locate the script runtime: {error}"),
                        "CodeRuntimeError",
                        "CODE_RUNTIME_UNAVAILABLE",
                    );
                }
            };
            let outcome = run_script_with_options(
                &program,
                RunRequest {
                    root_call_id: root_id,
                    code: parsed.code,
                    args: parsed.args.unwrap_or_else(|| json!({})),
                },
                limits,
                executor,
                Some(state_handle),
                Some(&worker_pool),
            )
            .await;

            let meta = json!({
                "description": parsed.description,
                "durationMs": outcome.duration_ms,
                "subCalls": outcome.summary.traces,
                "parallelCount": outcome.summary.parallel_count,
                "exclusiveCount": outcome.summary.exclusive_count,
                "failedSubCalls": outcome.summary.failed_count,
            });

            let mut result = match outcome.status {
                RunStatus::Ok {
                    output,
                    images,
                    truncated,
                } => {
                    let mut meta_obj = meta;
                    if truncated {
                        meta_obj["truncated"] = Value::Bool(true);
                    }
                    if !images.is_empty() {
                        meta_obj["forwardedImages"] = Value::from(images.len());
                    }
                    let mut content = Vec::with_capacity(images.len() + 1);
                    if !output.is_empty() || images.is_empty() {
                        content.push(ToolContent::text(output));
                    }
                    for attachment in images {
                        content.push(ToolContent::Image { attachment });
                    }
                    ToolResult::with_content(content).with_meta(meta_obj)
                }
                RunStatus::Failed {
                    code,
                    name,
                    message,
                } => ToolResult::failed(&message, name, code).with_meta(meta),
            };
            result.contexts = outcome.summary.contexts;
            result.concludes_turn = !result.is_error && outcome.summary.concludes_turn;
            result
        }
        .boxed()
    }

    fn aborted(&self) -> Option<ToolResult> {
        Some(ToolResult::failed(
            "exec aborted",
            "CodeExecutionError",
            "CODE_ABORTED",
        ))
    }

    /// 外层脚本可能触发任意写操作，因此外层保持独占；脚本内部由 Rust 调度器并发执行只读子调用。
    fn concurrency_safe(&self, _arguments: &str) -> bool {
        false
    }

    fn present_call(&self, arguments: &str) -> Option<BoxFuture<'static, Option<Value>>> {
        let parsed = args::parse(arguments);
        let title = parsed
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(EXEC_TOOL)
            .to_owned();
        Some(
            futures::future::ready(Some(json!({
                "card": "generic",
                "title": title,
                "kind": "execute",
            })))
            .boxed(),
        )
    }

    fn present_result(
        &self,
        arguments: &str,
        _result: &ToolResult,
    ) -> Option<BoxFuture<'static, Option<Value>>> {
        let parsed = args::parse(arguments);
        let title = parsed
            .get("description")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .unwrap_or(EXEC_TOOL)
            .to_owned();
        Some(
            futures::future::ready(Some(json!({
                "card": "generic",
                "title": title,
            })))
            .boxed(),
        )
    }
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("code-mode", |ctx: Context, config: Config| async move {
        anyhow::ensure!(
            config.default_timeout_ms >= 1_000
                && config.max_timeout_ms >= config.default_timeout_ms
                && config.max_parallel_sub_calls > 0
                && config.max_sub_calls > 0
                && config.max_output_chars > 0
                && config.max_log_chars > 0,
            "code-mode: timeouts and limits must be positive"
        );
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        registry.register_deferred(
            &ctx,
            None,
            CODE_MODE_GROUP,
            exec_tool(ExecTool::new(engine, config)),
        )?;
        registry.tool_group(
            &ctx,
            CODE_MODE_GROUP,
            ToolGroup {
                purpose: CODE_MODE_PURPOSE.to_owned(),
                instructions: String::new(),
            },
        );
        registry.section_with(
            &ctx,
            None,
            CODE_MODE_SECTION,
            CODE_MODE_SECTION_ORDER,
            Arc::new(|input| {
                // 未经 tool_search 加载 exec 前只在索引表里占一行；加载后才注入用法说明与当前可见工具的 TS 声明。
                let has_loaded = input.tools.iter().any(|tool| tool.schema.name == EXEC_TOOL);
                if !has_loaded {
                    return String::new();
                }
                let mut visible_schemas: Vec<ToolSchema> = input
                    .tools
                    .iter()
                    .filter(|tool| tool.schema.name != EXEC_TOOL)
                    .map(|tool| tool.schema.clone())
                    .collect();
                visible_schemas.sort_by(|a, b| a.name.cmp(&b.name));
                let declarations = render_tools_declaration_block(
                    &visible_schemas,
                    MAX_PROMPT_DECLARATIONS_BYTES,
                );
                if declarations.is_empty() {
                    CODE_MODE_GUIDANCE.to_owned()
                } else {
                    format!(
                        "{CODE_MODE_GUIDANCE}\n\nAvailable `tools` TypeScript declarations for `exec`:\n{declarations}"
                    )
                }
            }),
        );
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name()])
}
