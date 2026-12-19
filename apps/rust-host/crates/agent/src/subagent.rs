//! 子 agent：0.12 的 `subagent` 的 SubagentManager（本进程里的常驻表、容量、结算与通知、冷恢复），两种进程内派生
//! （0.12 的 `subagent-spawn-in-process` 的 spawn：全新的会话；`subagent-fork-in-process` 的 fork：带着父会话已完成的轮次），
//! 与模型用的工具（0.12 的 `tool-subagent` 的 `subagent`、`subagent_fork`，`tool-subagent-control` 的 `send_message`、
//! `interrupt_agent`、`list_agents`）。配置同组合包：子 agent 收起 schedule_* 四个工具，委派深度 1，每棵委派树最多 8 个
//! 常驻的子 agent；子 agent 选模型（`modelSelectionSettings`）在 0.12 默认关着，不移植。
//!
//! 子 agent 是一个普通会话（会话头 `origin: subagent`，带 `parentSession` 与 `delegationDepth`），在本进程里跑自己的驱动：
//!
//! ```text
//! 父会话                                   子会话
//! tool/call subagent                       [fork：继承的前缀  session/end-seed {inherited}]
//!                                          subagent/descriptor  approval/policy(never)  [permission/preset]
//!                                          agent/inbox/spliced（任务 + 回报的说明）→ 子 agent 的轮次……
//! subagent/catalog
//! tool/result「started subagent <id>」
//! ……                                       send_message → 父会话插话「Agent <id> sent a message: …」
//! ……                                       空闲、没有待处理的输入、名下没有子 agent → 结算，放下写锁
//! user/message（subagent-settled 通知）：父空闲时排队（开新的一轮），在跑时插话
//! ```
//!
//! 结算后子 agent 不再常驻；之后父 agent 的 `send_message` 按描述符冷恢复它（重新加锁、补恢复事件，接着跑）。
//! 常驻表只在本进程里，不跨进程协调（同 0.12）。所有会唤醒常驻子 agent 的投递都在常驻表的锁里进行，与结算互斥。
//!
//! TS 插件经 `ctx.subagents` 用的是同一组函数（文件末尾的 [`Service`]）：深度、并发上限与委派来的权限都在 [`start`] 里，不因调用方而变。

use std::collections::{HashMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Weak};

use ftai_ext::{
    ApiError, Caller, SUBAGENTS_API, SessionActivity, SessionActivityItem, SessionActivityRequest,
    SubagentActivationFrame, SubagentActivationRequest, SubagentCatalogEntry, SubagentDelivery,
    SubagentDescendantEntry, SubagentEndPoint, SubagentInterruptAuthority, SubagentResult,
    SubagentRunEndInfo, SubagentRunInfo, SubagentStartPoint, SubagentsApi, ToolExecution,
    ToolFilter, ToolSchema, UserContent, WorkspaceSessionActivity, WorkspaceSessionStop,
};
use ftai_framework::{Context, PluginSpec};
use ftai_session::{Event, Header, now_millis};
use futures::FutureExt;
use futures::future::BoxFuture;
use futures::stream::{self, BoxStream, StreamExt};
use serde_json::{Value, json};
use tokio::sync::{mpsc, watch};

use crate::approval::GUARDIAN_PRESET;
use crate::args;
use crate::engine::{Engine, LiveSession};
use crate::inbox::Target;
use crate::permissions::{FULL_ACCESS_PRESET, Knobs};
use crate::prompt::{self, user_message_with};
use crate::registry::{Assemble, PromptContext, TOOLS, Tool, ToolExecutor, ToolGroup, ToolResult};
use crate::remote::ENGINE;

/// 委派深度的上限（宿主设置 `subagent.maxDepth` 的默认）：顶层会话的子 agent 不能再委派。
pub const MAX_DEPTH: u64 = 1;
/// 一棵委派树里同时常驻的子 agent 上限（0.12 的 `subagent` 的 `maxActiveSubagents` 默认）；顶层会话不占名额。
pub const MAX_ACTIVE: usize = 8;
/// 描述符的格式版本（0.12 的 `subagent` 的 SUBAGENT_DESCRIPTOR_VERSION）。
const DESCRIPTOR_VERSION: u64 = 3;
/// 编辑重发接替会话时记录子会话新父归属的可忽略事件，避免修改不可变 Header。
pub(crate) const PARENT_TRANSFER_EVENT: &str = "plugin:ftai/subagent-parent-transfer";
/// 用户在界面点击恢复失败/已停止子 Agent 且未提供自定义续跑词时的默认指令。
const DEFAULT_RESUME_PROMPT: &str = "Continue your previous task from where it stopped.";
/// 组合包给两个委派工具配的收起清单：子 agent 不能管理已安排的任务（保留在描述符里以兼容 0.12 测试与日志形状）。
const DENIED_TOOLS: [&str; 4] = [
    "schedule_create",
    "schedule_delete",
    "schedule_list",
    "schedule_update",
];
/// 子 agent 额外收起的全局工具：不能向用户弹窗提问；达到最大委派深度时不能再委派。
const SUBAGENT_HIDDEN_TOOLS: [&str; 1] = ["ask_user_question"];
const MAX_DEPTH_HIDDEN_TOOLS: [&str; 2] = ["subagent", "subagent_fork"];
/// 委派工具的系统提示段位置（0.12 的 `system-prompt` 的 TOOL_SUBAGENT）与子 agent 的委派说明在运行环境里的位置
/// （CONTEXT_ORDERS 的 SUBAGENT_DELEGATION）。
const TOOL_SUBAGENT_ORDER: i32 = 2800;
/// 委派与管理子 agent 的工具（`send_message` 除外）按需加载，这是它们在索引表里的组。
const SUBAGENT_GROUP: &str = "subagents";
const SUBAGENT_DELEGATION_ORDER: i32 = 120;
const SUBAGENT_ERROR: &str = "SubagentError";

/// 子 agent 看不到 `send_message` 时的回报提示兜底，避免在运行环境里提到已收起的工具。
const DELEGATION_REPORT_VIA_SEND: &str =
    "Report unresolved questions or deliverable file paths to the parent agent via send_message.";
const DELEGATION_REPORT_FALLBACK: &str =
    "Report unresolved questions or deliverable file paths in your final reply.";
/// 每个进程内的子 agent 运行环境里的委派说明（0.12 的 `subagent` 的 SUBAGENT_DELEGATION_CONTEXT）：子 agent 的审批策略固定为
/// never，要审批的操作一律拒绝。
const DELEGATION_CONTEXT: &str = "You are a delegated subagent: your permission scope was fixed when you were started and cannot be widened from inside this session — operations that require approval are rejected automatically. When the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it. Report unresolved questions or deliverable file paths to the parent agent via send_message.";
/// 「替我审批」会话委派的子 agent：要审批的操作（如提权）交给审查者，同样不问用户；与运行环境里 guardian 的审批段一致。
const GUARDIAN_DELEGATION_CONTEXT: &str = "You are a delegated subagent: your permission scope was fixed when you were started. Operations that require approval, such as a sandbox escalation, are checked by the automatic reviewer, and the user is never asked. When the reviewer blocks an operation or the task needs access beyond that scope, do not retry the denied operation; state the limitation in your reply so the delegating agent can handle it. Report unresolved questions or deliverable file paths to the parent agent via send_message.";

/// 两种派生（组合包里的 provider 名）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Provider {
    /// 全新的会话，看不到父会话。
    Spawn,
    /// 带着父会话已完成的轮次（不含正在进行的这一轮）。
    Fork,
}

impl Provider {
    fn name(self) -> &'static str {
        match self {
            Provider::Spawn => "spawn",
            Provider::Fork => "fork",
        }
    }

    fn tool(self) -> &'static str {
        match self {
            Provider::Spawn => "subagent",
            Provider::Fork => "subagent_fork",
        }
    }

    fn named(name: &str) -> Option<Provider> {
        [Provider::Spawn, Provider::Fork]
            .into_iter()
            .find(|provider| provider.name() == name)
    }
}

/// 子 agent 操作的失败。工具写成工具结果（[`Failure::tool_result`]），服务写成错误码（[`Failure::api_error`]）。
pub(crate) struct Failure {
    message: String,
    kind: FailureKind,
}

enum FailureKind {
    /// 0.12 的 SubagentError，带错误码。
    Subagent(&'static str),
    /// 0.12 的 SubagentDepthError：给模型的工具结果不带错误码。
    Depth,
    /// 普通异常。
    Other,
}

impl Failure {
    fn coded(message: impl Into<String>, code: &'static str) -> Failure {
        Failure {
            message: message.into(),
            kind: FailureKind::Subagent(code),
        }
    }

    fn other(message: impl Into<String>) -> Failure {
        Failure {
            message: message.into(),
            kind: FailureKind::Other,
        }
    }

    fn unavailable(error: anyhow::Error) -> Failure {
        Failure::other(format!("{error:#}"))
    }

    fn tool_result(self) -> ToolResult {
        match self.kind {
            FailureKind::Subagent(code) => ToolResult::failed(&self.message, SUBAGENT_ERROR, code),
            FailureKind::Depth | FailureKind::Other => ToolResult::error(&self.message),
        }
    }

    fn api_error(self) -> anyhow::Error {
        let code = match self.kind {
            FailureKind::Subagent(code) => code,
            FailureKind::Depth => "SUBAGENT_DEPTH",
            FailureKind::Other => "failed",
        };
        ApiError::new(code, self.message).into()
    }

    pub(crate) fn remote_error(self) -> ftai_remote::RemoteError {
        let code = match self.kind {
            FailureKind::Subagent(code) => format!("subagent/{}", code.to_lowercase()),
            FailureKind::Depth => "subagent/depth".into(),
            FailureKind::Other => "subagent/failed".into(),
        };
        ftai_remote::RemoteError::new(code, self.message)
    }
}

/// 一段常驻的两条边，按发生的先后交给 `subagent/start`、`subagent/end` 的监听者（[`plugin`] 里的任务）。
enum Edge {
    Start(SubagentRunInfo),
    End(SubagentRunEndInfo),
}

/// 一个常驻的子 agent（0.12 的 local Activation）。
pub(crate) struct Activation {
    /// 直接的父会话。
    parent: String,
    /// 所在委派树的根（顶层会话），名额按它计。
    root: String,
    /// 这一段常驻的第一个 seq：结算时只看这之后的事件。
    output_start: u64,
    /// 名下还没结算的子 agent：它们结算之前这个子 agent 不结算。
    owned: HashSet<String>,
    /// 这一段运行没能记下 `turn/end` 就失败了（结算为 error，待处理的输入不再留住它）。
    failed: bool,
    /// 子 agent 自己的注册（收起工具、委派说明）挂在这个作用域上，结算时撤销。
    scope: Context,
    /// 这一段常驻的标识：`subagent/start` 与 `subagent/end` 成对，撤销只认这一段，不碰之后续上的。
    run_id: String,
    provider: String,
    /// 仅保留在本次委派期间。结算消息也不能改用父会话之后选择的账号。
    subscription: Option<Arc<ftai_llm::routes::Resolved>>,
    /// 结局通知父会话的模型（0.12 的 delivery: parent）；否则只交给调用方。
    notify_parent: bool,
    /// 正在撤销（0.12 的 closing）：不再收消息、不再委派，待处理的输入不再留住它。
    closing: bool,
    /// 由用户主动停止或父会话额度熔断停止：结算时若父会话空闲，静默留存通知，不反向唤醒父会话。
    quiet_on_settle: bool,
    /// 结算时给出结局。
    outcome: watch::Sender<Option<SubagentResult>>,
}

#[derive(Default)]
pub(crate) struct Residents {
    map: HashMap<String, Activation>,
    edges: Option<mpsc::UnboundedSender<Edge>>,
}

impl Residents {
    /// 会话自己是常驻的子 agent，或名下有常驻的子 agent（会话据此不卸下）。
    pub(crate) fn holds(&self, session_id: &str) -> bool {
        self.map.contains_key(session_id)
            || self
                .map
                .values()
                .any(|activation| activation.parent == session_id)
    }

