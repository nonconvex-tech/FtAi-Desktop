//! 受限的 TypeScript/JavaScript 工作进程运行器（底层由 Rust 管理进程生命周期、待命预热池、NDJSON 协议、并发调度、超时与取消）。
//!
//! 安全边界：
//! 1. 子进程经 `env_clear()` 清空环境变量，只注入 `ELECTRON_RUN_AS_NODE=1`、宿主孤儿回收标识 `FTAI_HOST_PID`
//!    （Windows 上保留系统 DLL 所需的最小变量），绝不把宿主凭据、API Key 或代理密码带入脚本进程；
//! 2. 启用 Node 原生 `--permission`（零文件/子进程/worker 权限）、V8 `--disallow-code-generation-from-strings`
//!    （进程级禁止 `eval` / `new Function`）与 `--experimental-vm-modules`（使 `vm.Script` 的
//!    `importModuleDynamically` 回调生效并抛出 VM realm 错误，避免 Node 抛出宿主 realm 的 `TypeError`），
//!    配合 `--max-old-space-size=256` 约束堆内存；
//! 3. 每次 `exec` 都占用一个独立进程并在结束时强杀回收（100% OS 级进程隔离、绝不复用脏进程）；
//!    待命池仅预先启动 1 个空闲干净进程以消除连续调用时的冷启动延迟，闲置超期或插件析构时自动回收；
//! 4. 所有在跑子调用以内联 `FuturesUnordered` 归属当前执行 future，一旦超时或外层轮次取消（future 被 drop），
//!    立即同步丢弃全部在跑子调用（保证审批撤卡与 `approval/decided` 严格落在轮次结束之前）并随 `kill_on_drop(true)` 强杀子进程；
//! 5. 多模态图片透传（`image(...)`）严格校验仅放行本次执行期间子调用真实返回过的 `ImageRef`，禁止伪造任意附件 ID。

use std::any::Any;
use std::collections::{HashMap, HashSet};
use std::future::Future;
use std::panic::AssertUnwindSafe;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use ftai_agent::registry::ToolResult;
use ftai_ext::{ImageRef, ToolContent, ToolExecutionMode};
use futures::stream::FuturesUnordered;
use futures::{FutureExt, StreamExt};
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::mpsc;
use tokio::task::JoinHandle;

use crate::scheduler::{DispatchSummary, SubCallExecutor, SubCallQueue, serialize_tool_outcome};
use crate::schema_ts::{normalize_code_mode_identifier, render_tool_signature};
use crate::state::{SessionStateHandle, SessionStateStore, StateAction};

/// 嵌入的零依赖 TypeScript worker 脚本。通过 `-e` 传入，配合 `--permission` 无需授予任何磁盘读权限。
const WORKER_SCRIPT: &str = include_str!("worker.cjs");

/// 单条 worker stdout JSON-RPC 帧的字节上限（4 MiB），防止恶意或异常脚本撑爆宿主内存。
const MAX_RPC_LINE_BYTES: usize = 4 * 1024 * 1024;

/// 收集 worker stderr 诊断文本的上限（16 KiB）。
const MAX_STDERR_BYTES: usize = 16 * 1024;

/// 进程退出后排干 stderr 诊断读取任务的安全上限。
const STDERR_DRAIN_TIMEOUT: Duration = Duration::from_millis(500);

/// 预热待命 worker 的最大闲置存活时间（超时自动回收，避免后台长留空闲 Node 进程）。
const STANDBY_MAX_AGE: Duration = Duration::from_secs(120);

/// 单次 `exec` 允许透传的最大图片数。
const MAX_FORWARDED_IMAGES: usize = 16;

/// 宿主孤儿进程回收环境变量名（与 `ftai_host::HOST_PID_ENV` 保持一致）。
const HOST_PID_ENV: &str = "FTAI_HOST_PID";

struct StandbyEntry {
    generation: u64,
    node_bin: PathBuf,
    spawned_at: Instant,
    child: Child,
}

