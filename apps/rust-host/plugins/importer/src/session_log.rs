//! 旧会话写成 v4 的会话日志（头与事件），同 0.12 导入器的 `session-log.ts`：输入是还原出的、与旧界面一致的消息（JSON），纯函数，
//! 不做 IO。要点：
//!
//! - 会话开头是来源记录与标题；第一步先写一条空的系统消息占住可见消息的开头（同新会话，继续对话时宿主替换它）。之后每条用户
//!   消息起一轮（旧版一轮里的插话也各起一轮，显示顺序不变），紧跟的助手消息是它的回复，回复结束即轮次结束。没有用户消息的助手
//!   消息单独成一轮，没有回复的用户消息照样成一轮。
//! - 助手消息按步骤切分：一步是「推理 → 正文 → 工具调用」，工具调用之后、或正文之后又出现推理时开新的一步。旧版这些位置原本
//!   就隔着一次模型请求（没落盘的工具调用也是），新界面还原时每步先推理后正文，这样切分顺序才对。一步里接连的几个工具调用
//!   （旧版并行的调用）同在这一步：助手消息带上它们的 `tool-call` 块，然后逐个写调用与结果。
//! - 工具调用翻译成新版的原生工具（[`crate::session_tools`]）。新界面没有对应显示的旧内容（审批、问答、自动审批、计划、系统提示条
//!   等）写成 `ignorable` 的记录 `plugin:ftai/legacy/<种类>`：暂不显示，内容留着，数量计入导入报告。
//! - 事件时间取旧数据里的时间，按事件顺序不倒退：核心不要求时间递增，但新界面按相邻事件的时间算用时。
//! - 会话的设置（[`crate::session_settings`]）写在最后一轮之后：旧数据只有导入那一刻的值。
//! - 每轮改动（[`crate::session_changes`]）同新版写在这一轮结束之前，新界面把它挂在这一轮最后一条助手消息下。
//!
//! 写出的头与事件与 0.12 的导入器逐字相同（键与顺序），装回 0.12 也打得开。

use std::collections::HashMap;

use ftai_session::format::{FORMAT_VERSION, HeaderKind};
use ftai_session::{Event, Header, SurfaceOp};
use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::legacy::js::{self, str_of, to_js_string, truthy};
use crate::session_settings::SettingEvent;
use crate::session_tools::{ChildSession, ToolCallPlan, ToolContext, Unfinished, tool_call_of};

/// 来源记录的类型：只读回 `plugin:` 开头的插件记录名。
pub const ORIGIN_RECORD: &str = "plugin:ftai/import/origin";

/// 新界面没有对应显示的旧内容：`<前缀><种类>`，种类只用小写字母、数字与连字符（插件记录名）。
pub const LEGACY_RECORD_PREFIX: &str = "plugin:ftai/legacy/";

/// 行情卡片快照的记录（market 插件读取）。
const STOCK_CARD_RECORD: &str = "plugin:ftai/stock-card";

/// 每轮改动的记录（workspace-changes 插件的记录类型）。
const WORKSPACE_CHANGES_RECORD: &str = "plugin:ftai/workspace-changes";

/// 先存好的东西：附件存储里的图片与文件（[`crate::session_assets`]），每轮改动两侧内容的副本（[`crate::session_changes`]）。
#[derive(Debug, Clone, Default)]
pub struct SessionAssets {
    /// 工具结果里的图片（浏览器截图），按 data URL 查；存不进的没有。
    pub images: HashMap<String, Value>,
    /// 用户消息的文件附件，按 [`attachment_key`] 查；旧版暂存的副本已经不在的没有。
    pub files: HashMap<String, Value>,
    /// 用户图片按消息与附件 id 查，与工具结果的 data URL 图片分开，避免同名文件串用。
    pub user_images: HashMap<String, Value>,
    /// 每轮改动的记录（不含轮号），按助手消息 id 查。
    pub changes: HashMap<String, Value>,
}

/// 用户消息里一个附件的键。
pub fn attachment_key(message_id: &str, attachment_id: &str) -> String {
    format!("{message_id}\0{attachment_id}")
}

/// 子 agent 会话的身份：新界面靠它从父会话的入口打开子会话。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SubagentIdentity {
    pub parent: String,
    /// 委派层级：父会话的加一。
    pub depth: u64,
    pub label: String,
}

/// 助手消息记的提供方与模型：会话选中的那个，只作历史记录。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HistoryModel {
    pub provider: String,
    pub model: String,
}