    /// 返回向 `parent` 汇报且仍在运行的常驻子会话 `run_id`（用于压缩后恢复活动任务上下文）。
    pub(crate) fn reported_run_for(&self, id: &str, parent: &str) -> Option<&str> {
        let activation = self.map.get(id)?;
        (activation.parent == parent
            && activation.notify_parent
            && !activation.closing
            && !activation.run_id.is_empty())
        .then_some(activation.run_id.as_str())
    }

    /// 子 agent 所在委派树的根：父会话常驻时沿用父的根，否则父就是根。
    fn root_of(&self, parent: &str) -> String {
        self.map
            .get(parent)
            .map_or_else(|| parent.to_owned(), |activation| activation.root.clone())
    }

    /// 占一个名额（0.12 的 ActivationPool.reserve）：满了就拒绝，不排队。
    fn reserve(&self, root: &str) -> Result<(), Failure> {
        let used = self
            .map
            .values()
            .filter(|activation| activation.root == root)
            .count();
        if used >= MAX_ACTIVE {
            return Err(Failure::coded(
                format!(
                    "subagent limit reached (active child limit: {MAX_ACTIVE}); wait for an existing child to finish or complete this work with the current agents"
                ),
                "ACTIVATION_LIMIT_REACHED",
            ));
        }
        Ok(())
    }

    /// 一段常驻开始：放进常驻表，记到持有者名下，发 `subagent/start`。返回这一段的标识与等结局用的接收端。
    fn activate(
        &mut self,
        id: &str,
        parent: &str,
        root: String,
        output_start: u64,
        scope: Context,
        provider: String,
        notify_parent: bool,
        subscription: Option<Arc<ftai_llm::routes::Resolved>>,
    ) -> (String, watch::Receiver<Option<SubagentResult>>) {
        let run_id = uuid::Uuid::new_v4().to_string();
        let (outcome, settled) = watch::channel(None);
        self.send_edge(Edge::Start(SubagentRunInfo {
            run_id: run_id.clone(),
            provider: provider.clone(),
            id: id.to_owned(),
            local: true,
        }));
        self.map.insert(
            id.to_owned(),
            Activation {
                parent: parent.to_owned(),
                root,
                output_start,
                owned: HashSet::new(),
                failed: false,
                scope,
                run_id: run_id.clone(),
                provider,
                notify_parent,
                subscription,
                closing: false,
                quiet_on_settle: false,
                outcome,
            },
        );
        if let Some(owner) = self.map.get_mut(parent) {
            owner.owned.insert(id.to_owned());
        }
        (run_id, settled)
    }

    fn send_edge(&self, edge: Edge) {
        if let Some(edges) = &self.edges {
            let _ = edges.send(edge);
        }
    }

    /// `id` 常驻，且沿着常驻的父 agent 往上能走到 `ancestor`。
    fn descends_from(&self, id: &str, ancestor: &str) -> bool {
        let mut current = id;
        let mut seen = HashSet::new();
        while let Some(activation) = self.map.get(current) {
            if activation.parent == ancestor {
                return true;
            }
            if !seen.insert(current) {
                return false;
            }
            current = &activation.parent;
        }
        false
    }

    /// 这个会话是不是被另一个活着的 agent 拥有（常驻的子 agent）：这样的 agent 不能向用户提问。
    pub(crate) fn owned(&self, id: &str) -> bool {
        self.map.contains_key(id)
    }

    /// 常驻的子 agent 的父 agent。
    pub(crate) fn parent_of(&self, id: &str) -> Option<&str> {
        self.map
            .get(id)
            .map(|activation| activation.parent.as_str())
    }

    /// 会话被永久删除时，撤销并移除所有属于被删会话树的常驻子 agent，避免残留作用域与名额占用。
    pub(crate) fn forget(&mut self, ids: &HashSet<String>) -> Vec<Context> {
        let doomed: Vec<String> = self
            .map
            .iter()
            .filter(|(id, activation)| {
                ids.contains(id.as_str())
                    || ids.contains(activation.parent.as_str())
                    || ids.contains(activation.root.as_str())
            })
            .map(|(id, _)| id.clone())
            .collect();
        let mut scopes = Vec::with_capacity(doomed.len());
        for id in &doomed {
            if let Some(activation) = self.map.remove(id) {
                if let Some(owner) = self.map.get_mut(&activation.parent) {
                    owner.owned.remove(id);
                }
                self.send_edge(Edge::End(SubagentRunEndInfo {
                    run_id: activation.run_id,
                    provider: activation.provider,
                    id: id.clone(),
                    local: true,
                    stop_reason: "aborted".into(),
                    last_assistant_message: None,
                }));
                activation.outcome.send_replace(Some(SubagentResult {
                    output: Vec::new(),
                    stop_reason: "aborted".into(),
                }));
                scopes.push(activation.scope);
            }
        }
        scopes
    }
}

/// 会话自己的事件（fork 继承的前缀之后；0.12 的 inheritedEventCount 指向最后一个 `inherited` 标记）。
fn own_events(events: &[Event]) -> &[Event] {
    let start = events
        .iter()
        .rposition(|event| event.kind == "session/end-seed" && event.data["inherited"] == true)
        .map_or(0, |index| index + 1);
    &events[start..]
}

/// 子会话当前生效的直接父会话 id：存在编辑重发交接记录时以最新一次交接为准，否则回退会话头。
pub(crate) fn effective_parent_session<'a>(
    header: &'a Header,
    events: &'a [Event],
) -> Option<&'a str> {
    if header.origin.as_deref() != Some("subagent") {
        return header.parent_session.as_deref();
    }
    own_events(events)
        .iter()
        .rev()
        .find(|event| event.kind == PARENT_TRANSFER_EVENT)
        .and_then(|event| event.data["newParentSessionId"].as_str())
        .or(header.parent_session.as_deref())
}

/// 读取内存中会话当前生效的直接父会话 id。
pub(crate) fn effective_parent_of(session: &LiveSession) -> Option<String> {
    let state = session.state.lock().unwrap();
    effective_parent_session(&state.header, &state.events).map(str::to_owned)
}

/// 会话自己的第一个描述符（0.12 的 foldSubagentDescriptor：第一个为准，只认当前版本）。
fn descriptor(events: &[Event]) -> Option<&Value> {
    own_events(events)
        .iter()
        .find(|event| event.kind == "subagent/descriptor")
        .map(|event| &event.data)
        .filter(|data| data["version"] == DESCRIPTOR_VERSION)
}

/// 子 agent 的路由：会话里没有 `model/selection` 时用描述符记下的（建立时父会话最后一次请求的路由；冷恢复同样按它）。
pub(crate) fn descriptor_route(events: &[Event]) -> Option<Value> {
    let descriptor = descriptor(events)?;
    let mut route = json!({
        "provider": descriptor.get("agentProvider")?,
        "model": descriptor.get("agentModel")?,
    });
    if let Some(effort) = descriptor.get("agentReasoningEffort") {
        route["reasoningEffort"] = effort.clone();
    }
    Some(route)
}

/// 路径按 `base` 解析并规整（同 Node 的 path.resolve，不读文件系统）。
fn resolve(base: &Path, path: &str) -> PathBuf {
    let mut resolved = PathBuf::new();
    for component in base.join(path).components() {
        match component {
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other),
        }
    }
    resolved
}

/// 一段相邻 agent 之间的消息（0.12 的 createAgentMessage）：开头标明发送者，来源记下发送者的会话。
fn agent_message(sender: &str, content: Vec<Value>) -> Value {
    agent_message_with_origin(sender, content, false)
}

fn agent_message_with_origin(sender: &str, content: Vec<Value>, from_child: bool) -> Value {
    let mut blocks =
        vec![json!({ "type": "text", "text": format!("Agent {sender} sent a message: ") })];
    blocks.extend(content);
    let mut source = json!({ "kind": "agent-message", "form": "relay", "senderSessionId": sender });
    if from_child {
        source["fromChild"] = true.into();
    }
    user_message_with(blocks, source)
}

fn text_block(text: &str) -> Value {
    json!({ "type": "text", "text": text })
}

/// 子 agent 初始任务后面的回报说明（0.12 的 withContinuableReturnGuidance）。
fn return_guidance(parent: &str) -> String {
    let id = serde_json::to_string(parent).expect("string serializes");
    format!(
        "Your parent agent id is {id}. Before you finish, send your result to that agent with send_message({{ agent_id: {id}, message: \"<self-contained result>\" }}). Include the evidence for your result and any verification gaps. The parent shares your workspace but does not automatically receive your transcript, tool output, or reasoning. Send earlier messages as well when a finding changes what the parent should do next; sending a message does not end your turn."
    )
}

/// 子 agent 自己的组合（0.12 的 applyChildComposition）：收起工具、委派说明与换掉的身份段只对它生效，挂在它的作用域上。
fn compose(
    engine: &Engine,
    child: &str,
    tool_filter: ToolFilter,
    depth: u64,
    persona: Option<&str>,
) -> anyhow::Result<Context> {
    let scope = engine.ctx.child(&format!("subagent:{child}"));
    engine.registry.restrict(&scope, child, tool_filter)?;
    // 叠加委派固定收起：子 agent 看不到 ask_user_question；到达 MAX_DEPTH 时隐藏 subagent/subagent_fork，对应用法段随之自动消失。
    let mut hidden: Vec<String> = SUBAGENT_HIDDEN_TOOLS
        .iter()
        .map(|name| (*name).to_owned())
        .collect();
    if depth >= MAX_DEPTH {
        hidden.extend(MAX_DEPTH_HIDDEN_TOOLS.iter().map(|name| (*name).to_owned()));
    }
    engine.registry.restrict(
        &scope,
        child,
        ToolFilter {
            allow: None,
            deny: Some(hidden),
        },
    )?;
    // 自带的 persona 只换身份段，回复语言段照旧（宿主在组装时固定，见 crate::prompt::pin_reply_language）
    if let Some(persona) = persona {
        engine.registry.section(
            &scope,
            Some(child),
            ftai_ext::PromptSection {
                name: prompt::PERSONA_SECTION.into(),
                order: prompt::PERSONA_PREFIX_ORDER,
                text: persona.to_owned(),
            },
        );
    }
    engine.registry.optional_context(
        &scope,
        Some(child),
        PromptContext {
            name: "subagent:delegation".into(),
            order: SUBAGENT_DELEGATION_ORDER,
            text: Arc::new(|input: &Assemble<'_>| {
                let base = if Knobs::fold(input.events).derive() == GUARDIAN_PRESET {
                    GUARDIAN_DELEGATION_CONTEXT
                } else {
                    DELEGATION_CONTEXT
                };
                // send_message 被调用方收起时不提及不可见的工具名。
                if input
                    .tools
                    .iter()
                    .any(|tool| tool.schema.name == "send_message")
                {
                    base.to_owned()
                } else {
                    base.replace(DELEGATION_REPORT_VIA_SEND, DELEGATION_REPORT_FALLBACK)
                }
            }),
        },
    )?;
    Ok(scope)
}

fn denied_tools() -> ToolFilter {
    ToolFilter {
        allow: None,
        deny: Some(DENIED_TOOLS.iter().map(|name| (*name).to_owned()).collect()),
    }
}

/// 子 agent 的收起清单：调用方只能再多收，宿主收起的总在，`allow` 里写了也不放开（deny 优先，见 `ToolFilter::admits`）。
fn child_filter(requested: Option<ToolFilter>) -> ToolFilter {
    let requested = requested.unwrap_or_default();
    let mut deny = denied_tools().deny.unwrap_or_default();
    for name in requested.deny.unwrap_or_default() {
        if !deny.contains(&name) {
            deny.push(name);
        }
    }
    ToolFilter {
        allow: requested.allow,
        deny: Some(deny),
    }
}