#[derive(Default)]
struct StandbyInner {
    next_generation: u64,
    slot: Option<StandbyEntry>,
}

/// 轻量级单槽待命预热池：每次 `exec` 用完即销毁进程，但提前在后台备好 1 个全新的干净待命进程，
/// 使连续 `exec` 调用获得接近 0ms 的冷启动延迟，同时保持 100% OS 进程级隔离。
#[derive(Clone, Default)]
pub struct StandbyWorkerPool {
    inner: Arc<Mutex<StandbyInner>>,
}

impl StandbyWorkerPool {
    /// 优先取出与 `node_bin` 匹配且仍在存活有效期内的预热进程；没有则现场拉起。
    pub fn take_or_spawn(&self, node_bin: &Path) -> std::io::Result<Child> {
        let candidate = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            match guard.slot.take() {
                Some(entry)
                    if entry.node_bin == node_bin
                        && entry.spawned_at.elapsed() < STANDBY_MAX_AGE =>
                {
                    Some(entry.child)
                }
                Some(entry) => {
                    // 过期或不匹配的旧待命进程直接 drop（kill_on_drop 会立即清理）。
                    drop(entry);
                    None
                }
                None => None,
            }
        };

        if let Some(mut child) = candidate
            && matches!(child.try_wait(), Ok(None))
        {
            return Ok(child);
        }
        spawn_worker_process(node_bin)
    }

    /// 槽位为空时拉起 1 个新的待命进程，并挂一个超时自动回收任务。
    pub fn prewarm(&self, node_bin: PathBuf) {
        let should_spawn = {
            let guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            guard.slot.is_none()
        };
        if !should_spawn {
            return;
        }
        let Ok(child) = spawn_worker_process(&node_bin) else {
            return;
        };
        let generation = {
            let mut guard = self
                .inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard.slot.is_some() {
                drop(child);
                return;
            }
            guard.next_generation = guard.next_generation.wrapping_add(1);
            let generation = guard.next_generation;
            guard.slot = Some(StandbyEntry {
                generation,
                node_bin,
                spawned_at: Instant::now(),
                child,
            });
            generation
        };
        let weak = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            tokio::time::sleep(STANDBY_MAX_AGE).await;
            let Some(inner) = weak.upgrade() else {
                return;
            };
            let mut guard = inner
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if guard
                .slot
                .as_ref()
                .is_some_and(|entry| entry.generation == generation)
            {
                guard.slot = None;
            }
        });
    }

    /// 供测试检查当前是否持有待命进程。
    pub fn has_standby(&self) -> bool {
        self.inner
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .slot
            .is_some()
    }
}

fn spawn_worker_process(node_bin: &Path) -> std::io::Result<Child> {
    let mut command = Command::new(node_bin);
    command
        .env_clear()
        .env("ELECTRON_RUN_AS_NODE", "1")
        .arg("--permission")
        .arg("--disallow-code-generation-from-strings")
        .arg("--experimental-vm-modules")
        .arg("--no-warnings")
        .arg("--max-old-space-size=256")
        .arg("-e")
        .arg(WORKER_SCRIPT)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    // 保留宿主孤儿回收标识（不含任何凭据），宿主异常退出时桌面端仍可识别并回收残留工作进程。
    if let Some(host_pid) = std::env::var_os(HOST_PID_ENV).filter(|v| !v.is_empty()) {
        command.env(HOST_PID_ENV, host_pid);
    }

    // Windows 进程加载系统 DLL 需要最小环境键，避免清空后启动失败。
    #[cfg(windows)]
    for key in ["SystemRoot", "WINDIR", "COMSPEC"] {
        if let Some(value) = std::env::var_os(key) {
            command.env(key, value);
        }
    }

    command.spawn()
}

/// 包装后台 `JoinHandle`，在 future 被取消丢弃时自动 abort，避免 I/O 任务泄漏；正常收尾时可显式 `take` 等待完成。
struct AbortOnDrop<T>(Option<JoinHandle<T>>);

