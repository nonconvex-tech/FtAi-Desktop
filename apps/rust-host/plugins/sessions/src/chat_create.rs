//! 模型的 `chat_create`，照 0.12 的 `chat-create.ts`：在普通对话里新建一个对话，并把一段自包含的提示词作为它的第一条
//! 消息发出。新对话不等运行结束、不回传结果，也不带来源的历史、附件、引用与 Skill。
//!
//! - 来源只能是普通对话：侧聊、子 agent 与定时任务触发的一轮不能新建（无人值守的运行不该自己开出对话）。
//! - 项目、模型都要精确对上，不猜、不回退；省略时沿用来源对话的项目与模型。新对话的权限预设沿用来源对话的，来源是手调
//!   出来的组合（custom）时用新会话的默认。
//! - 新对话的 id 只写进结果的 `meta`（界面据此在回答下方显示「打开聊天」），不给模型。
//! - 给了 `title` 时新对话用它作标题，不再由第一条消息起标题。

use std::sync::{Arc, Weak};

use ftai_agent::args;
use ftai_agent::engine::{Engine, LiveSession, new_session_id};
use ftai_agent::models::ModelCatalog;
use ftai_agent::permissions::{CUSTOM, Knobs};
use ftai_agent::registry::{Tool, ToolExecutor, ToolResult};
use ftai_agent::turn::{self, Mode, Prompt};
use ftai_ext::{ToolExecution, ToolSchema};
use ftai_framework::Context;
use ftai_plugin_workspace::WORKSPACE_REGISTRY;
use ftai_session::Event;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use crate::side_chat::SideChats;

pub const CHAT_CREATE_TOOL: &str = "chat_create";

pub const DESCRIPTION: &str = concat!(
    "Immediately create a new top-level user chat and run a self-contained prompt as its first message (only available in main interactive turns; refused in subagents, side chats, and scheduled runs). ",
    "Use only when the user asks to start a separate user chat (optionally in a given project) and have it work now; use subagent or subagent_fork instead for delegated helpers in the current task, and schedule_create for scheduled or recurring work. ",
    "Success means only that the first message was queued in the new chat. It does not wait for the reply or return it, and it does not copy this chat's history, attachments, references, or skills. ",
    "Do not call it again to retry after it succeeded; create another chat only on a new explicit request from the user. ",
    "Project names, providers, and models must match exactly; never guess or fall back. Do not show internal IDs to the user.",
);

/// 对模型可见的参数 schema，与 0.12 的 `tools` 编译出的逐字相同（键序不能变）。
pub fn parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "prompt": { "type": "string", "description": "The new chat's only first message. It must contain all the context the task needs." },
            "title": { "type": "string", "description": "Optional chat title. Omit to let the chat be titled from its first message." },
            "project_id": { "oneOf": [{ "type": "string" }, { "type": "null" }], "description": "Optional exact project ID; null means no project. Omit both project fields to use this chat's project." },
            "project_name": { "type": "string", "description": "Optional project name; must match exactly one project." },
            "provider": { "type": "string", "description": "Optional model route. Give it together with model; omit both to use this chat's model." },
            "model": { "type": "string", "description": "Optional model ID offered by provider." },
        },
        "required": ["prompt"],
    })
}

/// 一个项目（工作区）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Project {
    pub id: String,
    pub title: String,
}

/// 模型选择（0.12 的 ModelSelection）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Selection {
    pub provider: String,
    pub model: String,
    pub reasoning_effort: Option<String>,
}

/// 按参数定出项目：显式的 id 或名字优先，`project_id: null` 表示无项目，都省略时沿用来源对话的项目。
/// `project_id` 外层的 None 是没给，`Some(None)` 是给了 null。返回项目 id；无项目时为 None。
pub fn resolve_project(
    project_id: Option<Option<&str>>,
    project_name: Option<&str>,
    source_project: Option<&str>,
    projects: &[Project],
) -> Result<Option<String>, String> {
    match project_id {
        Some(None) => {
            if project_name.is_some() {
                return Err(
                    "project_id: null (no project) cannot be combined with project_name".into(),
                );
            }
            Ok(None)
        }
        Some(Some(id)) => {
            let project = projects
                .iter()
                .find(|project| project.id == id)
                .filter(|project| project_name.is_none_or(|name| project.title == name))
                .ok_or_else(|| format!("project \"{}\" not found", project_name.unwrap_or(id)))?;
            Ok(Some(project.id.clone()))
        }
        None => match project_name {
            Some(name) => {
                let matches: Vec<&Project> = projects
                    .iter()
                    .filter(|project| project.title == name)
                    .collect();
                match matches.as_slice() {
                    [] => Err(format!("project \"{name}\" not found")),
                    [project] => Ok(Some(project.id.clone())),
                    _ => Err(format!(
                        "more than one project is named \"{name}\"; ask the user which one"
                    )),
                }
            }
            // 来源对话的项目已被移除时按无项目
            None => Ok(source_project
                .filter(|id| projects.iter().any(|project| project.id == *id))
                .map(str::to_owned)),
        },
    }
}

