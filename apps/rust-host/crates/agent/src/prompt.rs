//! 系统提示与每一步注入的消息：0.12 的 `system-prompt` 的组装、`agent-loop` 的运行环境投影（RuntimeContextProjection）
//! 与 `time-context`。
//!
//! - 系统提示由注册表的各段组成。这里注册 Agent 核心自己的三段：身份与回复语言规则（组合包的 personaPrefix 拆成两段，回复语言
//!   段由宿主在瀑布之后固定）与 @ 引用的说明（0.12 的 `file-reference`，有 read 工具时才有）。工具的用法段随各自的工具注册。
//! - 运行环境：注册表的运行环境段合成一份快照，与日志里留着的那份不同时，作为 `runtime-context` 用户消息交给模型。
//!   这里注册工作目录一段（0.12 的 `working-directory`）；文件策略与审批随权限，记忆、委派等随各自插件。
//! - 时间：一步开始前追加一条 `time-context` 用户消息，带采样时间、这一轮的浏览器时区与距上一条模型可见消息的间隔；
//!   10 分钟内注入过就跳过（0.12 的 `time-context` 的默认 refreshIntervalMs）。

use std::sync::Arc;

use ftai_framework::Context;
use ftai_session::Event;
use jiff::Timestamp;
use jiff::tz::TimeZone;
use serde_json::{Value, json};

use ftai_ext::AssembledSection;

use crate::context;
use crate::registry::{Assemble, ContextSection, PromptContext, Tool, ToolRegistry};

/// FtAi 的身份（组合包的 personaPrefix 的前半）。插件可以经 `system-prompt/assemble` 换掉它，子 agent 可以带自己的
/// （`ctx.subagents.startActivation` 的 `persona`）。
pub const PERSONA: &str = "You are FtAi Desktop.\n\nCollaborate with the user to complete tasks in their desktop workspace.";

/// 回复语言规则（组合包的 personaPrefix 的后半）：单独一段，紧跟身份段，瀑布之后由宿主固定（[`pin_reply_language`]），插件换掉
/// 身份时它照旧在。两段以空行相连，拼出来的与拆开之前逐字相同。
pub const REPLY_LANGUAGE: &str = "- Respond in the user's language unless they request another language. This covers every message the user sees, including short progress notes before or between tool calls; reading files or tool output in another language does not change it.\n- Keep commands, paths, code identifiers, and project-specific names unchanged.";

/// 工作区引用的说明（`context:file-reference`）：桌面端 `@` 选择的文件与目录会序列化成 Markdown 本地链接（`[rel/path](file:///...)`，目录带尾 `/`），
/// 手写时也可能是 `@path` / `@"..."`。只按这一步实际可见的工具路由，避免提到当前对话看不到的工具（例如未挂载 TS 插件时的 `documents_read`）。
fn file_reference(tools: &[Tool]) -> String {
    let has = |name: &str| tools.iter().any(|tool| tool.schema.name == name);
    let mut file_routes = Vec::new();
    if has("read") {
        file_routes.push("`read` for text or code");
    }
    if has("read_image") {
        file_routes.push("`read_image` for PNG/JPEG/WebP/GIF images");
    }
    if has("documents_read") {
        file_routes.push("`documents_read` for Office files and PDFs");
    }
    if file_routes.is_empty() {
        return String::new();
    }
    let file_guidance = match file_routes.as_slice() {
        [only] => format!("use {only}"),
        [first, second] => format!("use {first} or {second}"),
        [first, second, third] => format!("use {first}, {second}, or {third}"),
        _ => unreachable!(),
    };
    let has_glob = has("glob");
    let has_shell = has("bash") || has("pwsh");
    let dir_guidance = match (has_glob, has_shell) {
        (true, true) => {
            "A trailing `/` marks a directory: list it with `glob` or a shell listing when its contents matter."
        }
        (true, false) => {
            "A trailing `/` marks a directory: list its files with `glob` when its contents matter."
        }
        (false, true) => {
            "A trailing `/` marks a directory: list it with a shell listing when its contents matter."
        }
        (false, false) => "A trailing `/` marks a directory.",
    };
    format!(
        "User-referenced paths appear as Markdown local links (`[rel/path](file:///...)`) or manually typed `@path` / `@\"...\"` tokens. Relative paths resolve against the current working directory; `file://` URLs and absolute paths identify paths on the host. {dir_guidance} Anything else is a file: {file_guidance} when its contents are needed, and do not claim to have inspected it before reading."
    )
}