/// 描述符里记的收起清单换回过滤器；没有记时不收起。
fn filter_of(descriptor: &Value) -> Option<ToolFilter> {
    let filter = descriptor.get("toolFilter")?;
    let names = |key: &str| {
        filter[key].as_array().map(|names| {
            names
                .iter()
                .filter_map(|name| name.as_str().map(str::to_owned))
                .collect()
        })
    };
    let (allow, deny) = (names("allow"), names("deny"));
    (allow.is_some() || deny.is_some()).then_some(ToolFilter { allow, deny })
}

/// 起子 agent 要的：委派工具只给标签、任务与目录，其余是插件经 `ctx.subagents` 给的（[`StartArgs::of_tool`] 里的默认值即工具的行为）。
struct StartArgs {
    label: String,
    prompt: Vec<Value>,
    cwd: Option<String>,
    child_id: Option<String>,
    notify_parent: bool,
    /// 盖在父会话路由上的请求配置。
    options: ftai_ext::AgentOptions,
    /// 委派深度的上限，只能比 [`MAX_DEPTH`] 更严。
    max_depth: Option<u64>,
    tool_filter: Option<ToolFilter>,
    persona: Option<String>,
}

impl StartArgs {
    fn of_tool(description: String, prompt: String, cwd: Option<String>) -> StartArgs {
        StartArgs {
            label: description,
            prompt: vec![text_block(&prompt)],
            cwd,
            child_id: None,
            notify_parent: true,
            options: ftai_ext::AgentOptions::default(),
            max_depth: None,
            tool_filter: None,
            persona: None,
        }
    }
}

/// 起好的一段常驻。
struct Started {
    child_id: String,
    message_id: String,
    run_id: String,
    settled: watch::Receiver<Option<SubagentResult>>,
}

/// 子 agent 的路由：调用方给的盖在父 agent 委派时的路由上（0.12 的 resolveChildAgentOptions）。盖过时要是注册了的路由。
fn child_route(
    parent_events: &[Event],
    options: &ftai_ext::AgentOptions,
    engine: &Engine,
) -> Result<Option<(String, String, Option<String>)>, Failure> {
    let inherited = crate::engine::latest_route(parent_events);
    if options.provider.is_none() && options.model.is_none() {
        return Ok(inherited.map(|(provider, model, effort)| {
            (provider, model, options.reasoning_effort.clone().or(effort))
        }));
    }
    let (parent_provider, parent_model, parent_effort) = match inherited {
        Some((provider, model, effort)) => (Some(provider), Some(model), effort),
        None => (None, None, None),
    };
    let (Some(provider), Some(model)) = (
        options.provider.clone().or(parent_provider),
        options.model.clone().or(parent_model),
    ) else {
        return Err(Failure::other("agentOptions needs both provider and model"));
    };
    engine
        .ensure_model(&provider, &model)
        .map_err(Failure::unavailable)?;
    let effort = options.reasoning_effort.clone().or(parent_effort);
    Ok(Some((provider, model, effort)))
}

/// 建一个子 agent 并交给它初始任务（0.12 的 SubagentManager.startLocal）。深度、名额与委派来的权限都在这里，工具与插件一样。
fn start(
    engine: &Arc<Engine>,
    provider: Provider,
    parent_id: &str,
    parent_cwd: &Path,
    args: StartArgs,
    subscription: Option<Arc<ftai_llm::routes::Resolved>>,
) -> Result<Started, Failure> {
    let parent = engine
        .session(parent_id)
        .map_err(Failure::unavailable)?
        .ok_or_else(|| Failure::other("subagent tool requires a calling agent"))?;
    let (parent_header, parent_events) = {
        let state = parent.state.lock().unwrap();
        (state.header.clone(), state.events.clone())
    };
    // 深度超过上限是普通异常（0.12 的 SubagentDepthError），不带错误码
    let depth = parent_header.delegation_depth + 1;
    let limit = args.max_depth.map_or(MAX_DEPTH, |max| max.min(MAX_DEPTH));
    if depth > limit {
        return Err(Failure {
            message: format!("subagent depth {depth} exceeds maxDepth {limit}"),
            kind: FailureKind::Depth,
        });
    }
    let child_id = match &args.child_id {
        Some(id) => {
            if engine.session(id).map_err(Failure::unavailable)?.is_some() {
                return Err(Failure::coded(
                    format!("subagent \"{id}\" already exists"),
                    "DUPLICATE_CHILD",
                ));
            }
            id.clone()
        }
        None => uuid::Uuid::new_v4().to_string(),
    };
    // 父 agent 委派时的路由（0.12 的 parentAgentOptionsForDelegation），调用方给的盖在上面
    let route = child_route(&parent_events, &args.options, engine)?;
    // 插件可指定任意 parent，不能从历史请求头推断授权。只有当前模型亲自调用的工具能传入快照。
    if let Some((provider, model, _)) = &route
        && (subscription.is_some() || engine.routes.is_subscription(provider))
    {
        engine
            .ensure_choice(provider, model, subscription.as_deref())
            .map_err(Failure::unavailable)?;
    }
    let filter = child_filter(args.tool_filter);
    let mut descriptor = json!({
        "version": DESCRIPTOR_VERSION,
        "mode": "continuable",
        "provider": provider.name(),
        "label": args.label,
    });
    if let Some((provider, model, effort)) = &route {
        descriptor["agentProvider"] = provider.clone().into();
        descriptor["agentModel"] = model.clone().into();
        if let Some(effort) = effort {
            descriptor["agentReasoningEffort"] = effort.clone().into();
        }
    }
    if let Some(persona) = &args.persona {
        descriptor["persona"] = persona.clone().into();
    }
    descriptor["toolFilter"] = serde_json::to_value(&filter).expect("tool filter serializes");

    // 起始目录：给了绝对路径用它，相对路径按父 agent 当前的目录解析，没给时沿用父 agent 当前的目录
    let cwd = match &args.cwd {
        Some(cwd) => resolve(parent_cwd, cwd),
        None => parent_cwd.to_path_buf(),
    };
    if !cwd.is_dir() {
        return Err(Failure::other(format!(
            "working-directory: directory does not exist: {}",
            serde_json::to_string(args.cwd.as_deref().unwrap_or_default()).unwrap_or_default()
        )));
    }

    // fork 的种子：父会话到最后一个 turn/end 为止的事件（正在进行的这一轮不完整，不能续）；还没有完成的轮次时同 spawn
    let seed: Vec<Event> = match provider {
        Provider::Spawn => Vec::new(),
        Provider::Fork => parent_events
            .iter()
            .rposition(|event| event.kind == "turn/end")
            .map(|index| parent_events[..=index].to_vec())
            .unwrap_or_default(),
    };
    let seeded = !seed.is_empty();
    let mut header = Header::new(&child_id, now_millis(), parent_header.cwd.as_deref());
    header.parent_session = Some(parent_header.id.clone());
    header.is_seeded = seeded;
    header.origin = Some("subagent".into());
    header.delegation_depth = depth;
    header.agent_preset = parent_header.agent_preset.clone();

    // 建立时的记录（0.12 在子 agent 的建立窗口里追加）：描述符、委派来的策略（审批固定为 never；沙箱模式与
    // 「替我审批」「完全访问」两种预设照抄父会话），起始目录与会话头不同时再记一次目录变化
    let mut initial = seed;
    if seeded {
        initial.push(Event::new("session/end-seed", json!({ "inherited": true })));
        let clears = crate::inbox::clear_inherited(&initial);
        initial.extend(clears);
    }
    initial.push(Event::new("subagent/descriptor", descriptor));
    let latest = |kind: &str| {
        parent_events
            .iter()
            .rev()
            .find(|event| event.kind == kind)
            .map(|event| &event.data)
    };
    if let Some(mode) = latest("sandbox/mode").and_then(|data| data.get("mode")) {
        initial.push(Event::new(
            "sandbox/mode",
            json!({ "mode": mode, "source": "delegation" }),
        ));
    }
    initial.push(Event::new(
        "approval/policy",
        json!({ "policy": "never", "source": "delegation" }),
    ));
    // 预设按父会话此刻推出的算（与父会话的审批路由一致）。「替我审批」的子 agent 审批虽是 never，预设仍推作 guardian，
    // 提权照样交给审查者、不弹用户卡（crate::permissions::Knobs::derive）
    let preset = Knobs::fold(&parent_events).derive().to_owned();
    if [GUARDIAN_PRESET, FULL_ACCESS_PRESET].contains(&preset.as_str()) {
        initial.push(Event::new("permission/preset", json!({ "preset": preset })));
    }
    // 子 agent 当前的目录（0.12 的 `working-directory` 的 get）：继承的前缀里最后一次目录变化，否则会话头的，否则宿主的默认目录
    let previous =
        crate::working_directory::current(&initial, header.cwd.as_deref(), &engine.default_cwd)
            .to_string_lossy()
            .into_owned();
    let mut notices = Vec::new();
    if Path::new(&previous) != cwd.as_path() {
        let cwd_text = cwd.to_string_lossy().into_owned();
        let quoted = |path: &str| serde_json::to_string(path).unwrap_or_default();
        initial.push(Event::new(
            "working-directory/change",
            json!({ "cwd": cwd_text }),
        ));
        notices.push(prompt::user_message(
            &format!(
                "The working directory changed from {} to {}.",
                quoted(&previous),
                quoted(&cwd_text)
            ),
            json!({ "kind": "working-directory" }),
        ));
    }

    // 父会话可以是空闲的（插件起的）：校验都过了才取写句柄，被拒绝的调用不动它的日志。工具调用时已经拿着
    engine
        .open_for_writing(&parent)
        .map_err(Failure::unavailable)?;
    let mut residents = engine.subagents.lock().unwrap();
    if residents
        .map
        .get(parent_id)
        .is_some_and(|activation| activation.closing)
    {
        return Err(Failure::coded(
            format!(
                "subagent parent \"{parent_id}\" is being disposed; the child was not established"
            ),
            "ACTIVATION_CLOSING",
        ));
    }
    let root = residents.root_of(parent_id);
    residents.reserve(&root)?;
    let child = engine
        .create_child(header, initial)
        .map_err(Failure::unavailable)?;
    let scope = compose(
        engine,
        &child_id,
        filter.clone(),
        depth,
        args.persona.as_deref(),
    )
    .map_err(Failure::unavailable)?;
    let output_start = (child.last_seq() + 1) as u64;
    // 目录变化的提示先放进插话，随初始任务一起在第一步交给模型（0.12 的 agent.inject）
    for notice in notices {
        child
            .splice(Target::NextStep, usize::MAX, 0, vec![notice], true)
            .map_err(Failure::unavailable)?;
    }
    if args.options.max_tokens.is_some() {
        child.state.lock().unwrap().max_tokens = args.options.max_tokens;
    }
    // 初始任务带上回报的说明（结局交给父会话、子 agent 看得到 send_message 时），以用户来源排队
    let mut content = args.prompt;
    if args.notify_parent && filter.admits("send_message") {
        content.push(text_block(&return_guidance(parent_id)));
    }
    let task = user_message_with(content, json!({ "kind": "user" }));
    let message_id = task["id"].as_str().unwrap_or_default().to_owned();
    let created_at = child.state.lock().unwrap().header.created_at;
    // 受限时与目录提示一起认领，不能让先到的提示单独唤起一次未授权的请求。
    let target = if subscription.is_some() {
        Target::NextStep
    } else {
        Target::NextTurn
    };
    // 先完成会校验授权的入队，再占住常驻名额。仍持有 residents 锁，子任务的结算不会跑到登记之前。
    if let Err(error) = crate::turn::send_with(engine, &child, task, target, subscription.clone()) {
        scope.dispose();
        return Err(Failure::unavailable(error));
    }
    let (run_id, settled) = residents.activate(
        &child_id,
        parent_id,
        root,
        output_start,
        scope,
        provider.name().to_owned(),
        args.notify_parent,
        subscription,
    );
    // 父会话记下这个子 agent（界面据此在这一轮的回复下面显示子 agent，list_agents 也读它）
    parent
        .record_one(Event::new(
            "subagent/catalog",
            json!({
                "version": 0,
                "childId": child_id,
                "childCreatedAt": created_at,
                "mode": "continuable",
                "label": args.label,
            }),
        ))
        .map_err(Failure::unavailable)?;
    Ok(Started {
        child_id,
        message_id,
        run_id,
        settled,
    })
}

