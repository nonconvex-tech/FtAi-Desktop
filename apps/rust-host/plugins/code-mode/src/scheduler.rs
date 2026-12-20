//! 受保护的并发/独占子工具调用调度器。
//!
//! 参照 Programmatic Tool Calling 管线约束，按脚本提交顺序（FIFO）调度全部子调用：
//! - 标记为 `Parallel`（并发安全）的调用在无独占调用运行时可并发执行，上限为 `max_parallel`；
//! - 标记为 `Exclusive`（非并发安全或未知工具）的调用作为严格顺序屏障：必须等此前在跑的
//!   全部并发调用结束才开始，且在自身结算前阻塞后续所有调用；
//! - 禁止递归调用 `exec`，并限制单次脚本的最大子调用次数以防止死循环滥用；
//! - 汇总子调用产出的 `additionalContexts` 与 `concludes_turn` 标记交还外层结果。

use std::collections::VecDeque;
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::engine::Engine;
use ftai_agent::registry::ToolResult;
use ftai_agent::turn::execute_tool;
use ftai_ext::{ToolExecuteInput, ToolExecutionMode, ToolSchema};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::Serialize;
use serde_json::{Map, Value, json};

use crate::EXEC_TOOL;

/// 暴露给前端透明渲染的子调用插件事件（`ignorable: true`，模型不可见、不影响历史协议与上下文 token）。
pub const SUB_CALL_RECORD: &str = "plugin:code-mode/sub-call";
pub const SUB_RESULT_RECORD: &str = "plugin:code-mode/sub-result";
/// 单条子调用展示内容落盘上限（与 `tool_hooks::MAX_VIEW_BYTES` 同量级，避免百文件扫描撑爆会话日志）。
const MAX_DISPLAY_CONTENT_BYTES: usize = 64 * 1024;
/// 查询异步 `isConcurrencySafe`（TS 插件函数形式）时的时限；超时按独占处理（fail-closed）。
const CLASSIFY_TIMEOUT: Duration = Duration::from_secs(2);

/// 供脚本运行时调用的宿主工具执行抽象；真实环境由 [`EngineSubCallExecutor`] 实现，测试可用内存替身验证并发与屏障。
pub trait SubCallExecutor: Send + Sync {
    /// 返回当前会话可见的全部工具定义（不含 `exec` 自身）。
    fn list_tools(&self) -> Vec<ToolSchema>;

    /// 判定某次工具调用是否允许并发执行。未知工具或查询失败一律返回 `Exclusive`。
    fn classify(&self, name: &str, arguments: &str) -> BoxFuture<'static, ToolExecutionMode>;

    /// 通过宿主完整管线执行一次子调用（含沙箱围栏、审批、钩子、溢出截断与结算）。
    fn execute(
        &self,
        call_id: String,
        name: String,
        arguments: String,
    ) -> BoxFuture<'static, anyhow::Result<ToolResult>>;
}

/// 基于真实 `ftai_agent::engine::Engine` 的子调用执行器。
pub struct EngineSubCallExecutor {
    engine: Arc<Engine>,
    session_id: String,
    root_call_id: String,
}

impl EngineSubCallExecutor {
    pub fn new(engine: Arc<Engine>, session_id: String, root_call_id: String) -> Self {
        Self {
            engine,
            session_id,
            root_call_id,
        }
    }
}

impl SubCallExecutor for EngineSubCallExecutor {
    fn list_tools(&self) -> Vec<ToolSchema> {
        let toolset = self.engine.registry().toolset(&self.session_id);
        let mut schemas: Vec<ToolSchema> = toolset
            .resident
            .into_iter()
            .chain(toolset.deferred)
            .filter(|tool| tool.schema.name != EXEC_TOOL)
            .map(|tool| tool.schema)
            .collect();
        schemas.sort_by(|a, b| a.name.cmp(&b.name));
        schemas
    }

