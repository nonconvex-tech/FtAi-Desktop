//! 会话标题（0.12 的 `session-title` 与 `session-title-first-prompt-llm`，配置照 `base` 的组合）：标题是日志里最后一条
//! `session/title`，会话目录据此显示。
//!
//! - **回退标题**：会话里第一条用户直接发来、有文字的消息记下后，还没有标题就取它的前 5 个词（40 字节以内）。
//! - **模型起的标题**：顶层会话的第一条这样的消息，在这一轮的请求头记下之后（头没变、没有再记时，在这一轮第一次请求
//!   之后），用这一轮的路由请模型起一个标题，先记一条 `session/title-llm-request`（请求的原样），成功后记下标题。失败
//!   只记日志，回退标题留着。
//! - **改名**：用户起的标题（[`Engine::rename`]，界面经 `session.rename`）把标题定住：进行中的生成作废，之后不再自动改。
//!   定住与否看日志里最后一条标题的来源；生成记下请求、记下标题时都在会话锁里核对，改名插不进核对与记下之间，所以改名
//!   不用知道生成进行到哪里，插件也能直接调用。
//!
//! 标题都先规整：去掉终端控制序列、控制字符与方向控制符，空白合成一个空格，按 UTF-8 截到 80 字节。

use std::collections::HashMap;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use ftai_ext::{
    GenerateRequest, LlmPurpose, RequestMessage, SessionEventNotice, SessionEventPoint, UserContent,
};
use ftai_framework::{Context, PluginSpec};
use ftai_remote::RemoteError;
use ftai_session::Event;
use futures::StreamExt;
use serde::Serialize;
use serde_json::{Value, json};

use crate::args::{is_js_whitespace, js_trim};
use crate::engine::{Engine, LiveSession};
use crate::remote::ENGINE;

/// 回退标题最多几个词、几个字节。
const FALLBACK_MAX_WORDS: usize = 5;
const FALLBACK_MAX_BYTES: usize = 40;
/// 标题最多几个字节。
pub(crate) const MAX_TITLE_BYTES: usize = 80;
/// 模型起标题：目标长度、交给模型的输入上限、输出上限与整个请求的时限。
const TARGET_WORDS: u32 = 5;
const TARGET_CJK_CHARACTERS: u32 = 10;
const MAX_INPUT_BYTES: usize = 4096;
const MAX_OUTPUT_TOKENS: u32 = 4096;
const TIMEOUT: Duration = Duration::from_secs(60);
/// 起标题的提供方（记在标题的来源与请求里）。
const PROVIDER: &str = "session-title-first-prompt-llm";

/// 去掉终端的控制序列（OSC、CSI 与其余两字节的 ESC 序列，同 0.12 的三条正则，依次去）。
fn strip_escapes(input: &str) -> String {
    const ESC: char = '\u{1b}';
    // OSC：ESC ] 或 U+009D 开头，到 BEL、ESC \ 或结尾
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(c) = chars.next() {
        let osc = c == '\u{9d}' || (c == ESC && chars.peek() == Some(&']'));
        if !osc {
            out.push(c);
            continue;
        }
        if c == ESC {
            chars.next();
        }
        while let Some(c) = chars.next() {
            if c == '\u{7}' || (c == ESC && chars.next_if_eq(&'\\').is_some()) {
                break;
            }
        }
    }
    // CSI：ESC [ 或 U+009B，参数字节、中间字节，以一个结束字节收尾；没有结束字节的不算
    let chars: Vec<char> = out.chars().collect();
    let mut csi = String::with_capacity(out.len());
    let mut at = 0;
    while at < chars.len() {
        let start = match chars[at] {
            '\u{9b}' => Some(at + 1),
            ESC if chars.get(at + 1) == Some(&'[') => Some(at + 2),
            _ => None,
        };
        if let Some(mut end) = start {
            while chars.get(end).is_some_and(|c| ('0'..='?').contains(c)) {
                end += 1;
            }
            while chars.get(end).is_some_and(|c| (' '..='/').contains(c)) {
                end += 1;
            }
            if chars.get(end).is_some_and(|c| ('@'..='~').contains(c)) {
                at = end + 1;
                continue;
            }
        }
        csi.push(chars[at]);
        at += 1;
    }
    // 其余的 ESC 加一个 @ 到 _ 的字节
    let chars: Vec<char> = csi.chars().collect();
    let mut rest = String::with_capacity(csi.len());
    let mut at = 0;
    while at < chars.len() {
        if chars[at] == ESC && chars.get(at + 1).is_some_and(|c| ('@'..='_').contains(c)) {
            at += 2;
            continue;
        }
        rest.push(chars[at]);
        at += 1;
    }
    rest
}