/// 父 agent 给子 agent 发消息，或常驻的子 agent 给父 agent 回报（0.12 的 SubagentManager.sendMessage），返回消息 id。
fn send_message(
    engine: &Arc<Engine>,
    sender: &str,
    target: &str,
    content: Vec<Value>,
    subscription: Option<Arc<ftai_llm::routes::Resolved>>,
) -> Result<String, Failure> {
    let closing = |id: &str| {
        Failure::coded(
            format!(
                "subagent \"{id}\" activation is being disposed; the message was not delivered"
            ),
            "ACTIVATION_CLOSING",
        )
    };
    // 常驻的子 agent 发给自己的父 agent：受父会话自动唤醒闸门管控，锁外投递。
    let child_to_parent = {
        let residents = engine.subagents.lock().unwrap();
        residents
            .map
            .get(sender)
            .and_then(|activation| (activation.parent == target).then_some(activation.closing))
    };
    if let Some(is_closing) = child_to_parent {
        if is_closing {
            return Err(closing(sender));
        }
        let Some(parent) = engine.session(target).map_err(Failure::unavailable)? else {
            return Err(Failure::coded(
                "direct parent is not live; the message was not delivered",
                "PARENT_UNAVAILABLE",
            ));
        };
        let message = agent_message_with_origin(sender, content, true);
        let id = message["id"].as_str().unwrap_or_default().to_owned();
        crate::turn::send_background(engine, &parent, message, subscription, false).map_err(
            |error| {
                Failure::coded(
                    format!("direct parent is not live; the message was not delivered: {error:#}"),
                    "PARENT_UNAVAILABLE",
                )
            },
        )?;
        return Ok(id);
    }
    let sender_session = engine.session(sender).map_err(Failure::unavailable)?;
    let sender_parent = sender_session
        .as_ref()
        .and_then(|session| effective_parent_of(session));
    if sender_parent.as_deref() == Some(target) {
        return Err(Failure::coded(
            format!(
                "agent \"{sender}\" is not a resident continuable child and cannot send to parent \"{target}\""
            ),
            "UNAUTHORIZED",
        ));
    }
    // 发给直接的子 agent：常驻时插话，不常驻时按描述符冷恢复
    let message = agent_message(sender, content);
    let id = message["id"].as_str().unwrap_or_default().to_owned();
    let residents = engine.subagents.lock().unwrap();
    if let Some(activation) = residents.map.get(target) {
        if activation.parent != sender {
            return Err(Failure::coded(
                format!("subagent \"{target}\" belongs to another parent session"),
                "UNAUTHORIZED",
            ));
        }
        if activation.closing {
            return Err(closing(target));
        }
        drop(residents);
        let child = engine
            .session(target)
            .map_err(Failure::unavailable)?
            .ok_or_else(|| Failure::other(format!("session {target} disappeared")))?;
        crate::turn::send_with(engine, &child, message, Target::NextStep, subscription)
            .map_err(Failure::unavailable)?;
        return Ok(id);
    }
    drop(residents);
    let not_resumable = |message: String| Failure::coded(message, "NOT_RESUMABLE");
    let Some(child) = engine.session(target).ok().flatten() else {
        return Err(not_resumable(format!(
            "subagent \"{target}\" is unavailable"
        )));
    };
    let (parent_session, depth, descriptor) = {
        let state = child.state.lock().unwrap();
        (
            effective_parent_session(&state.header, &state.events).map(str::to_owned),
            state.header.delegation_depth.max(1),
            descriptor(&state.events).cloned(),
        )
    };
    if parent_session.as_deref() != Some(sender) {
        return Err(Failure::coded(
            format!("subagent \"{target}\" belongs to another parent session"),
            "UNAUTHORIZED",
        ));
    }
    let Some(descriptor) = descriptor.filter(|descriptor| descriptor["mode"] == "continuable")
    else {
        return Err(not_resumable(format!(
            "subagent \"{target}\" has no supported continuation state and cannot be resumed; choose a different target"
        )));
    };
    // 尝试同步父会话当前模型（解决换模型后冷恢复仍沿用失效旧通道的问题）；若父会话携带合法订阅授权，允许一并续跑。
    let synced_subscription = sync_child_model_to_parent(
        engine,
        sender_session.as_deref(),
        &child,
        subscription.clone(),
        false,
    )?;
    if synced_subscription.is_none() && engine.restricted(&child) {
        return Err(not_resumable(format!(
            "subagent \"{target}\" has no live model authorization"
        )));
    }
    activate_cold_child(
        engine,
        sender,
        &child,
        depth,
        &descriptor,
        message,
        synced_subscription,
    )?;
    Ok(id)
}

/// 将冷子会话的模型选择对齐到父会话当前模型（当父会话有明确且可用的模型选择时），
/// 返回本次冷恢复应携带的订阅授权。
fn sync_child_model_to_parent(
    engine: &Engine,
    parent: Option<&LiveSession>,
    child: &LiveSession,
    caller_subscription: Option<Arc<ftai_llm::routes::Resolved>>,
    allow_desktop_subscription: bool,
) -> Result<Option<Arc<ftai_llm::routes::Resolved>>, Failure> {
    let parent_selection = parent.map(|session| {
        let state = session.state.lock().unwrap();
        crate::turn::proposed_selection(&state.events)
    });
    let Some(selection) = parent_selection else {
        return Ok(caller_subscription);
    };
    let Some(provider) = selection["provider"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(caller_subscription);
    };
    let Some(model) = selection["model"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(caller_subscription);
    };
    let effort = selection["reasoningEffort"].as_str();
    let effective_sub = caller_subscription
        .filter(|route| route.provider == provider && route.model.id == model)
        .or_else(|| {
            allow_desktop_subscription
                .then(|| engine.routes.subscription(provider, model))
                .flatten()
                .map(Arc::new)
        });
    if effective_sub.is_none() && engine.routes.is_subscription(provider) {
        return Err(Failure::coded(
            format!("subagent \"{}\" has no live model authorization", child.id),
            "NOT_RESUMABLE",
        ));
    }
    engine
        .record_subagent_model(child, provider, model, effort, effective_sub.as_deref())
        .map_err(Failure::unavailable)?;
    Ok(effective_sub)
}

/// 锁外准备作用域与写锁，仅在最终登记常驻表时短锁 `engine.subagents`；投递失败时完整回滚名额与写锁。
fn activate_cold_child(
    engine: &Arc<Engine>,
    parent_id: &str,
    child: &Arc<LiveSession>,
    depth: u64,
    descriptor: &Value,
    message: Value,
    subscription: Option<Arc<ftai_llm::routes::Resolved>>,
) -> Result<(), Failure> {
    let target = child.id.as_str();
    let not_resumable = |message: String| Failure::coded(message, "NOT_RESUMABLE");
    engine
        .open_for_writing(child)
        .map_err(|_| not_resumable(format!("subagent \"{target}\" is unavailable")))?;
    let filter = filter_of(descriptor).unwrap_or_else(denied_tools);
    let scope = compose(
        engine,
        target,
        filter,
        depth,
        descriptor["persona"].as_str(),
    )
    .map_err(|error| {
        engine.release_writer(child);
        Failure::unavailable(error)
    })?;
    let output_start = (child.last_seq() + 1) as u64;
    let provider = descriptor["provider"]
        .as_str()
        .unwrap_or_default()
        .to_owned();
    let reserved = {
        let mut residents = engine.subagents.lock().unwrap();
        if residents.map.contains_key(target) {
            Err(Failure::coded(
                format!("subagent \"{target}\" is already active"),
                "ALREADY_RUNNING",
            ))
        } else {
            let root = residents.root_of(parent_id);
            residents.reserve(&root).map(|()| {
                residents.activate(
                    target,
                    parent_id,
                    root,
                    output_start,
                    scope,
                    provider,
                    true,
                    subscription.clone(),
                );
            })
        }
    };
    if let Err(error) = reserved {
        engine.registry.forget_agent(target);
        engine.release_writer(child);
        return Err(error);
    }
    engine.set_auto_wake_gate(child, crate::engine::AutoWakeGate::Open);
    if let Err(error) =
        crate::turn::send_with(engine, child, message, Target::NextStep, subscription)
    {
        // 发送失败时立即回滚常驻记录与写锁，避免永久占死 MAX_ACTIVE 名额。
        let removed = {
            let mut residents = engine.subagents.lock().unwrap();
            let activation = residents.map.remove(target);
            if let Some(owner) = residents.map.get_mut(parent_id) {
                owner.owned.remove(target);
            }
            activation
        };
        if let Some(activation) = removed {
            activation.scope.dispose();
        }
        engine.registry.forget_agent(target);
        engine.release_writer(child);
        return Err(Failure::unavailable(error));
    }
    Ok(())
}

/// 打断一个常驻的子 agent 当前的这一轮（0.12 的 SubagentManager.interrupt）：队列留着，它的子 agent 继续跑。不常驻（已经结算或
/// 不存在）时什么也不做。`user` 要是直接的父会话，`ancestor` 要是还在本进程里的祖先。
fn interrupt(
    engine: &Arc<Engine>,
    target: &str,
    authority: &SubagentInterruptAuthority,
) -> Result<(), Failure> {
    if let SubagentInterruptAuthority::Ancestor { agent } = authority
        && agent == target
    {
        return Err(Failure::coded(
            format!("agent \"{agent}\" cannot interrupt itself"),
            "UNAUTHORIZED",
        ));
    }
    let residents = engine.subagents.lock().unwrap();
    let Some(activation) = residents.map.get(target) else {
        return Ok(());
    };
    let kind = match authority {
        SubagentInterruptAuthority::User { parent_session_id } => {
            if activation.parent != *parent_session_id {
                return Err(Failure::coded(
                    format!("subagent \"{target}\" belongs to another parent session"),
                    "UNAUTHORIZED",
                ));
            }
            "user"
        }
        SubagentInterruptAuthority::Ancestor { agent } => {
            // 祖先：沿着生效的父会话血缘往上找，只认还在本进程里的会话
            let mut ancestor = Some(activation.parent.clone());
            let mut seen = HashSet::new();
            let mut authorized = false;
            while let Some(id) = ancestor {
                if id == *agent {
                    authorized = true;
                    break;
                }
                if !seen.insert(id.clone()) {
                    break;
                }
                ancestor = engine
                    .live(&id)
                    .and_then(|session| effective_parent_of(&session));
            }
            if !authorized {
                return Err(Failure::coded(
                    format!("subagent \"{target}\" is not a live descendant of agent \"{agent}\""),
                    "UNAUTHORIZED",
                ));
            }
            "parent"
        }
    };
    // 正在撤销的已经停下了
    if activation.closing {
        return Ok(());
    }
    drop(residents);
    if let Ok(Some(child)) = engine.session(target) {
        crate::turn::cancel_turn(&child, json!({ "kind": kind }));
    }
    Ok(())
}

/// 收集某个常驻节点（含其名下常驻子孙）的 id 列表，并统一标记 `quiet_on_settle`。
fn mark_subtree_quiet(residents: &mut Residents, roots: &[String]) -> Vec<String> {
    let mut targets = Vec::new();
    let mut stack: Vec<String> = roots.to_vec();
    let mut seen = HashSet::new();
    while let Some(id) = stack.pop() {
        if !seen.insert(id.clone()) {
            continue;
        }
        let Some(activation) = residents.map.get_mut(&id) else {
            continue;
        };
        activation.quiet_on_settle = true;
        let owned: Vec<String> = activation.owned.iter().cloned().collect();
        targets.push(id);
        stack.extend(owned);
    }
    targets
}

