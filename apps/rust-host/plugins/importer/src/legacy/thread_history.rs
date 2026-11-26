//! rollout 回放成轮次（同 0.12 导入器的 `thread-history.ts`）：旧版 `ThreadHistoryBuilder`（release/0.11 分支的
//! `thread_history.rs` 与 `item_builders.rs`）的翻译，结果与旧版 `thread/read` 返回的 `thread.turns` 逐字段一致。轮次与条目是
//! v2 协议的 JSON（键的顺序同 0.12），交给 [`super::turn_messages`] 转成旧界面的消息。
//!
//! 只翻译回放用到的部分：`thread/read` 先按落盘规则过滤（[`super::rollout`]），命令开始、审批、Guardian、动态工具、子 agent 协作、
//! 错误等事件到不了这里；只为实时增量服务的变更追踪也不翻。
//!
//! 与旧版 Rust 唯一有意的不同（同 0.12）：没有 id 的钩子提示，Rust 每次读取都随机起一个 id，这里按它在 rollout 里的位置起，
//! 导入结果才能重复（桌面端从未执行过钩子，实际数据里没有这种项）。

use serde_json::{Map, Value, json};

use super::path_uri::{
    PathConvention, PathUri, join_absolute, legacy_path_string, native_absolute_path,
};
use super::rollout::{
    ExecCommandEnd, FileChange, ItemCompleted, McpToolCallEnd, ParsedCommand, ResponseMessage,
    RolloutEvent, RolloutItem, RolloutItemBody, StockCardSnapshot, ToolResult, TurnAborted,
    TurnComplete, TurnItem, UserMessage, WebSearchAction,
};
use super::shlex::shlex_join;

const REVIEW_FALLBACK_MESSAGE: &str = "Reviewer failed to output a response.";

/// 一个轮次（v2 的 `Turn`）。条目是 JSON。
#[derive(Debug, Clone, PartialEq)]
pub struct Turn {
    pub id: String,
    pub items: Vec<Value>,
    pub status: &'static str,
    /// 秒。
    pub started_at: Option<i64>,
    /// 秒。
    pub completed_at: Option<i64>,
    pub duration_ms: Option<i64>,
    pub sampling_request_count: Option<u64>,
    pub sampling_retry_count: Option<u64>,
}

impl Turn {
    /// v2 协议的 JSON（键的顺序同 0.12 的回放结果）。
    pub fn to_json(&self) -> Value {
        json!({
            "id": self.id,
            "items": self.items,
            "itemsView": "full",
            "status": self.status,
            "error": null,
            "startedAt": self.started_at,
            "completedAt": self.completed_at,
            "durationMs": self.duration_ms,
            "samplingRequestCount": self.sampling_request_count,
            "samplingRetryCount": self.sampling_retry_count,
        })
    }
}

struct PendingTurn {
    turn: Turn,
    /// 由显式的轮次开始事件打开：即使没有可显示的条目也保留。
    opened_explicitly: bool,
    /// 含有落盘的上下文压缩标记：同样即使没有条目也保留。
    saw_compaction: bool,
}

/// `ThreadId` 的显示形式：小写、带连字符的 UUID。
fn canonical_thread_id(value: &str) -> String {
    let hex: String = value.replace('-', "").to_lowercase();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..]
    )
}

fn convert_patch_changes(changes: &indexmap::IndexMap<String, FileChange>) -> Vec<Value> {
    // 按字节排序，与 Rust 的 `String` 排序一致
    let mut entries: Vec<(&String, &FileChange)> = changes.iter().collect();
    entries.sort_by(|a, b| a.0.as_bytes().cmp(b.0.as_bytes()));
    entries
        .into_iter()
        .map(|(path, change)| match change {
            FileChange::Add { content } => {
                json!({ "path": path, "kind": { "type": "add" }, "diff": content })
            }
            FileChange::Delete { content } => {
                json!({ "path": path, "kind": { "type": "delete" }, "diff": content })
            }
            FileChange::Update {
                unified_diff,
                move_path,
            } => json!({
                "path": path,
                "kind": { "type": "update", "move_path": move_path },
                "diff": match move_path {
                    None => unified_diff.clone(),
                    Some(target) => format!("{unified_diff}\n\nMoved to: {target}"),
                },
            }),
        })
        .collect()
}