/// 系统提示各段的位置（0.12 的 `system-prompt` 的 SECTION_ORDERS 里用到的）。
pub(crate) const PERSONA_PREFIX_ORDER: i32 = 0;
/// 身份段的名字：子 agent 按会话注册同名的段就换掉它（`ctx.subagents.startActivation` 的 `persona`），回复语言段不受影响。
pub(crate) const PERSONA_SECTION: &str = "deployment:persona-prefix";
const REPLY_LANGUAGE_ORDER: i32 = 1;
/// 回复语言段的名字。
pub(crate) const REPLY_LANGUAGE_SECTION: &str = "deployment:reply-language";
const FILE_REFERENCE_ORDER: i32 = 900;
/// 运行环境各段的位置（0.12 的 `system-prompt` 的 CONTEXT_ORDERS 里用到的）。
const WORKING_DIRECTORY_ORDER: i32 = 100;

pub const RUNTIME_CONTEXT: &str = "runtime-context";
const RUNTIME_CONTEXT_HEADER: &str =
    "Current runtime context. This snapshot supersedes earlier runtime-context snapshots.";
const RUNTIME_CONTEXT_CLEARED: &str =
    "Current runtime context: none. Earlier runtime-context snapshots no longer apply.";

const TIME_CONTEXT: &str = "time-context";
const TIME_REFRESH_MS: u64 = 600_000;

/// 一条用户角色的消息（0.12 的 `llm` 的 createUserMessage；键序同 0.12 写出的）。
pub fn user_message(text: &str, source: Value) -> Value {
    user_message_with(vec![json!({ "type": "text", "text": text })], source)
}

/// 同 [`user_message`]，内容由几块组成。
pub fn user_message_with(content: Vec<Value>, source: Value) -> Value {
    json!({
        "content": content,
        "source": source,
        "role": "user",
        "id": uuid::Uuid::new_v4().to_string(),
    })
}