/// 锁外停止一组子会话：取消并清空它们的待处理队列，同时终止归属于这些子会话的运行中后台命令。
fn cancel_subagent_targets(engine: &Engine, targets: &[String], reason: Value, job_reason: &str) {
    let jobs = engine.ctx.get(crate::jobs::JOBS);
    for id in targets {
        if let Some(child) = engine.live(id) {
            crate::turn::cancel_dropping_queue(&child, reason.clone());
        }
        if let Some(jobs) = &jobs {
            jobs.kill_all_for_owner(id, job_reason, true);
        }
    }
}

/// 用户在界面主动停止单个直属子 Agent（及其常驻子孙与名下后台命令）；不动主会话。
pub(crate) fn stop_by_user(
    engine: &Arc<Engine>,
    parent_id: &str,
    child_id: &str,
) -> Result<bool, Failure> {
    let targets = {
        let mut residents = engine.subagents.lock().unwrap();
        let Some(activation) = residents.map.get(child_id) else {
            return Ok(false);
        };
        if activation.parent != parent_id {
            return Err(Failure::coded(
                format!("subagent \"{child_id}\" belongs to another parent session"),
                "UNAUTHORIZED",
            ));
        }
        if activation.closing {
            return Ok(false);
        }
        mark_subtree_quiet(&mut residents, &[child_id.to_owned()])
    };
    cancel_subagent_targets(
        engine,
        &targets,
        json!({ "kind": "user" }),
        "subagent stopped by user",
    );
    Ok(!targets.is_empty())
}

/// 用户在界面点击「停止所有子 Agent」：停止该父会话名下全部正在运行的常驻子 Agent（及其子孙），不动主会话。
pub(crate) fn stop_all_by_user(
    engine: &Arc<Engine>,
    parent_id: &str,
) -> Result<Vec<String>, Failure> {
    let (direct, targets) = {
        let mut residents = engine.subagents.lock().unwrap();
        let direct: Vec<String> = residents
            .map
            .iter()
            .filter(|(_, activation)| activation.parent == parent_id && !activation.closing)
            .map(|(id, _)| id.clone())
            .collect();
        let targets = mark_subtree_quiet(&mut residents, &direct);
        (direct, targets)
    };
    cancel_subagent_targets(
        engine,
        &targets,
        json!({ "kind": "user" }),
        "subagent stopped by user",
    );
    Ok(direct)
}

/// 主会话发生额度耗尽（QUOTA / 402）时联动停止名下正在运行的常驻子 Agent，避免继续撞 402；
/// 停止后保留完整上下文，用户切换模型后可原地恢复继续。
pub(crate) fn stop_children_for_quota(engine: &Engine, parent_id: &str) {
    let targets = {
        let mut residents = engine.subagents.lock().unwrap();
        let direct: Vec<String> = residents
            .map
            .iter()
            .filter(|(_, activation)| activation.parent == parent_id && !activation.closing)
            .map(|(id, _)| id.clone())
            .collect();
        if direct.is_empty() {
            return;
        }
        mark_subtree_quiet(&mut residents, &direct)
    };
    cancel_subagent_targets(
        engine,
        &targets,
        json!({ "kind": "user", "reason": "quota" }),
        "stopped after quota error",
    );
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResumeOutcome {
    pub session_id: String,
    pub status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 用户在界面恢复一个或多个失败/已停止的直属子 Agent：保留原上下文，自动同步父会话当前模型与授权。
pub(crate) fn resume_by_user(
    engine: &Arc<Engine>,
    parent_id: &str,
    child_ids: &[String],
    prompt: Option<&str>,
    allow_subscription: bool,
) -> Result<Vec<ResumeOutcome>, Failure> {
    let parent = engine
        .session(parent_id)
        .map_err(Failure::unavailable)?
        .ok_or_else(|| Failure::other(format!("parent session \"{parent_id}\" not found")))?;
    if crate::archive::is_archived(engine, parent_id) {
        return Err(Failure::coded(
            format!("session \"{parent_id}\" is archived"),
            "ARCHIVED",
        ));
    }
    let text = prompt
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_RESUME_PROMPT);
    let mut outcomes = Vec::with_capacity(child_ids.len());
    let mut resumed_any = false;
    let mut seen = HashSet::new();
    for raw_id in child_ids {
        if !seen.insert(raw_id.clone()) {
            continue;
        }
        let child_id = raw_id.as_str();
        let already_active = engine.subagents.lock().unwrap().map.contains_key(child_id);
        if already_active {
            outcomes.push(ResumeOutcome {
                session_id: child_id.to_owned(),
                status: "skipped",
                error: Some("already running".into()),
            });
            continue;
        }
        let child = match engine.session(child_id) {
            Ok(Some(child)) => child,
            Ok(None) => {
                outcomes.push(ResumeOutcome {
                    session_id: child_id.to_owned(),
                    status: "failed",
                    error: Some(format!("subagent \"{child_id}\" is unavailable")),
                });
                continue;
            }
            Err(error) => {
                outcomes.push(ResumeOutcome {
                    session_id: child_id.to_owned(),
                    status: "failed",
                    error: Some(format!("{error:#}")),
                });
                continue;
            }
        };
        let (effective_parent, depth, descriptor) = {
            let state = child.state.lock().unwrap();
            (
                effective_parent_session(&state.header, &state.events).map(str::to_owned),
                state.header.delegation_depth.max(1),
                descriptor(&state.events).cloned(),
            )
        };
        if effective_parent.as_deref() != Some(parent_id) {
            outcomes.push(ResumeOutcome {
                session_id: child_id.to_owned(),
                status: "failed",
                error: Some(format!(
                    "subagent \"{child_id}\" belongs to another parent session"
                )),
            });
            continue;
        }
        let Some(descriptor) = descriptor.filter(|item| item["mode"] == "continuable") else {
            outcomes.push(ResumeOutcome {
                session_id: child_id.to_owned(),
                status: "failed",
                error: Some(format!("subagent \"{child_id}\" cannot be resumed")),
            });
            continue;
        };
        let subscription = match sync_child_model_to_parent(
            engine,
            Some(&parent),
            &child,
            None,
            allow_subscription,
        ) {
            Ok(subscription) => subscription,
            Err(error) => {
                outcomes.push(ResumeOutcome {
                    session_id: child_id.to_owned(),
                    status: "failed",
                    error: Some(error.message),
                });
                continue;
            }
        };
        if subscription.is_none() && engine.restricted(&child) {
            outcomes.push(ResumeOutcome {
                session_id: child_id.to_owned(),
                status: "failed",
                error: Some(format!(
                    "subagent \"{child_id}\" has no live model authorization"
                )),
            });
            continue;
        }
        let message = agent_message(parent_id, vec![text_block(text)]);
        match activate_cold_child(
            engine,
            parent_id,
            &child,
            depth,
            &descriptor,
            message,
            subscription,
        ) {
            Ok(()) => {
                resumed_any = true;
                outcomes.push(ResumeOutcome {
                    session_id: child_id.to_owned(),
                    status: "resumed",
                    error: None,
                });
            }
            Err(error) => {
                outcomes.push(ResumeOutcome {
                    session_id: child_id.to_owned(),
                    status: "failed",
                    error: Some(error.message),
                });
            }
        }
    }
    if resumed_any {
        // 用户在换模型后显式恢复了子 Agent：若父会话此前因额度耗尽熔断，一并解除额度闸门；
        // 若是用户手动停止主会话（PausedByUser），保持原状尊重用户意图。
        engine.clear_quota_gate(&parent);
    }
    Ok(outcomes)
}

/// 编辑重发接替会话时，将新会话继承前缀（分叉点之前）里的直属子 Agent 归属平稳交接给新主会话。
///
/// 精确依据新会话种子中 `session/end-seed { inherited: true }` 之前的 `subagent/catalog` 条目，
/// 不依赖墙钟时间戳；幂等，且无子 Agent 的普通会话零写盘秒返 0。
pub(crate) fn transfer_inherited(
    engine: &Arc<Engine>,
    old_parent_id: &str,
    new_parent_id: &str,
) -> Result<usize, Failure> {
    if old_parent_id == new_parent_id {
        return Ok(0);
    }
    let Some(new_parent) = engine
        .session(new_parent_id)
        .map_err(Failure::unavailable)?
    else {
        return Ok(0);
    };
    let (inherited_entries, existing_own_ids) =
        {
            let state = new_parent.state.lock().unwrap();
            let Some(seed_end) = state.events.iter().rposition(|event| {
                event.kind == "session/end-seed" && event.data["inherited"] == true
            }) else {
                return Ok(0);
            };
            let mut seen = HashSet::new();
            let mut inherited = Vec::new();
            for event in &state.events[..seed_end] {
                if event.kind != "subagent/catalog" {
                    continue;
                }
                let Some(id) = event.data["childId"].as_str() else {
                    continue;
                };
                if !seen.insert(id.to_owned()) {
                    continue;
                }
                inherited.push(event.data.clone());
            }
            let own: HashSet<String> = state.events[seed_end + 1..]
                .iter()
                .filter(|event| event.kind == "subagent/catalog")
                .filter_map(|event| event.data["childId"].as_str().map(str::to_owned))
                .collect();
            (inherited, own)
        };
    if inherited_entries.is_empty() {
        return Ok(0);
    }
    let mut transferred_catalog = Vec::new();
    let mut transferred_ids = Vec::new();
    for entry in inherited_entries {
        let Some(child_id) = entry["childId"].as_str() else {
            continue;
        };
        let Ok(Some(child)) = engine.session(child_id) else {
            continue;
        };
        let current_parent = effective_parent_of(&child);
        if current_parent.as_deref() == Some(new_parent_id) {
            if !existing_own_ids.contains(child_id) {
                transferred_catalog.push(entry);
            }
            continue;
        }
        if current_parent.as_deref() != Some(old_parent_id) {
            continue;
        }
        engine
            .open_for_writing(&child)
            .map_err(Failure::unavailable)?;
        let mut marker = Event::new(
            PARENT_TRANSFER_EVENT,
            json!({
                "oldParentSessionId": old_parent_id,
                "newParentSessionId": new_parent_id,
            }),
        );
        marker.ignorable = true;
        child.record_one(marker).map_err(Failure::unavailable)?;
        if !child.running() {
            engine.release_writer(&child);
        }
        transferred_ids.push(child_id.to_owned());
        if !existing_own_ids.contains(child_id) {
            transferred_catalog.push(entry);
        }
    }
    if !transferred_ids.is_empty() {
        let mut residents = engine.subagents.lock().unwrap();
        let new_root = residents.root_of(new_parent_id);
        for child_id in &transferred_ids {
            let old_owner = residents.map.get_mut(child_id).map(|activation| {
                let prev = std::mem::replace(&mut activation.parent, new_parent_id.to_owned());
                activation.root = new_root.clone();
                prev
            });
            if let Some(prev) = old_owner {
                if let Some(owner) = residents.map.get_mut(&prev) {
                    owner.owned.remove(child_id);
                }
                if let Some(owner) = residents.map.get_mut(new_parent_id) {
                    owner.owned.insert(child_id.clone());
                }
            }
        }
    }
    if !transferred_catalog.is_empty() {
        engine
            .open_for_writing(&new_parent)
            .map_err(Failure::unavailable)?;
        let events: Vec<Event> = transferred_catalog
            .into_iter()
            .map(|data| Event::new("subagent/catalog", data))
            .collect();
        new_parent.record(events).map_err(Failure::unavailable)?;
    }
    Ok(transferred_ids.len())
}

/// 一个会话自己记下的子 agent（父会话的 `subagent/catalog`，不含 fork 继承来的），按记下的先后。
fn catalog(events: &[Event]) -> Vec<SubagentCatalogEntry> {
    own_events(events)
        .iter()
        .filter(|event| event.kind == "subagent/catalog")
        .filter_map(|event| {
            Some(SubagentCatalogEntry {
                id: event.data["childId"].as_str()?.to_owned(),
                created_at: event.data["childCreatedAt"].as_u64().unwrap_or_default(),
                mode: event.data["mode"].as_str().unwrap_or_default().to_owned(),
                label: event.data["label"].as_str().map(str::to_owned),
            })
        })
        .collect()
}

/// 会话直接的子 agent（0.12 的 `listChildren`）；没有这个会话时为 None。
fn list_children(engine: &Engine, parent: &str) -> Option<Vec<SubagentCatalogEntry>> {
    let session = engine.session(parent).ok().flatten()?;
    let events = session.state.lock().unwrap().events.clone();
    Some(catalog(&events))
}

/// 子 agent 此刻在不在跑。
fn activity(engine: &Engine, id: &str) -> &'static str {
    match engine.session(id) {
        Ok(Some(session)) if session.running() => "running",
        _ => "inactive",
    }
}