/// 不是空白的控制字符，与会让标题显示得有欺骗性的方向控制、不可见字符。
fn hidden(c: char) -> bool {
    matches!(c,
        '\u{0}'..='\u{8}' | '\u{b}' | '\u{c}' | '\u{e}'..='\u{1f}' | '\u{7f}'..='\u{9f}'
        | '\u{200b}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}'
        | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{206f}' | '\u{feff}')
}

/// 去掉控制的内容，空白合成一个空格并去掉首尾（0.12 的 cleanTitleText）。
fn clean(input: &str) -> String {
    let visible: String = strip_escapes(input)
        .chars()
        .filter(|c| !hidden(*c))
        .collect();
    visible
        .split(is_js_whitespace)
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// 按 UTF-8 字节截断，不切开一个字符。
fn truncate_utf8(input: &str, max_bytes: usize) -> &str {
    let mut end = 0;
    for (index, c) in input.char_indices() {
        if index + c.len_utf8() > max_bytes {
            break;
        }
        end = index + c.len_utf8();
    }
    &input[..end]
}

/// 规整一个标题（0.12 的 normalizeSessionTitle），规整后可能为空。
pub fn normalize(input: &str, max_bytes: usize) -> String {
    truncate_utf8(&clean(input), max_bytes)
        .trim_end_matches(is_js_whitespace)
        .to_owned()
}

/// 回退标题：前几个词，再按字节截断（0.12 的 fallbackSessionTitle）。
pub fn fallback(input: &str) -> String {
    let words: Vec<String> = clean(input)
        .split(' ')
        .filter(|word| !word.is_empty())
        .take(FALLBACK_MAX_WORDS)
        .map(str::to_owned)
        .collect();
    truncate_utf8(&words.join(" "), FALLBACK_MAX_BYTES)
        .trim_end_matches(is_js_whitespace)
        .to_owned()
}

/// 能起标题的一条消息：用户直接发来的、文字规整后不为空（0.12 的 sessionTitleUserMessageOf）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
struct TitleMessage {
    seq: u64,
    text: String,
}

fn title_message(event: &Event) -> Option<TitleMessage> {
    if event.kind != "user/message" || event.data["source"]["kind"] != "user" {
        return None;
    }
    let text = event.data["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n");
    (!normalize(&text, usize::MAX).is_empty()).then_some(TitleMessage {
        seq: event.seq,
        text,
    })
}

/// 标题被用户定住了：最后一条标题是用户起的。
fn pinned(events: &[Event]) -> bool {
    latest_title(events).is_some_and(|(_, source)| source == "user")
}

/// 日志里最后一条标题的文字与来源的种类。
fn latest_title(events: &[Event]) -> Option<(&str, &str)> {
    events
        .iter()
        .rev()
        .find(|event| event.kind == "session/title")
        .map(|event| {
            (
                event.data["title"].as_str().unwrap_or_default(),
                event.data["source"]["kind"].as_str().unwrap_or_default(),
            )
        })
}

/// 交给模型的系统提示（由 0.12 的 `session-title-first-prompt-llm` 更新：去掉编程助手限定与无 Markdown 规则里的粗体强调）。
fn system_prompt() -> String {
    [
        "Create a concise title for an AI assistant session from the supplied human messages.".to_owned(),
        "Return only the title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.".to_owned(),
        "Use the language of the messages.".to_owned(),
        format!("Aim for about {TARGET_WORDS} words in non-CJK languages or {TARGET_CJK_CHARACTERS} CJK characters."),
        "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.".to_owned(),
    ]
    .join("\n")
}

/// 交给模型的输入：消息框成 JSON，用户的文字破坏不了结构（0.12 的 frameMessages）。
fn frame(messages: &[TitleMessage]) -> String {
    format!(
        "Generate the session title from this JSON array of human messages:\n{}",
        serde_json::to_string(messages).expect("title messages serialize")
    )
}

/// 起标题前记下的请求（`session/title-llm-request`，0.12 的 `session-title-llm` 的原样记录）。
fn request_record(
    first: &TitleMessage,
    input: &str,
    (provider, model): (&str, &str),
    effort: Option<&str>,
) -> Value {
    let message = json!({
        "role": "user",
        "content": [{ "type": "text", "text": input }],
        // 该字段仅写入日志事件 `session/title-llm-request`（不发给模型），且 `tests/fixtures/session-shapes.json`
        // 按此判别取值登记，按 v4 会话格式保留约定维持原值。
        "source": { "kind": "dsh-session-title-llm" },
        "id": uuid::Uuid::new_v4().to_string(),
    });
    let mut record = json!({
        "titleProvider": PROVIDER,
        "messageSeqs": [first.seq],
        "route": { "provider": provider, "model": model },
        "system": system_prompt(),
        "messages": [message],
        "maxTokens": MAX_OUTPUT_TOKENS,
    });
    if let Some(effort) = effort {
        record["reasoningEffort"] = effort.into();
    }
    record
}

/// 从模型的输出取标题：第一行非空的，整行被 `*` 强调包着时去掉这对记号（0.12 的 titleFromOutput）。
fn title_from_output(text: &str) -> String {
    let line = text
        .split('\n')
        .map(|line| js_trim(line.strip_suffix('\r').unwrap_or(line)))
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    // `^(\*{1,3})(\S(?:.*\S)?)\1$`：记号先取最长的；`.` 不跨行结束符
    for width in (1..=3).rev() {
        let marker = &"***"[..width];
        let (Some(rest), true) = (line.strip_prefix(marker), line.len() > 2 * width) else {
            continue;
        };
        let Some(inner) = rest.strip_suffix(marker) else {
            continue;
        };
        let bounded = inner.chars().next().is_some_and(|c| !is_js_whitespace(c))
            && inner.chars().last().is_some_and(|c| !is_js_whitespace(c));
        let one_line = !inner.contains(['\r', '\n', '\u{2028}', '\u{2029}']);
        if bounded && one_line {
            return if inner.contains(marker) { line } else { inner }.to_owned();
        }
    }
    line.to_owned()
}

struct Titles {
    engine: Weak<Engine>,
    /// 排着、等这一轮请求的那次生成：会话 id 到起标题用到哪条消息为止。
    pending: Mutex<HashMap<String, u64>>,
}

impl Titles {
    /// 会话事件：用户消息可能要回退标题、排一次生成；这一轮的请求开始时生成排着的那次。
    fn observe(self: &Arc<Self>, ctx: &Context, notice: &SessionEventNotice) {
        let Some(engine) = self.engine.upgrade() else {
            return;
        };
        let Ok(Some(session)) = engine.session(&notice.session_id) else {
            return;
        };
        let kind = notice.event["type"].as_str().unwrap_or_default();
        let seq = notice.event["seq"].as_u64().unwrap_or_default();
        match kind {
            "user/message" => self.on_user_message(&session, seq),
            // 排着的那次在这一轮的请求头记下后开始（同 0.12）；头没变、没有再记时，在这一轮第一次请求之后开始
            "request/header" | "assistant/message" | "assistant/attempt" => {
                let pending = {
                    let mut pending = self.pending.lock().unwrap();
                    match pending.get(&session.id) {
                        Some(through) if *through < seq => pending.remove(&session.id),
                        _ => None,
                    }
                };
                if let Some(through) = pending {
                    let route = if kind == "request/header" {
                        let config = &notice.event["data"]["header"]["config"];
                        config["provider"]
                            .as_str()
                            .zip(config["model"].as_str())
                            .map(|(provider, model)| (provider.to_owned(), model.to_owned()))
                    } else {
                        crate::engine::latest_route(&session.state.lock().unwrap().events)
                            .map(|(provider, model, _)| (provider, model))
                    };
                    let Some(route) = route else {
                        return;
                    };
                    let titles = self.clone();
                    ctx.spawn(async move {
                        if let Err(error) = titles.generate(&engine, &session, through, route).await
                        {
                            tracing::warn!(
                                session = session.id,
                                "automatic title generation failed: {error:#}"
                            );
                        }
                    });
                }
            }
            _ => {}
        }
    }

    /// 用户直接发来的消息：标题没被用户定住时，顶层会话的第一条排一次生成，还没有标题就记回退标题。
    fn on_user_message(&self, session: &LiveSession, seq: u64) {
        let (message, count, untitled) = {
            let state = session.state.lock().unwrap();
            if pinned(&state.events) {
                return;
            }
            // 分叉继承的前缀不算（0.12 里继承的事件不再经 session/event 发一遍）
            let inherited = state.events.iter().rposition(|event| {
                event.kind == "session/end-seed" && event.data["inherited"] == true
            });
            if inherited.is_some_and(|marker| seq < state.events[marker].seq) {
                return;
            }
            let Some(message) = state
                .events
                .iter()
                .find(|event| event.seq == seq)
                .and_then(title_message)
            else {
                return;
            };
            let count = state
                .events
                .iter()
                .filter(|event| event.seq <= seq)
                .filter_map(title_message)
                .count();
            let untitled =
                latest_title(&state.events).is_none() && state.header.parent_session.is_none();
            (message, count, untitled)
        };
        if untitled && count == 1 {
            self.pending
                .lock()
                .unwrap()
                .insert(session.id.clone(), message.seq);
        }
        if let Err(error) = self.ensure_fallback(session) {
            tracing::warn!(
                session = session.id,
                "fallback title update failed: {error:#}"
            );
        }
    }

    /// 还没有标题时记回退标题（取第一条能起标题的消息）。
    fn ensure_fallback(&self, session: &LiveSession) -> anyhow::Result<()> {
        session.record_with(|events| {
            let first = events.iter().find_map(title_message);
            let title = first.as_ref().map(|first| fallback(&first.text));
            let events = match (latest_title(events), first, title) {
                (None, Some(first), Some(title)) if !title.is_empty() => vec![Event::new(
                    "session/title",
                    json!({ "title": title, "messageSeqs": [first.seq], "source": { "kind": "fallback" } }),
                )],
                _ => Vec::new(),
            };
            Ok::<_, anyhow::Error>((events, ()))
        })
    }

    /// 请模型起标题。标题被用户定住时不请求；请求途中被定住时结果作废。
    async fn generate(
        &self,
        engine: &Engine,
        session: &LiveSession,
        through: u64,
        (provider, model): (String, String),
    ) -> anyhow::Result<()> {
        self.ensure_fallback(session)?;
        // 标题也是发给模型的：用插件改写之后的消息，算不出来时这次不起标题
        engine.project_messages(session).await?;
        let first = session
            .model_events()
            .iter()
            .filter(|event| event.seq <= through)
            .find_map(title_message)
            .ok_or_else(|| {
                anyhow::anyhow!("first-prompt title provider requires one human message")
            })?;
        let input = frame(std::slice::from_ref(&first));
        anyhow::ensure!(
            input.len() <= MAX_INPUT_BYTES,
            "session-title-llm: input is {} bytes, exceeding maxInputBytes {MAX_INPUT_BYTES}",
            input.len()
        );
        let route = engine
            .routes
            .resolve(&provider, &model)
            .ok_or_else(|| anyhow::anyhow!("model {provider}/{model} is not available"))?;
        // 用这个模型最低的推理档位
        let effort = route.model.reasoning_efforts.first().cloned();
        let record = request_record(&first, &input, (&provider, &model), effort.as_deref());
        let requested = session.record_with(|events| {
            Ok::<_, anyhow::Error>(if pinned(events) {
                (Vec::new(), false)
            } else {
                (vec![Event::new("session/title-llm-request", record)], true)
            })
        })?;
        if !requested {
            return Ok(());
        }
        let stream = engine.generator().stream(GenerateRequest {
            provider: provider.clone(),
            model: model.clone(),
            system: Some(system_prompt()),
            messages: vec![RequestMessage::User {
                content: vec![UserContent::Text { text: input }],
            }],
            max_tokens: Some(MAX_OUTPUT_TOKENS),
            reasoning_effort: effort,
            session_id: Some(session.id.clone()),
            purpose: Some(LlmPurpose::SessionTitle),
            ..Default::default()
        });
        let chunks: Vec<Value> = tokio::time::timeout(TIMEOUT, stream.collect())
            .await
            .map_err(|_| anyhow::anyhow!("session title generation timed out"))?;
        let title = title_of(&chunks)?;
        let title = normalize(&title, MAX_TITLE_BYTES);
        anyhow::ensure!(
            !title.is_empty(),
            "session-title provider returned an empty title"
        );
        // 请求途中被改了名：结果作废
        session.record_with(|events| {
            let events = if pinned(events) {
                Vec::new()
            } else {
                vec![Event::new(
                    "session/title",
                    json!({ "title": title, "messageSeqs": [first.seq], "source": { "kind": "provider", "provider": PROVIDER, "model": { "provider": provider, "model": model } } }),
                )]
            };
            Ok::<_, anyhow::Error>((events, ()))
        })
    }
}

impl Engine {
    /// 用户起的标题（0.12 会话控制器的 rename）：规整后不能为空（`session/title-invalid`）；记下后标题定住，进行中的
    /// 生成作废，之后不再自动改。返回记下的标题与它的 seq。界面经 `session.rename`，插件直接调用。
    pub fn rename(&self, session: &LiveSession, title: &str) -> Result<(String, u64), RemoteError> {
        let title = normalize(title, MAX_TITLE_BYTES);
        if title.is_empty() {
            return Err(RemoteError::new(
                "session/title-invalid",
                "session title must contain visible characters",
            )
            .with_details(json!({ "sessionId": session.id })));
        }
        self.open_for_writing(session)?;
        let event = session.record_one(Event::new(
            "session/title",
            json!({ "title": title, "messageSeqs": [], "source": { "kind": "user" } }),
        ))?;
        Ok((title, event.seq))
    }
}

/// 从模型的回复取标题：要正常结束、只有文字（0.12 的 titleFromResponse）。
fn title_of(chunks: &[Value]) -> anyhow::Result<String> {
    let finish = chunks
        .iter()
        .rev()
        .find(|chunk| chunk["type"] == "finish")
        .map(|chunk| &chunk["reason"])
        .ok_or_else(|| anyhow::anyhow!("session title stream ended without a finish"))?;
    match finish["kind"].as_str() {
        Some("stop") => {}
        Some("tool-calls") => {
            anyhow::bail!("session-title-llm: title output must contain text only")
        }
        Some("max-tokens") => {
            anyhow::bail!("session-title-llm: title output reached maxOutputTokens")
        }
        _ => anyhow::bail!(
            "{}",
            finish["failure"]["message"]
                .as_str()
                .unwrap_or("session title request failed")
        ),
    }
    let blocks: Vec<&Value> = chunks
        .iter()
        .filter(|chunk| chunk["type"] == "block-end")
        .map(|chunk| &chunk["block"])
        .collect();
    anyhow::ensure!(
        !blocks.iter().any(|block| block["type"] == "tool-call"),
        "session-title-llm: title output must contain text only"
    );
    let text = blocks
        .iter()
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect::<Vec<_>>()
        .join(" ");
    let title = normalize(&title_from_output(&text), usize::MAX);
    anyhow::ensure!(
        !title.is_empty(),
        "session-title-llm: title model produced no text"
    );
    Ok(title)
}

/// 作为一个核心插件注册（同 0.12 组合里的 session-title 与 session-title-llm 两行）：自动起标题。改名在核心里
/// （[`Engine::rename`]）。
pub fn plugin() -> PluginSpec {
    PluginSpec::new("session-title", |ctx: Context, (): ()| async move {
        let engine = ctx
            .get(ENGINE)
            .ok_or_else(|| anyhow::anyhow!("agent engine is gone"))?;
        let titles = Arc::new(Titles {
            engine: Arc::downgrade(&engine),
            pending: Mutex::new(HashMap::new()),
        });
        let c = ctx.clone();
        ctx.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
            titles.observe(&c, &notice);
            futures::future::ready(())
        });
        Ok(())
    })
    .inject(&[ENGINE.name()])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 与 0.12 逐字节比（样本 `tests/fixtures/title.json` 由 0.12 的代码生成）：规整、回退标题、从回复取标题与记下的请求。
    #[test]
    fn titles_match_0_12_byte_for_byte() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/title.json")).unwrap();
        for case in fixture["normalize"].as_array().unwrap() {
            let (text, max) = (
                case["text"].as_str().unwrap(),
                case["maxBytes"].as_u64().unwrap(),
            );
            assert_eq!(normalize(text, max as usize), case["title"], "{text:?}");
        }
        for case in fixture["fallback"].as_array().unwrap() {
            let text = case["text"].as_str().unwrap();
            assert_eq!(fallback(text), case["title"], "{text:?}");
        }
        for case in fixture["titles"].as_array().unwrap() {
            let output = case["output"].as_str().unwrap();
            let mut chunks = Vec::new();
            if !output.is_empty() {
                chunks.push(json!({ "type": "block-end", "index": 0, "block": { "type": "text", "text": output } }));
            }
            chunks.push(json!({ "type": "finish", "reason": case["finish"] }));
            match title_of(&chunks) {
                Ok(title) => assert_eq!(title, case["title"], "{output:?}"),
                Err(error) => assert_eq!(error.to_string(), case["error"], "{output:?}"),
            }
        }
        let message: TitleMessage = TitleMessage {
            seq: fixture["message"]["seq"].as_u64().unwrap(),
            text: fixture["message"]["text"].as_str().unwrap().to_owned(),
        };
        let input = frame(std::slice::from_ref(&message));
        let mut record = request_record(
            &message,
            &input,
            ("ftai", "deepseek-v4.1-flash"),
            Some("low"),
        );
        let mut recorded = record["messages"][0].take();
        recorded.as_object_mut().unwrap().remove("id");
        record.as_object_mut().unwrap().remove("messages");
        record["message"] = recorded;
        assert_eq!(record, fixture["request"]);
    }

    #[test]
    fn titles_are_cleaned_like_0_12() {
        assert_eq!(
            normalize("  a\u{1b}[31mred\u{1b}[0m  b\n\tc ", 80),
            "ared b c"
        );
        assert_eq!(normalize("x\u{1b}]0;title\u{7}y", 80), "xy");
        assert_eq!(normalize("x\u{1b}]0;unterminated", 80), "x");
        assert_eq!(normalize("a\u{202e}b\u{200b}c\u{feff}", 80), "abc");
        // 没有结束字节的 CSI 只去掉 ESC [ 两个字符
        assert_eq!(normalize("a\u{1b}[12", 80), "a12");
        // 按字节截断不切开字符，截完去掉尾部空白
        assert_eq!(normalize("你好世界", 7), "你好");
        assert_eq!(normalize("ab cd", 3), "ab");
        assert_eq!(
            fallback("one two three four five six"),
            "one two three four five"
        );
        assert_eq!(
            fallback("请帮我把这个仓库里的测试全部跑通并修好失败的用例"),
            "请帮我把这个仓库里的测试全"
        );
    }

    #[test]
    fn the_title_is_the_first_line_without_wrapping_emphasis() {
        assert_eq!(
            title_from_output("\n  **Fix the build**  \nbecause..."),
            "Fix the build"
        );
        assert_eq!(title_from_output("***Title***"), "Title");
        assert_eq!(title_from_output("*a*b*"), "*a*b*");
        assert_eq!(title_from_output("**Title*"), "**Title*");
        assert_eq!(title_from_output("** spaced **"), "** spaced **");
        assert_eq!(title_from_output("Plain\r\nSecond"), "Plain");
    }
}