pub struct SessionLogInput<'a> {
    pub id: &'a str,
    pub created_at: u64,
    /// 会话头的工作目录（绝对路径）：属于项目时是项目目录。
    pub cwd: &'a str,
    /// 会话实际的工作目录与头里的不同（worktree 会话）时给出，写成一条目录切换记录。
    pub working_directory: Option<&'a str>,
    pub title: &'a str,
    pub messages: &'a [Value],
    pub model: &'a HistoryModel,
    /// 来源记录（键序同 0.12）。
    pub origin: Value,
    pub assets: &'a SessionAssets,
    /// 子 agent 条目对应的、已经写好的子会话。
    pub child: &'a dyn Fn(&Value) -> Option<ChildSession>,
    /// 这是一个子 agent 会话时给出。
    pub subagent: Option<&'a SubagentIdentity>,
    /// 会话的设置，写在最后一轮之后。
    pub settings: &'a [SettingEvent],
    /// 旧版的命令写成哪个工具的调用（[`crate::session_tools::NATIVE_COMMAND_TOOL`]）。
    pub command_tool: &'a str,
}

#[derive(Debug, Clone)]
pub struct SessionLog {
    pub header: Header,
    pub events: Vec<Event>,
    /// 各种旧内容记录的条数（键是种类），计入导入报告。
    pub legacy: IndexMap<String, u64>,
}

/// 旧的错误类别（界面 `ChatErrorKind`）换成核心的错误码：新界面按错误码算出同样的类别与标题。
fn failure_code(kind: &str) -> Option<&'static str> {
    Some(match kind {
        "authentication" => "AUTH",
        "overloaded" => "RATE_LIMIT",
        "internal" => "SERVER",
        "timeout" => "TIMEOUT",
        "connection" => "TRANSPORT",
        "request" => "INVALID_REQUEST",
        "quota-exhausted" => "QUOTA",
        "context-window" => "CONTEXT_WINDOW_EXCEEDED",
        _ => return None,
    })
}

/// 不为空的字符串。
fn text(value: Option<&Value>) -> Option<&str> {
    value
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
}

/// 时间戳：不为负的安全整数。
fn timestamp(value: Option<&Value>) -> Option<f64> {
    value
        .and_then(Value::as_f64)
        .filter(|value| value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(value))
}

/// 旧的类型名（`userInput`、`enteredReviewMode`）换成记录名里的种类（`user-input`、`entered-review-mode`）。
fn legacy_kind(kind: &str) -> String {
    let mut out = String::new();
    for c in kind.chars() {
        if c.is_ascii_uppercase() {
            out.push('-');
            out.push(c.to_ascii_lowercase());
        } else if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' {
            out.push(c);
        } else {
            // 非 ASCII 的字符按 UTF-16 码元各换一个连字符（同 0.12 的正则）
            out.extend(std::iter::repeat_n('-', c.len_utf16()));
        }
    }
    let out = out.trim_start_matches('-');
    if out.is_empty() {
        "unknown".into()
    } else {
        out.into()
    }
}

/// 出错的回复：原文取旧版显示的错误文案，错误码按旧的错误类别换，HTTP 状态照搬，新界面据此显示同样的标题与文案。不取旧错误的
/// 技术详情：新界面会从原文里另行提取文案，与旧版当时显示的不一定相同。
fn failure_of(message: &Value) -> Value {
    let info = message.get("error").filter(|error| error.is_object());
    let error_block = message
        .get("blocks")
        .and_then(Value::as_array)
        .and_then(|blocks| {
            blocks
                .iter()
                .rev()
                .find(|block| str_of(block, "type") == Some("error"))
        });
    let kind = text(info.and_then(|info| info.get("kind")));
    let status = timestamp(info.and_then(|info| info.get("httpStatusCode")));
    let shown = text(info.and_then(|info| info.get("message")))
        .or_else(|| text(message.get("errorText")))
        .or_else(|| text(error_block.and_then(|block| block.get("text"))));
    let code = kind.and_then(failure_code).unwrap_or("UNKNOWN");
    let mut error = Map::new();
    error.insert("message".into(), shown.unwrap_or(code).into());
    error.insert("code".into(), code.into());
    if let Some(status) = status {
        error.insert("status".into(), js::number(status));
    }
    json!({ "kind": "error", "error": error })
}

/// 一条助手消息怎么结束：用户停止、应用重启、其他中断（旧记录说不清原因）、出错或完成。
fn end_reason_of(message: &Value) -> Value {
    let legacy = json!({ "kind": "aborted", "reason": { "kind": "legacy" } });
    match message.get("status") {
        Some(Value::String(status)) if status == "error" => failure_of(message),
        Some(Value::String(status)) if status == "stopped" => {
            match message
                .get("interruption")
                .and_then(|interruption| str_of(interruption, "source"))
            {
                Some("user") => json!({ "kind": "aborted", "reason": { "kind": "user" } }),
                // 核心给崩溃留下的未结束轮次补记的就是 interrupted，与旧版「应用重启时中断」同义
                Some("appRestart") => json!({ "kind": "interrupted" }),
                _ => legacy,
            }
        }
        None => json!({ "kind": "completed" }),
        Some(Value::String(status)) if status == "done" => json!({ "kind": "completed" }),
        // 卡在生成中的已收敛成中断，到这里的只有说不清的状态
        _ => legacy,
    }
}