/// 整棵树，前序（0.12 的 `listDescendants`）：每行带父会话与深度；外部的子 agent 是叶子，读不出的子会话给一行诊断、这个分支到此为止；
/// 模式不认识的给一行诊断，它的子 agent 照常列。不把子 agent 跑起来。根读不出时为 None。
fn list_descendants(engine: &Engine, root: &str) -> Option<Vec<SubagentDescendantEntry>> {
    let mut stack: Vec<(SubagentCatalogEntry, String, u64)> = list_children(engine, root)?
        .into_iter()
        .rev()
        .map(|entry| (entry, root.to_owned(), 1))
        .collect();
    let mut visited = HashSet::from([root.to_owned()]);
    let mut rows = Vec::new();
    while let Some((entry, parent_id, depth)) = stack.pop() {
        if !visited.insert(entry.id.clone()) {
            continue;
        }
        let children = if entry.mode == "external" {
            Ok(Vec::new())
        } else {
            match engine.session(&entry.id) {
                Ok(Some(session)) => {
                    let events = session.state.lock().unwrap().events.clone();
                    Ok(catalog(&events))
                }
                Ok(None) => Err("unavailable"),
                Err(_) => Err("corrupt"),
            }
        };
        let children = match children {
            Ok(children) => children,
            Err(reason) => {
                rows.push(SubagentDescendantEntry::Diagnostic {
                    id: entry.id,
                    parent_id,
                    depth,
                    reason: reason.to_owned(),
                });
                continue;
            }
        };
        if entry.mode == "unknown" {
            rows.push(SubagentDescendantEntry::Diagnostic {
                id: entry.id.clone(),
                parent_id,
                depth,
                reason: "unsupported".to_owned(),
            });
        } else {
            rows.push(SubagentDescendantEntry::Child {
                activity: activity(engine, &entry.id).to_owned(),
                has_children: !children.is_empty(),
                id: entry.id.clone(),
                parent_id,
                depth,
                mode: entry.mode,
                label: entry.label,
            });
        }
        // 前序：后进先出，倒序压栈
        for child in children.into_iter().rev() {
            stack.push((child, entry.id.clone(), depth + 1));
        }
    }
    Some(rows)
}

/// `list_agents` 的列表（0.12 的 `tool-subagent-control/list-agents`）：`children` 列直接的子 agent，`descendants` 前序列出
/// 整棵树并带上父会话与深度。只列可续的子 agent；读不出的子会话在 descendants 里列为诊断。
fn list_agents(engine: &Arc<Engine>, caller: &str, descendants: bool) -> String {
    let lines: Vec<String> = if descendants {
        list_descendants(engine, caller)
            .unwrap_or_default()
            .into_iter()
            .filter_map(|row| match row {
                SubagentDescendantEntry::Child {
                    id,
                    parent_id,
                    depth,
                    mode,
                    label,
                    activity,
                    ..
                } => (mode == "continuable").then(|| {
                    format!(
                        "{id} [{activity}] parent={parent_id} depth={depth} — {}",
                        label.unwrap_or_default()
                    )
                }),
                SubagentDescendantEntry::Diagnostic {
                    id,
                    parent_id,
                    depth,
                    reason,
                } => Some(format!(
                    "{id} [diagnostic: {reason}] parent={parent_id} depth={depth}"
                )),
            })
            .collect()
    } else {
        list_children(engine, caller)
            .unwrap_or_default()
            .into_iter()
            .filter(|entry| entry.mode == "continuable")
            .map(|entry| {
                format!(
                    "{} [{}] — {}",
                    entry.id,
                    activity(engine, &entry.id),
                    entry.label.unwrap_or_default()
                )
            })
            .collect()
    };
    if lines.is_empty() {
        "(no subagents)".into()
    } else {
        lines.join("\n")
    }
}

/// 作为子 agent 的这一段运行没能记下 `turn/end` 就失败了。
pub(crate) fn mark_failed(engine: &Engine, id: &str) {
    if let Some(activation) = engine.subagents.lock().unwrap().map.get_mut(id) {
        activation.failed = true;
    }
}

/// 子 agent 这一段的结局（0.12 的 epochStopReason，经 foldConsumedWork）：最后一个算数的 `turn/end`（有过步骤，或认领了
/// 输入却没正常完成）的原因；接受的输入在没有轮次开始前就被取消时算作停止。
fn stop_reason(events: &[Event]) -> &'static str {
    let mut stepped = HashSet::new();
    let mut claimed = HashSet::new();
    let mut open: Option<u64> = None;
    let mut end: Option<&Value> = None;
    let mut dropped_unrun = false;
    for event in events {
        match event.kind.as_str() {
            "turn/start" => open = event.data["turn"].as_u64(),
            "step/start" => {
                if let Some(turn) = event.data["turn"].as_u64() {
                    stepped.insert(turn);
                }
            }
            "agent/inbox/spliced" if event.data.get("removedCount").is_some() => {
                if event.data["outcome"] == "canceled" {
                    dropped_unrun |= event.data["inserted"].as_array().is_none_or(Vec::is_empty);
                } else if let Some(turn) = open {
                    claimed.insert(turn);
                }
            }
            "turn/end" => {
                open = None;
                let turn = event.data["turn"].as_u64().unwrap_or_default();
                let reason = &event.data["reason"];
                let accounts = reason["kind"] != "completed";
                if stepped.remove(&turn) || (claimed.remove(&turn) && accounts) {
                    end = Some(reason);
                    dropped_unrun = false;
                }
            }
            _ => {}
        }
    }
    match end.and_then(|reason| reason["kind"].as_str()) {
        Some("max-tokens") => "max-tokens",
        Some("aborted" | "interrupted") => "aborted",
        Some("error") => "error",
        Some("blocked") => "refusal",
        None | Some("completed") => {
            if dropped_unrun {
                "aborted"
            } else {
                "completed"
            }
        }
        Some(_) => "error",
    }
}

/// 子 agent 最后的回复（0.12 的 finalAssistantOutput）：最后一条内容不为空的助手回复。
fn final_output(events: &[Event]) -> Vec<Value> {
    events
        .iter()
        .filter(|event| event.kind == "assistant/message")
        .filter_map(|event| event.data["message"]["content"].as_array())
        .filter(|content| !content.is_empty())
        .next_back()
        .cloned()
        .unwrap_or_default()
}

/// 结算通知（0.12 的 createSettlementMessage）：一句结局、子 agent 最后回复里的正文（没有时说明没有），来源记下子会话。
fn settlement_message(child: &str, stop_reason: &str, output: &[Value]) -> Value {
    let subject = format!("Background subagent {child}");
    let summary = match stop_reason {
        "completed" => {
            format!("{subject} finished and will do no further work unless you send it more.")
        }
        "aborted" => format!("{subject} was stopped before it finished."),
        "max-tokens" => format!("{subject} ran out of room before it finished."),
        "refusal" => format!("{subject} declined the task."),
        _ => format!("{subject} failed before it finished."),
    };
    let closing: Vec<Value> = output
        .iter()
        .filter(|block| {
            block["type"] == "text" && block["text"].as_str().is_some_and(|text| !text.is_empty())
        })
        .map(|block| json!({ "type": "text", "text": block["text"] }))
        .collect();
    let mut content = vec![json!({ "type": "text", "text": summary })];
    if closing.is_empty() {
        content.push(json!({ "type": "text", "text": "It left no closing message." }));
    } else {
        content.push(json!({ "type": "text", "text": "Its closing message:" }));
        content.extend(closing);
    }
    user_message_with(
        content,
        json!({
            "kind": "subagent-settled",
            "form": "notice",
            "summary": crate::turn::bound_summary(&summary),
            "senderSessionId": child,
        }),
    )
}

/// 子 agent 的驱动停下后检查能否结算（0.12 的 watchLocalSettlement 与 finishDisposal）：不在跑、名下没有子 agent、
/// 没有待处理的输入（失败时不看）就结算——撤下它自己的注册、放下写锁、把结局通知父会话（父空闲时排队，在跑时插话），
/// 再看它的父 agent（同样是常驻的子 agent 时）能否结算。不是常驻的子 agent 时什么也不做。
pub(crate) fn settle(engine: &Arc<Engine>, id: &str) {
    let mut pending = vec![id.to_owned()];
    let mut notifications: Vec<(
        String,
        String,
        Value,
        Option<Arc<ftai_llm::routes::Resolved>>,
        bool,
    )> = Vec::new();
    {
        let mut residents = engine.subagents.lock().unwrap();
        while let Some(id) = pending.pop() {
            let Some(activation) = residents.map.get(&id) else {
                continue;
            };
            let Ok(Some(session)) = engine.session(&id) else {
                continue;
            };
            if session.running() || !activation.owned.is_empty() {
                continue;
            }
            if !activation.failed && !activation.closing && session.inbox().has_pending() {
                continue;
            }
            let activation = residents.map.remove(&id).expect("checked above");
            let (reason, output) = {
                let events = session.model_events();
                let epoch: Vec<Event> = events
                    .iter()
                    .filter(|event| event.seq >= activation.output_start)
                    .cloned()
                    .collect();
                let reason = if activation.failed {
                    "error"
                } else {
                    stop_reason(&epoch)
                };
                (reason, final_output(&epoch))
            };
            activation.scope.dispose();
            engine.registry.forget_agent(&id);
            engine.release_writer(&session);
            // 父 agent 自己正在撤销时不再通知：通知会让它又跑一轮
            let parent_closing = residents
                .map
                .get(&activation.parent)
                .is_some_and(|parent| parent.closing);
            if activation.notify_parent && !parent_closing {
                let notice = settlement_message(&id, reason, &output);
                notifications.push((
                    id.clone(),
                    activation.parent.clone(),
                    notice,
                    activation.subscription.clone(),
                    activation.quiet_on_settle,
                ));
            }
            if let Some(owner) = residents.map.get_mut(&activation.parent) {
                owner.owned.remove(&id);
                pending.push(activation.parent.clone());
            }
            residents.send_edge(Edge::End(SubagentRunEndInfo {
                run_id: activation.run_id,
                provider: activation.provider,
                id,
                local: true,
                stop_reason: reason.to_owned(),
                last_assistant_message: (!output.is_empty()).then(|| output.clone()),
            }));
            activation.outcome.send_replace(Some(SubagentResult {
                output,
                stop_reason: reason.to_owned(),
            }));
        }
    }
    // 在释放全局 subagents 锁之后再投递给父会话，避免跨会话锁嵌套，并统一经自动唤醒闸门管控。
    for (child_id, parent_id, notice, subscription, quiet_if_idle) in notifications {
        if let Ok(Some(parent)) = engine.session(&parent_id)
            && let Err(error) =
                crate::turn::send_background(engine, &parent, notice, subscription, quiet_if_idle)
        {
            tracing::warn!(
                child = child_id,
                "subagent settlement notice was not delivered to its parent: {error:#}"
            );
        }
    }
}