fn web_search_action(action: &WebSearchAction) -> Value {
    match action {
        WebSearchAction::Search { query, queries } => {
            json!({ "type": "search", "query": query, "queries": queries })
        }
        WebSearchAction::OpenPage { url } => json!({ "type": "openPage", "url": url }),
        WebSearchAction::FindInPage { url, pattern } => {
            json!({ "type": "findInPage", "url": url, "pattern": pattern })
        }
        WebSearchAction::Other => json!({ "type": "other" }),
    }
}

/// XML 文本里的 CDATA 与实体解码（钩子提示的片段）。
fn decode_xml_text(text: &str) -> String {
    let mut decoded = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find("<![CDATA[") {
        match rest[start + 9..].find("]]>") {
            Some(end) => {
                decoded.push_str(&rest[..start]);
                decoded.push_str(&rest[start + 9..start + 9 + end]);
                rest = &rest[start + 9 + end + 3..];
            }
            None => break,
        }
    }
    decoded.push_str(rest);
    let mut out = String::with_capacity(decoded.len());
    let mut rest = decoded.as_str();
    while let Some(start) = rest.find('&') {
        out.push_str(&rest[..start]);
        let tail = &rest[start + 1..];
        let entity = tail.find(';').map(|end| &tail[..end]);
        let replacement = entity.and_then(|entity| {
            let code = if let Some(hex) = entity.strip_prefix("#x") {
                (!hex.is_empty() && hex.bytes().all(|b| b.is_ascii_hexdigit()))
                    .then(|| u32::from_str_radix(hex, 16).ok())
                    .flatten()
                    .map(|code| char::from_u32(code).map(String::from).unwrap_or_default())
            } else if let Some(digits) = entity.strip_prefix('#') {
                (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()))
                    .then(|| digits.parse::<u32>().ok())
                    .flatten()
                    .map(|code| char::from_u32(code).map(String::from).unwrap_or_default())
            } else {
                match entity {
                    "lt" => Some("<".to_owned()),
                    "gt" => Some(">".to_owned()),
                    "amp" => Some("&".to_owned()),
                    "quot" => Some("\"".to_owned()),
                    "apos" => Some("'".to_owned()),
                    _ => None,
                }
            };
            code.map(|code| (code, entity.len()))
        });
        match replacement {
            Some((text, length)) => {
                out.push_str(&text);
                rest = &tail[length + 1..];
            }
            None => {
                out.push('&');
                rest = tail;
            }
        }
    }
    out.push_str(rest);
    out
}

/// `<hook_prompt hook_run_id="…">文本</hook_prompt>`（`parse_hook_prompt_fragment`）。
fn parse_hook_prompt_fragment(text: &str) -> Option<(String, String)> {
    let text = text.trim();
    let rest = text.strip_prefix("<hook_prompt")?;
    let rest = rest.strip_prefix(|c: char| c.is_whitespace())?.trim_start();
    let rest = rest.strip_prefix("hook_run_id")?.trim_start();
    let rest = rest.strip_prefix('=')?.trim_start();
    let quote = rest.chars().next().filter(|c| *c == '"' || *c == '\'')?;
    let rest = &rest[1..];
    let end = rest.find(quote)?;
    let raw_id = &rest[..end];
    let rest = rest[end + 1..].trim_start().strip_prefix('>')?;
    // 结尾是 `</hook_prompt` 加可选空白与 `>`
    let close = rest.rfind("</hook_prompt")?;
    let after = rest[close + "</hook_prompt".len()..].trim_start();
    if after != ">" {
        return None;
    }
    let body = &rest[..close];
    let hook_run_id = decode_xml_text(raw_id);
    if hook_run_id.trim().is_empty() {
        return None;
    }
    Some((decode_xml_text(body), hook_run_id))
}

pub struct ThreadHistoryBuilder {
    turns: Vec<Turn>,
    current: Option<PendingTurn>,
    next_item_index: usize,
    current_rollout_index: usize,
    next_rollout_index: usize,
    native: PathConvention,
}