/// 注册 Agent 核心自己的系统提示段与工作目录段（Agent 核心插件启动时）。
pub fn register(registry: &Arc<ToolRegistry>, ctx: &Context) -> anyhow::Result<()> {
    registry.section(
        ctx,
        None,
        ftai_ext::PromptSection {
            name: PERSONA_SECTION.into(),
            order: PERSONA_PREFIX_ORDER,
            text: PERSONA.into(),
        },
    );
    registry.section(
        ctx,
        None,
        ftai_ext::PromptSection {
            name: REPLY_LANGUAGE_SECTION.into(),
            order: REPLY_LANGUAGE_ORDER,
            text: REPLY_LANGUAGE.into(),
        },
    );
    registry.section_with(
        ctx,
        None,
        "context:file-reference",
        FILE_REFERENCE_ORDER,
        Arc::new(|input: &Assemble<'_>| file_reference(input.tools)),
    );
    // 0.12 的 `agent-loop` 注册的两个变量：这一步的默认路由
    registry.variable(
        ctx,
        None,
        "provider",
        Arc::new(|input: &Assemble<'_>| selected(input.events, "provider")),
    )?;
    registry.variable(
        ctx,
        None,
        "model",
        Arc::new(|input: &Assemble<'_>| selected(input.events, "model")),
    )?;
    registry.context(
        ctx,
        None,
        PromptContext {
            name: "working-directory:current".into(),
            order: WORKING_DIRECTORY_ORDER,
            text: Arc::new(|input: &Assemble<'_>| {
                let cwd = serde_json::to_string(&input.cwd.to_string_lossy()).unwrap_or_default();
                format!("Current working directory: {cwd}.")
            }),
        },
    )
}

/// 瀑布之后固定回复语言段（同运行环境里沙箱与审批说明的补回，见 assembly.rs）：去掉瀑布留下的同名段（改写的、按会话遮蔽的
/// 都不算数），把原文插回身份段后面，没有身份段时放在最前面。插件能换身份、删掉身份，改不了回复语言。
pub(crate) fn pin_reply_language(mut sections: Vec<AssembledSection>) -> Vec<AssembledSection> {
    sections.retain(|section| section.name != REPLY_LANGUAGE_SECTION);
    let at = sections
        .iter()
        .position(|section| section.name == PERSONA_SECTION)
        .map_or(0, |persona| persona + 1);
    sections.insert(
        at,
        AssembledSection {
            name: REPLY_LANGUAGE_SECTION.into(),
            text: REPLY_LANGUAGE.into(),
            interpolate: None,
        },
    );
    sections
}

/// 会话此刻选的路由的一个字段：最后一次的选择，没有时是子 agent 描述里的。
fn selected(events: &[Event], field: &str) -> Option<String> {
    let selection = events
        .iter()
        .rev()
        .find(|event| event.kind == "model/selection")
        .map(|event| event.data.clone())
        .or_else(|| crate::subagent::descriptor_route(events))?;
    selection[field].as_str().map(str::to_owned)
}

/// 日志里留着的运行环境快照。
#[derive(Debug, PartialEq)]
enum Retained {
    /// 从来没有过。
    Never,
    /// 有过，但已不在模型可见历史里（被压缩替换掉了）。
    Gone,
    Text(String),
}

/// 最近一条运行环境快照：还在模型可见历史里就是它的文本，被替换掉了就是 Gone（0.12 的 RuntimeContextProjection 跟随
/// 会话事件得出同样的结果）。
fn retained(events: &[Event]) -> Retained {
    let Some(index) = events.iter().rposition(|event| {
        event.kind == "user/message" && event.data["source"]["kind"] == RUNTIME_CONTEXT
    }) else {
        return Retained::Never;
    };
    if !context::surface(events).contains(&index) {
        return Retained::Gone;
    }
    let content = events[index].data["content"].as_array();
    match content.map(Vec::as_slice) {
        Some([block]) if block["type"] == "text" => {
            Retained::Text(block["text"].as_str().unwrap_or_default().to_owned())
        }
        _ => Retained::Gone,
    }
}

/// 这一步要交给模型的运行环境快照消息；与留着的相同、或从来没有过且现在也没有时为 None。现在没有而以前有过时，
/// 给一条「已不适用」的快照（同 0.12）。
pub fn runtime_context(events: &[Event], sections: &[ContextSection]) -> Option<Value> {
    let retained = retained(events);
    let snapshot = if sections.is_empty() {
        if retained == Retained::Never {
            return None;
        }
        RUNTIME_CONTEXT_CLEARED.to_owned()
    } else {
        let body: Vec<&str> = sections
            .iter()
            .map(|section| section.text.as_str())
            .collect();
        format!("{RUNTIME_CONTEXT_HEADER}\n\n{}", body.join("\n\n"))
    };
    if retained == Retained::Text(snapshot.clone()) {
        return None;
    }
    let source = if sections.is_empty() {
        json!({ "kind": RUNTIME_CONTEXT })
    } else {
        let sections: Vec<Value> = sections
            .iter()
            .map(|section| json!({ "name": section.name, "text": section.text }))
            .collect();
        json!({ "kind": RUNTIME_CONTEXT, "form": "snapshot", "sections": sections })
    };
    Some(user_message(&snapshot, source))
}

/// 时间注入用到的会话状态（0.12 的 `time-context` 的 timeContext 投影）。
#[derive(Debug, Default, PartialEq)]
struct TimeState {
    /// 最近一条模型可见事件（用户消息、回复、工具结果）的时间。
    last_message: Option<u64>,
    /// 最近一次时间注入的时间。
    last_injection: Option<u64>,
    /// 这一轮里最近一次时间注入的时间；轮次开始与结束时清掉。
    last_turn_injection: Option<u64>,
}

fn time_state(events: &[Event]) -> TimeState {
    let mut state = TimeState::default();
    for event in events {
        match event.kind.as_str() {
            "turn/start" | "turn/end" => state.last_turn_injection = None,
            "user/message" => {
                state.last_message = Some(event.time);
                if event.data["source"]["kind"] == TIME_CONTEXT {
                    state.last_injection = Some(event.time);
                    state.last_turn_injection = Some(event.time);
                }
            }
            "assistant/message" | "tool/result" => state.last_message = Some(event.time),
            _ => {}
        }
    }
    state
}

/// 时区名是否可用：`UTC` 或 IANA 的「区域/地点」，且能解析（0.12 会话服务的 canonicalClientTimeZone）。
pub fn valid_time_zone(name: &str) -> bool {
    let shaped = name == "UTC"
        || name.split_once('/').is_some_and(|(area, rest)| {
            area.starts_with(|c: char| c.is_ascii_alphabetic())
                && area
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || "_+.-".contains(c))
                && rest.split('/').all(|part| {
                    !part.is_empty()
                        && part
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "_+.-".contains(c))
                })
        });
    shaped && TimeZone::get(name).is_ok()
}