/// 没有内容块的老缓存：按旧界面的显示补成推理加正文。
fn blocks_of(message: &Value) -> Vec<Value> {
    if let Some(blocks) = message
        .get("blocks")
        .and_then(Value::as_array)
        .filter(|blocks| !blocks.is_empty())
    {
        return blocks.clone();
    }
    let mut blocks = Vec::new();
    if truthy(message.get("reasoning")) {
        let mut block = Map::new();
        block.insert("type".into(), "reasoning".into());
        block.insert("text".into(), message["reasoning"].clone());
        js::set(&mut block, "startedAt", message.get("createdAt").cloned());
        blocks.push(Value::Object(block));
    }
    if truthy(message.get("content")) {
        blocks.push(json!({ "type": "text", "text": message["content"] }));
    }
    blocks
}

/// 旧界面给每个正文块的行情卡片定位用的名字（卡片 id 是「轮次 id:这个名字:卡片序号」），按块的下标：有条目 id 的用条目 id，
/// 没有的按它在正文块里的序号；整条消息没有内容块时是 `content`。
fn old_card_scopes(message: &Value, blocks: &[Value]) -> HashMap<usize, String> {
    let has_blocks = message
        .get("blocks")
        .and_then(Value::as_array)
        .is_some_and(|blocks| !blocks.is_empty());
    let mut scopes = HashMap::new();
    let mut index = 0;
    for (position, block) in blocks.iter().enumerate() {
        if str_of(block, "type") != Some("text") {
            continue;
        }
        let scope = if !has_blocks {
            Some("content".to_owned())
        } else {
            match block.get("itemId") {
                None | Some(Value::Null) => Some(format!("text-{index}")),
                Some(Value::String(id)) => Some(id.clone()),
                // 不是字符串的条目 id 认不出卡片
                Some(_) => None,
            }
        };
        if let Some(scope) = scope {
            scopes.insert(position, scope);
        }
        index += 1;
    }
    scopes
}

/// 按顺序追加事件：seq 连续，时间不倒退。
struct LogBuilder {
    events: Vec<Event>,
    legacy: IndexMap<String, u64>,
    time: u64,
}

impl LogBuilder {
    /// 取一个不早于上一个事件的时间；给出的时间不可用时沿用上一个。
    fn at(&mut self, candidate: Option<f64>) -> u64 {
        if let Some(candidate) = candidate
            .filter(|value| value.fract() == 0.0 && (0.0..=9_007_199_254_740_991.0).contains(value))
        {
            self.time = self.time.max(candidate as u64);
        }
        self.time
    }

    fn at_value(&mut self, candidate: Option<&Value>) -> u64 {
        self.at(timestamp(candidate))
    }

    fn push_event(
        &mut self,
        kind: &str,
        data: Value,
        time: u64,
        ignorable: bool,
        surface: bool,
        sources: Vec<u64>,
    ) -> u64 {
        let seq = self.events.len() as u64;
        self.events.push(Event {
            kind: kind.to_owned(),
            seq,
            time,
            data,
            ignorable,
            source_event_seqs: sources,
            surface_op: surface.then_some(SurfaceOp::Append),
        });
        seq
    }

    fn push(&mut self, kind: &str, data: Value, time: u64) -> u64 {
        self.push_event(kind, data, time, false, false, Vec::new())
    }

    /// 模型可见的事件：追加到可见历史。
    fn surface(&mut self, kind: &str, data: Value, time: u64) -> u64 {
        self.push_event(kind, data, time, false, true, Vec::new())
    }

    /// 插件记录必须标 `ignorable`，读不懂它的版本才能跳过。
    fn record(&mut self, kind: &str, data: Value, time: u64) {
        self.push_event(kind, data, time, true, false, Vec::new());
    }

    /// 会话设置的事件：插件记录同样标 `ignorable`。
    fn setting(&mut self, event: &SettingEvent, time: u64) {
        self.push_event(
            event.kind,
            event.data.clone(),
            time,
            event.kind.starts_with("plugin:"),
            false,
            Vec::new(),
        );
    }

