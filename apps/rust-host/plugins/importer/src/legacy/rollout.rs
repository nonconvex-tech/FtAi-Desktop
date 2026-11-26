//! 旧版 rollout 文件的逐行解析与落盘过滤（同 0.12 导入器的 `rollout.ts`），照 app-server `thread/read`（includeTurns）读 rollout 的方式：
//! - 每行 `{timestamp, type, payload}`；不是 JSON、或反序列化不成旧版 Rust 类型的行丢弃（`RolloutRecorder::load_rollout_items`）；
//! - 只留会落盘的项（`ftai_rollout::is_persisted_rollout_item`），再交给回放（[`super::thread_history`]）。
//!
//! 回放给没有显式开始的轮次起 id 时用「第几个留下来的项」（`rollout-N`），所以哪些行被丢弃、哪些项被滤掉要与旧版完全一致。
//! 回放会读的事件按 serde 的规则校验必填字段与枚举值（缺了就整行丢弃）；回放不读、但会计入序号的项（模型请求、token 统计等）
//! 只认类型，不校验内容。规则逐条照 0.12 的 zod 写法：`Option` 缺失与 null 都是 None；带默认值的 `Vec`、`String` 只有缺失才取
//! 默认，显式的 null 是错误。

use indexmap::IndexMap;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Deserializer};
use serde_json::{Map, Value};

use super::path_uri::{PathUri, parse_path_uri};

/// `std::time::Duration` 的 serde 形状。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct Duration {
    pub secs: u64,
    pub nanos: u64,
}

impl Duration {
    pub fn millis(&self) -> u64 {
        self.secs * 1000 + self.nanos / 1_000_000
    }
}

/// 字段可以缺失（取 None），出现时不能是 null（zod 的 `.optional()`）。
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    T::deserialize(deserializer).map(Some)
}

/// 出现时不能是 null 的 Vec（`#[serde(default)]`，同 0.12 的 `vec`）。
fn vec<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Vec<T>, D::Error> {
    Vec::<T>::deserialize(deserializer)
}

/// 任意 JSON，缺失时为 None（zod 的 `z.unknown()`）。
fn any<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