/// 停下并放开这一段常驻（0.12 的 activation.dispose）：不再收新的输入，丢掉待处理的，停下在跑的一轮，它的子 agent 先放开，之后结算。
/// `run_id` 对不上（已经结算、后来又续上了）时什么也不做：调用方只能放开它起的那一段。结算之后才返回。
async fn dispose(engine: &Arc<Engine>, id: &str, run_id: &str) {
    let (mut settled, owned) = {
        let mut residents = engine.subagents.lock().unwrap();
        let Some(activation) = residents
            .map
            .get_mut(id)
            .filter(|activation| activation.run_id == run_id)
        else {
            return;
        };
        activation.closing = true;
        let settled = activation.outcome.subscribe();
        let children = activation.owned.clone();
        let owned: Vec<(String, String)> = children
            .into_iter()
            .filter_map(|child| {
                let run = residents.map.get(&child)?.run_id.clone();
                Some((child, run))
            })
            .collect();
        (settled, owned)
    };
    let session = engine.session(id).ok().flatten();
    if let Some(session) = &session {
        crate::turn::cancel_dropping_queue(session, json!({ "kind": "parent" }));
    }
    for (child, run) in owned {
        Box::pin(dispose(engine, &child, &run)).await;
    }
    if let Some(session) = &session {
        session.when_idle().await;
    }
    // 空闲着被撤销的没有驱动来结算；驱动刚停的已经结算过，这里什么也不做
    settle(engine, id);
    let _ = settled.wait_for(Option::is_some).await;
}

/// 等这个会话下面在进展的子孙停下（0.12 的 waitForChildren），不取消它们。空闲、有待处理的输入在等下一次唤醒的不等；名下有子 agent 的
/// 等它的子 agent（它们也在清单里）。结论是有没有等过，调用方据此再看一次父会话是否空闲。
async fn wait_for_children(engine: &Arc<Engine>, parent: &str) -> bool {
    let mut observed = false;
    loop {
        let waits: Vec<BoxFuture<'static, ()>> = {
            let residents = engine.subagents.lock().unwrap();
            residents
                .map
                .iter()
                .filter(|(id, _)| residents.descends_from(id, parent))
                .filter_map(|(id, activation)| {
                    let session = engine.live(id)?;
                    if session.running() {
                        return Some(async move { session.when_idle().await }.boxed());
                    }
                    if !activation.owned.is_empty()
                        || (!activation.failed
                            && !activation.closing
                            && session.inbox().has_pending())
                    {
                        return None;
                    }
                    let mut settled = activation.outcome.subscribe();
                    Some(
                        async move {
                            let _ = settled.wait_for(Option::is_some).await;
                        }
                        .boxed(),
                    )
                })
                .collect()
        };
        if waits.is_empty() {
            return observed;
        }
        observed = true;
        futures::future::join_all(waits).await;
    }
}

// ── 给 TS 插件的服务 ─────────────────────────────────────────────────────────

/// 扩展点表的 `subagents`（0.12 的 `ctx.subagents`）。只是翻译：起、发消息、打断与列出都是上面那些工具也在用的函数。
struct Service(Weak<Engine>);

impl Service {
    fn engine(&self) -> anyhow::Result<Arc<Engine>> {
        self.0
            .upgrade()
            .ok_or_else(|| anyhow::anyhow!("the agent core is gone"))
    }

    fn with<T, F, Fut>(&self, run: F) -> BoxFuture<'static, anyhow::Result<T>>
    where
        F: FnOnce(Arc<Engine>) -> Fut + Send + 'static,
        Fut: Future<Output = anyhow::Result<T>> + Send + 'static,
        T: Send + 'static,
    {
        let engine = self.engine();
        async move { run(engine?).await }.boxed()
    }
}

fn session_not_found(id: &str) -> anyhow::Error {
    ApiError::new(
        "agent/session-not-found",
        format!("session {id} does not exist"),
    )
    .into()
}

/// 插件给的内容：图片与文件要在附件存储里（编出来的引用写进会话后，之后的请求都读不出来）。
async fn checked_content(engine: &Engine, content: Vec<UserContent>) -> anyhow::Result<Vec<Value>> {
    let mut blocks = Vec::with_capacity(content.len());
    for block in content {
        crate::driving::block_readable(&engine.ctx, &block)
            .await
            .map_err(|error| {
                ApiError::new(
                    "invalid_params",
                    format!("invalid attachment in message: {error}"),
                )
            })?;
        blocks.push(serde_json::to_value(block)?);
    }
    Ok(blocks)
}

/// 插件在任意父会话下起子 agent：父会话可以是空闲的；归档的会话不再起新的工作。
async fn start_activation(
    engine: &Arc<Engine>,
    spec: SubagentActivationRequest,
) -> anyhow::Result<Started> {
    let SubagentActivationRequest {
        provider,
        label,
        child_id,
        request,
        delivery,
    } = spec;
    let Some(provider) = Provider::named(&provider) else {
        return Err(Failure::coded(
            format!("no subagent provider registered for \"{provider}\""),
            "NO_PROVIDER",
        )
        .api_error());
    };
    if child_id.as_deref() == Some("") {
        return Err(ApiError::new("invalid_params", "childId must not be empty").into());
    }
    let parent = engine
        .session(&request.parent)?
        .ok_or_else(|| session_not_found(&request.parent))?;
    if crate::archive::is_archived(engine, &request.parent) {
        return Err(ApiError::new(
            "agent/session-archived",
            format!("session {} is archived", request.parent),
        )
        .into());
    }
    let prompt = checked_content(engine, request.prompt).await?;
    let parent_cwd = engine.working_directory(&parent);
    start(
        engine,
        provider,
        &request.parent,
        &parent_cwd,
        StartArgs {
            label,
            prompt,
            cwd: request.cwd,
            child_id,
            notify_parent: delivery == SubagentDelivery::Parent,
            options: request.agent_options.unwrap_or_default(),
            max_depth: request.max_depth,
            tool_filter: request.tool_filter,
            persona: request.persona,
        },
        None,
    )
    .map_err(Failure::api_error)
}

impl SubagentsApi for Service {
    fn list(&self, _caller: &Caller) -> BoxFuture<'static, anyhow::Result<Vec<String>>> {
        let names = [Provider::Spawn, Provider::Fork].map(|provider| provider.name().to_owned());
        async move { Ok(names.into()) }.boxed()
    }

    fn start_activation(
        &self,
        _caller: &Caller,
        spec: SubagentActivationRequest,
    ) -> BoxStream<'static, anyhow::Result<SubagentActivationFrame>> {
        let engine = self.engine();
        stream::once(async move { start_activation(&engine?, spec).await })
            .flat_map(|started| match started {
                Err(error) => stream::iter([Err(error)]).boxed(),
                Ok(Started {
                    child_id,
                    message_id,
                    run_id,
                    mut settled,
                }) => stream::iter([Ok(SubagentActivationFrame::Started {
                    child_id,
                    message_id,
                    run_id,
                })])
                .chain(stream::once(async move {
                    let result = settled
                        .wait_for(Option::is_some)
                        .await
                        .map_err(|_| anyhow::anyhow!("the agent core is gone"))?
                        .clone()
                        .expect("checked by wait_for");
                    Ok(SubagentActivationFrame::Settled { result })
                }))
                .boxed(),
            })
            .boxed()
    }

    fn dispose_activation(
        &self,
        _caller: &Caller,
        child_id: String,
        run_id: String,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            dispose(&engine, &child_id, &run_id).await;
            Ok(())
        })
    }

    fn send_message(
        &self,
        _caller: &Caller,
        sender: String,
        target: String,
        content: Vec<UserContent>,
    ) -> BoxFuture<'static, anyhow::Result<String>> {
        self.with(move |engine| async move {
            let content = checked_content(&engine, content).await?;
            send_message(&engine, &sender, &target, content, None).map_err(Failure::api_error)
        })
    }

    fn interrupt(
        &self,
        _caller: &Caller,
        target: String,
        authority: SubagentInterruptAuthority,
    ) -> BoxFuture<'static, anyhow::Result<()>> {
        self.with(move |engine| async move {
            interrupt(&engine, &target, &authority).map_err(Failure::api_error)
        })
    }

    fn list_children(
        &self,
        _caller: &Caller,
        parent: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<SubagentCatalogEntry>>> {
        self.with(move |engine| async move {
            list_children(&engine, &parent).ok_or_else(|| session_not_found(&parent))
        })
    }

    fn list_descendants(
        &self,
        _caller: &Caller,
        root: String,
    ) -> BoxFuture<'static, anyhow::Result<Vec<SubagentDescendantEntry>>> {
        self.with(move |engine| async move {
            list_descendants(&engine, &root).ok_or_else(|| session_not_found(&root))
        })
    }

    fn wait_for_children(
        &self,
        _caller: &Caller,
        parent: String,
    ) -> BoxFuture<'static, anyhow::Result<bool>> {
        self.with(move |engine| async move { Ok(wait_for_children(&engine, &parent).await) })
    }
}

// ── 工具 ──────────────────────────────────────────────────────────────────

const CWD_DESCRIPTION: &str = "Initial child working directory. Relative paths use your current directory; omitted inherits it. Later directory changes in either agent are independent.";
const MANAGED: &str = " This tool starts an independently managed subagent and immediately returns its id. The runtime notifies you when it finishes. The child reports results with `send_message`; use `send_message` to steer it while running or continue its conversation after it finishes.";

/// 委派工具的说明与 prompt 参数的说明（0.12 的 `tool-subagent` 的 providerWording：fork 的子 agent 看得到已完成的轮次）。
fn wording(provider: Provider) -> (String, &'static str) {
    match provider {
        Provider::Spawn => (
            format!(
                "Delegate a self-contained task to a subagent (a separate agent that works in its own context) to offload focused, independent work — research, a scoped implementation, an analysis — so it does not consume this conversation's context. The subagent returns its result, not its intermediate steps.{MANAGED}"
            ),
            "A self-contained task with the context the subagent needs, how to check success, and what evidence to return.",
        ),
        Provider::Fork => (
            format!(
                "Delegate a task to a subagent that inherits this conversation: a child agent seeded with all completed turns so far (it does not see the current in-flight turn). Use this when the subtask builds on this conversation's context — a follow-up analysis, a review, a continuation — without consuming this conversation's context for the work itself. You receive its result, not its intermediate steps.{MANAGED}"
            ),
            "The task beyond the completed turns the subagent inherits. Include new context, how to check success, and what evidence to return.",
        ),
    }
}

fn delegation_parameters(provider: Provider) -> Value {
    json!({
        "type": "object",
        "properties": {
            "cwd": { "type": "string", "description": CWD_DESCRIPTION },
            "description": { "type": "string", "description": "A short (3-5 word) description of the delegated task, for display." },
            "prompt": { "type": "string", "description": wording(provider).1 },
        },
        "required": ["description", "prompt"],
    })
}

fn send_message_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "agent_id": { "type": "string", "description": "The agent id of your direct continuable child, or your direct parent when you are a resident continuable child." },
            "message": { "type": "string", "description": "The message to deliver to the agent." },
        },
        "required": ["agent_id", "message"],
    })
}

fn interrupt_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "agent_id": { "type": "string", "description": "The id of a direct subagent to stop." },
            "agent_ids": {
                "type": "array",
                "items": { "type": "string" },
                "description": "Optional list of direct subagent ids to stop in one call."
            },
        },
    })
}

fn list_parameters() -> Value {
    json!({
        "type": "object",
        "properties": {
            "scope": {
                "type": "string",
                "description": "children (default) lists direct subagents, which accept send_message in any status. descendants lists the tree below you with each entry's parent session id and depth (nested subagents are not supported).",
                "enum": ["children", "descendants"],
            },
        },
    })
}

/// 五个工具共用一个执行者，按名字分派。工具挂在引擎的注册表里，只留弱引用。
struct SubagentTool {
    engine: Weak<Engine>,
    name: &'static str,
    parameters: Value,
}