    /// 旧内容记录：只在日志里留着，不显示。
    fn legacy_record(&mut self, kind: &str, data: Value, time: Option<&Value>) {
        *self.legacy.entry(kind.to_owned()).or_default() += 1;
        let time = self.at_value(time);
        self.record(&format!("{LEGACY_RECORD_PREFIX}{kind}"), data, time);
    }
}

/// 正在写的一轮。
struct OpenTurn {
    turn: u64,
    /// 当前打开的步骤（0 表示没有）。
    step: u64,
    /// 当前步骤里还没有助手消息：用户消息所在的第一步，回复的第一段接着写进去。
    step_awaits_reply: bool,
    /// 这一轮是用户消息起的、还没写回复。
    awaiting_reply: bool,
    /// 这一轮里已写的带正文的助手消息数：新界面每条这样的消息是一个正文块，行情卡片按它定位。
    text_parts: u64,
}

/// 一步里在助手消息之后写的东西，按旧块的顺序。
enum StepAction {
    Call {
        plan: ToolCallPlan,
        started_at: Option<f64>,
        ended_at: Option<f64>,
    },
    Legacy {
        kind: String,
        data: Value,
    },
}

/// 旧块里新界面没有对应显示的种类；错误块不在其中，它由轮次结束原因表达。
fn legacy_block_kind(block: &Value) -> Option<String> {
    match str_of(block, "type") {
        Some("text" | "reasoning" | "error" | "tool") => None,
        _ => Some(legacy_kind(&to_js_string(block.get("type")))),
    }
}

/// `a ?? b ?? …`：第一个不是 null 也不是 undefined 的值。
fn nullish<'v>(values: impl IntoIterator<Item = Option<&'v Value>>) -> Option<Value> {
    values
        .into_iter()
        .flatten()
        .find(|value| !value.is_null())
        .cloned()
}

/// 一个字段有值时放进对象（undefined 的字段写盘时消失）。
fn with(mut object: Map<String, Value>, key: &str, value: Option<Value>) -> Map<String, Value> {
    js::set(&mut object, key, value);
    object
}

/// 长度不为 0 的数组或字符串（JS 的 `value?.length` 为真）。
fn has_length(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::String(text)) => !text.is_empty(),
        _ => false,
    }
}

/// 用户消息里新版没有写进内容的部分：引用、审阅评论、提示词摘要与没能导入的附件。
fn user_extras(message: &Value, unimported: Vec<Value>) -> Option<Value> {
    let mut extras = Map::new();
    if has_length(message.get("references")) {
        extras.insert("references".into(), message["references"].clone());
    }
    if has_length(message.get("reviewComments")) {
        extras.insert("reviewComments".into(), message["reviewComments"].clone());
    }
    if let Some(digest) = message.get("promptDigest") {
        extras.insert("promptDigest".into(), digest.clone());
    }
    if !unimported.is_empty() {
        extras.insert("attachments".into(), Value::Array(unimported));
    }
    (!extras.is_empty()).then(|| {
        let mut record = with(Map::new(), "messageId", message.get("id").cloned());
        record.extend(extras);
        Value::Object(record)
    })
}

/// 助手消息里新界面没有对应显示的部分：报告、旧 Agent Loop 的步骤、定时任务与新建对话的结果卡片。
fn reply_extras(message: &Value) -> Option<Value> {
    let mut extras = Map::new();
    if let Some(report) = message.get("report") {
        extras.insert("report".into(), report.clone());
    }
    for key in ["steps", "automationResultIds", "chatCreateResultSessionIds"] {
        if has_length(message.get(key)) {
            extras.insert(key.into(), message[key].clone());
        }
    }
    (!extras.is_empty()).then(|| {
        let mut record = with(Map::new(), "messageId", message.get("id").cloned());
        record.extend(extras);
        Value::Object(record)
    })
}

/// 快照里由记录字段承载的部分之外的，是新版快照的 `snapshot`。
fn snapshot_body(snapshot: &Value) -> Value {
    let mut body = snapshot.as_object().cloned().unwrap_or_default();
    for key in [
        "schemaVersion",
        "turnId",
        "cardId",
        "cardIndex",
        "capturedAtMillis",
        "quoteUpdatedAtMillis",
    ] {
        body.shift_remove(key);
    }
    Value::Object(body)
}