impl ThreadHistoryBuilder {
    /// `native` 是本机的路径风格，决定命令里读文件动作的路径能否解析（Rust 只解析与本机同风格的 `cwd`）。拿 macOS 上生成的对照
    /// 结果核对 Windows 样本时传 POSIX。
    pub fn new(native: PathConvention) -> ThreadHistoryBuilder {
        ThreadHistoryBuilder {
            turns: Vec::new(),
            current: None,
            next_item_index: 1,
            current_rollout_index: 0,
            next_rollout_index: 0,
            native,
        }
    }

    pub fn finish(mut self) -> Vec<Turn> {
        self.finish_current_turn();
        self.turns
    }

    pub fn handle_rollout_item(&mut self, item: &RolloutItem) {
        self.current_rollout_index = self.next_rollout_index;
        self.next_rollout_index += 1;
        match &item.body {
            RolloutItemBody::Event(event) => self.handle_event(event),
            RolloutItemBody::Compacted => self.ensure_turn().saw_compaction = true,
            RolloutItemBody::ResponseMessage(message) => self.handle_response_message(message),
            RolloutItemBody::StockCardSnapshot(snapshot) => {
                self.handle_stock_card_snapshot(snapshot)
            }
            RolloutItemBody::Other => {}
        }
    }

    fn handle_event(&mut self, event: &RolloutEvent) {
        match event {
            RolloutEvent::UserMessage(event) => self.handle_user_message(event),
            RolloutEvent::AgentMessage(event) => {
                if event.message.is_empty() {
                    return;
                }
                let citation = event.memory_citation.as_ref().map(|citation| {
                    let entries: Vec<Value> = citation
                        .entries
                        .iter()
                        .map(|entry| {
                            json!({
                                "path": entry.path,
                                "lineStart": entry.line_start,
                                "lineEnd": entry.line_end,
                                "note": entry.note,
                            })
                        })
                        .collect();
                    json!({ "entries": entries, "threadIds": citation.rollout_ids })
                });
                let id = self.next_item_id();
                self.push_item(json!({
                    "type": "agentMessage",
                    "id": id,
                    "text": event.message,
                    "phase": event.phase.map(|phase| phase.as_str()),
                    "memoryCitation": citation,
                }));
            }
            RolloutEvent::AgentReasoning(event) => self.handle_reasoning(&event.text, "summary"),
            RolloutEvent::AgentReasoningRawContent(event) => {
                self.handle_reasoning(&event.text, "content")
            }
            RolloutEvent::WebSearchEnd(event) => self.upsert_item_in_current_turn(json!({
                "type": "webSearch",
                "id": event.call_id,
                "query": event.query,
                "action": web_search_action(&event.action),
            })),
            RolloutEvent::ExecCommandEnd(event) => {
                let item = self.command_execution_end_item(event);
                self.upsert_item_in_turn_id(&event.turn_id, item);
            }
            RolloutEvent::PatchApplyEnd(event) => {
                let changes = event.changes.clone().unwrap_or_default();
                let item = json!({
                    "type": "fileChange",
                    "id": event.call_id,
                    "changes": convert_patch_changes(&changes),
                    "status": event.status.as_str(),
                });
                match event.turn_id.as_deref().unwrap_or("") {
                    "" => self.upsert_item_in_current_turn(item),
                    turn_id => self.upsert_item_in_turn_id(turn_id, item),
                }
            }
            RolloutEvent::McpToolCallEnd(event) => {
                let item = mcp_tool_call_end_item(event);
                self.upsert_item_in_current_turn(item);
            }
            RolloutEvent::SubAgentActivity(event) => self.upsert_item_in_current_turn(json!({
                "type": "subAgentActivity",
                "id": event.event_id,
                "kind": event.kind.as_str(),
                "agentThreadId": canonical_thread_id(&event.agent_thread_id),
                "agentPath": event.agent_path,
            })),
            RolloutEvent::ContextCompacted => {
                let id = self.next_item_id();
                self.push_item(json!({ "type": "contextCompaction", "id": id }));
            }
            RolloutEvent::EnteredReviewMode(event) => {
                let review = event
                    .user_facing_hint
                    .clone()
                    .unwrap_or_else(|| "Review requested.".to_owned());
                let id = self.next_item_id();
                self.push_item(json!({ "type": "enteredReviewMode", "id": id, "review": review }));
            }
            RolloutEvent::ExitedReviewMode(event) => {
                let explanation = event
                    .review_output
                    .as_ref()
                    .map(|output| output.overall_explanation.trim().to_owned())
                    .unwrap_or_default();
                let review = if explanation.is_empty() {
                    REVIEW_FALLBACK_MESSAGE.to_owned()
                } else {
                    explanation
                };
                let id = self.next_item_id();
                self.push_item(json!({ "type": "exitedReviewMode", "id": id, "review": review }));
            }
            RolloutEvent::ItemCompleted(event) => self.handle_item_completed(event),
            // 开始事件只有上下文压缩落盘，回放不为它建条目
            RolloutEvent::ItemStarted(_) => {}
            RolloutEvent::ThreadRolledBack(event) => self.handle_thread_rollback(event.num_turns),
            RolloutEvent::TurnAborted(event) => self.handle_turn_aborted(event),
            RolloutEvent::TaskStarted(event) => {
                self.finish_current_turn();
                let mut turn = self.new_turn(Some(event.turn_id.clone()));
                turn.turn.status = "inProgress";
                turn.turn.started_at = event.started_at;
                turn.opened_explicitly = true;
                self.current = Some(turn);
            }
            RolloutEvent::TaskComplete(event) => self.handle_turn_complete(event),
        }
    }

