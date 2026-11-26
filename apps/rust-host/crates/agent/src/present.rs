//! present（0.12 的 `tool-present`，组合同 0.12：`maxFiles` 取默认的 8）：模型声明已经写好的文件是交给用户的成品。说明、参数、
//! 报错与给模型的文本照搬。不复制文件内容，只记下绝对路径与说明，界面从会话日志的 `deliverables/presented` 读出、打开源文件。
//!
//! - 定位：相对路径按会话当前的工作目录，记下的是 realpath（之后换目录也不会指向别处）；工作目录之外的绝对路径也可以。
//! - 拒绝：不在、目录、最后一段是符号链接（先按路径本身看，再定位）以及文件服务拒绝的路径，整次调用失败。
//! - 交付记在调用它的会话里：子 agent 调用时记在子会话，父会话要交付子 agent 写的文件得自己再调用一次。
//! - 事件只在这次调用最终成功时写：执行时把要交付的留着，结果定下来时（[`ToolExecutor::settled`]）成功才写、否则丢掉，
//!   超时、取消与执行失败都不会留下交付。事件先于这次调用的 tool/result，同 0.12 在 `tools/result` 里追加。

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use ftai_ext::{FsError, FsErrorCode, FsFileType, ToolExecution, ToolSchema};
use ftai_framework::{Context, PluginSpec};
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::args;
use crate::fs::{FS, FileSystem, PathKind};
use crate::registry::{TOOLS, Tool, ToolExecutor, ToolResult};
use crate::remote::ENGINE;

/// 一次调用最多交付的文件数（与 `files` 参数说明保持一致）。
const MAX_FILES: usize = 8;

fn schema() -> ToolSchema {
    ToolSchema {
        name: "present".into(),
        // 说明照 dsh，补了与 send_file、show_widget、subagent/侧聊的分工：
        // - 明确只适用于主对话；子 agent 应经 send_message 交回路径，避免把子 agent/侧聊误导去调 send_file；
        // - 先交付再写最终回答，避免最终回答落在该调用之前。
        description: "Declare existing files as final deliverables for the user (only available in main conversations, not subagents or side chats). Use it when the user needs a separate file, especially Office documents, spreadsheets, and slide decks; prefer your final response when that suffices, or show_widget for inline interactive charts, diagrams, or widgets. Call it once the files are ready, before you write your final response. In a main conversation, use send_file instead to show a file or image mid-turn; subagents should pass deliverable paths back to the parent via send_message. The user opens the current files; their contents are not copied.".into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "files": {
                    "type": "array",
                    "description": "Usually the 1-2 most important deliverables; 1 to 8 per call.",
                    "items": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": {
                            "path": { "type": "string", "description": "Path of an existing regular file. Relative paths use the session's working directory." },
                            "description": { "type": "string", "description": "Brief description for the user." }
                        },
                        "required": ["path"]
                    }
                }
            },
            "required": ["files"]
        }),
    }
}

/// 执行成功、还没定下最终结果的一次交付。
struct Delivery {
    turn: u64,
    files: Vec<Value>,
}

struct Present {
    fs: Arc<FileSystem>,
    ctx: Context,
    /// 调用的 token → 它的交付，结算时取走。只认自己执行过的调用。
    pending: Arc<Mutex<HashMap<String, Delivery>>>,
}

impl ToolExecutor for Present {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let (fs, ctx, pending) = (self.fs.clone(), self.ctx.clone(), self.pending.clone());
        async move {
            // 子 agent 的产出不会自动呈现在父对话的交付栏里；拒绝并指示经 send_message 交回路径。
            if is_subagent(&ctx, &exec.agent.id) {
                return ToolResult::error(
                    "present is not available to sub-agents; pass deliverable file paths and descriptions back to the parent agent via send_message",
                );
            }
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            match present(&fs, &ctx, &exec, &cwd, &value).await {
                Ok(delivery) => {
                    let text = delivery
                        .files
                        .iter()
                        .map(|file| {
                            format!("Presented {}", file["path"].as_str().unwrap_or_default())
                        })
                        .collect::<Vec<_>>()
                        .join("\n");
                    pending.lock().unwrap().insert(exec.token.clone(), delivery);
                    ToolResult::ok(text)
                }
                Err(failure) => failure,
            }
        }
        .boxed()
    }

    fn settled(&self, exec: &ToolExecution, result: &ToolResult) -> Vec<Event> {
        let Some(delivery) = self.pending.lock().unwrap().remove(&exec.token) else {
            return Vec::new();
        };
        if result.is_error {
            return Vec::new();
        }
        vec![Event::new(
            "deliverables/presented",
            json!({ "turn": delivery.turn, "callId": exec.call_id, "files": delivery.files }),
        )]
    }
}

fn is_subagent(ctx: &Context, session_id: &str) -> bool {
    ctx.get(ENGINE)
        .and_then(|engine| engine.session(session_id).ok().flatten())
        .is_some_and(|session| {
            let state = session.state.lock().unwrap();
            state.header.origin.as_deref() == Some("subagent") || state.header.delegation_depth > 0
        })
}