/// 建会话日志：会话头、从 seq 0 起的完整事件与旧内容记录的条数。
pub fn build_session_log(input: &SessionLogInput<'_>) -> SessionLog {
    let header = Header {
        kind: HeaderKind::Session,
        version: FORMAT_VERSION,
        id: input.id.to_owned(),
        created_at: input.created_at,
        cwd: Some(input.cwd.to_owned()),
        parent_session: input.subagent.map(|subagent| subagent.parent.clone()),
        is_seeded: false,
        origin: input.subagent.map(|_| "subagent".to_owned()),
        delegation_depth: input.subagent.map_or(0, |subagent| subagent.depth),
        agent_preset: None,
    };
    let mut writer = Writer {
        input,
        log: LogBuilder {
            events: Vec::new(),
            legacy: IndexMap::new(),
            time: input.created_at,
        },
        turns: 0,
        open: None,
        source: json!({ "kind": "model", "provider": input.model.provider, "model": input.model.model }),
    };
    writer.write();
    SessionLog {
        header,
        events: writer.log.events,
        legacy: writer.log.legacy,
    }
}

struct Writer<'a, 'b> {
    input: &'a SessionLogInput<'b>,
    log: LogBuilder,
    turns: u64,
    open: Option<OpenTurn>,
    source: Value,
}

impl Writer<'_, '_> {
    fn write(&mut self) {
        let input = self.input;
        let created_at = input.created_at;
        self.log
            .record(ORIGIN_RECORD, input.origin.clone(), created_at);
        // 子会话的身份要在它的轮次之前，新界面按它判断子 agent 是否已完成。导入的子 agent 不能再接着委派（one-shot）
        if let Some(subagent) = input.subagent {
            self.log.push(
                "subagent/descriptor",
                json!({ "version": 3, "mode": "one-shot", "provider": "spawn", "label": subagent.label }),
                created_at,
            );
        }
        if !js::trim(input.title).is_empty() {
            self.log.push(
                "session/title",
                json!({ "title": input.title, "messageSeqs": [], "source": { "kind": "user" } }),
                created_at,
            );
        }
        if let Some(cwd) = input.working_directory {
            self.log.push(
                "working-directory/change",
                json!({ "cwd": cwd }),
                created_at,
            );
        }

        for message in input.messages {
            match str_of(message, "role") {
                Some("user") => {
                    // 上一条用户消息没有等到回复：旧记录说不清原因
                    if let Some(open) = self.open.take() {
                        let time = self.log.at_value(message.get("createdAt"));
                        self.close_turn(
                            open,
                            json!({ "kind": "aborted", "reason": { "kind": "legacy" } }),
                            time,
                        );
                    }
                    let time = self.log.at_value(message.get("createdAt"));
                    let mut turn = self.open_turn(time);
                    self.start_step(&mut turn, time);
                    turn.step_awaits_reply = true;
                    turn.awaiting_reply = true;
                    self.open = Some(turn);
                    self.write_user(message, time);
                }
                Some("assistant") => {
                    // 上一轮已经有了回复（回复写完时这一轮就结束了）：这条回复单独成一轮
                    let mut turn = match self.open.take() {
                        Some(open) if open.awaiting_reply => open,
                        _ => {
                            let time = self.log.at_value(message.get("createdAt"));
                            self.open_turn(time)
                        }
                    };
                    turn.awaiting_reply = false;
                    self.write_reply(turn, message);
                }
                _ => {
                    // 系统提示条（目标、worktree 失败等）：新界面的提示条由宿主的事件派生，没有对应的旧种类
                    self.log.legacy_record(
                        "system-note",
                        json!({ "message": message }),
                        message.get("createdAt"),
                    );
                }
            }
        }
        if let Some(open) = self.open.take() {
            let time = self.log.at(None);
            self.close_turn(
                open,
                json!({ "kind": "aborted", "reason": { "kind": "legacy" } }),
                time,
            );
        }
        for event in input.settings {
            let time = self.log.at(None);
            self.log.setting(event, time);
        }
    }

    fn open_turn(&mut self, time: u64) -> OpenTurn {
        self.turns += 1;
        self.log
            .push("turn/start", json!({ "turn": self.turns }), time);
        OpenTurn {
            turn: self.turns,
            step: 0,
            step_awaits_reply: false,
            awaiting_reply: false,
            text_parts: 0,
        }
    }

    fn start_step(&mut self, current: &mut OpenTurn, time: u64) {
        if current.step > 0 {
            self.log.push(
                "step/end",
                json!({ "turn": current.turn, "step": current.step }),
                time,
            );
        }
        current.step += 1;
        self.log.push(
            "step/start",
            json!({ "turn": current.turn, "step": current.step }),
            time,
        );
        // 同新会话的第一步：系统提示占住可见消息的第 0 位，为空也占。旧版没留下当时的系统提示，写一条空的；继续对话时宿主按自己
        // 的规则替换它，或在历史之后追加。缺了它，宿主会把系统提示追加在导入的历史之后，v4 不允许没有开头的系统消息出现在中间，
        // 会话重启后就读不出了
        if current.turn == 1 && current.step == 1 {
            self.log.surface(
                "system/message",
                json!({
                    "turn": 1,
                    "step": 1,
                    "message": {
                        "id": format!("{}:system", self.input.id),
                        "role": "system",
                        "content": [],
                        "source": { "kind": "system-prompt" },
                    },
                }),
                time,
            );
        }
    }