/// 任意 JSON，必须出现（可以是 null）。
fn required<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Value, D::Error> {
    Value::deserialize(deserializer)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ImageDetail {
    Auto,
    Low,
    High,
    Original,
}

impl ImageDetail {
    pub fn as_str(self) -> &'static str {
        match self {
            ImageDetail::Auto => "auto",
            ImageDetail::Low => "low",
            ImageDetail::High => "high",
            ImageDetail::Original => "original",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ByteRange {
    pub start: u64,
    pub end: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TextElement {
    pub byte_range: ByteRange,
    pub placeholder: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryCitationEntry {
    pub path: String,
    #[serde(rename = "lineStart")]
    pub line_start: u64,
    #[serde(rename = "lineEnd")]
    pub line_end: u64,
    pub note: String,
}

#[derive(Debug, Clone, Deserialize)]
pub struct MemoryCitation {
    pub entries: Vec<MemoryCitationEntry>,
    #[serde(rename = "rolloutIds")]
    pub rollout_ids: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct UserMessage {
    pub client_id: Option<String>,
    pub message: String,
    pub images: Option<Vec<String>>,
    #[serde(default, deserialize_with = "vec")]
    pub image_details: Vec<Option<ImageDetail>>,
    #[serde(default, deserialize_with = "vec")]
    pub local_images: Vec<String>,
    #[serde(default, deserialize_with = "vec")]
    pub local_image_details: Vec<Option<ImageDetail>>,
    #[serde(default, deserialize_with = "vec")]
    pub text_elements: Vec<TextElement>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Phase {
    Commentary,
    FinalAnswer,
}

impl Phase {
    pub fn as_str(self) -> &'static str {
        match self {
            Phase::Commentary => "commentary",
            Phase::FinalAnswer => "final_answer",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct AgentMessage {
    pub message: String,
    pub phase: Option<Phase>,
    pub memory_citation: Option<MemoryCitation>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TextEvent {
    pub text: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ParsedCommand {
    Read {
        cmd: String,
        name: String,
        path: String,
    },
    ListFiles {
        cmd: String,
        path: Option<String>,
    },
    Search {
        cmd: String,
        query: Option<String>,
        path: Option<String>,
    },
    Unknown {
        cmd: String,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ExecSource {
    Agent,
    UserShell,
    UnifiedExecStartup,
    UnifiedExecInteraction,
}

impl ExecSource {
    /// v2 协议的写法。
    pub fn as_v2(self) -> &'static str {
        match self {
            ExecSource::Agent => "agent",
            ExecSource::UserShell => "userShell",
            ExecSource::UnifiedExecStartup => "unifiedExecStartup",
            ExecSource::UnifiedExecInteraction => "unifiedExecInteraction",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EndStatus {
    Completed,
    Failed,
    Declined,
}

impl EndStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            EndStatus::Completed => "completed",
            EndStatus::Failed => "failed",
            EndStatus::Declined => "declined",
        }
    }
}

fn path_uri<'de, D: Deserializer<'de>>(deserializer: D) -> Result<PathUri, D::Error> {
    let value = String::deserialize(deserializer)?;
    parse_path_uri(&value)
        .ok_or_else(|| serde::de::Error::custom(format!("invalid path uri: {value}")))
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExecCommandEnd {
    pub display_title: Option<String>,
    pub call_id: String,
    pub process_id: Option<String>,
    pub turn_id: String,
    pub command: Vec<String>,
    #[serde(deserialize_with = "path_uri")]
    pub cwd: PathUri,
    pub parsed_cmd: Vec<ParsedCommand>,
    #[serde(default, deserialize_with = "present")]
    pub source: Option<ExecSource>,
    pub stdout: String,
    pub stderr: String,
    #[serde(default, deserialize_with = "present")]
    pub aggregated_output: Option<String>,
    pub exit_code: i64,
    pub duration: Duration,
    pub formatted_output: String,
    pub status: EndStatus,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum FileChange {
    Add {
        content: String,
    },
    Delete {
        content: String,
    },
    Update {
        unified_diff: String,
        move_path: Option<String>,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct PatchApplyEnd {
    pub call_id: String,
    #[serde(default, deserialize_with = "present")]
    pub turn_id: Option<String>,
    pub stdout: String,
    pub stderr: String,
    pub success: bool,
    #[serde(default, deserialize_with = "present")]
    pub changes: Option<IndexMap<String, FileChange>>,
    pub status: EndStatus,
}

#[derive(Debug, Clone, Deserialize)]
pub struct CallToolResult {
    pub content: Vec<Value>,
    #[serde(rename = "structuredContent")]
    pub structured_content: Option<Value>,
    #[serde(rename = "isError")]
    pub is_error: Option<bool>,
    #[serde(rename = "_meta")]
    pub meta: Option<Value>,
}

/// `Result<CallToolResult, String>` 的 serde 形状：外部标签 `Ok` / `Err`。
#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub enum ToolResult {
    Ok(CallToolResult),
    Err(String),
}

#[derive(Debug, Clone, Deserialize)]
pub struct Invocation {
    pub server: String,
    pub tool: String,
    pub arguments: Option<Value>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct McpToolCallEnd {
    pub call_id: String,
    pub invocation: Invocation,
    pub connector_id: Option<String>,
    pub mcp_app_resource_uri: Option<String>,
    pub link_id: Option<String>,
    pub plugin_id: Option<String>,
    pub duration: Duration,
    pub result: ToolResult,
}

/// 网页搜索的动作。类型认得但内容不合格、或类型认不得时都是 Other（serde 的 `#[serde(other)]`，同 0.12 的 zod 联合）。
#[derive(Debug, Clone)]
pub enum WebSearchAction {
    Search {
        query: Option<String>,
        queries: Option<Vec<String>>,
    },
    OpenPage {
        url: Option<String>,
    },
    FindInPage {
        url: Option<String>,
        pattern: Option<String>,
    },
    Other,
}

impl<'de> Deserialize<'de> for WebSearchAction {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Search {
            query: Option<String>,
            queries: Option<Vec<String>>,
        }
        #[derive(Deserialize)]
        struct OpenPage {
            url: Option<String>,
        }
        #[derive(Deserialize)]
        struct FindInPage {
            url: Option<String>,
            pattern: Option<String>,
        }
        let value = Value::deserialize(deserializer)?;
        let Some(kind) = value.get("type").and_then(Value::as_str) else {
            return Err(serde::de::Error::custom("web search action without a type"));
        };
        let parsed = match kind {
            "search" => serde_json::from_value::<Search>(value.clone())
                .ok()
                .map(|action| WebSearchAction::Search {
                    query: action.query,
                    queries: action.queries,
                }),
            "open_page" => serde_json::from_value::<OpenPage>(value.clone())
                .ok()
                .map(|action| WebSearchAction::OpenPage { url: action.url }),
            "find_in_page" => serde_json::from_value::<FindInPage>(value.clone())
                .ok()
                .map(|action| WebSearchAction::FindInPage {
                    url: action.url,
                    pattern: action.pattern,
                }),
            _ => None,
        };
        Ok(parsed.unwrap_or(WebSearchAction::Other))
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct WebSearchEnd {
    pub call_id: String,
    pub query: String,
    pub action: WebSearchAction,
}

/// `ThreadId`：带或不带连字符的 UUID。
fn is_thread_id(value: &str) -> bool {
    let groups = [8, 4, 4, 4, 12];
    let mut rest = value;
    for (index, length) in groups.iter().enumerate() {
        if rest.len() < *length || !rest[..*length].bytes().all(|byte| byte.is_ascii_hexdigit()) {
            return false;
        }
        rest = &rest[*length..];
        if index < groups.len() - 1 {
            rest = rest.strip_prefix('-').unwrap_or(rest);
        }
    }
    rest.is_empty()
}

fn thread_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    if is_thread_id(&value) {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("invalid thread id"))
    }
}

/// `AgentPath`：`/morpheus`，或 `/root` 加上若干段由小写字母、数字与下划线组成、不是 `root` 的名字。
fn agent_path<'de, D: Deserializer<'de>>(deserializer: D) -> Result<String, D::Error> {
    let value = String::deserialize(deserializer)?;
    let valid = value == "/morpheus"
        || value.strip_prefix("/root").is_some_and(|rest| {
            rest.is_empty()
                || rest.strip_prefix('/').is_some_and(|names| {
                    names.split('/').all(|name| {
                        !name.is_empty()
                            && name != "root"
                            && name.bytes().all(|byte| {
                                byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_'
                            })
                    })
                })
        });
    if valid {
        Ok(value)
    } else {
        Err(serde::de::Error::custom("invalid agent path"))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Started,
    Interacted,
    Interrupted,
}

impl ActivityKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ActivityKind::Started => "started",
            ActivityKind::Interacted => "interacted",
            ActivityKind::Interrupted => "interrupted",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct SubAgentActivity {
    pub event_id: String,
    #[serde(deserialize_with = "thread_id")]
    pub agent_thread_id: String,
    #[serde(deserialize_with = "agent_path")]
    pub agent_path: String,
    pub kind: ActivityKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TurnOrigin {
    User,
    Automation,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CollaborationModeKind {
    Plan,
    Default,
    Code,
    PairProgramming,
    Execute,
    Custom,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnStarted {
    pub turn_id: String,
    #[allow(dead_code)]
    pub turn_origin: Option<TurnOrigin>,
    pub started_at: Option<i64>,
    #[allow(dead_code)]
    pub model_context_window: Option<i64>,
    #[allow(dead_code)]
    #[serde(default, deserialize_with = "present")]
    pub collaboration_mode_kind: Option<CollaborationModeKind>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnComplete {
    pub turn_id: String,
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub sampling_request_count: Option<u64>,
    pub sampling_retry_count: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AbortReason {
    Interrupted,
    Replaced,
    ReviewEnded,
    BudgetLimited,
}

#[derive(Debug, Clone, Deserialize)]
pub struct TurnAborted {
    pub turn_id: Option<String>,
    #[allow(dead_code)]
    pub reason: AbortReason,
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ThreadRolledBack {
    pub num_turns: u64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReviewRequest {
    #[allow(dead_code)]
    pub target: Map<String, Value>,
    pub user_facing_hint: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ReviewOutput {
    #[allow(dead_code)]
    pub findings: Vec<Value>,
    #[allow(dead_code)]
    pub overall_correctness: String,
    pub overall_explanation: String,
    #[allow(dead_code)]
    pub overall_confidence_score: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ExitedReviewMode {
    pub review_output: Option<ReviewOutput>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ToolCallStatus {
    InProgress,
    Completed,
    Failed,
}

impl ToolCallStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            ToolCallStatus::InProgress => "inProgress",
            ToolCallStatus::Completed => "completed",
            ToolCallStatus::Failed => "failed",
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToolCallError {
    pub message: String,
}

/// 条目事件里的条目。只有计划、等待、工具调用与上下文压缩会落盘；其他已知种类只认类型。
#[derive(Debug, Clone)]
pub enum TurnItem {
    Plan {
        id: String,
        text: String,
    },
    Sleep {
        id: String,
        duration_ms: u64,
    },
    ToolCall {
        id: String,
        tool: String,
        arguments: Option<Value>,
        status: ToolCallStatus,
        output: Option<String>,
        error: Option<ToolCallError>,
        duration: Option<Duration>,
    },
    ContextCompaction,
    /// 其他已知种类（不落盘）。
    Unpersisted,
}

impl<'de> Deserialize<'de> for TurnItem {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Plan {
            id: String,
            text: String,
        }
        #[derive(Deserialize)]
        struct Sleep {
            id: String,
            duration_ms: u64,
        }
        #[derive(Deserialize)]
        struct ToolCall {
            id: String,
            tool: String,
            #[serde(default, deserialize_with = "any")]
            arguments: Option<Value>,
            status: ToolCallStatus,
            output: Option<String>,
            error: Option<ToolCallError>,
            duration: Option<Duration>,
        }
        let value = Value::deserialize(deserializer)?;
        let invalid = || serde::de::Error::custom("unknown turn item");
        let kind = value
            .get("type")
            .and_then(Value::as_str)
            .ok_or_else(invalid)?;
        match kind {
            "Plan" => serde_json::from_value::<Plan>(value)
                .map(|item| TurnItem::Plan {
                    id: item.id,
                    text: item.text,
                })
                .map_err(|_| invalid()),
            "Sleep" => serde_json::from_value::<Sleep>(value)
                .map(|item| TurnItem::Sleep {
                    id: item.id,
                    duration_ms: item.duration_ms,
                })
                .map_err(|_| invalid()),
            "ToolCall" => serde_json::from_value::<ToolCall>(value)
                .map(|item| TurnItem::ToolCall {
                    id: item.id,
                    tool: item.tool,
                    arguments: item.arguments,
                    status: item.status,
                    output: item.output,
                    error: item.error,
                    duration: item.duration,
                })
                .map_err(|_| invalid()),
            "ContextCompaction" => Ok(TurnItem::ContextCompaction),
            "UserMessage" | "HookPrompt" | "AgentMessage" | "Reasoning" | "WebSearch"
            | "FileChange" | "McpToolCall" => Ok(TurnItem::Unpersisted),
            _ => Err(invalid()),
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
pub struct ItemStarted {
    #[allow(dead_code)]
    #[serde(deserialize_with = "thread_id")]
    pub thread_id: String,
    #[allow(dead_code)]
    pub turn_id: String,
    pub item: TurnItem,
    #[allow(dead_code)]
    pub started_at_ms: i64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ItemCompleted {
    #[allow(dead_code)]
    #[serde(deserialize_with = "thread_id")]
    pub thread_id: String,
    pub turn_id: String,
    pub item: TurnItem,
    #[allow(dead_code)]
    #[serde(default, deserialize_with = "present")]
    pub completed_at_ms: Option<i64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct StockCardSnapshot {
    pub schema_version: u64,
    pub turn_id: String,
    pub card_id: String,
    pub card_index: u64,
    pub captured_at_millis: i64,
    pub quote_updated_at_millis: Option<i64>,
    #[serde(deserialize_with = "required")]
    pub snapshot: Value,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ContentItem {
    InputText {
        text: String,
    },
    InputImage {
        #[allow(dead_code)]
        image_url: String,
        #[allow(dead_code)]
        detail: Option<ImageDetail>,
    },
    OutputText {
        #[allow(dead_code)]
        text: String,
    },
}

#[derive(Debug, Clone, Deserialize)]
pub struct ResponseMessage {
    pub id: Option<String>,
    pub role: String,
    pub content: Vec<ContentItem>,
    #[allow(dead_code)]
    pub phase: Option<Phase>,
}

/// 回放会读、按 serde 校验过的事件。
#[derive(Debug, Clone)]
pub enum RolloutEvent {
    UserMessage(UserMessage),
    AgentMessage(AgentMessage),
    AgentReasoning(TextEvent),
    AgentReasoningRawContent(TextEvent),
    ExecCommandEnd(ExecCommandEnd),
    PatchApplyEnd(PatchApplyEnd),
    McpToolCallEnd(McpToolCallEnd),
    WebSearchEnd(WebSearchEnd),
    SubAgentActivity(SubAgentActivity),
    TaskStarted(TurnStarted),
    TaskComplete(TurnComplete),
    TurnAborted(TurnAborted),
    ThreadRolledBack(ThreadRolledBack),
    EnteredReviewMode(ReviewRequest),
    ExitedReviewMode(ExitedReviewMode),
    ItemStarted(ItemStarted),
    ItemCompleted(ItemCompleted),
    ContextCompacted,
}

/// 留下来交给回放的一项。回放不读的项只占一个序号。
#[derive(Debug, Clone)]
pub enum RolloutItemBody {
    Event(Box<RolloutEvent>),
    ResponseMessage(ResponseMessage),
    StockCardSnapshot(StockCardSnapshot),
    Compacted,
    Other,
}

/// 留下来交给回放的一项；`timestamp` 是这一行的写入时间（RFC 3339），回放不用。
#[derive(Debug, Clone)]
pub struct RolloutItem {
    pub body: RolloutItemBody,
    pub timestamp: String,
}

/// 会落盘、但回放不读的事件（`should_persist_event_msg` 里为 true 的其余几种）。
const PERSISTED_UNREAD_EVENTS: [&str; 2] = ["token_count", "thread_goal_updated"];

/// 会落盘的模型请求项（`should_persist_response_item`）；`compaction_trigger` 与未知类型（serde 的 Other）不落盘。
const PERSISTED_RESPONSE_ITEMS: [&str; 14] = [
    "message",
    "agent_message",
    "reasoning",
    "local_shell_call",
    "function_call",
    "tool_search_call",
    "function_call_output",
    "tool_search_output",
    "custom_tool_call",
    "custom_tool_call_output",
    "web_search_call",
    "compaction",
    "compaction_summary",
    "context_compaction",
];

/// 按类型解析载荷；载荷必须是对象（zod 的 `z.object` 不收数组，serde 却会按位置把数组读成结构体）。
fn parse<T: DeserializeOwned>(payload: &Value) -> Option<T> {
    if !payload.is_object() {
        return None;
    }
    serde_json::from_value(payload.clone()).ok()
}

fn parse_event(event_type: &str, payload: &Value) -> Option<RolloutEvent> {
    Some(match event_type {
        "user_message" => RolloutEvent::UserMessage(parse(payload)?),
        "agent_message" => RolloutEvent::AgentMessage(parse(payload)?),
        "agent_reasoning" => RolloutEvent::AgentReasoning(parse(payload)?),
        "agent_reasoning_raw_content" => RolloutEvent::AgentReasoningRawContent(parse(payload)?),
        "exec_command_end" => RolloutEvent::ExecCommandEnd(parse(payload)?),
        "patch_apply_end" => RolloutEvent::PatchApplyEnd(parse(payload)?),
        "mcp_tool_call_end" => RolloutEvent::McpToolCallEnd(parse(payload)?),
        "web_search_end" => RolloutEvent::WebSearchEnd(parse(payload)?),
        "sub_agent_activity" => RolloutEvent::SubAgentActivity(parse(payload)?),
        "task_started" => RolloutEvent::TaskStarted(parse(payload)?),
        "task_complete" => RolloutEvent::TaskComplete(parse(payload)?),
        "turn_aborted" => RolloutEvent::TurnAborted(parse(payload)?),
        "thread_rolled_back" => RolloutEvent::ThreadRolledBack(parse(payload)?),
        "entered_review_mode" => RolloutEvent::EnteredReviewMode(parse(payload)?),
        "exited_review_mode" => RolloutEvent::ExitedReviewMode(parse(payload)?),
        "item_started" => RolloutEvent::ItemStarted(parse(payload)?),
        "item_completed" => RolloutEvent::ItemCompleted(parse(payload)?),
        "context_compacted" => {
            payload.as_object()?;
            RolloutEvent::ContextCompacted
        }
        _ => return None,
    })
}

#[derive(Deserialize)]
struct SessionMeta {
    #[serde(deserialize_with = "thread_id")]
    #[allow(dead_code)]
    id: String,
    #[serde(default, deserialize_with = "optional_thread_id")]
    #[allow(dead_code)]
    session_id: Option<String>,
    #[allow(dead_code)]
    timestamp: String,
    cwd: String,
    #[allow(dead_code)]
    originator: String,
    #[allow(dead_code)]
    cli_version: String,
}

fn optional_thread_id<'de, D: Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<String>, D::Error> {
    thread_id(deserializer).map(Some)
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct TurnContext {
    cwd: String,
    #[serde(deserialize_with = "required")]
    approval_policy: Value,
    #[serde(deserialize_with = "required")]
    sandbox_policy: Value,
    model: String,
    #[serde(deserialize_with = "required")]
    summary: Value,
}

fn parse_item_body(item_type: &str, payload: Option<&Value>) -> Option<RolloutItemBody> {
    match item_type {
        "event_msg" => {
            let payload = payload?;
            let event_type = payload.as_object()?.get("type")?.as_str()?;
            // serde 的别名：`turn_started` / `turn_complete` 是旧名字
            let event_type = match event_type {
                "turn_started" => "task_started",
                "turn_complete" => "task_complete",
                other => other,
            };
            if PERSISTED_UNREAD_EVENTS.contains(&event_type) {
                return Some(RolloutItemBody::Other);
            }
            let event = parse_event(event_type, payload)?;
            // 条目事件只有几种条目落盘：开始只留上下文压缩，完成留计划、等待、工具调用与上下文压缩
            match &event {
                RolloutEvent::ItemStarted(started)
                    if !matches!(started.item, TurnItem::ContextCompaction) =>
                {
                    return None;
                }
                RolloutEvent::ItemCompleted(completed)
                    if matches!(completed.item, TurnItem::Unpersisted) =>
                {
                    return None;
                }
                _ => {}
            }
            Some(RolloutItemBody::Event(Box::new(event)))
        }
        "response_item" => {
            let payload = payload?;
            let response_type = payload.as_object()?.get("type")?.as_str()?;
            if !PERSISTED_RESPONSE_ITEMS.contains(&response_type) {
                return None;
            }
            if response_type != "message" {
                return Some(RolloutItemBody::Other);
            }
            parse(payload).map(RolloutItemBody::ResponseMessage)
        }
        "stock_card_snapshot" => parse(payload?).map(RolloutItemBody::StockCardSnapshot),
        "compacted" => payload?
            .as_object()?
            .get("message")?
            .is_string()
            .then_some(RolloutItemBody::Compacted),
        "session_meta" => parse::<SessionMeta>(payload?).map(|_| RolloutItemBody::Other),
        "turn_context" => parse::<TurnContext>(payload?).map(|_| RolloutItemBody::Other),
        // 只要有内容（可以是 null）
        "inter_agent_communication" | "code_mode_evidence" => {
            payload.map(|_| RolloutItemBody::Other)
        }
        _ => None,
    }
}

/// 解析一行；解析不成、或这一项不落盘时为 None（不计入回放的序号）。
pub fn parse_rollout_line(line: &str) -> Option<RolloutItem> {
    if line.trim().is_empty() {
        return None;
    }
    let Value::Object(value) = serde_json::from_str::<Value>(line).ok()? else {
        return None;
    };
    let timestamp = value.get("timestamp")?.as_str()?.to_owned();
    let item_type = value.get("type")?.as_str()?;
    let body = parse_item_body(item_type, value.get("payload"))?;
    Some(RolloutItem { body, timestamp })
}

/// rollout 开头的会话元数据里的工作目录，即 `thread/read` 返回的 `thread.cwd`（`read_session_meta_line`）。Rust 取头部第一个会话
/// 元数据或模型请求项，是会话元数据才有，没有时 `thread/read` 读不出这个会话；这里只看第一个这两种之一的行。
pub fn rollout_session_cwd(text: &str) -> Option<String> {
    for line in text.split('\n') {
        if line.trim().is_empty() {
            continue;
        }
        let Ok(Value::Object(value)) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        match value.get("type").and_then(Value::as_str) {
            Some("session_meta") => {
                if let Some(meta) = value.get("payload").and_then(parse::<SessionMeta>) {
                    return Some(meta.cwd);
                }
            }
            Some("response_item" | "inter_agent_communication") => return None,
            _ => {}
        }
    }
    None
}

/// 整个 rollout 文件解析成交给回放的项。
pub fn parse_rollout(text: &str) -> Vec<RolloutItem> {
    text.split('\n').filter_map(parse_rollout_line).collect()
}