/// 核对每个文件并换成绝对路径。顺序同 0.12：先要有进行中的一轮、个数在范围内，再逐个看路径本身、定位、确认是普通文件；
/// 任何一个不行整次失败。
async fn present(
    fs: &FileSystem,
    ctx: &Context,
    exec: &ToolExecution,
    cwd: &std::path::Path,
    value: &Value,
) -> Result<Delivery, ToolResult> {
    let turn = ctx
        .get(ENGINE)
        .and_then(|engine| engine.session(&exec.agent.id).ok().flatten())
        .and_then(|session| crate::engine::open_turn(&session.state.lock().unwrap().events))
        .ok_or_else(|| ToolResult::error("present requires an open turn"))?;
    let requested = value["files"].as_array().cloned().unwrap_or_default();
    if requested.is_empty() || requested.len() > MAX_FILES {
        return Err(ToolResult::error(&format!(
            "present accepts 1 to {MAX_FILES} files"
        )));
    }
    let not_regular =
        |path: &str| ToolResult::error(&format!("Cannot present {path}: not a regular file"));
    let mut files = Vec::with_capacity(requested.len());
    for mut file in requested {
        let path = file["path"].as_str().unwrap_or_default().to_owned();
        if path.trim().is_empty() {
            return Err(ToolResult::error("present requires a non-empty file path"));
        }
        if fs
            .lstat(&path, Some(cwd))
            .await
            .map_err(fs_failure)?
            .is_some_and(|info| info.kind != PathKind::File)
        {
            return Err(not_regular(&path));
        }
        let target = fs.resolve(&path, Some(cwd)).await.map_err(fs_failure)?;
        let Some(info) = fs.stat(&target).await.map_err(fs_failure)? else {
            return Err(fs_failure(FsError::new(
                FsErrorCode::NotFound,
                format!(
                    "Cannot present {path}: file not found. Check the path, create the file if needed, and retry."
                ),
            )));
        };
        if info.kind != FsFileType::File {
            return Err(not_regular(&path));
        }
        // 同 0.12 的 `{ ...file, path }`：说明原样留着，路径换成绝对路径、位置不变
        file["path"] = fs
            .process_path(&target)
            .to_string_lossy()
            .into_owned()
            .into();
        files.push(file);
    }
    Ok(Delivery { turn, files })
}

fn fs_failure(error: FsError) -> ToolResult {
    ToolResult::failed(&error.message, "FsError", error.code.as_str())
}

/// present 作为一个核心插件注册（0.12 组合里的 present 行）。不要审批、独占执行，同 0.12 的默认值。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("present", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let fs = ctx
            .get(FS)
            .ok_or_else(|| anyhow::anyhow!("file system is gone"))?;
        registry.register(
            &ctx,
            None,
            Tool {
                schema: schema(),
                executor: Arc::new(Present {
                    fs,
                    ctx: ctx.clone(),
                    pending: Arc::default(),
                }),
                needs_approval: false,
            },
        )?;
        Ok(())
    })
    .inject(&[TOOLS.name(), FS.name()])
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::open_turn;

    fn event(kind: &str, turn: u64) -> Event {
        Event::new(kind, json!({ "turn": turn }))
    }

    #[test]
    fn the_open_turn_is_the_last_one_started_and_not_ended() {
        assert_eq!(open_turn(&[]), None);
        assert_eq!(open_turn(&[event("turn/start", 1)]), Some(1));
        assert_eq!(
            open_turn(&[event("turn/start", 1), event("turn/end", 1)]),
            None
        );
        assert_eq!(
            open_turn(&[
                event("turn/start", 1),
                event("turn/end", 1),
                event("turn/start", 2),
                event("step/start", 2)
            ]),
            Some(2)
        );
    }

    #[test]
    fn a_delivery_is_dropped_when_the_final_result_is_an_error() {
        let app = ftai_framework::App::new();
        let tool = Present {
            fs: FileSystem::new(PathBuf::from("/")),
            ctx: app.context().clone(),
            pending: Arc::default(),
        };
        let exec = ToolExecution {
            root_call_id: None,
            token: "t1".into(),
            call_id: "c1".into(),
            name: "present".into(),
            arguments: "{}".into(),
            agent: ftai_ext::AgentRef {
                id: "s1".into(),
                cwd: None,
            },
            model: None,
        };
        let delivery = || Delivery {
            turn: 1,
            files: vec![json!({ "path": "/a" })],
        };
        // 执行成功后超时或被取消换掉了结果：不写交付，留着的也丢掉
        tool.pending.lock().unwrap().insert("t1".into(), delivery());
        let timed_out = ToolResult::failed(
            "tool call timed out after 1ms",
            "ToolTimeoutError",
            "TOOL_TIMEOUT",
        );
        assert!(tool.settled(&exec, &timed_out).is_empty());
        assert!(
            tool.settled(&exec, &ToolResult::ok("Presented /a"))
                .is_empty()
        );
        // 成功时写一次
        tool.pending.lock().unwrap().insert("t1".into(), delivery());
        let events = tool.settled(&exec, &ToolResult::ok("Presented /a"));
        assert_eq!(events.len(), 1);
        assert_eq!(
            events[0].data,
            json!({ "turn": 1, "callId": "c1", "files": [{ "path": "/a" }] })
        );
        assert!(tool.pending.lock().unwrap().is_empty());
    }
}