    fn close_turn(&mut self, current: OpenTurn, reason: Value, time: u64) {
        if current.step > 0 {
            self.log.push(
                "step/end",
                json!({ "turn": current.turn, "step": current.step }),
                time,
            );
        }
        self.log.push(
            "turn/end",
            json!({ "turn": current.turn, "reason": reason }),
            time,
        );
    }

    /// 一次工具调用：调用、（委派子 agent 时的子会话记录）、结果。开始与结束时间按原耗时。
    fn write_call(
        &mut self,
        current: &OpenTurn,
        plan: &ToolCallPlan,
        started: Option<f64>,
        ended: Option<f64>,
    ) {
        let started_at = self.log.at(started);
        let call_seq = self.log.push(
            "tool/call",
            json!({
                "turn": current.turn,
                "step": current.step,
                "callId": plan.call_id,
                "name": plan.name,
                "arguments": plan.arguments,
            }),
            started_at,
        );
        if let Some(child) = &plan.child {
            self.log.push(
                "subagent/catalog",
                json!({
                    "version": 0,
                    "childId": child.id,
                    "childCreatedAt": child.created_at,
                    "mode": "one-shot",
                    "label": child.label,
                }),
                started_at,
            );
        }
        let end = ended.or_else(|| {
            Some(started.unwrap_or(started_at as f64) + plan.duration_ms.unwrap_or(0.0))
        });
        let ended_at = self.log.at(end);
        let mut data = Map::new();
        data.insert("turn".into(), current.turn.into());
        data.insert("step".into(), current.step.into());
        data.insert(
            "message".into(),
            json!({
                "id": format!("{}:result", plan.call_id),
                "role": "tool",
                "source": { "kind": "tool", "callId": plan.call_id },
                "toolCallId": plan.call_id,
                "content": plan.content,
                "isError": plan.is_error,
            }),
        );
        js::set(&mut data, "error", plan.error.clone());
        js::set(&mut data, "meta", plan.meta.clone());
        self.log.push_event(
            "tool/result",
            Value::Object(data),
            ended_at,
            false,
            true,
            vec![call_seq],
        );
    }