/// 按参数定出模型：provider 与 model 要一起给且在目录里，都省略时沿用来源对话的，来源没有选过时用目录的默认。
pub fn resolve_model(
    provider: Option<&str>,
    model: Option<&str>,
    current: Option<Selection>,
    catalog: &ModelCatalog,
) -> Result<Selection, String> {
    match (provider, model) {
        (None, None) => current
            .or_else(|| {
                catalog.default_selection.as_ref().map(|default| Selection {
                    provider: default.provider_name.clone(),
                    model: default.model.clone(),
                    reasoning_effort: default.reasoning_effort.clone(),
                })
            })
            .ok_or_else(|| "no model is available".to_owned()),
        (Some(provider), Some(model)) => {
            let offered = catalog
                .providers
                .iter()
                .find(|candidate| candidate.name == provider)
                .is_some_and(|group| group.models.iter().any(|entry| entry.id == model));
            if !offered {
                return Err(format!(
                    "model \"{model}\" is not available from provider \"{provider}\""
                ));
            }
            Ok(Selection {
                provider: provider.to_owned(),
                model: model.to_owned(),
                reasoning_effort: None,
            })
        }
        _ => Err("provider and model must be given together".into()),
    }
}

/// 会话下一次请求要用的模型（0.12 的 modelSelection 投影的 `next`）：如果来源会话开着 Orchestrator 模式，沿用目录里的
/// `orchestrator:<id>` 项而不是执行阶段写入 request/header 的执行模型；否则取最后一次未落到请求里的选择或最后一次请求用的；都没有时为 None。
pub fn next_selection(events: &[Event]) -> Option<Selection> {
    if let Some(pair) = ftai_agent::orchestrator::pair(events) {
        return Some(Selection {
            provider: pair.planner.provider,
            model: ftai_agent::orchestrator::model_id(&pair.id),
            reasoning_effort: None,
        });
    }
    fn selection(value: &Value) -> Option<Selection> {
        Some(Selection {
            provider: value["provider"].as_str()?.to_owned(),
            model: value["model"].as_str()?.to_owned(),
            reasoning_effort: match &value["reasoningEffort"] {
                Value::Null => None,
                Value::String(effort) => Some(effort.clone()),
                other => Some(other.to_string()),
            },
        })
    }
    let (mut last_used, mut pending) = (None, None);
    for event in events {
        match event.kind.as_str() {
            "model/selection" => pending = selection(&event.data),
            "request/header" => {
                let used = selection(&event.data["header"]["config"]);
                if pending == used {
                    pending = None;
                }
                last_used = used;
            }
            _ => {}
        }
    }
    pending.or(last_used)
}

/// 这一轮是不是定时任务投递触发的：从最近的 `turn/start` 往后，有来源为 schedule 的用户消息。
fn scheduled_turn(events: &[Event]) -> bool {
    for event in events.iter().rev() {
        match event.kind.as_str() {
            "turn/start" => return false,
            "user/message" if event.data["source"]["kind"] == "schedule" => return true,
            _ => {}
        }
    }
    false
}

/// 去掉首尾空白；给了却是空的视为参数无效（同旧版）。空白按 JS 的 `trim`：比 Unicode 的空白多 U+FEFF、少 U+0085。
fn trimmed<'a>(name: &str, value: &'a Value) -> Result<Option<&'a str>, String> {
    let js_whitespace = |c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}');
    match value.as_str() {
        None => Ok(None),
        Some(text) => match text.trim_matches(js_whitespace) {
            "" => Err(format!("{name} must not be empty")),
            text => Ok(Some(text)),
        },
    }
}

struct ChatCreate {
    ctx: Context,
    engine: Weak<Engine>,
    side_chats: Arc<SideChats>,
}