/// 这一轮用户消息里界面给的时区（来源的 clientTimeZone），去重排序；不合法的不算。
fn browser_time_zones(events: &[Event], turn: u64, messages: &[Value]) -> Vec<String> {
    let start = events
        .iter()
        .rposition(|event| event.kind == "turn/start" && event.data["turn"] == turn)
        .map_or(events.len(), |index| index + 1);
    let entered = events[start..]
        .iter()
        .filter(|event| event.kind == "user/message")
        .map(|event| &event.data);
    let mut zones: Vec<String> = entered
        .chain(messages)
        .filter(|message| {
            message["source"]["kind"] == "user" && message["source"]["rpcId"].is_string()
        })
        .filter_map(|message| message["source"]["clientTimeZone"].as_str())
        .filter(|zone| valid_time_zone(zone))
        .map(str::to_owned)
        .collect();
    zones.sort();
    zones.dedup();
    zones
}

/// 间隔按整秒写成 `1d 2h 3m 4s`，为零的单位省略，秒总是写（0.12 的 `time-context` 的 formatDuration）。
fn format_duration(elapsed_ms: i64) -> String {
    let mut seconds = elapsed_ms.max(0) / 1000;
    let days = seconds / 86_400;
    seconds %= 86_400;
    let hours = seconds / 3600;
    seconds %= 3600;
    let minutes = seconds / 60;
    seconds %= 60;
    let mut parts = Vec::new();
    if days > 0 {
        parts.push(format!("{days}d"));
    }
    if hours > 0 {
        parts.push(format!("{hours}h"));
    }
    if minutes > 0 {
        parts.push(format!("{minutes}m"));
    }
    parts.push(format!("{seconds}s"));
    parts.join(" ")
}

/// 带偏移与时区名的时间（0.12 的 `time-context` 的 formatTimestamp）：`2026-10-25T02:58:07+08:00[Asia/Singapore]`。
fn format_timestamp(now_ms: u64, zone: &TimeZone, name: &str) -> String {
    let local = Timestamp::from_millisecond(now_ms as i64)
        .unwrap_or(Timestamp::UNIX_EPOCH)
        .to_zoned(zone.clone());
    format!("{}[{name}]", local.strftime("%Y-%m-%dT%H:%M:%S%:z"))
}

/// 宿主所在机器的时区与它的名字，界面没有给时区时用（同 0.12 用进程的 Intl 时区；取不到名字时按 UTC）。
pub fn system_time_zone() -> (TimeZone, String) {
    let zone = TimeZone::system();
    match zone.iana_name().map(str::to_owned) {
        Some(name) => (zone, name),
        None => (TimeZone::UTC, "UTC".into()),
    }
}