    fn handle_response_message(&mut self, message: &ResponseMessage) {
        if message.role != "user" {
            return;
        }
        let mut fragments = Vec::new();
        for content in &message.content {
            let super::rollout::ContentItem::InputText { text } = content else {
                return;
            };
            let Some((text, hook_run_id)) = parse_hook_prompt_fragment(text) else {
                return;
            };
            fragments.push(json!({ "text": text, "hookRunId": hook_run_id }));
        }
        if fragments.is_empty() {
            return;
        }
        let id = message
            .id
            .clone()
            .unwrap_or_else(|| format!("hook-prompt-{}", self.current_rollout_index));
        self.push_item(json!({ "type": "hookPrompt", "id": id, "fragments": fragments }));
    }

    fn handle_stock_card_snapshot(&mut self, snapshot: &StockCardSnapshot) {
        // 快照晚于轮次完成才追加，按落盘时记下的轮次 id 回填，不能用当前轮次
        self.upsert_item_in_turn_id(
            &snapshot.turn_id,
            json!({
                "type": "stockCardSnapshot",
                "id": format!("stock-card:{}", snapshot.card_id),
                "cardId": snapshot.card_id,
                "cardIndex": snapshot.card_index,
                "schemaVersion": snapshot.schema_version,
                "capturedAtMillis": snapshot.captured_at_millis,
                "quoteUpdatedAtMillis": snapshot.quote_updated_at_millis,
                "snapshot": snapshot.snapshot,
            }),
        );
    }

    fn handle_user_message(&mut self, event: &UserMessage) {
        // 旧的事件流没有显式的轮次开始：遇到用户输入时关掉隐式打开的轮次，另起一轮
        if let Some(current) = &self.current
            && !current.opened_explicitly
            && !(current.saw_compaction && current.turn.items.is_empty())
        {
            self.finish_current_turn();
        }
        let id = self.next_item_id();
        let mut content = Vec::new();
        if !event.message.trim().is_empty() {
            let elements: Vec<Value> = event
                .text_elements
                .iter()
                .map(|element| {
                    json!({
                        "byteRange": { "start": element.byte_range.start, "end": element.byte_range.end },
                        "placeholder": element.placeholder,
                    })
                })
                .collect();
            content
                .push(json!({ "type": "text", "text": event.message, "text_elements": elements }));
        }
        for (index, url) in event.images.iter().flatten().enumerate() {
            let detail = event.image_details.get(index).copied().flatten();
            content
                .push(json!({ "type": "image", "url": url, "detail": detail.map(|d| d.as_str()) }));
        }
        for (index, path) in event.local_images.iter().enumerate() {
            let detail = event.local_image_details.get(index).copied().flatten();
            content.push(
                json!({ "type": "localImage", "path": path, "detail": detail.map(|d| d.as_str()) }),
            );
        }
        self.push_item(json!({
            "type": "userMessage",
            "id": id,
            "clientId": event.client_id,
            "content": content,
        }));
    }