impl ChatCreate {
    /// 来源对话不能新建对话的原因；可以时为 None。
    fn refusal(&self, source: &LiveSession, events: &[Event]) -> Option<&'static str> {
        if source.header().origin.as_deref() == Some("subagent") {
            return Some("chat_create is not available to sub-agents");
        }
        if self.side_chats.is_side_chat(&source.id) {
            return Some("chat_create is not available in a side chat");
        }
        if scheduled_turn(events) {
            return Some("chat_create is not available in a scheduled run");
        }
        None
    }

    async fn run(&self, exec: &ToolExecution) -> Result<String, String> {
        let engine = self
            .engine
            .upgrade()
            .ok_or_else(|| "the agent core is gone".to_owned())?;
        let source = engine
            .session(&exec.agent.id)
            .map_err(|error| format!("{error:#}"))?
            .ok_or_else(|| "chat_create needs a source chat".to_owned())?;
        let events = source.viewed_events();
        if let Some(refusal) = self.refusal(&source, &events) {
            return Err(refusal.into());
        }
        let value = args::parse(&exec.arguments);
        let prompt =
            trimmed("prompt", &value["prompt"])?.ok_or_else(|| "prompt is required".to_owned())?;
        let title = trimmed("title", &value["title"])?;
        // 给定字符串时同其余字符串字段去首尾空白并拒绝空串；null 表示显式无项目，省略则沿用来源对话的项目。
        let project_id = match value.get("project_id") {
            None => None,
            Some(Value::Null) => Some(None),
            Some(other) => Some(trimmed("project_id", other)?),
        };
        let project_name = trimmed("project_name", &value["project_name"])?;
        let (projects, source_project) = self.projects(&source.id)?;
        let project = resolve_project(
            project_id,
            project_name,
            source_project.as_deref(),
            &projects,
        )?;
        let model = resolve_model(
            trimmed("provider", &value["provider"])?,
            trimmed("model", &value["model"])?,
            next_selection(&events),
            &engine.model_catalog(),
        )?;

        let failed = |error: anyhow::Error| format!("{error:#}");
        let id = new_session_id();
        let session = match &project {
            Some(workspace_id) => engine
                .create_in_workspace(&id, workspace_id, None)
                .await
                .map_err(|error| error.message)?,
            None => engine.create(&id, None).await.map_err(failed)?,
        };
        engine
            .select_model(
                &session,
                &model.provider,
                &model.model,
                model.reasoning_effort.as_deref(),
            )
            .map_err(failed)?;
        // 顺序同 0.12：选好模型、定下标题，再设权限预设
        if let Some(title) = title {
            engine
                .rename(&session, title)
                .map_err(|error| error.message)?;
        }
        let preset = Knobs::fold(&events).derive().to_owned();
        if preset != CUSTOM {
            engine
                .set_permission_preset(&session, &preset)
                .map_err(failed)?;
        }
        turn::prompt(
            &engine,
            Prompt {
                session_id: id.clone(),
                request_id: uuid::Uuid::new_v4().to_string(),
                texts: vec![prompt.to_owned()],
                attachments: Vec::new(),
                setup: None,
                batch_options: None,
                mode: Mode::Queue,
                client_time_zone: None,
            },
        )
        .await
        .map_err(failed)?;
        Ok(id)
    }

    /// 全部项目与来源对话所在的项目；没有组合工作区登记时没有项目。
    fn projects(&self, source_id: &str) -> Result<(Vec<Project>, Option<String>), String> {
        let Some(registry) = self.ctx.get(WORKSPACE_REGISTRY) else {
            return Ok((Vec::new(), None));
        };
        let snapshot = registry.snapshot().map_err(|error| error.message)?;
        let source = snapshot
            .workspaces
            .iter()
            .find(|workspace| workspace.session_ids.iter().any(|id| id == source_id))
            .map(|workspace| workspace.workspace_id.clone());
        let projects = snapshot
            .workspaces
            .into_iter()
            .map(|workspace| Project {
                id: workspace.workspace_id,
                title: workspace.title,
            })
            .collect();
        Ok((projects, source))
    }
}

struct Executor(Arc<ChatCreate>);

impl ToolExecutor for Executor {
    fn execute(
        &self,
        exec: ToolExecution,
        _cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let tool = self.0.clone();
        async move {
            let violations = args::violations(&parameters(), &args::parse(&exec.arguments));
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            // 0.12 抛出普通 Error：模型看到 `Error: <消息>`
            match tool.run(&exec).await {
                Ok(session_id) => ToolResult {
                    meta: Some(json!({ "sessionId": session_id })),
                    ..ToolResult::ok(
                        json!({ "status": "created", "chatCreated": true }).to_string(),
                    )
                },
                Err(message) => ToolResult::error(&message),
            }
        }
        .boxed()
    }
}

/// 不需要审批（同 0.12）：新对话按来源对话的权限预设运行。
pub fn chat_create_tool(ctx: Context, engine: Weak<Engine>, side_chats: Arc<SideChats>) -> Tool {
    Tool {
        schema: ToolSchema {
            name: CHAT_CREATE_TOOL.into(),
            description: DESCRIPTION.into(),
            parameters: parameters(),
        },
        executor: Arc::new(Executor(Arc::new(ChatCreate {
            ctx,
            engine,
            side_chats,
        }))),
        needs_approval: false,
    }
}