impl ToolExecutor for SubagentTool {
    fn execute(&self, exec: ToolExecution, cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let engine = self.engine.upgrade();
        let name = self.name;
        let parameters = self.parameters.clone();
        async move {
            let Some(engine) = engine else {
                return ToolResult::error(&format!("{name} requires a calling agent"));
            };
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let text = |key: &str| value[key].as_str().map(str::to_owned);
            let caller = exec.agent.id.as_str();
            // execute_tool 代执行时 model 为 None；仅原生回路刚产出的工具调用能沿用父任务授权。
            let subscription = exec.model.as_ref().and_then(|model| {
                let session = engine.live(caller)?;
                let route = session.state.lock().unwrap().subscription.clone()?;
                (route.provider == model.provider && route.model.id == model.model).then_some(route)
            });
            let outcome = match name {
                "subagent" | "subagent_fork" => {
                    let provider = if name == "subagent" {
                        Provider::Spawn
                    } else {
                        Provider::Fork
                    };
                    let args = StartArgs::of_tool(
                        text("description").unwrap_or_default(),
                        text("prompt").unwrap_or_default(),
                        text("cwd"),
                    );
                    start(&engine, provider, caller, &cwd, args, subscription).map(|started| {
                        // 子会话 id 另写进 meta（模型看不到）：界面据此把这次委派与它建出的子 agent 对上，
                        // 不去解析给模型的文字（同 chat_create 的 meta.sessionId）
                        ToolResult::ok(format!("started subagent {}", started.child_id))
                            .with_meta(json!({ "sessionId": started.child_id }))
                    })
                }
                "send_message" => {
                    let target = text("agent_id").unwrap_or_default();
                    let content = vec![text_block(&text("message").unwrap_or_default())];
                    send_message(&engine, caller, &target, content, subscription)
                        .map(|_| ToolResult::ok(format!("message delivered to agent {target}")))
                }
                "interrupt_agent" => {
                    let mut targets: Vec<String> = Vec::new();
                    if let Some(single) = text("agent_id").filter(|s| !s.is_empty()) {
                        targets.push(single);
                    }
                    if let Some(list) = value["agent_ids"].as_array() {
                        for item in list {
                            if let Some(id) = item.as_str().filter(|s| !s.is_empty())
                                && !targets.iter().any(|existing| existing == id)
                            {
                                targets.push(id.to_owned());
                            }
                        }
                    }
                    if targets.is_empty() {
                        Err(Failure::coded(
                            "interrupt_agent requires agent_id or a non-empty agent_ids list",
                            "INVALID_ARGS",
                        ))
                    } else {
                        let authority = SubagentInterruptAuthority::Ancestor {
                            agent: caller.to_owned(),
                        };
                        let mut stopped = Vec::with_capacity(targets.len());
                        let mut err = None;
                        for target in &targets {
                            if let Err(failure) = interrupt(&engine, target, &authority) {
                                err = Some(failure);
                                break;
                            }
                            stopped.push(target.as_str());
                        }
                        if let Some(failure) = err {
                            Err(failure)
                        } else if stopped.len() == 1 {
                            Ok(ToolResult::ok(format!(
                                "interrupt requested for agent {}",
                                stopped[0]
                            )))
                        } else {
                            Ok(ToolResult::ok(format!(
                                "interrupt requested for {} agents: {}",
                                stopped.len(),
                                stopped.join(", ")
                            )))
                        }
                    }
                }
                _ => Ok(ToolResult::ok(list_agents(
                    &engine,
                    caller,
                    text("scope").as_deref() == Some("descendants"),
                ))),
            };
            outcome.unwrap_or_else(Failure::tool_result)
        }
        .boxed()
    }

    /// 两种委派可以同一条回复里一起发出（0.12 的 `tool-subagent` 声明并发安全）；控制工具独占。
    fn concurrency_safe(&self, _arguments: &str) -> bool {
        matches!(self.name, "subagent" | "subagent_fork")
    }
}

/// 委派工具的系统提示段（0.12 的 `tool-subagent` 每个实例一段）：看得到的委派工具共用一句，只由按名字排第一的那段写出。
fn guidance(input: &Assemble<'_>, tool: &str) -> String {
    let visible: Vec<&str> = input
        .tools
        .iter()
        .map(|candidate| candidate.schema.name.as_str())
        .filter(|name| matches!(*name, "subagent" | "subagent_fork"))
        .collect();
    if visible.first() != Some(&tool) {
        return String::new();
    }
    let names: Vec<String> = visible.iter().map(|name| format!("`{name}`")).collect();
    format!(
        "Start independent delegations with {} together in one assistant message and continue useful work while they run.",
        names.join(" or ")
    )
}

/// 作为一个核心插件注册（同组合包 delegation 组里的 tool-subagent、tool-subagent-fork、tool-subagent-control 与
/// tool-subagent-list-agents），停用时工具与提示段随之撤销。
/// 一个会话在跑的子孙 agent（0.12 的 runningDescendants）：沿会话头的血缘（`parentSession` 加 subagent 来源）往下，任意深度，
/// 只看内存里的会话。分叉出的会话不带 subagent 来源，是独立的对话。
fn running_descendants(engine: &Engine, root: &str) -> Vec<Arc<LiveSession>> {
    let mut children: HashMap<String, Vec<Arc<LiveSession>>> = HashMap::new();
    for session in engine.live_sessions() {
        let is_subagent = session.header().origin.as_deref() == Some("subagent");
        if is_subagent && let Some(parent) = effective_parent_of(&session) {
            children.entry(parent).or_default().push(session);
        }
    }
    let mut running = Vec::new();
    let mut pending = vec![root.to_owned()];
    let mut visited = HashSet::new();
    while let Some(parent) = pending.pop() {
        if !visited.insert(parent.clone()) {
            continue;
        }
        for child in children.get(&parent).into_iter().flatten() {
            if child.running() {
                running.push(child.clone());
            }
            pending.push(child.id.clone());
        }
    }
    running
}

/// 归档会话时（0.12 的 `subagent` 的 installSubagentArchiveAdmission）：问工作时回在跑的子孙（id，有描述时带标签），停下时
/// 像父 agent 打断那样取消它们。
fn archive_admission(ctx: &Context, engine: &Arc<Engine>) {
    let weak = Arc::downgrade(engine);
    ctx.on_waterfall::<WorkspaceSessionActivity, _, _>(
        move |request: SessionActivityRequest, next| {
            let items: Vec<SessionActivityItem> = weak
                .upgrade()
                .map(|engine| running_descendants(&engine, &request.session_id))
                .unwrap_or_default()
                .iter()
                .map(|child| {
                    let events = child.state.lock().unwrap().events.clone();
                    SessionActivityItem {
                        id: child.id.clone(),
                        label: descriptor(&events)
                            .and_then(|data| data["label"].as_str())
                            .map(str::to_owned),
                    }
                })
                .collect();
            async move {
                let mut activity = next.run(request).await;
                if !items.is_empty() {
                    activity.insert(
                        0,
                        SessionActivity {
                            kind: "subagent".into(),
                            items: Some(items),
                        },
                    );
                }
                activity
            }
        },
    );
    let weak = Arc::downgrade(engine);
    ctx.on::<WorkspaceSessionStop, _, _>(move |request: SessionActivityRequest| {
        if let Some(engine) = weak.upgrade() {
            for child in running_descendants(&engine, &request.session_id) {
                crate::turn::cancel_turn(&child, json!({ "kind": "parent" }));
            }
        }
        async { Ok(()) }
    });
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("subagent", |ctx: Context, (): ()| async move {
        let registry = ctx
            .get(TOOLS)
            .ok_or_else(|| anyhow::anyhow!("tool registry is gone"))?;
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        archive_admission(&ctx, &engine);
        // 一段常驻的两条边按发生的先后发：结算在常驻表的锁里，不能在那里等监听者
        let (edges, mut pending) = mpsc::unbounded_channel();
        engine.subagents.lock().unwrap().edges = Some(edges);
        let emitting = ctx.clone();
        ctx.spawn(async move {
            while let Some(edge) = pending.recv().await {
                match edge {
                    Edge::Start(info) => emitting.emit::<SubagentStartPoint>(info).await,
                    Edge::End(info) => emitting.emit::<SubagentEndPoint>(info).await,
                }
            }
        });
        ctx.provide(
            SUBAGENTS_API,
            Arc::new(Service(Arc::downgrade(&engine))) as Arc<dyn SubagentsApi>,
        )?;
        let mut tools: Vec<(&'static str, String, Value)> = Vec::new();
        for provider in [Provider::Spawn, Provider::Fork] {
            tools.push((provider.tool(), wording(provider).0, delegation_parameters(provider)));
        }
        tools.push((
            "send_message",
            "Send a message to an agent. A working agent receives it at its next step; an idle agent starts a new turn with it. Returns delivery confirmation, not the agent's answer.".into(),
            send_message_parameters(),
        ));
        tools.push((
            "interrupt_agent",
            "Ask a subagent to stop its current work. This call returns without waiting for it to stop. You can continue its conversation later with send_message.".into(),
            interrupt_parameters(),
        ));
        tools.push((
            "list_agents",
            "List subagents you started, with their ids, labels, and status. running means it is working; inactive means it is not currently working. You will be notified when a subagent finishes; there is no need to keep checking its status. Use send_message to continue the conversation.".into(),
            list_parameters(),
        ));
        for (name, description, parameters) in tools {
            let tool = Tool {
                schema: ToolSchema {
                    name: name.into(),
                    description,
                    parameters: parameters.clone(),
                },
                executor: Arc::new(SubagentTool {
                    engine: Arc::downgrade(&engine),
                    name,
                    parameters,
                }),
                needs_approval: false,
            };
            // send_message 在核心清单里，常驻；其余按需加载
            if name == "send_message" {
                registry.register(&ctx, None, tool)?;
            } else {
                registry.register_deferred(&ctx, None, SUBAGENT_GROUP, tool)?;
            }
        }
        registry.tool_group(
            &ctx,
            SUBAGENT_GROUP,
            ToolGroup {
                purpose: "Delegate independent work to subagents, list the subagents you started, or ask one to stop".into(),
                instructions: String::new(),
            },
        );
        for provider in [Provider::Spawn, Provider::Fork] {
            let tool = provider.tool();
            registry.section_with(
                &ctx,
                None,
                &format!("tool:{tool}"),
                TOOL_SUBAGENT_ORDER,
                Arc::new(move |input: &Assemble<'_>| guidance(input, tool)),
            );
        }
        Ok(())
    })
    .inject(&[TOOLS.name(), ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, seq: u64, data: Value) -> Event {
        let mut event = Event::new(kind, data);
        event.seq = seq;
        event
    }

    #[test]
    fn stop_reason_follows_the_consumed_work() {
        let spliced = |seq, outcome: &str| {
            event(
                "agent/inbox/spliced",
                seq,
                json!({ "target": "next-turn", "start": 0, "removedCount": 1, "inserted": [], "outcome": outcome }),
            )
        };
        let completed = [
            event("turn/start", 0, json!({ "turn": 1 })),
            spliced(1, "claimed"),
            event("step/start", 2, json!({ "turn": 1, "step": 1 })),
            event(
                "turn/end",
                3,
                json!({ "turn": 1, "reason": { "kind": "completed" } }),
            ),
        ];
        assert_eq!(stop_reason(&completed), "completed");
        let aborted = [
            event("turn/start", 0, json!({ "turn": 1 })),
            event("step/start", 1, json!({ "turn": 1, "step": 1 })),
            event(
                "turn/end",
                2,
                json!({ "turn": 1, "reason": { "kind": "aborted", "reason": { "kind": "parent" } } }),
            ),
        ];
        assert_eq!(stop_reason(&aborted), "aborted");
        // 接受的输入在轮次开始前被取消
        assert_eq!(stop_reason(&[spliced(0, "canceled")]), "aborted");
    }

    #[test]
    fn paths_resolve_like_node() {
        assert_eq!(
            resolve(Path::new("/w/a"), "../b/./c"),
            PathBuf::from("/w/b/c")
        );
        assert_eq!(resolve(Path::new("/w/a"), "/x"), PathBuf::from("/x"));
    }
}