    fn classify(&self, name: &str, arguments: &str) -> BoxFuture<'static, ToolExecutionMode> {
        let toolset = self.engine.registry().toolset(&self.session_id);
        let tool = toolset
            .resident
            .into_iter()
            .chain(toolset.deferred)
            .find(|tool| tool.schema.name == name);
        let arguments = arguments.to_owned();
        async move {
            let Some(tool) = tool else {
                return ToolExecutionMode::Exclusive;
            };
            let safe = match tool.executor.classify(&arguments) {
                Some(classifying) => tokio::time::timeout(CLASSIFY_TIMEOUT, classifying)
                    .await
                    .unwrap_or(false),
                None => tool.executor.concurrency_safe(&arguments),
            };
            if safe {
                ToolExecutionMode::Parallel
            } else {
                ToolExecutionMode::Exclusive
            }
        }
        .boxed()
    }

    fn execute(
        &self,
        call_id: String,
        name: String,
        arguments: String,
    ) -> BoxFuture<'static, anyhow::Result<ToolResult>> {
        let engine = self.engine.clone();
        let session_id = self.session_id.clone();
        let root_call_id = self.root_call_id.clone();
        let input = ToolExecuteInput {
            call_id: call_id.clone(),
            root_call_id: Some(root_call_id.clone()),
            name: name.clone(),
            arguments: arguments.clone(),
            agent: session_id.clone(),
        };
        async move {
            let _ = engine.append_plugin_record(
                &session_id,
                SUB_CALL_RECORD,
                json!({
                    "rootCallId": root_call_id,
                    "callId": call_id,
                    "name": name,
                    "arguments": arguments,
                }),
            );
            match execute_tool(&engine, input).await {
                Ok((_token, result)) => {
                    let data = result.data();
                    let error_code = data
                        .error
                        .as_ref()
                        .and_then(|err| serde_json::to_value(err).ok())
                        .and_then(|val| {
                            val.get("code")
                                .or_else(|| val.pointer("/info/code"))
                                .and_then(Value::as_str)
                                .map(str::to_owned)
                        });
                    let raw_content =
                        serde_json::to_value(&data.content).unwrap_or_else(|_| json!([]));
                    let _ = engine.append_plugin_record(
                        &session_id,
                        SUB_RESULT_RECORD,
                        json!({
                            "rootCallId": root_call_id,
                            "callId": call_id,
                            "name": name,
                            "content": bounded_display_content(&raw_content),
                            "isError": result.is_error,
                            "errorCode": error_code,
                            "meta": data.meta,
                        }),
                    );
                    Ok(result)
                }
                Err(error) => {
                    let msg = format!("{error:#}");
                    let _ = engine.append_plugin_record(
                        &session_id,
                        SUB_RESULT_RECORD,
                        json!({
                            "rootCallId": root_call_id,
                            "callId": call_id,
                            "name": name,
                            "content": [{ "type": "text", "text": truncate_utf8(&msg, MAX_DISPLAY_CONTENT_BYTES) }],
                            "isError": true,
                            "errorCode": "SUB_CALL_FAILED",
                            "meta": Value::Null,
                        }),
                    );
                    Err(error)
                }
            }
        }
        .boxed()
    }
}

/// 单次子调用的排队项。
#[derive(Debug, Clone)]
pub struct QueuedSubCall {
    pub rpc_id: u64,
    pub sub_call_id: String,
    pub name: String,
    pub arguments: String,
    pub mode: ToolExecutionMode,
}

/// 单次子调用的审计轨迹，写入外层 `tool/result` 的 `meta` 供界面展示与排障。
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SubCallTrace {
    pub call_id: String,
    pub name: String,
    pub mode: &'static str,
    pub ok: bool,
    pub duration_ms: u64,
}

/// 入队前就被调度器直接拒绝的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EnqueueError {
    Recursive,
    MaxSubCallsExceeded { max: usize },
}

impl EnqueueError {
    pub fn code(&self) -> &'static str {
        match self {
            EnqueueError::Recursive => "RECURSIVE_EXEC",
            EnqueueError::MaxSubCallsExceeded { .. } => "MAX_SUB_CALLS_EXCEEDED",
        }
    }

    pub fn message(&self) -> String {
        match self {
            EnqueueError::Recursive => {
                "recursive exec invocation is not allowed; call underlying tools directly"
                    .to_owned()
            }
            EnqueueError::MaxSubCallsExceeded { max } => {
                format!("maximum sub-tool call limit ({max}) exceeded in a single exec call")
            }
        }
    }
}

/// 调度器的最终汇总统计。
#[derive(Debug, Default)]
pub struct DispatchSummary {
    pub traces: Vec<SubCallTrace>,
    pub contexts: Vec<Value>,
    pub concludes_turn: bool,
    pub parallel_count: usize,
    pub exclusive_count: usize,
    pub failed_count: usize,
}

/// FIFO 并发/独占调度状态机。
pub struct SubCallQueue {
    root_call_id: String,
    max_parallel: usize,
    max_sub_calls: usize,
    pending: VecDeque<QueuedSubCall>,
    active_parallel: usize,
    exclusive_active: bool,
    total_sub_calls: usize,
    summary: DispatchSummary,
}