    /// 推理：最后一项是推理时接在它后面，否则新起一项。
    fn handle_reasoning(&mut self, text: &str, field: &str) {
        if text.is_empty() {
            return;
        }
        let turn = self.ensure_turn();
        if let Some(last) = turn.turn.items.last_mut()
            && last["type"] == "reasoning"
        {
            if let Some(Value::Array(values)) = last.get_mut(field) {
                values.push(json!(text));
            }
            return;
        }
        let id = self.next_item_id();
        let (summary, content): (Vec<&str>, Vec<&str>) = if field == "summary" {
            (vec![text], Vec::new())
        } else {
            (Vec::new(), vec![text])
        };
        self.push_item(
            json!({ "type": "reasoning", "id": id, "summary": summary, "content": content }),
        );
    }

    fn handle_item_completed(&mut self, event: &ItemCompleted) {
        match &event.item {
            TurnItem::Plan { id, text } => {
                if !text.is_empty() {
                    self.upsert_item_in_turn_id(
                        &event.turn_id,
                        json!({ "type": "plan", "id": id, "text": text }),
                    );
                }
            }
            TurnItem::Sleep { id, duration_ms } => self.upsert_item_in_turn_id(
                &event.turn_id,
                json!({ "type": "sleep", "id": id, "durationMs": duration_ms }),
            ),
            TurnItem::ToolCall {
                id,
                tool,
                arguments,
                status,
                output,
                error,
                duration,
            } => {
                let mut item = Map::new();
                item.insert("type".into(), json!("toolCall"));
                item.insert("id".into(), json!(id));
                item.insert("tool".into(), json!(tool));
                // 参数缺失时同 0.12 不写这个键（undefined）
                if let Some(arguments) = arguments {
                    item.insert("arguments".into(), arguments.clone());
                }
                item.insert("status".into(), json!(status.as_str()));
                item.insert("output".into(), json!(output));
                item.insert(
                    "error".into(),
                    error
                        .as_ref()
                        .map_or(Value::Null, |error| json!({ "message": error.message })),
                );
                item.insert(
                    "durationMs".into(),
                    json!(duration.map(|duration| duration.millis())),
                );
                self.upsert_item_in_turn_id(&event.turn_id, Value::Object(item));
            }
            TurnItem::ContextCompaction | TurnItem::Unpersisted => {}
        }
    }

    fn command_execution_end_item(&self, event: &ExecCommandEnd) -> Value {
        let mut item = Map::new();
        item.insert("type".into(), json!("commandExecution"));
        if let Some(title) = &event.display_title {
            item.insert("displayTitle".into(), json!(title));
        }
        item.insert("id".into(), json!(event.call_id));
        item.insert("command".into(), json!(shlex_join(&event.command)));
        item.insert("cwd".into(), json!(legacy_path_string(&event.cwd)));
        item.insert("processId".into(), json!(event.process_id));
        item.insert(
            "source".into(),
            json!(event.source.map_or("agent", |source| source.as_v2())),
        );
        item.insert("status".into(), json!(event.status.as_str()));
        item.insert(
            "commandActions".into(),
            Value::Array(self.command_actions(&event.parsed_cmd, &event.cwd)),
        );
        let output = event.aggregated_output.as_deref().unwrap_or("");
        item.insert(
            "aggregatedOutput".into(),
            if output.is_empty() {
                Value::Null
            } else {
                json!(output)
            },
        );
        item.insert("exitCode".into(), json!(event.exit_code));
        item.insert("durationMs".into(), json!(event.duration.millis()));
        Value::Object(item)
    }