impl<T> AbortOnDrop<T> {
    fn new(handle: JoinHandle<T>) -> Self {
        Self(Some(handle))
    }

    fn take(&mut self) -> Option<JoinHandle<T>> {
        self.0.take()
    }

    fn abort(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

/// 脚本执行的限额与配置。
#[derive(Debug, Clone)]
pub struct RunLimits {
    pub timeout: Duration,
    pub max_parallel_sub_calls: usize,
    pub max_sub_calls: usize,
    pub max_output_chars: usize,
    pub max_log_chars: usize,
}

/// 一次脚本执行的输入。
#[derive(Debug, Clone)]
pub struct RunRequest {
    pub root_call_id: String,
    pub code: String,
    pub args: Value,
}

/// 脚本运行结果（成功或带结构化错误码的失败），均附带子调用调度汇总。
#[derive(Debug)]
pub struct RunOutcome {
    pub status: RunStatus,
    pub duration_ms: u64,
    pub summary: DispatchSummary,
}

#[derive(Debug)]
pub enum RunStatus {
    Ok {
        output: String,
        images: Vec<ImageRef>,
        truncated: bool,
    },
    Failed {
        code: &'static str,
        name: &'static str,
        message: String,
    },
}

/// worker 发回宿主的 NDJSON 消息。
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum WorkerMessage {
    ListTools {
        id: u64,
    },
    ToolCall {
        id: u64,
        name: String,
        arguments: String,
    },
    StateOp {
        id: u64,
        #[serde(flatten)]
        action: StateAction,
    },
    Done {
        ok: bool,
        #[serde(default, rename = "hasValue")]
        has_value: bool,
        #[serde(default, rename = "valueText")]
        value_text: String,
        #[serde(default, rename = "valueTruncated")]
        value_truncated: bool,
        #[serde(default, rename = "emittedText")]
        emitted_text: String,
        #[serde(default, rename = "emittedTextTruncated")]
        emitted_text_truncated: bool,
        #[serde(default)]
        images: Vec<String>,
        #[serde(default)]
        logs: String,
        #[serde(default, rename = "logsTruncated")]
        logs_truncated: bool,
        #[serde(default)]
        error: Option<WorkerError>,
    },
}

#[derive(Debug, Deserialize)]
struct WorkerError {
    kind: String,
    #[serde(default)]
    name: String,
    message: String,
    #[serde(default)]
    code: Option<String>,
}

struct CompletedSubCall {
    rpc_id: u64,
    call_id: String,
    name: String,
    mode: ToolExecutionMode,
    duration_ms: u64,
    outcome: anyhow::Result<ToolResult>,
}

type SubCallFuture = Pin<Box<dyn Future<Output = CompletedSubCall> + Send>>;

#[derive(Debug)]
enum LineError {
    TooLarge,
    Io(std::io::Error),
}

/// 解析可执行文件绝对路径，确保 `env_clear()` 清空 `PATH` 后仍能可靠定位 `node`。
pub fn resolve_node_executable(configured: Option<&Path>) -> PathBuf {
    if let Some(path) = configured
        && !path.as_os_str().is_empty()
    {
        return path.to_path_buf();
    }
    if let Some(env_path) = std::env::var_os("FTAI_NODE_EXECUTABLE")
        && !env_path.is_empty()
    {
        return PathBuf::from(env_path);
    }
    let binary_name = if cfg!(windows) { "node.exe" } else { "node" };
    if let Some(path_var) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path_var) {
            let candidate = dir.join(binary_name);
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    PathBuf::from(binary_name)
}

/// 执行一段 TypeScript/JS 编排脚本，并经由 `executor` 桥接宿主工具（使用单次临时状态存储）。
pub async fn run_script(
    node_path: Option<&Path>,
    request: RunRequest,
    limits: RunLimits,
    executor: Arc<dyn SubCallExecutor>,
) -> RunOutcome {
    run_script_with_options(node_path, request, limits, executor, None, None).await
}

/// 执行一段 TypeScript/JS 编排脚本，并挂载可选的会话级跨调用状态句柄。
pub async fn run_script_with_state(
    node_path: Option<&Path>,
    request: RunRequest,
    limits: RunLimits,
    executor: Arc<dyn SubCallExecutor>,
    state: Option<SessionStateHandle>,
) -> RunOutcome {
    run_script_with_options(node_path, request, limits, executor, state, None).await
}

/// 执行一段 TypeScript/JS 编排脚本，支持挂载会话级状态句柄与待命预热工作进程池。
pub async fn run_script_with_options(
    node_path: Option<&Path>,
    request: RunRequest,
    limits: RunLimits,
    executor: Arc<dyn SubCallExecutor>,
    state: Option<SessionStateHandle>,
    pool: Option<&StandbyWorkerPool>,
) -> RunOutcome {
    let state = state.unwrap_or_else(|| SessionStateStore::default().for_session("ephemeral"));
    let started = Instant::now();
    let timeout = limits.timeout;
    let node_bin = resolve_node_executable(node_path);

    let spawn_result = match pool {
        Some(pool) => pool.take_or_spawn(&node_bin),
        None => spawn_worker_process(&node_bin),
    };
    let mut child = match spawn_result {
        Ok(child) => child,
        Err(error) => {
            return RunOutcome {
                status: RunStatus::Failed {
                    code: "CODE_RUNTIME_UNAVAILABLE",
                    name: "CodeRuntimeError",
                    message: format!(
                        "failed to start JavaScript/TypeScript runtime ({}): {error}",
                        node_bin.display()
                    ),
                },
                duration_ms: started.elapsed().as_millis() as u64,
                summary: DispatchSummary::default(),
            };
        }
    };

    // 取出进程后立刻在后台补齐下一个干净待命进程，使下一次 exec 享有 ~0ms 启动延迟。
    if let Some(pool) = pool {
        pool.prewarm(node_bin);
    }

    let stdin = child.stdin.take().expect("piped stdin");
    let stdout = child.stdout.take().expect("piped stdout");
    let stderr = child.stderr.take().expect("piped stderr");

    let (stdin_tx, mut stdin_rx) = mpsc::unbounded_channel::<String>();

    // 独立托管 stdin/stderr I/O 任务：future 被取消 drop 时自动 abort；正常退出时可显式排干 stderr 避免丢失诊断。
    let mut stdin_task = AbortOnDrop::new(tokio::spawn(async move {
        let mut writer = stdin;
        while let Some(line) = stdin_rx.recv().await {
            if writer.write_all(line.as_bytes()).await.is_err() {
                break;
            }
            if writer.write_all(b"\n").await.is_err() {
                break;
            }
            if writer.flush().await.is_err() {
                break;
            }
        }
    }));
    let mut stderr_task = AbortOnDrop::new(tokio::spawn(async move {
        let mut reader = stderr.take(MAX_STDERR_BYTES as u64);
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf).await;
        buf
    }));

    // 预载当前会话可见工具目录（供脚本内 `ALL_TOOLS` 零 RPC 读取与归一化工具名映射）。
    let preloaded_tools: Vec<Value> = executor
        .list_tools()
        .into_iter()
        .map(|schema| {
            let signature = render_tool_signature(&schema);
            let ident = normalize_code_mode_identifier(&schema.name);
            json!({
                "name": ident,
                "toolName": schema.name,
                "description": schema.description,
                "signature": signature,
            })
        })
        .collect();

    // 发送初始脚本载荷
    let init_line = json!({
        "type": "run",
        "code": request.code,
        "args": request.args,
        "tools": preloaded_tools,
        "maxLogChars": limits.max_log_chars,
        "maxOutputChars": limits.max_output_chars,
        "maxParallel": limits.max_parallel_sub_calls,
    })
    .to_string();
    if stdin_tx.send(init_line).is_err() {
        let _ = child.kill().await;
        return RunOutcome {
            status: RunStatus::Failed {
                code: "CODE_RUNTIME_ERROR",
                name: "CodeRuntimeError",
                message: "failed to send script payload to worker".to_owned(),
            },
            duration_ms: started.elapsed().as_millis() as u64,
            summary: DispatchSummary::default(),
        };
    }

    let mut queue = SubCallQueue::new(
        request.root_call_id,
        limits.max_parallel_sub_calls,
        limits.max_sub_calls,
    );
    // 内联持有全部在跑子调用 future：外层轮次取消 drop 本 future 时同步触发每个子调用的 Drop（审批撤卡、审计闭合）。
    let mut in_flight: FuturesUnordered<SubCallFuture> = FuturesUnordered::new();
    let mut stdout_reader = BufReader::new(stdout);

    let drive = drive_worker(
        &mut stdout_reader,
        &stdin_tx,
        &mut queue,
        &mut in_flight,
        &executor,
        &state,
        &limits,
    );

    let status = match tokio::time::timeout(timeout, drive).await {
        Ok(status) => status,
        Err(_) => RunStatus::Failed {
            code: "CODE_TIMEOUT",
            name: "ToolTimeoutError",
            message: format!("exec timed out after {}ms", timeout.as_millis()),
        },
    };

    // 无论成功、失败或超时，立即同步丢弃全部未 await 的子调用并回收子进程。
    drop(in_flight);
    drop(stdin_tx);
    let _ = child.kill().await;
    let _ = child.wait().await;
    stdin_task.abort();

    // 如果 worker 异常退出，先排干 stderr 读取任务再拼入诊断文本，避免竞态丢弃 stderr。
    let status = match status {
        RunStatus::Failed {
            code: "CODE_WORKER_EXITED",
            name,
            message,
        } => {
            let stderr_bytes = match stderr_task.take() {
                Some(handle) => match tokio::time::timeout(STDERR_DRAIN_TIMEOUT, handle).await {
                    Ok(Ok(bytes)) => bytes,
                    _ => Vec::new(),
                },
                None => Vec::new(),
            };
            let stderr_text = String::from_utf8_lossy(&stderr_bytes).trim().to_owned();
            let detail = if stderr_text.is_empty() {
                message
            } else {
                format!("{message}: {stderr_text}")
            };
            RunStatus::Failed {
                code: "CODE_WORKER_EXITED",
                name,
                message: detail,
            }
        }
        other => {
            stderr_task.abort();
            other
        }
    };

    RunOutcome {
        status,
        duration_ms: started.elapsed().as_millis() as u64,
        summary: queue.into_summary(),
    }
}

async fn drive_worker(
    stdout_reader: &mut BufReader<tokio::process::ChildStdout>,
    stdin_tx: &mpsc::UnboundedSender<String>,
    queue: &mut SubCallQueue,
    in_flight: &mut FuturesUnordered<SubCallFuture>,
    executor: &Arc<dyn SubCallExecutor>,
    state: &SessionStateHandle,
    limits: &RunLimits,
) -> RunStatus {
    // 跨 select 轮次保留未读完的半行缓冲，保证超过 BufReader 8KiB 块大小的消息在并发子调用完成时不被截断。
    let mut line_buf = Vec::new();
    // 仅允许脚本通过 `image(...)` 透传本次 exec 期间子调用真实返回过的图片附件，防止伪造附件 ID。
    let mut seen_images: HashMap<String, ImageRef> = HashMap::new();

    loop {
        // 先尽量从队头放行满足并发/独占约束的子调用。
        for call in queue.pop_ready() {
            let exec = executor.clone();
            let started = Instant::now();
            in_flight.push(Box::pin(async move {
                let raw = AssertUnwindSafe(exec.execute(
                    call.sub_call_id.clone(),
                    call.name.clone(),
                    call.arguments,
                ))
                .catch_unwind()
                .await;
                let outcome = match raw {
                    Ok(res) => res,
                    Err(payload) => Err(anyhow::anyhow!(
                        "sub-tool `{}` panicked: {}",
                        call.name,
                        panic_message(&payload)
                    )),
                };
                CompletedSubCall {
                    rpc_id: call.rpc_id,
                    call_id: call.sub_call_id,
                    name: call.name,
                    mode: call.mode,
                    duration_ms: started.elapsed().as_millis() as u64,
                    outcome,
                }
            }));
        }

        tokio::select! {
            line = read_bounded_line(stdout_reader, &mut line_buf, MAX_RPC_LINE_BYTES) => {
                match line {
                    Ok(None) => {
                        return RunStatus::Failed {
                            code: "CODE_WORKER_EXITED",
                            name: "CodeRuntimeError",
                            message: "exec worker exited before returning a result".to_owned(),
                        };
                    }
                    Ok(Some(raw)) => {
                        let msg: WorkerMessage = match serde_json::from_str(&raw) {
                            Ok(msg) => msg,
                            Err(error) => {
                                return RunStatus::Failed {
                                    code: "CODE_PROTOCOL_ERROR",
                                    name: "CodeRuntimeError",
                                    message: format!("malformed worker message: {error}"),
                                };
                            }
                        };
                        match msg {
                            WorkerMessage::ListTools { id } => {
                                let tools: Vec<Value> = executor
                                    .list_tools()
                                    .into_iter()
                                    .map(|schema| {
                                        let signature = render_tool_signature(&schema);
                                        let ident = normalize_code_mode_identifier(&schema.name);
                                        json!({
                                            "name": schema.name,
                                            "globalName": ident,
                                            "description": schema.description,
                                            "signature": signature,
                                            "parameters": schema.parameters,
                                        })
                                    })
                                    .collect();
                                let reply = json!({
                                    "type": "reply",
                                    "id": id,
                                    "ok": true,
                                    "result": tools,
                                })
                                .to_string();
                                let _ = stdin_tx.send(reply);
                            }
                            WorkerMessage::ToolCall { id, name, arguments } => {
                                let mode = executor.classify(&name, &arguments).await;
                                if let Err(rejected) = queue.enqueue(id, name, arguments, mode) {
                                    let reply = json!({
                                        "type": "reply",
                                        "id": id,
                                        "ok": false,
                                        "code": rejected.code(),
                                        "error": rejected.message(),
                                    })
                                    .to_string();
                                    let _ = stdin_tx.send(reply);
                                }
                            }
                            WorkerMessage::StateOp { id, action } => {
                                let reply = match state.apply(action) {
                                    Ok(result) => json!({
                                        "type": "reply",
                                        "id": id,
                                        "ok": true,
                                        "result": result,
                                    }),
                                    Err(err) => json!({
                                        "type": "reply",
                                        "id": id,
                                        "ok": false,
                                        "code": err.code,
                                        "error": err.message,
                                    }),
                                }
                                .to_string();
                                let _ = stdin_tx.send(reply);
                            }
                            WorkerMessage::Done {
                                ok,
                                has_value,
                                value_text,
                                value_truncated,
                                emitted_text,
                                emitted_text_truncated,
                                images,
                                logs,
                                logs_truncated,
                                error,
                            } => {
                                let forwarded_images = resolve_forwarded_images(&images, &seen_images);
                                return format_done(
                                    ok,
                                    has_value,
                                    value_text,
                                    value_truncated,
                                    emitted_text,
                                    emitted_text_truncated,
                                    forwarded_images,
                                    logs,
                                    logs_truncated,
                                    error,
                                    limits.max_output_chars,
                                );
                            }
                        }
                    }
                    Err(LineError::TooLarge) => {
                        return RunStatus::Failed {
                            code: "CODE_OUTPUT_TOO_LARGE",
                            name: "CodeExecutionError",
                            message: format!(
                                "script RPC message exceeded the {} MiB frame limit; aggregate or filter data inside the script",
                                MAX_RPC_LINE_BYTES / (1024 * 1024)
                            ),
                        };
                    }
                    Err(LineError::Io(error)) => {
                        return RunStatus::Failed {
                            code: "CODE_RUNTIME_ERROR",
                            name: "CodeRuntimeError",
                            message: format!("failed to read worker stdout: {error}"),
                        };
                    }
                }
            }
            Some(done) = in_flight.next(), if !in_flight.is_empty() => {
                match &done.outcome {
                    Ok(result) => {
                        for block in &result.content {
                            if let ToolContent::Image { attachment } = block {
                                seen_images
                                    .entry(attachment.attachment_id.clone())
                                    .or_insert_with(|| attachment.clone());
                            }
                        }
                        queue.on_finished(
                            done.call_id,
                            done.name,
                            done.mode,
                            done.duration_ms,
                            Some(result),
                        );
                        let payload = serialize_tool_outcome(result);
                        let reply = json!({
                            "type": "reply",
                            "id": done.rpc_id,
                            "ok": true,
                            "result": payload,
                        })
                        .to_string();
                        let _ = stdin_tx.send(reply);
                    }
                    Err(error) => {
                        queue.on_finished(
                            done.call_id,
                            done.name,
                            done.mode,
                            done.duration_ms,
                            None,
                        );
                        let reply = json!({
                            "type": "reply",
                            "id": done.rpc_id,
                            "ok": false,
                            "code": "SUB_CALL_FAILED",
                            "error": format!("{error:#}"),
                        })
                        .to_string();
                        let _ = stdin_tx.send(reply);
                    }
                }
            }
        }
    }
}

fn resolve_forwarded_images(
    requested_ids: &[String],
    seen_images: &HashMap<String, ImageRef>,
) -> Vec<ImageRef> {
    let mut dedup = HashSet::new();
    let mut out = Vec::new();
    for id in requested_ids {
        if out.len() >= MAX_FORWARDED_IMAGES {
            break;
        }
        if !dedup.insert(id.as_str()) {
            continue;
        }
        if let Some(image_ref) = seen_images.get(id) {
            out.push(image_ref.clone());
        }
    }
    out
}

fn panic_message(payload: &(dyn Any + Send)) -> String {
    if let Some(s) = payload.downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = payload.downcast_ref::<String>() {
        s.clone()
    } else {
        "unknown panic payload".to_owned()
    }
}

/// 按字节上限读取单行 NDJSON 到调用方持有的 `buf` 中（取消安全），超限时立刻报错避免分配超大缓冲。
async fn read_bounded_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    buf: &mut Vec<u8>,
    max_bytes: usize,
) -> Result<Option<String>, LineError> {
    loop {
        let available = reader.fill_buf().await.map_err(LineError::Io)?;
        if available.is_empty() {
            if buf.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(pos) = available.iter().position(|&b| b == b'\n') {
            if buf.len() + pos > max_bytes {
                buf.clear();
                return Err(LineError::TooLarge);
            }
            buf.extend_from_slice(&available[..pos]);
            reader.consume(pos + 1);
            break;
        }
        if buf.len() + available.len() > max_bytes {
            buf.clear();
            return Err(LineError::TooLarge);
        }
        buf.extend_from_slice(available);
        let consumed = available.len();
        reader.consume(consumed);
    }
    if buf.last() == Some(&b'\r') {
        buf.pop();
    }
    let line = String::from_utf8_lossy(buf).into_owned();
    buf.clear();
    Ok(Some(line))
}

#[allow(clippy::too_many_arguments)]
fn format_done(
    ok: bool,
    has_value: bool,
    value_text: String,
    value_truncated: bool,
    emitted_text: String,
    emitted_text_truncated: bool,
    images: Vec<ImageRef>,
    logs: String,
    logs_truncated: bool,
    error: Option<WorkerError>,
    max_output_chars: usize,
) -> RunStatus {
    let mut log_block = logs;
    if logs_truncated {
        log_block.push_str("\n...[logs truncated]");
    }

    if !ok {
        let err = error.unwrap_or(WorkerError {
            kind: "runtime".into(),
            name: "Error".into(),
            message: "script execution failed".into(),
            code: None,
        });
        let (code, name) = match err.kind.as_str() {
            "syntax" => ("CODE_SYNTAX_ERROR", "CodeSyntaxError"),
            _ => match err.code.as_deref() {
                Some("RECURSIVE_EXEC") => ("RECURSIVE_EXEC", "CodeExecutionError"),
                Some("MAX_SUB_CALLS_EXCEEDED") => ("MAX_SUB_CALLS_EXCEEDED", "CodeExecutionError"),
                _ => ("CODE_RUNTIME_ERROR", "CodeExecutionError"),
            },
        };
        let header = if err.name.is_empty() || err.message.starts_with(&err.name) {
            err.message
        } else {
            format!("{}: {}", err.name, err.message)
        };
        let combined = if log_block.is_empty() {
            header
        } else {
            format!("{header}\n\n[logs]\n{log_block}")
        };
        let (message, _) = truncate_chars(&combined, max_output_chars);
        return RunStatus::Failed {
            code,
            name,
            message,
        };
    }

    let primary = match (!emitted_text.is_empty(), has_value) {
        (false, false) => String::new(),
        (true, false) => emitted_text,
        (false, true) => value_text,
        (true, true) => format!("{emitted_text}\n\n{value_text}"),
    };

    let raw = match (!log_block.is_empty(), !primary.is_empty()) {
        (false, false) => {
            if images.is_empty() {
                "(no output)".to_owned()
            } else {
                String::new()
            }
        }
        (false, true) => primary,
        (true, false) => log_block,
        (true, true) => format!("[logs]\n{log_block}\n\n[result]\n{primary}"),
    };

    let (mut output, truncated_by_host) = truncate_chars(&raw, max_output_chars);
    let truncated = truncated_by_host || value_truncated || emitted_text_truncated;
    if (value_truncated || emitted_text_truncated) && !truncated_by_host {
        output.push_str(&format!(
            "\n...[output truncated at {max_output_chars} chars]"
        ));
    }
    RunStatus::Ok {
        output,
        images,
        truncated,
    }
}

/// 按字符数截断字符串，保证始终落在合法 UTF-8 字符边界。
fn truncate_chars(text: &str, max_chars: usize) -> (String, bool) {
    let mut chars = text.char_indices();
    match chars.nth(max_chars) {
        None => (text.to_owned(), false),
        Some((byte_idx, _)) => {
            let mut out = text[..byte_idx].to_owned();
            out.push_str(&format!("\n...[output truncated at {max_chars} chars]"));
            (out, true)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncWriteExt;

    #[tokio::test]
    async fn read_bounded_line_is_cancel_safe_across_partial_chunks() {
        let (mut writer, reader) = tokio::io::duplex(64);
        let mut reader = BufReader::with_capacity(16, reader);
        let mut line_buf = Vec::new();
        let (tx, mut rx) = tokio::sync::oneshot::channel::<()>();

        // 先写入前 32 字节（超过 16 字节 BufReader 容量但没有换行），迫使第一次读取被 select 取消。
        let first = "a".repeat(32);
        let second = "b".repeat(32);
        writer.write_all(first.as_bytes()).await.unwrap();
        let _ = tx.send(());

        tokio::select! {
            biased;
            _ = read_bounded_line(&mut reader, &mut line_buf, 1024) => {
                panic!("line is incomplete and should not finish before newline");
            }
            _ = &mut rx => {}
        }
        assert!(
            !line_buf.is_empty(),
            "partial bytes must remain in caller buffer after select cancellation"
        );

        writer
            .write_all(format!("{second}\n").as_bytes())
            .await
            .unwrap();
        let full = read_bounded_line(&mut reader, &mut line_buf, 1024)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(full, format!("{first}{second}"));
        assert!(line_buf.is_empty());
    }
}