impl SubCallQueue {
    pub fn new(root_call_id: String, max_parallel: usize, max_sub_calls: usize) -> Self {
        Self {
            root_call_id,
            max_parallel: max_parallel.max(1),
            max_sub_calls: max_sub_calls.max(1),
            pending: VecDeque::new(),
            active_parallel: 0,
            exclusive_active: false,
            total_sub_calls: 0,
            summary: DispatchSummary::default(),
        }
    }

    /// 校验递归与调用上限后按提交顺序入队。
    pub fn enqueue(
        &mut self,
        rpc_id: u64,
        name: String,
        arguments: String,
        mode: ToolExecutionMode,
    ) -> Result<(), EnqueueError> {
        if name == EXEC_TOOL {
            return Err(EnqueueError::Recursive);
        }
        if self.total_sub_calls >= self.max_sub_calls {
            return Err(EnqueueError::MaxSubCallsExceeded {
                max: self.max_sub_calls,
            });
        }
        self.total_sub_calls += 1;
        let sub_call_id = format!("{}:sub:{}", self.root_call_id, self.total_sub_calls);
        self.pending.push_back(QueuedSubCall {
            rpc_id,
            sub_call_id,
            name,
            arguments,
            mode,
        });
        Ok(())
    }

    /// 从队头取出当前允许立即启动的所有调用，严格维护独占屏障与并行度上限。
    pub fn pop_ready(&mut self) -> Vec<QueuedSubCall> {
        let mut ready = Vec::new();
        while let Some(front) = self.pending.front() {
            let can_start = match front.mode {
                ToolExecutionMode::Parallel => {
                    !self.exclusive_active && self.active_parallel < self.max_parallel
                }
                ToolExecutionMode::Exclusive => !self.exclusive_active && self.active_parallel == 0,
            };
            if !can_start {
                break;
            }
            let call = self.pending.pop_front().expect("checked front");
            match call.mode {
                ToolExecutionMode::Parallel => self.active_parallel += 1,
                ToolExecutionMode::Exclusive => self.exclusive_active = true,
            }
            ready.push(call);
        }
        ready
    }

    /// 一次在跑的子调用结束时释放槽位并记录轨迹、附加上下文与结束轮次标记。
    pub fn on_finished(
        &mut self,
        call_id: String,
        name: String,
        mode: ToolExecutionMode,
        duration_ms: u64,
        result: Option<&ToolResult>,
    ) {
        match mode {
            ToolExecutionMode::Parallel => {
                self.active_parallel = self.active_parallel.saturating_sub(1);
                self.summary.parallel_count += 1;
            }
            ToolExecutionMode::Exclusive => {
                self.exclusive_active = false;
                self.summary.exclusive_count += 1;
            }
        }
        let ok = result.is_some_and(|r| !r.is_error);
        if !ok {
            self.summary.failed_count += 1;
        }
        if let Some(res) = result {
            if !res.contexts.is_empty() {
                self.summary.contexts.extend(res.contexts.iter().cloned());
            }
            if res.concludes_turn && !res.is_error {
                self.summary.concludes_turn = true;
            }
        }
        self.summary.traces.push(SubCallTrace {
            call_id,
            name,
            mode: match mode {
                ToolExecutionMode::Parallel => "parallel",
                ToolExecutionMode::Exclusive => "exclusive",
            },
            ok,
            duration_ms,
        });
    }

    pub fn into_summary(self) -> DispatchSummary {
        self.summary
    }
}

/// 把宿主的 [`ToolResult`] 转换成脚本中 `await tools.<name>(args)` 收到的结构化结果对象。
pub fn serialize_tool_outcome(result: &ToolResult) -> Value {
    let data = result.data();
    let text = result.text();
    let trimmed = text.trim();
    let parsed_json = if trimmed.starts_with(['{', '[', '"', '-'])
        || trimmed.as_bytes().first().is_some_and(u8::is_ascii_digit)
        || matches!(trimmed, "true" | "false" | "null")
    {
        serde_json::from_str::<Value>(trimmed).ok()
    } else {
        None
    };

    let mut obj = Map::new();
    obj.insert("ok".into(), Value::Bool(!result.is_error));
    obj.insert("isError".into(), Value::Bool(result.is_error));
    obj.insert("text".into(), Value::String(text));
    if let Some(parsed) = parsed_json {
        obj.insert("json".into(), parsed);
    }
    obj.insert(
        "content".into(),
        serde_json::to_value(&data.content).unwrap_or_else(|_| json!([])),
    );
    if let Some(err) = data.error {
        obj.insert(
            "error".into(),
            serde_json::to_value(err).unwrap_or(Value::Null),
        );
    }
    if let Some(meta) = data.meta {
        obj.insert("meta".into(), meta);
    }
    Value::Object(obj)
}