    /// 解析出的命令动作；读文件的路径要按 `cwd` 解析，`cwd` 与本机风格不同时省掉这一项（`command_actions_for_path_uri`）。
    fn command_actions(&self, parsed: &[ParsedCommand], cwd: &PathUri) -> Vec<Value> {
        let native_cwd = native_absolute_path(cwd, self.native);
        let mut actions = Vec::new();
        for command in parsed {
            match command {
                ParsedCommand::Read { cmd, name, path } => {
                    if let Some(native_cwd) = &native_cwd {
                        actions.push(json!({
                            "type": "read",
                            "command": cmd,
                            "name": name,
                            "path": join_absolute(native_cwd, path, self.native),
                        }));
                    }
                }
                ParsedCommand::ListFiles { cmd, path } => {
                    actions.push(json!({ "type": "listFiles", "command": cmd, "path": path }))
                }
                ParsedCommand::Search { cmd, query, path } => actions.push(
                    json!({ "type": "search", "command": cmd, "query": query, "path": path }),
                ),
                ParsedCommand::Unknown { cmd } => {
                    actions.push(json!({ "type": "unknown", "command": cmd }))
                }
            }
        }
        actions
    }

    fn handle_turn_aborted(&mut self, event: &TurnAborted) {
        let abort = |turn: &mut Turn| {
            turn.status = "interrupted";
            turn.completed_at = event.completed_at;
            turn.duration_ms = event.duration_ms;
        };
        if let Some(turn_id) = &event.turn_id {
            // 优先按 id 找：中断的是事件点名的那一轮
            if let Some(current) = self
                .current
                .as_mut()
                .filter(|current| &current.turn.id == turn_id)
            {
                return abort(&mut current.turn);
            }
            if let Some(finished) = self.turns.iter_mut().find(|turn| &turn.id == turn_id) {
                return abort(finished);
            }
        }
        if let Some(current) = self.current.as_mut() {
            abort(&mut current.turn);
        }
    }

    fn handle_turn_complete(&mut self, event: &TurnComplete) {
        let complete = |turn: &mut Turn| {
            if turn.status == "completed" || turn.status == "inProgress" {
                turn.status = "completed";
            }
            turn.completed_at = event.completed_at;
            turn.duration_ms = event.duration_ms;
            turn.sampling_request_count = event.sampling_request_count;
            turn.sampling_retry_count = event.sampling_retry_count;
        };
        if let Some(current) = self
            .current
            .as_mut()
            .filter(|current| current.turn.id == event.turn_id)
        {
            complete(&mut current.turn);
            self.finish_current_turn();
            return;
        }
        if let Some(finished) = self.turns.iter_mut().find(|turn| turn.id == event.turn_id) {
            complete(finished);
            return;
        }
        // 对不上 id 的完成事件算在当前轮次上
        if let Some(current) = self.current.as_mut() {
            complete(&mut current.turn);
            self.finish_current_turn();
        }
    }

    fn handle_thread_rollback(&mut self, num_turns: u64) {
        self.finish_current_turn();
        let count = usize::try_from(num_turns).unwrap_or(usize::MAX);
        if count >= self.turns.len() {
            self.turns.clear();
        } else if count > 0 {
            self.turns.truncate(self.turns.len() - count);
        }
        let item_count: usize = self.turns.iter().map(|turn| turn.items.len()).sum();
        self.next_item_index = item_count + 1;
    }

    fn finish_current_turn(&mut self) {
        let Some(pending) = self.current.take() else {
            return;
        };
        if pending.turn.items.is_empty() && !pending.opened_explicitly && !pending.saw_compaction {
            return;
        }
        self.turns.push(pending.turn);
    }

    /// 新轮次；没有显式 id 时按打开它的那一项在 rollout 里的位置起名。
    fn new_turn(&self, id: Option<String>) -> PendingTurn {
        PendingTurn {
            turn: Turn {
                id: id.unwrap_or_else(|| format!("rollout-{}", self.current_rollout_index)),
                items: Vec::new(),
                status: "completed",
                started_at: None,
                completed_at: None,
                duration_ms: None,
                sampling_request_count: None,
                sampling_retry_count: None,
            },
            opened_explicitly: false,
            saw_compaction: false,
        }
    }

    fn ensure_turn(&mut self) -> &mut PendingTurn {
        if self.current.is_none() {
            self.current = Some(self.new_turn(None));
        }
        self.current.as_mut().expect("just ensured")
    }