/// 这一步的时间注入（0.12 的 `time-context` 的 agent/pre-step 监听）：`messages` 是这一步已经要交给模型的消息，
/// `fallback` 是界面没有给时区时用的。
pub fn time_context(
    events: &[Event],
    turn: u64,
    step: u64,
    messages: &[Value],
    now_ms: u64,
    fallback: &(TimeZone, String),
) -> Option<Value> {
    let state = time_state(events);
    if let Some(last) = state.last_injection
        && now_ms >= last
        && now_ms - last < TIME_REFRESH_MS
    {
        return None;
    }
    let previous = if step == 1 {
        state.last_message
    } else {
        state.last_turn_injection
    };
    let zones = browser_time_zones(events, turn, messages);
    let (zone, name, browser) = match zones.as_slice() {
        [zone] => (
            TimeZone::get(zone).unwrap_or(TimeZone::UTC),
            zone.clone(),
            format!(
                "The user's time zone for this request: {zone}. Interpret otherwise-unqualified dates and times in this zone."
            ),
        ),
        [] => (
            fallback.0.clone(),
            fallback.1.clone(),
            "The user's time zone for this request: unavailable. Ask the user to clarify otherwise-unqualified dates and times.".to_owned(),
        ),
        _ => (
            fallback.0.clone(),
            fallback.1.clone(),
            format!(
                "The user's time zone for this request: mixed {}. Ask the user to clarify otherwise-unqualified dates and times.",
                serde_json::to_string(&zones).unwrap_or_default()
            ),
        ),
    };
    let elapsed = previous.map_or("unavailable".to_owned(), |previous| {
        format_duration(now_ms as i64 - previous as i64)
    });
    // 对模型隐藏 turn/step 计数与内部术语，使用面向对话的直白时间基准描述。
    let baseline = if step == 1 {
        "previous message"
    } else {
        "previous time update"
    };
    let text = format!(
        "Current time: {}\n{browser}\nElapsed since the {baseline}: {elapsed}.",
        format_timestamp(now_ms, &zone, &name)
    );
    Some(user_message(
        &text,
        json!({ "kind": TIME_CONTEXT, "form": "snapshot", "sections": [{ "name": TIME_CONTEXT, "text": text }] }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn event(kind: &str, seq: u64, time: u64, data: Value) -> Event {
        let mut event = Event::surface(kind, data);
        event.seq = seq;
        event.time = time;
        event
    }

    fn section(name: &str, text: &str) -> ContextSection {
        ContextSection {
            name: name.into(),
            text: text.into(),
        }
    }

    #[test]
    fn runtime_context_only_when_changed() {
        let sections = [section("cwd", "Current working directory: \"/w\".")];
        let first = runtime_context(&[], &sections).unwrap();
        assert_eq!(
            first["content"][0]["text"],
            "Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\nCurrent working directory: \"/w\"."
        );
        assert_eq!(
            first["source"],
            json!({ "kind": "runtime-context", "form": "snapshot", "sections": [{ "name": "cwd", "text": "Current working directory: \"/w\"." }] })
        );
        let events = vec![event("user/message", 0, 1, first)];
        assert!(runtime_context(&events, &sections).is_none());
        // 变了给新的一份；没有了给「已不适用」
        assert!(runtime_context(&events, &[section("cwd", "other")]).is_some());
        let cleared = runtime_context(&events, &[]).unwrap();
        assert_eq!(
            cleared["content"][0]["text"],
            "Current runtime context: none. Earlier runtime-context snapshots no longer apply."
        );
        assert_eq!(cleared["source"], json!({ "kind": "runtime-context" }));
        // 从来没有过也没有段时什么都不给
        assert!(runtime_context(&[], &[]).is_none());
    }

    #[test]
    fn durations_and_timestamps_follow_0_12() {
        assert_eq!(format_duration(0), "0s");
        assert_eq!(format_duration(-5), "0s");
        assert_eq!(format_duration(61_999), "1m 1s");
        assert_eq!(
            format_duration(((7 * 86_400 + 13 * 3600 + 10 * 60 + 16) * 1000) as i64),
            "7d 13h 10m 16s"
        );
        let singapore = TimeZone::get("Asia/Singapore").unwrap();
        assert_eq!(
            format_timestamp(1_792_868_287_651, &singapore, "Asia/Singapore"),
            "2026-10-25T02:58:07+08:00[Asia/Singapore]"
        );
        assert_eq!(
            format_timestamp(0, &TimeZone::UTC, "UTC"),
            "1970-01-01T00:00:00+00:00[UTC]"
        );
        assert!(valid_time_zone("Asia/Singapore"));
        assert!(valid_time_zone("UTC"));
        assert!(!valid_time_zone("Mars/Base"));
        assert!(!valid_time_zone("GMT+8"));
    }

    #[test]
    fn time_context_uses_turn_zone_and_refresh_interval() {
        let fallback = (TimeZone::UTC, "UTC".to_owned());
        let user = |zone: &str| {
            user_message(
                "hi",
                json!({ "kind": "user", "rpcId": "r", "clientTimeZone": zone }),
            )
        };
        let events = vec![
            event("assistant/message", 0, 1_000, json!({})),
            event("turn/start", 1, 2_000, json!({ "turn": 2 })),
        ];
        let message = time_context(
            &events,
            2,
            1,
            &[user("Asia/Singapore")],
            1_792_868_287_651,
            &fallback,
        )
        .unwrap();
        let text = message["content"][0]["text"].as_str().unwrap();
        assert!(text.starts_with(
            "Current time: 2026-10-25T02:58:07+08:00[Asia/Singapore]\nThe user's time zone for this request: Asia/Singapore."
        ));
        assert!(text.ends_with("Elapsed since the previous message: 20750d 18h 58m 6s."));
        assert_eq!(message["source"]["sections"][0]["text"], text);

        // 两种时区：用宿主的时区并请模型确认
        let mixed = time_context(
            &events,
            2,
            1,
            &[user("UTC"), user("Asia/Tokyo")],
            10_000,
            &fallback,
        )
        .unwrap();
        assert!(mixed["content"][0]["text"].as_str().unwrap().contains(
            "The user's time zone for this request: mixed [\"Asia/Tokyo\",\"UTC\"]. Ask the user"
        ));

        // 10 分钟内注入过就跳过；之后的一步以这一轮的上一次注入为基准
        let mut injected = events.clone();
        injected.push(event("user/message", 2, 5_000, user("Asia/Singapore")));
        injected.push(event("user/message", 3, 5_000, message));
        assert!(
            time_context(&injected, 2, 2, &[], 5_000 + TIME_REFRESH_MS - 1, &fallback).is_none()
        );
        let later = time_context(&injected, 2, 2, &[], 5_000 + TIME_REFRESH_MS, &fallback).unwrap();
        let text = later["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("The user's time zone for this request: Asia/Singapore."));
        assert!(text.ends_with("Elapsed since the previous time update: 10m 0s."));
    }

    #[test]
    fn file_reference_only_mentions_visible_tools() {
        use crate::registry::ToolExecutor;
        use ftai_ext::{ToolExecution, ToolSchema};
        use futures::FutureExt;

        struct Stub;
        impl ToolExecutor for Stub {
            fn execute(
                &self,
                _exec: ToolExecution,
                _cwd: std::path::PathBuf,
            ) -> futures::future::BoxFuture<'static, crate::registry::ToolResult> {
                async { crate::registry::ToolResult::ok("") }.boxed()
            }
        }
        let tool = |name: &str| Tool {
            schema: ToolSchema {
                name: name.into(),
                description: String::new(),
                parameters: json!({ "type": "object", "properties": {} }),
            },
            executor: std::sync::Arc::new(Stub),
            needs_approval: false,
        };

        assert!(file_reference(&[]).is_empty());

        let core_only =
            file_reference(&[tool("read"), tool("read_image"), tool("glob"), tool("bash")]);
        assert!(core_only.contains("[rel/path](file:///...)"));
        assert!(core_only.contains("current working directory"));
        assert!(core_only.contains("`read`"));
        assert!(core_only.contains("`read_image`"));
        assert!(core_only.contains("`glob`"));
        assert!(!core_only.contains("documents_read"));

        let with_docs = file_reference(&[tool("read"), tool("documents_read")]);
        assert!(with_docs.contains("`documents_read`"));
        assert!(!with_docs.contains("`read_image`"));
        assert!(!with_docs.contains("`glob`"));
    }
}