    /// 一条助手消息：按步骤写推理、正文与工具调用，最后结束这一轮；之后补上它的行情卡片快照。
    fn write_reply(&mut self, mut current: OpenTurn, message: &Value) {
        let input = self.input;
        let reason = end_reason_of(message);
        let reason_kind = str_of(&reason, "kind").unwrap_or("").to_owned();
        let image = |url: &str| input.assets.images.get(url).cloned();
        let tools = ToolContext {
            command_tool: input.command_tool,
            image: &image,
            child: input.child,
            unfinished: if reason_kind == "interrupted" {
                Unfinished::Interrupted
            } else {
                Unfinished::Aborted
            },
            turn_stopped: reason_kind == "aborted" || reason_kind == "interrupted",
        };
        let blocks = blocks_of(message);
        let scopes = old_card_scopes(message, &blocks);
        let message_id = to_js_string(message.get("id"));
        // 旧正文块落在这一轮的第几个正文块里，以及是不是那一块的开头（卡片序号只有在开头时才不变）
        let mut placed: HashMap<String, (u64, bool)> = HashMap::new();
        let mut content: Vec<Value> = Vec::new();
        let mut texts: Vec<usize> = Vec::new();
        let mut actions: Vec<StepAction> = Vec::new();
        let mut phase: Option<&str> = None;
        let mut block_time: Option<Value> = message.get("createdAt").cloned();
        // 这一步助手消息的时间：模型请求在工具开始之前就结束了
        let mut message_time: Option<Value> = None;
        let mut part = 0;

        let mut flush = |writer: &mut Self,
                         current: &mut OpenTurn,
                         content: &mut Vec<Value>,
                         texts: &mut Vec<usize>,
                         actions: &mut Vec<StepAction>,
                         block_time: &Option<Value>,
                         message_time: &mut Option<Value>| {
            let calls: Vec<&ToolCallPlan> = actions
                .iter()
                .filter_map(|action| match action {
                    StepAction::Call { plan, .. } => Some(plan),
                    StepAction::Legacy { .. } => None,
                })
                .collect();
            if !content.is_empty() || !calls.is_empty() {
                let candidate = if calls.is_empty() {
                    block_time.as_ref()
                } else {
                    message_time.as_ref()
                };
                let time = writer.log.at_value(candidate);
                if !current.step_awaits_reply {
                    writer.start_step(current, time);
                }
                current.step_awaits_reply = false;
                part += 1;
                let mut blocks = std::mem::take(content);
                blocks.extend(calls.iter().map(|call| {
                    json!({ "type": "tool-call", "id": call.call_id, "name": call.name, "arguments": call.arguments })
                }));
                writer.log.surface(
                    "assistant/message",
                    json!({
                        "turn": current.turn,
                        "step": current.step,
                        "message": {
                            "id": format!("{message_id}:{part}"),
                            "role": "assistant",
                            "content": blocks,
                            "source": writer.source,
                        },
                        "stream": [],
                    }),
                    time,
                );
                if !texts.is_empty() {
                    for (index, block) in texts.iter().enumerate() {
                        if let Some(scope) = scopes.get(block) {
                            placed.insert(scope.clone(), (current.text_parts, index == 0));
                        }
                    }
                    current.text_parts += 1;
                }
            }
            for action in actions.drain(..) {
                match action {
                    StepAction::Call {
                        plan,
                        started_at,
                        ended_at,
                    } => writer.write_call(current, &plan, started_at, ended_at),
                    StepAction::Legacy { kind, data } => {
                        writer.log.legacy_record(&kind, data, None)
                    }
                }
            }
            content.clear();
            texts.clear();
            *message_time = None;
        };

        for (index, block) in blocks.iter().enumerate() {
            match str_of(block, "type") {
                Some("reasoning") => {
                    if matches!(phase, Some("text" | "tool")) {
                        flush(
                            self,
                            &mut current,
                            &mut content,
                            &mut texts,
                            &mut actions,
                            &block_time,
                            &mut message_time,
                        );
                    }
                    phase = Some("reasoning");
                    block_time = nullish([block.get("endedAt"), block.get("startedAt")]);
                    if block.get("text") != Some(&Value::String(String::new())) {
                        content.push(Value::Object(with(
                            with(Map::new(), "type", Some("reasoning".into())),
                            "text",
                            block.get("text").cloned(),
                        )));
                    }
                }
                Some("text") => {
                    if phase == Some("tool") {
                        flush(
                            self,
                            &mut current,
                            &mut content,
                            &mut texts,
                            &mut actions,
                            &block_time,
                            &mut message_time,
                        );
                    }
                    phase = Some("text");
                    if block.get("text") != Some(&Value::String(String::new())) {
                        content.push(Value::Object(with(
                            with(Map::new(), "type", Some("text".into())),
                            "text",
                            block.get("text").cloned(),
                        )));
                        texts.push(index);
                    }
                }
                Some("tool") => {
                    let item = block.get("item").cloned().unwrap_or(Value::Null);
                    match tool_call_of(&item, &tools) {
                        None => actions.push(StepAction::Legacy {
                            kind: legacy_kind(&to_js_string(item.get("type"))),
                            data: json!({ "item": item }),
                        }),
                        Some(plan) => {
                            if phase != Some("tool") {
                                message_time = block_time.clone();
                            }
                            phase = Some("tool");
                            actions.push(StepAction::Call {
                                plan,
                                started_at: timestamp(block.get("startedAt")),
                                ended_at: timestamp(block.get("endedAt")),
                            });
                        }
                    }
                    block_time =
                        nullish([block.get("endedAt"), block.get("startedAt")]).or(block_time);
                }
                _ => {
                    if let Some(kind) = legacy_block_kind(block) {
                        actions.push(StepAction::Legacy {
                            kind,
                            data: json!({ "block": block }),
                        });
                    }
                }
            }
        }
        flush(
            self,
            &mut current,
            &mut content,
            &mut texts,
            &mut actions,
            &block_time,
            &mut message_time,
        );
        if let Some(extras) = reply_extras(message) {
            self.log.legacy_record("assistant-message", extras, None);
        }
        let turn = current.turn;
        let end = nullish([
            message.get("endedAt"),
            message
                .get("interruption")
                .and_then(|interruption| interruption.get("occurredAt")),
            message.get("lastActivityAt"),
        ]);
        let ended_at = self.log.at_value(end.as_ref());
        if let Some(changes) = input.assets.changes.get(&message_id) {
            let mut record = with(Map::new(), "turn", Some(turn.into()));
            record.extend(changes.as_object().cloned().unwrap_or_default());
            self.log
                .record(WORKSPACE_CHANGES_RECORD, Value::Object(record), ended_at);
        }
        self.close_turn(current, reason, ended_at);
        self.write_stock_cards(turn, message, &placed);
    }