    fn push_item(&mut self, item: Value) {
        self.ensure_turn().turn.items.push(item);
    }

    fn upsert_item_in_current_turn(&mut self, item: Value) {
        upsert_turn_item(&mut self.ensure_turn().turn.items, item);
    }

    /// 按轮次 id 放进对应的轮次（命令可能在下一轮开始后才结束）；找不到这一轮时丢弃。
    fn upsert_item_in_turn_id(&mut self, turn_id: &str, item: Value) {
        if let Some(current) = self
            .current
            .as_mut()
            .filter(|current| current.turn.id == turn_id)
        {
            upsert_turn_item(&mut current.turn.items, item);
            return;
        }
        if let Some(turn) = self.turns.iter_mut().find(|turn| turn.id == turn_id) {
            upsert_turn_item(&mut turn.items, item);
        }
    }

    fn next_item_id(&mut self) -> String {
        let id = format!("item-{}", self.next_item_index);
        self.next_item_index += 1;
        id
    }
}

fn mcp_tool_call_end_item(event: &McpToolCallEnd) -> Value {
    let ok = match &event.result {
        ToolResult::Ok(result) => Some(result),
        ToolResult::Err(_) => None,
    };
    let success = ok.is_some_and(|result| result.is_error != Some(true));
    let mut item = Map::new();
    item.insert("type".into(), json!("mcpToolCall"));
    item.insert("id".into(), json!(event.call_id));
    item.insert("server".into(), json!(event.invocation.server));
    item.insert("tool".into(), json!(event.invocation.tool));
    item.insert(
        "status".into(),
        json!(if success { "completed" } else { "failed" }),
    );
    item.insert(
        "arguments".into(),
        event.invocation.arguments.clone().unwrap_or(Value::Null),
    );
    item.insert(
        "appContext".into(),
        match &event.connector_id {
            None => Value::Null,
            Some(connector) => json!({
                "connectorId": connector,
                "linkId": event.link_id,
                "resourceUri": event.mcp_app_resource_uri,
            }),
        },
    );
    if let Some(uri) = &event.mcp_app_resource_uri {
        item.insert("mcpAppResourceUri".into(), json!(uri));
    }
    item.insert("pluginId".into(), json!(event.plugin_id));
    item.insert(
        "result".into(),
        match ok {
            None => Value::Null,
            Some(result) => {
                let mut value = Map::new();
                value.insert("content".into(), Value::Array(result.content.clone()));
                value.insert(
                    "structuredContent".into(),
                    result.structured_content.clone().unwrap_or(Value::Null),
                );
                value.insert("_meta".into(), result.meta.clone().unwrap_or(Value::Null));
                if let Some(is_error) = result.is_error {
                    value.insert("isError".into(), json!(is_error));
                }
                Value::Object(value)
            }
        },
    );
    item.insert(
        "error".into(),
        match &event.result {
            ToolResult::Err(message) => json!({ "message": message }),
            ToolResult::Ok(_) => Value::Null,
        },
    );
    item.insert("durationMs".into(), json!(event.duration.millis()));
    Value::Object(item)
}

/// 同 id 的条目原地替换，否则追加；结束事件没有标题时沿用开始时的标题。
fn upsert_turn_item(items: &mut Vec<Value>, mut item: Value) {
    let Some(index) = items
        .iter()
        .position(|existing| existing["id"] == item["id"])
    else {
        items.push(item);
        return;
    };
    let previous = &items[index];
    let same_kind = previous["type"] == item["type"]
        && matches!(
            item["type"].as_str(),
            Some("webSearch" | "commandExecution")
        );
    if same_kind
        && item.get("displayTitle").is_none()
        && let Some(title) = previous.get("displayTitle").cloned()
        && let Some(object) = item.as_object_mut()
    {
        object.insert("displayTitle".into(), title);
    }
    items[index] = item;
}

/// 一个 rollout 回放成轮次（`build_turns_from_rollout_items`）。
pub fn build_turns_from_rollout_items(items: &[RolloutItem], native: PathConvention) -> Vec<Turn> {
    let mut builder = ThreadHistoryBuilder::new(native);
    for item in items {
        builder.handle_rollout_item(item);
    }
    builder.finish()
}