fn truncate_utf8(text: &str, max_bytes: usize) -> String {
    if text.len() <= max_bytes {
        return text.to_owned();
    }
    let mut end = max_bytes;
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

/// 裁剪写入会话展示记录的 content 数组，避免大文件读取撑爆持久化日志；图片附件块原样保留。
fn bounded_display_content(blocks: &Value) -> Value {
    let Some(items) = blocks.as_array() else {
        return json!([]);
    };
    let mut out = Vec::with_capacity(items.len());
    let mut remaining = MAX_DISPLAY_CONTENT_BYTES;
    for block in items {
        if block.get("type").and_then(Value::as_str) == Some("text")
            && let Some(text) = block.get("text").and_then(Value::as_str)
        {
            if remaining == 0 {
                break;
            }
            let clipped = truncate_utf8(text, remaining);
            remaining = remaining.saturating_sub(clipped.len());
            out.push(json!({ "type": "text", "text": clipped }));
        } else {
            out.push(block.clone());
        }
    }
    Value::Array(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exclusive_call_acts_as_strict_fifo_barrier() {
        let mut queue = SubCallQueue::new("root".into(), 2, 16);
        queue
            .enqueue(1, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();
        queue
            .enqueue(2, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();
        queue
            .enqueue(3, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();
        queue
            .enqueue(4, "write".into(), "{}".into(), ToolExecutionMode::Exclusive)
            .unwrap();
        queue
            .enqueue(5, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();

        // 并行上限为 2，只放出前两个
        let batch1 = queue.pop_ready();
        assert_eq!(batch1.len(), 2);
        assert_eq!(batch1[0].rpc_id, 1);
        assert_eq!(batch1[1].rpc_id, 2);

        // 完成一个并发调用后放出第 3 个并发调用，但第 4 个独占调用仍被挡在后面
        queue.on_finished(
            batch1[0].sub_call_id.clone(),
            "read".into(),
            ToolExecutionMode::Parallel,
            1,
            Some(&ToolResult::ok("a")),
        );
        let batch2 = queue.pop_ready();
        assert_eq!(batch2.len(), 1);
        assert_eq!(batch2[0].rpc_id, 3);

        // 还有两个并发调用在跑，独占调用不能启动
        assert!(queue.pop_ready().is_empty());

        // 等前面两个并发调用全部排干后，独占调用才单独启动
        queue.on_finished(
            batch1[1].sub_call_id.clone(),
            "read".into(),
            ToolExecutionMode::Parallel,
            1,
            Some(&ToolResult::ok("b")),
        );
        assert!(queue.pop_ready().is_empty());
        queue.on_finished(
            batch2[0].sub_call_id.clone(),
            "read".into(),
            ToolExecutionMode::Parallel,
            1,
            Some(&ToolResult::ok("c")),
        );
        let batch3 = queue.pop_ready();
        assert_eq!(batch3.len(), 1);
        assert_eq!(batch3[0].rpc_id, 4);

        // 独占调用运行期间，第 5 个并发调用必须等待
        assert!(queue.pop_ready().is_empty());

        // 独占调用结束后，第 5 个并发调用才能启动
        queue.on_finished(
            batch3[0].sub_call_id.clone(),
            "write".into(),
            ToolExecutionMode::Exclusive,
            2,
            Some(&ToolResult::ok("ok")),
        );
        let batch4 = queue.pop_ready();
        assert_eq!(batch4.len(), 1);
        assert_eq!(batch4[0].rpc_id, 5);
    }

    #[test]
    fn recursion_and_sub_call_limit_are_rejected() {
        let mut queue = SubCallQueue::new("root".into(), 4, 2);
        assert_eq!(
            queue.enqueue(
                1,
                EXEC_TOOL.into(),
                "{}".into(),
                ToolExecutionMode::Exclusive
            ),
            Err(EnqueueError::Recursive)
        );
        queue
            .enqueue(2, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();
        queue
            .enqueue(3, "read".into(), "{}".into(), ToolExecutionMode::Parallel)
            .unwrap();
        assert_eq!(
            queue.enqueue(4, "read".into(), "{}".into(), ToolExecutionMode::Parallel),
            Err(EnqueueError::MaxSubCallsExceeded { max: 2 })
        );
    }
}