    /// 行情卡片快照写在这一轮结束之后（同新版）。卡片 id 换成新版的「这一轮第几个正文块:卡片序号」；所在的旧正文块并进了前面的
    /// 正文时，序号要数前面正文里的卡片才算得准，这种快照留作旧内容记录（卡片照样显示，用实时行情）。
    fn write_stock_cards(
        &mut self,
        turn: u64,
        message: &Value,
        placed: &HashMap<String, (u64, bool)>,
    ) {
        let snapshots = message
            .get("stockCardSnapshots")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for snapshot in snapshots {
            let prefix = format!("{}:", to_js_string(snapshot.get("turnId")));
            let suffix = format!(":{}", to_js_string(snapshot.get("cardIndex")));
            let card_id = str_of(&snapshot, "cardId").unwrap_or("");
            let scope = (card_id.starts_with(&prefix) && card_id.ends_with(&suffix)).then(|| {
                let (start, end) = (prefix.len(), card_id.len() - suffix.len());
                if end > start {
                    card_id[start..end].to_owned()
                } else {
                    String::new()
                }
            });
            let target = scope.and_then(|scope| placed.get(&scope).copied());
            let Some((part, true)) = target else {
                let record = with(Map::new(), "messageId", message.get("id").cloned());
                let record = with(record, "snapshot", Some(snapshot.clone()));
                self.log
                    .legacy_record("stock-card", Value::Object(record), None);
                continue;
            };
            let mut record = Map::new();
            record.insert("turn".into(), turn.into());
            record.insert(
                "cardId".into(),
                format!("text-{part}:{}", to_js_string(snapshot.get("cardIndex"))).into(),
            );
            for key in [
                "cardIndex",
                "schemaVersion",
                "capturedAtMillis",
                "quoteUpdatedAtMillis",
            ] {
                js::set(&mut record, key, snapshot.get(key).cloned());
            }
            record.insert("snapshot".into(), snapshot_body(&snapshot));
            let time = self.log.at(None);
            self.log
                .record(STOCK_CARD_RECORD, Value::Object(record), time);
        }
    }

    /// 一条用户消息：正文前面是显式调用的 Skill（`/名字`，同新版发送时），文件附件跟在文字之后；每个 Skill 再跟一条宿主注入的
    /// 调用消息，新界面据此显示 Skill 并从正文里去掉 `/名字`。旧版没留下 Skill 当时的说明，调用消息里只记名字与路径。
    fn write_user(&mut self, message: &Value, time: u64) {
        let assets = self.input.assets;
        let message_id = to_js_string(message.get("id"));
        let skills = message
            .get("skills")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let gestures: Vec<String> = skills
            .iter()
            .map(|skill| format!("/{}", to_js_string(skill.get("name"))))
            .collect();
        let gestures = gestures.join(" ");
        let content = message.get("content");
        let body = if !gestures.is_empty() && truthy(content) {
            Some(Value::String(format!(
                "{gestures}\n{}",
                to_js_string(content)
            )))
        } else if !gestures.is_empty() {
            Some(Value::String(gestures))
        } else {
            content.cloned()
        };
        let mut blocks = vec![Value::Object(with(
            with(Map::new(), "type", Some("text".into())),
            "text",
            body,
        ))];
        let mut unimported = Vec::new();
        for attachment in message
            .get("attachments")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let key = attachment_key(&message_id, &to_js_string(attachment.get("id")));
            let saved = match str_of(attachment, "kind") {
                Some("image") => assets.user_images.get(&key).map(|image| ("image", image)),
                Some("file") => assets.files.get(&key).map(|file| ("file", file)),
                _ => None,
            };
            match saved {
                Some((kind, reference)) => {
                    blocks.push(json!({ "type": kind, "attachment": reference }))
                }
                None => unimported.push(attachment.clone()),
            }
        }
        let mut user = with(Map::new(), "id", message.get("id").cloned());
        user.insert("role".into(), "user".into());
        user.insert("content".into(), Value::Array(blocks));
        user.insert("source".into(), json!({ "kind": "user" }));
        self.log.surface("user/message", Value::Object(user), time);
        for (index, skill) in skills.iter().enumerate() {
            let name = to_js_string(skill.get("name"));
            let path = to_js_string(skill.get("path"));
            self.log.surface(
                "user/message",
                json!({
                    "id": format!("{message_id}:skill:{index}"),
                    "role": "user",
                    "content": [{
                        "type": "text",
                        "text": format!("The user invoked the skill \"{name}\" ({path}). Its instructions were not preserved in the imported history."),
                    }],
                    "source": { "kind": "skill-invocation", "name": skill.get("name"), "form": "instructions" },
                }),
                time,
            );
        }
        if let Some(extras) = user_extras(message, unimported) {
            self.log.legacy_record("user-message", extras, None);
        }
    }
}
