//! 从会话日志重建发给模型的上下文（续聊时的上下文与 0.12 逐条一致）。
//!
//! 照 0.12 的链路做到与协议无关的那一层：会话的模型可见历史（surface，按 append / replace 折叠）→ 去掉内容为空的
//! system、developer、assistant → FTAI 路由不支持工具增量，去掉 developer 消息 → 0.12 的 `llm-pi-ai` 的 `textOnlyContext`
//! （开头的 system 并成一段系统提示，文本块直接相连；助手回复带着重放状态里的协议与签名）。之后的历史变换与
//! 协议转换在 ftai-llm（`transformMessages` 与各协议的消息转换），输出上限的估算也在那里。
//!
//! 附件（0.12 的 `llm` 的 adapterStream 与 `llm-pi-ai` 的 toPiContextWithImages）：
//! - 文件一律变成一段带存储路径的文本；路由不收图时图片变成占位文本，卸载了的也一样。
//! - 收图时每张还在发的图片前面加一段说明，再接请求版本的 base64；`image/offload` 选中的变成卸载的占位。
//! - 整个请求的图片 base64 超过 20 MiB 时不发请求，报 `IMAGE_OFFLOAD_REQUIRED` 与还要卸载的张数，由调用方记下
//!   `image/offload`（[`offload_oldest_images`]）后重建一次。

use std::collections::{BTreeSet, HashMap};

use ftai_llm::context::{Assistant, Block, Content, Context, Message, Part};
use ftai_llm::{ErrorCode, LlmError};
use ftai_session::{Event, SurfaceOp};
use serde_json::{Value, json};

use crate::attachments::request::{
    MAX_REQUEST_IMAGE_BYTES, base64_len, file_handle_text, offload_count, offloaded_image_text,
    request_image_handle_text, text_only_image_text,
};
use crate::attachments::{AttachmentError, AttachmentStore, FileRef, ImageRef, RequestImage};

/// 附件怎么交给这次请求的模型。
#[derive(Clone, Copy)]
pub struct Projection<'a> {
    /// 附件存储；没有时文件的路径读不到，图片发不出去（同 0.12 没有挂附件服务）。
    pub attachments: Option<&'a AttachmentStore>,
    /// 路由的模型收图。
    pub images: bool,
}

impl Projection<'_> {
    /// 只有文本的请求（测试与没有附件的场合）。
    pub const TEXT: Projection<'static> = Projection {
        attachments: None,
        images: false,
    };
}

/// 模型可见历史：按顺序的 surface 节点（事件下标）。
pub fn surface(events: &[Event]) -> Vec<usize> {
    let mut nodes: Vec<usize> = Vec::new();
    let mut index_of_seq: HashMap<u64, usize> = HashMap::new();
    for (index, event) in events.iter().enumerate() {
        index_of_seq.insert(event.seq, index);
        match &event.surface_op {
            None => {}
            Some(SurfaceOp::Append) => nodes.push(index),
            Some(SurfaceOp::Replace { start_seq, end_seq }) => {
                let position = |seq: &u64| {
                    index_of_seq
                        .get(seq)
                        .and_then(|target| nodes.iter().position(|node| node == target))
                };
                if let (Some(start), Some(end)) = (position(start_seq), position(end_seq))
                    && start <= end
                {
                    nodes.splice(start..=end, [index]);
                }
            }
        }
    }
    nodes
}

/// surface 节点对应的消息；内容为空的 system、developer、assistant 丢掉（同 0.12 的 deriveEventMessage）。
pub(crate) fn harness_message(event: &Event) -> Option<&Value> {
    let message = match event.kind.as_str() {
        "user/message" => &event.data,
        "system/message" | "developer/message" | "assistant/message" | "tool/result" => {
            event.data.get("message")?
        }
        _ => return None,
    };
    let empty = message["content"].as_array().is_none_or(Vec::is_empty);
    if empty
        && matches!(
            message["role"].as_str(),
            Some("system" | "developer" | "assistant")
        )
    {
        return None;
    }
    Some(message)
}

/// 模型可见的历史（0.12 的 `session.deriveMessages()`）：surface 节点上的消息，压缩等替换已经生效，顺序同日志，
/// 经 [`harness_message`] 去掉空的 system、developer、assistant；附件不投影，引用照原样。
pub fn model_messages(events: &[Event]) -> Vec<Value> {
    surface(events)
        .into_iter()
        .filter_map(|index| harness_message(&events[index]).cloned())
        .collect()
}

/// 模型可见的历史，连同 `image/offload` 选中的图片标记（0.12 的 `session.deriveMessages()`）。
pub fn derived_messages(events: &[Event]) -> Vec<Value> {
    let marks = offload_marks(events);
    surface(events)
        .into_iter()
        .filter_map(|index| derived_message(&events[index], &marks))
        .collect()
}

/// 一条事件对应的模型可见消息（0.12 的 `session.deriveEventMessage()`）：`events` 是它所在的日志。不产生消息时为 None。
pub fn derive_event_message(events: &[Event], event: &Event) -> Option<Value> {
    derived_message(event, &offload_marks(events))
}

/// 文本块直接相连（0.12 的 `llm-pi-ai` 的 flattenText）。
fn flatten_text(message: &Value) -> String {
    blocks(message)
        .filter(|block| block["type"] == "text")
        .filter_map(|block| block["text"].as_str())
        .collect()
}

fn blocks(message: &Value) -> impl Iterator<Item = &Value> {
    message["content"].as_array().into_iter().flatten()
}

/// 一段助手回复在 pi-ai 里的样子（0.12 的 `llm-pi-ai` 的 toPiAssistant）：重放状态有效（kind、版本、路由与模型、块数都对得上）
/// 时取它的协议、停止原因与各块签名；否则按外来回复处理（api `foreign`）。
fn assistant(message: &Value) -> Assistant {
    let source = &message["source"];
    let content: Vec<&Value> = blocks(message).collect();
    let replay = source.get("replayState").filter(|state| {
        let response = &state["response"];
        response["kind"] == "pi-ai"
            && response["version"] == 2
            && response["provider"] == source["provider"]
            && response["model"] == source["model"]
            && state["blocks"]
                .as_array()
                .is_some_and(|blocks| blocks.len() == content.len())
    });
    let (api, stop_reason) = match replay {
        Some(state) => (
            state["response"]["api"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
            state["response"]["stopReason"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        ),
        None => {
            let has_call = content.iter().any(|block| block["type"] == "tool-call");
            (
                "foreign".to_owned(),
                if has_call { "toolUse" } else { "stop" }.to_owned(),
            )
        }
    };
    let signature = |index: usize, key: &str| {
        replay
            .and_then(|state| state["blocks"][index][key].as_str())
            .map(str::to_owned)
    };
    let blocks = content
        .iter()
        .enumerate()
        .filter_map(|(index, block)| {
            let text = || block["text"].as_str().unwrap_or_default().to_owned();
            match block["type"].as_str()? {
                "text" => Some(Block::Text {
                    text: text(),
                    signature: signature(index, "textSignature"),
                }),
                // 加密隐去的推理：签名就是要原样写回的 data（0.12 的 pi-ai 重放状态的 `redacted`）
                "reasoning"
                    if replay.is_some_and(|state| state["blocks"][index]["redacted"] == true) =>
                {
                    signature(index, "thinkingSignature").map(|data| Block::Redacted { data })
                }
                "reasoning" => Some(Block::Thinking {
                    text: text(),
                    signature: signature(index, "thinkingSignature"),
                }),
                "tool-call" => Some(Block::ToolCall {
                    id: block["id"].as_str().unwrap_or_default().to_owned(),
                    name: block["name"].as_str().unwrap_or_default().to_owned(),
                    arguments: block["arguments"].as_str().unwrap_or("{}").to_owned(),
                    signature: signature(index, "thoughtSignature"),
                }),
                _ => None,
            }
        })
        .collect();
    Assistant {
        api,
        provider: source["provider"].as_str().unwrap_or_default().to_owned(),
        model: source["model"].as_str().unwrap_or_default().to_owned(),
        stop_reason,
        blocks,
    }
}

/// 会话日志重建出的系统提示与历史；工具由调用方按这一步 agent 看得到的填上。
pub async fn build(events: &[Event], projection: Projection<'_>) -> Result<Context, LlmError> {
    build_nodes(events, surface(events), projection).await
}

/// 按给定的节点（事件下标，模型可见的顺序）重建；压缩的摘要请求只取系统提示与被压缩的那一段。
pub(crate) async fn build_nodes(
    events: &[Event],
    nodes: impl IntoIterator<Item = usize>,
    projection: Projection<'_>,
) -> Result<Context, LlmError> {
    build_messages(&request_messages(events, nodes), projection).await
}

/// 请求里的消息（会话格式 v4 的写法），按给定的节点：也是 `llm/stream` 的监听者看到的 `messages`。
pub(crate) fn request_messages(
    events: &[Event],
    nodes: impl IntoIterator<Item = usize>,
) -> Vec<Value> {
    let marks = offload_marks(events);
    nodes
        .into_iter()
        .filter_map(|index| derived_message(&events[index], &marks))
        // FTAI 路由不支持工具增量：developer 消息全部去掉
        .filter(|message| message["role"] != "developer")
        .collect()
}

/// 自带流式实现的路由收到的消息（0.12 的 `llm` 的 adapterStream 给适配器的投影）：文件变成句柄文本，不收图的模型收到的图片与卸载了的
/// 图片变成占位，其余的图片留着引用，字节由插件自己读。`keeps_replay` 判断一条历史回复的路由是不是同一个适配器，不是的回复去掉
/// 重放状态（0.12 的 forAdapter）：别的路由的重放状态不交给它。
pub(crate) fn project_for_adapter(
    messages: &[Value],
    projection: Projection<'_>,
    keeps_replay: impl Fn(&str) -> bool,
) -> Vec<Value> {
    messages
        .iter()
        .map(|message| {
            let mut message = message.clone();
            match message["role"].as_str() {
                Some("user" | "tool") => {
                    if let Some(blocks) = message["content"].as_array_mut() {
                        for block in blocks.iter_mut() {
                            if let Some(text) = projected_text(block, projection) {
                                *block = json!({ "type": "text", "text": text });
                            }
                        }
                    }
                }
                Some("assistant") => {
                    let provider = message["source"]["provider"].as_str().unwrap_or_default();
                    if !keeps_replay(provider)
                        && let Some(source) = message["source"].as_object_mut()
                    {
                        source.remove("replayState");
                    }
                }
                _ => {}
            }
            message
        })
        .collect()
}

/// 一块在请求里变成的文本；留着原样的是 None。
fn projected_text(block: &Value, projection: Projection<'_>) -> Option<String> {
    match block["type"].as_str()? {
        "file" => {
            let file: FileRef = serde_json::from_value(block["attachment"].clone()).ok()?;
            let path = projection
                .attachments
                .and_then(|store| store.file_host_path(&file).ok());
            let path = path.as_deref().map(|path| path.to_string_lossy());
            Some(file_handle_text(&file, path.as_deref()))
        }
        "image" => {
            let image: ImageRef = serde_json::from_value(block["attachment"].clone()).ok()?;
            if !projection.images {
                return Some(text_only_image_text(&image));
            }
            (block["offloaded"] == true).then(|| {
                let path = projection
                    .attachments
                    .and_then(|store| store.image_host_path(&image).ok());
                let path = path.as_deref().map(|path| path.to_string_lossy());
                offloaded_image_text(&image, path.as_deref())
            })
        }
        _ => None,
    }
}

/// 按模型可见的消息（会话格式 v4 的写法）重建；插件直接调用模型时传入的消息也走这里（[`crate::generate`]）。
pub(crate) async fn build_messages(
    messages: &[Value],
    projection: Projection<'_>,
) -> Result<Context, LlmError> {
    // 开头连续的 system 并成系统提示（空的不算）
    let leading = messages
        .iter()
        .take_while(|message| message["role"] == "system")
        .count();
    let system_prompt = messages[..leading]
        .iter()
        .map(flatten_text)
        .filter(|text| !text.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");

    // 用户消息与工具结果先变成文本与图片引用，图片的请求版本按 id 各取一次
    let drafts: Vec<(&Value, Vec<Draft>)> = messages[leading..]
        .iter()
        .map(|message| {
            let drafts = match message["role"].as_str() {
                Some("user" | "tool") => draft(message, projection),
                _ => Vec::new(),
            };
            (message, drafts)
        })
        .collect();
    let versions = request_versions(&drafts, projection).await?;
    let lengths: Vec<u64> = drafts
        .iter()
        .flat_map(|(_, drafts)| drafts)
        .filter_map(|draft| match draft {
            Draft::Image {
                image,
                offloaded: false,
            } => Some(base64_len(versions[&image.attachment_id].data.len())),
            _ => None,
        })
        .collect();
    let count = offload_count(&lengths, MAX_REQUEST_IMAGE_BYTES);
    if count > 0 {
        return Err(LlmError::new(
            ErrorCode::ImageOffloadRequired(count),
            format!(
                "pi-ai request images exceed the {MAX_REQUEST_IMAGE_BYTES}-byte base64 bound; {count} more oldest occurrence(s) must be offloaded."
            ),
        ));
    }

    let history = drafts
        .into_iter()
        .filter_map(|(message, drafts)| match message["role"].as_str() {
            // 历史中段的 system：Rust 宿主只写开头一条（系统提示变了时替换它），0.12 的会话里也没有见过
            Some("system") => {
                let text = flatten_text(message);
                (!text.is_empty()).then_some(Message::System { text })
            }
            Some("user") => Some(Message::User {
                content: content(drafts, &versions, projection),
            }),
            Some("tool") => Some(Message::ToolResult {
                call_id: message["toolCallId"]
                    .as_str()
                    .unwrap_or_default()
                    .to_owned(),
                content: content(drafts, &versions, projection),
                is_error: message["isError"].as_bool().unwrap_or(false),
            }),
            Some("assistant") => Some(Message::Assistant(assistant(message))),
            _ => None,
        })
        .collect();
    Ok(Context {
        system_prompt,
        messages: history,
        tools: Vec::new(),
    })
}

/// 用户消息或工具结果里的一块，图片还没有取请求版本。
enum Draft {
    Text(String),
    Image { image: ImageRef, offloaded: bool },
}

/// 文本原样（空的去掉，同 0.12 的 `llm-pi-ai` 的 userContent）；文件变成句柄文本；路由不收图时图片变成占位；其余的块不发。
fn draft(message: &Value, projection: Projection<'_>) -> Vec<Draft> {
    blocks(message)
        .filter_map(|block| match block["type"].as_str()? {
            "text" => Some(block["text"].as_str().unwrap_or_default())
                .filter(|text| !text.is_empty())
                .map(|text| Draft::Text(text.to_owned())),
            "file" => {
                let file: FileRef = serde_json::from_value(block["attachment"].clone()).ok()?;
                // 路径取不到（引用无效、没有附件存储）时同 0.12 的 fileReadPath 按读不到写
                let path = projection
                    .attachments
                    .and_then(|store| store.file_host_path(&file).ok());
                let path = path.as_deref().map(|path| path.to_string_lossy());
                Some(Draft::Text(file_handle_text(&file, path.as_deref())))
            }
            "image" => {
                let image: ImageRef = serde_json::from_value(block["attachment"].clone()).ok()?;
                if !projection.images {
                    return Some(Draft::Text(text_only_image_text(&image)));
                }
                Some(Draft::Image {
                    image,
                    offloaded: block["offloaded"] == true,
                })
            }
            _ => None,
        })
        .collect()
}

/// 每个还在发的图片 id 取一次请求版本（0.12 的 `llm-pi-ai` 的 prepareRequestImages）。读不出来时这次请求失败，错误码同附件的。
async fn request_versions(
    drafts: &[(&Value, Vec<Draft>)],
    projection: Projection<'_>,
) -> Result<HashMap<String, RequestImage>, LlmError> {
    let mut versions = HashMap::new();
    for (_, drafts) in drafts {
        for draft in drafts {
            let Draft::Image {
                image,
                offloaded: false,
            } = draft
            else {
                continue;
            };
            if versions.contains_key(&image.attachment_id) {
                continue;
            }
            let Some(store) = projection.attachments else {
                return Err(LlmError::new(
                    ErrorCode::Unsupported,
                    "pi-ai image input requires the durable attachment service",
                ));
            };
            let version = store
                .read_image_request(image)
                .await
                .map_err(attachment_failure)?;
            versions.insert(image.attachment_id.clone(), version);
        }
    }
    Ok(versions)
}

fn attachment_failure(error: AttachmentError) -> LlmError {
    LlmError::new(
        ErrorCode::Attachment(error.code.as_str()),
        error.to_string(),
    )
}

/// 一条消息交给协议转换的内容：只有文本时是一段字符串（文本块直接相连），否则是文本与图片的数组。
fn content(
    drafts: Vec<Draft>,
    versions: &HashMap<String, RequestImage>,
    projection: Projection<'_>,
) -> Content {
    let path = |image: &ImageRef| {
        projection
            .attachments
            .and_then(|store| store.image_host_path(image).ok())
            .map(|path| path.to_string_lossy().into_owned())
    };
    let mut parts = Vec::new();
    for draft in drafts {
        match draft {
            Draft::Text(text) => parts.push(Part::Text(text)),
            Draft::Image {
                image,
                offloaded: true,
            } => parts.push(Part::Text(offloaded_image_text(
                &image,
                path(&image).as_deref(),
            ))),
            Draft::Image { image, .. } => {
                let version = &versions[&image.attachment_id];
                parts.push(Part::Text(request_image_handle_text(
                    &image,
                    version,
                    path(&image).as_deref(),
                )));
                parts.push(Part::Image {
                    mime_type: version.media_type.as_str().to_owned(),
                    data: base64(&version.data),
                });
            }
        }
    }
    if parts.iter().all(|part| matches!(part, Part::Text(_))) {
        Content::Text(
            parts
                .into_iter()
                .map(|part| match part {
                    Part::Text(text) => text,
                    Part::Image { .. } => unreachable!("only text parts here"),
                })
                .collect(),
        )
    } else {
        Content::Parts(parts)
    }
}

fn base64(data: &[u8]) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(data)
}

/// 日志里 `image/offload` 选中的图片：事件 seq → 消息里第几张图片（0.12 的 `compaction-image-offload` 的投影）。
pub(crate) fn offload_marks(events: &[Event]) -> HashMap<u64, BTreeSet<usize>> {
    let mut marks: HashMap<u64, BTreeSet<usize>> = HashMap::new();
    for event in events.iter().filter(|event| event.kind == "image/offload") {
        for target in event.data["targets"].as_array().into_iter().flatten() {
            let (Some(seq), Some(indexes)) =
                (target["seq"].as_u64(), target["imageIndexes"].as_array())
            else {
                continue;
            };
            marks.entry(seq).or_default().extend(
                indexes
                    .iter()
                    .filter_map(|index| index.as_u64())
                    .map(|index| index as usize),
            );
        }
    }
    marks
}

/// 节点的模型可见消息，卸载选中的图片标上 `offloaded`（0.12 的 deriveEventMessage 加上 image/offload 的投影）。
pub(crate) fn derived_message(
    event: &Event,
    marks: &HashMap<u64, BTreeSet<usize>>,
) -> Option<Value> {
    let mut message = harness_message(event)?.clone();
    if let Some(indexes) = marks.get(&event.seq)
        && let Some(blocks) = message["content"].as_array_mut()
    {
        for (index, block) in blocks
            .iter_mut()
            .filter(|block| block["type"] == "image")
            .enumerate()
        {
            if indexes.contains(&index) {
                block["offloaded"] = true.into();
            }
        }
    }
    Some(message)
}

/// 选出还在发的最早的 `count` 张图片，写成一条 `image/offload`（0.12 的 `compaction-image-offload` 的 offloadOldestImages）：
/// 按 `nodes`（事件下标，模型可见的顺序）只看用户消息与工具结果，下标数消息里的每一张图片，包括已经卸载的。
/// 一张都没有可卸载的时候是 None，请求照原样失败。
pub(crate) fn offload_oldest_images(
    events: &[Event],
    nodes: impl IntoIterator<Item = usize>,
    mut count: usize,
) -> Option<Event> {
    let marks = offload_marks(events);
    let mut targets = Vec::new();
    for index in nodes {
        if count == 0 {
            break;
        }
        let event = &events[index];
        if event.kind != "user/message" && event.kind != "tool/result" {
            continue;
        }
        let Some(message) = derived_message(event, &marks) else {
            continue;
        };
        let mut selected = Vec::new();
        for (image_index, block) in blocks(&message)
            .filter(|block| block["type"] == "image")
            .enumerate()
        {
            if count == 0 {
                break;
            }
            if block["offloaded"] != true {
                selected.push(image_index);
                count -= 1;
            }
        }
        if !selected.is_empty() {
            targets.push(json!({ "seq": event.seq, "imageIndexes": selected }));
        }
    }
    (!targets.is_empty()).then(|| Event::new("image/offload", json!({ "targets": targets })))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ftai_ext::{CompletionsCompat, MaxTokensField, ModelApi, ModelSpec};
    use ftai_llm::{Request, ToolSpec};
    use serde_json::json;

    fn event(kind: &str, seq: u64, data: Value) -> Event {
        let mut event = Event::surface(kind, data);
        event.seq = seq;
        event
    }

    #[test]
    fn adapters_get_projected_messages_and_only_their_own_replay_state() {
        let digest = "a".repeat(64);
        let image = json!({ "attachmentId": format!("sha256:{digest}"), "mediaType": "image/png", "width": 2, "height": 2, "bytes": 3, "name": "a.png" });
        let file =
            json!({ "attachmentId": format!("sha256:{digest}"), "name": "notes.txt", "bytes": 3 });
        let messages = vec![
            json!({ "role": "user", "content": [
                { "type": "text", "text": "hi" },
                { "type": "image", "attachment": image },
                { "type": "image", "attachment": image, "offloaded": true },
                { "type": "file", "attachment": file },
            ], "source": { "kind": "user" }, "id": "u1" }),
            json!({ "role": "assistant", "content": [], "source": { "kind": "model", "provider": "mine", "model": "m", "replayState": { "response": 1 } } }),
            json!({ "role": "assistant", "content": [], "source": { "kind": "model", "provider": "theirs", "model": "m", "replayState": { "response": 2 } } }),
            json!({ "role": "tool", "toolCallId": "c", "content": [{ "type": "image", "attachment": image }] }),
        ];
        let keeps = |provider: &str| provider == "mine";
        let vision = Projection {
            attachments: None,
            images: true,
        };
        let projected = project_for_adapter(&messages, vision, keeps);
        let blocks = &projected[0]["content"];
        assert_eq!(blocks[0], json!({ "type": "text", "text": "hi" }));
        // 留在请求里的图片还是引用，字节由插件自己读；卸载了的与文件变成文本
        assert_eq!(blocks[1]["type"], "image");
        assert_eq!(blocks[2]["type"], "text");
        assert!(
            blocks[2]["text"]
                .as_str()
                .unwrap()
                .starts_with("[image omitted to fit")
        );
        assert_eq!(blocks[3]["type"], "text");
        assert!(
            blocks[3]["text"]
                .as_str()
                .unwrap()
                .starts_with("[File \"notes.txt\"")
        );
        // 只留同一个适配器的重放状态；别的字段原样
        assert_eq!(projected[0]["id"], "u1");
        assert_eq!(
            projected[1]["source"]["replayState"],
            json!({ "response": 1 })
        );
        assert!(projected[2]["source"].get("replayState").is_none());
        assert_eq!(projected[3]["content"][0]["type"], "image");
        // 不收图的模型：图片都是占位
        let text_only = project_for_adapter(&messages, Projection::TEXT, keeps);
        assert!(
            text_only[0]["content"][1]["text"]
                .as_str()
                .unwrap()
                .contains("accepts text only")
        );
        assert!(
            text_only[3]["content"][0]["text"]
                .as_str()
                .unwrap()
                .contains("accepts text only")
        );
    }

    #[test]
    fn model_messages_follow_the_surface() {
        let message = |role: &str, text: &str| json!({ "role": role, "content": if text.is_empty() { json!([]) } else { json!([{ "type": "text", "text": text }]) } });
        let user = |seq, text: &str| event("user/message", seq, message("user", text));
        let wrapped = |kind: &str, seq, role: &str, text: &str| {
            event(
                kind,
                seq,
                json!({ "turn": 1, "step": 1, "message": message(role, text) }),
            )
        };
        let mut summary = user(5, "summary");
        summary.surface_op = Some(SurfaceOp::Replace {
            start_seq: 1,
            end_seq: 2,
        });
        let mut hidden = Event::new("turn/start", json!({ "turn": 1 }));
        hidden.seq = 6;
        let events = vec![
            wrapped("system/message", 0, "system", "rules"),
            user(1, "old"),
            wrapped("assistant/message", 2, "assistant", "old reply"),
            wrapped("developer/message", 3, "developer", "note"),
            wrapped("assistant/message", 4, "assistant", ""),
            summary,
            hidden,
            wrapped("tool/result", 7, "tool", ""),
        ];
        // 压缩替换掉的两条换成摘要（在原来的位置），空的 assistant 去掉，空的工具结果与 developer 留着，不进表层的事件不算
        assert_eq!(
            model_messages(&events),
            [
                message("system", "rules"),
                message("user", "summary"),
                message("developer", "note"),
                message("tool", ""),
            ]
        );
    }

    #[test]
    fn estimates_context_like_pi_ai() {
        // 系统提示与工具定义、中断的回复、空的工具结果都计入，补上的「No result provided」不计
        let assistant = |content: Value, source: &Value| json!({ "turn": 1, "step": 1, "message": { "role": "assistant", "content": content, "source": source } });
        let foreign = json!({ "provider": "ftai", "model": "m" });
        let aborted = json!({ "provider": "ftai", "model": "m", "replayState": {
            "response": { "kind": "pi-ai", "version": 2, "api": "openai-completions", "provider": "ftai", "model": "m", "stopReason": "aborted" },
            "blocks": [{ "type": "text" }, { "type": "tool-call" }],
        } });
        let events = vec![
            event(
                "system/message",
                0,
                json!({ "message": { "role": "system", "content": [{ "type": "text", "text": "你是测试助手。" }] } }),
            ),
            event(
                "user/message",
                1,
                json!({ "role": "user", "content": [{ "type": "text", "text": "列出文件" }] }),
            ),
            event(
                "assistant/message",
                2,
                assistant(
                    json!([
                        { "type": "reasoning", "text": "先看看目录。" },
                        { "type": "text", "text": "好的" },
                        { "type": "tool-call", "id": "call_1", "name": "bash", "arguments": "{\"command\": \"ls\"}" },
                    ]),
                    &foreign,
                ),
            ),
            event(
                "tool/result",
                3,
                json!({ "message": { "role": "tool", "toolCallId": "call_1", "content": [] } }),
            ),
            event(
                "assistant/message",
                4,
                assistant(
                    json!([
                        { "type": "text", "text": "被打断的回复" },
                        { "type": "tool-call", "id": "call_2", "name": "bash", "arguments": "{\"command\":\"pwd\"}" },
                    ]),
                    &aborted,
                ),
            ),
            event(
                "assistant/message",
                5,
                assistant(
                    json!([{ "type": "tool-call", "id": "call_3", "name": "bash", "arguments": "{\"command\":\"date\"}" }]),
                    &foreign,
                ),
            ),
            event(
                "user/message",
                6,
                json!({ "role": "user", "content": [{ "type": "text", "text": "继续" }] }),
            ),
        ];
        let mut context = futures::executor::block_on(build(&events, Projection::TEXT)).unwrap();
        context.tools = vec![ToolSpec::new(
            "bash",
            "Run a command",
            &json!({ "type": "object", "properties": { "command": { "type": "string" } } }),
        )];
        let request = Request {
            provider: "ftai".into(),
            model: ModelSpec {
                id: "other".into(),
                name: "other".into(),
                api: ModelApi::OpenaiCompletions,
                context_window: 10_000,
                max_output_tokens: 8_192,
                reasoning_efforts: vec!["medium".into()],
                default_reasoning_effort: None,
                images: false,
                hidden: false,
                reserve_output: false,
                compat: Some(CompletionsCompat {
                    supports_developer_role: false,
                    supports_store: false,
                    max_tokens_field: MaxTokensField::MaxTokens,
                    supports_reasoning_effort: true,
                }),
            },
            context,
            reasoning_effort: None,
            session_id: None,
            temperature: None,
            stop: Vec::new(),
        };
        let body = request.body("http://gateway/api/v1/llm");
        // 期望值由 pi-ai 的 clampMaxTokensToContext(estimateContextTokens(normalizeContext(…))) 在 Node 里算出（估算 63 token）
        assert_eq!(body["max_tokens"], 5_841);
        // 中断的回复不发；call_3 在下一条用户消息前补上结果
        let messages = body["messages"].as_array().unwrap();
        let roles: Vec<&str> = messages
            .iter()
            .map(|message| message["role"].as_str().unwrap())
            .collect();
        assert_eq!(
            roles,
            [
                "system",
                "user",
                "assistant",
                "tool",
                "assistant",
                "tool",
                "user"
            ]
        );
        assert_eq!(messages[3]["content"], "(no output)");
        assert_eq!(messages[5]["content"], "No result provided");
    }

    /// 在附件存储里放一张 PNG，返回它的引用（图片的保存随附件的第 4 步，这里直接写对象）。
    fn stored_png(
        store: &AttachmentStore,
        width: u32,
        height: u32,
        noise: bool,
        name: &str,
    ) -> ImageRef {
        use sha2::{Digest, Sha256};
        let mut pixels = image::RgbImage::new(width, height);
        if noise {
            let mut state = 0x2545_f491_u32;
            for pixel in pixels.pixels_mut() {
                for channel in pixel.0.iter_mut() {
                    state ^= state << 13;
                    state ^= state >> 17;
                    state ^= state << 5;
                    *channel = state as u8;
                }
            }
        }
        let mut png = Vec::new();
        image::DynamicImage::ImageRgb8(pixels)
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let digest: String = Sha256::digest(&png)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let image = ImageRef {
            attachment_id: format!("sha256:{digest}"),
            media_type: crate::attachments::ImageMediaType::Png,
            width,
            height,
            bytes: png.len() as u64,
            name: Some(name.into()),
            original_dimensions: None,
        };
        let path = store.image_host_path(&image).unwrap();
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, png).unwrap();
        image
    }

    fn user(seq: u64, content: Value) -> Event {
        event(
            "user/message",
            seq,
            json!({ "role": "user", "content": content, "source": { "kind": "user" } }),
        )
    }

    #[tokio::test]
    async fn attachments_become_handles_images_and_placeholders() {
        let home = tempfile::tempdir().unwrap();
        let store = AttachmentStore::new(home.path());
        let small = stored_png(&store, 4, 3, false, "a.png");
        let other = stored_png(&store, 2, 2, false, "b.png");
        let file = store
            .save_file(b"hi\n".to_vec(), Some("notes.txt"))
            .await
            .unwrap();
        let mut events = vec![
            user(
                0,
                json!([{ "type": "text", "text": "看" }, { "type": "image", "attachment": small }, { "type": "file", "attachment": file }, { "type": "image", "attachment": other }]),
            ),
            event(
                "tool/result",
                1,
                json!({ "message": { "role": "tool", "toolCallId": "c1", "content": [] } }),
            ),
        ];
        let image_path = store
            .image_host_path(&small)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let file_path = store
            .file_host_path(&file)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let vision = Projection {
            attachments: Some(&store),
            images: true,
        };
        let built = build(&events, vision).await.unwrap();
        let Message::User {
            content: Content::Parts(parts),
        } = &built.messages[0]
        else {
            panic!("expected parts")
        };
        let digest: String = file.attachment_id.chars().skip(7).take(8).collect();
        assert_eq!(parts[0], Part::Text("看".into()));
        assert_eq!(
            parts[1],
            Part::Text(format!(
                "Image \"a.png\" ({}); request preview 4x3px. Normalized copy (read-only; may be resized or re-encoded): {} (4x3px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.",
                small.attachment_id,
                serde_json::to_string(&image_path).unwrap()
            ))
        );
        assert!(matches!(&parts[2], Part::Image { mime_type, .. } if mime_type == "image/png"));
        assert_eq!(
            parts[3],
            Part::Text(format!(
                "[File \"notes.txt\" (3 bytes, sha256:{digest}): verbatim read-only copy saved at {}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]",
                serde_json::to_string(&file_path).unwrap()
            ))
        );
        assert_eq!(parts.len(), 6);
        // 空的工具结果仍是一段空文本，协议转换时写成「(no output)」
        assert_eq!(
            built.messages[1],
            Message::ToolResult {
                call_id: "c1".into(),
                content: "".into(),
                is_error: false
            }
        );

        // 卸载选中第二张：它变成卸载的占位，第一张照发
        events.push(Event::new(
            "image/offload",
            json!({ "targets": [{ "seq": 0, "imageIndexes": [1] }] }),
        ));
        events[2].seq = 2;
        let built = build(&events, vision).await.unwrap();
        let Message::User {
            content: Content::Parts(parts),
        } = &built.messages[0]
        else {
            panic!("expected parts")
        };
        let other_path = store
            .image_host_path(&other)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert_eq!(
            parts[4],
            Part::Text(format!(
                "[image omitted to fit request image limits; \"b.png\" ({}). Normalized copy (read-only; may be resized or re-encoded): {} (2x2px, image/png). Source dimensions, format, and byte size may differ. Copy to a writable path ending in .png before editing.]",
                other.attachment_id,
                serde_json::to_string(&other_path).unwrap()
            ))
        );
        assert_eq!(parts.len(), 5);

        // 不收图的路由：图片都是占位，整条是一段文本
        let built = build(
            &events,
            Projection {
                attachments: Some(&store),
                images: false,
            },
        )
        .await
        .unwrap();
        let Message::User {
            content: Content::Text(text),
        } = &built.messages[0]
        else {
            panic!("expected text")
        };
        let short = |image: &ImageRef| {
            image
                .attachment_id
                .chars()
                .skip(7)
                .take(8)
                .collect::<String>()
        };
        assert!(text.starts_with(&format!(
            "看[image omitted because this model accepts text only; attachment sha256:{}][File",
            short(&small)
        )));
        assert!(text.ends_with(&format!(
            "[image omitted because this model accepts text only; attachment sha256:{}]",
            short(&other)
        )));
    }

    #[tokio::test]
    async fn oldest_images_are_offloaded_when_the_request_is_over_budget() {
        let home = tempfile::tempdir().unwrap();
        let store = AttachmentStore::new(home.path());
        // 一张不压缩的噪点图（不超过 1 MiB，请求版本就是它本身），同一张出现 16 次：每次出现都按 base64 计入整个请求
        let image = stored_png(&store, 560, 600, true, "n.png");
        assert!(image.bytes <= 1024 * 1024);
        let block = json!({ "type": "image", "attachment": image });
        let mut events = vec![
            user(0, json!([block.clone(), block.clone(), block.clone()])),
            user(1, json!(vec![block.clone(); 13])),
        ];
        let vision = Projection {
            attachments: Some(&store),
            images: true,
        };
        let length = crate::attachments::request::base64_len(image.bytes as usize);
        let expected = (16 * length - MAX_REQUEST_IMAGE_BYTES).div_ceil(length) as usize;
        assert!(expected > 0 && expected < 3);
        let error = build(&events, vision).await.unwrap_err();
        assert_eq!(error.code, ErrorCode::ImageOffloadRequired(expected));

        // 第一条里先卸载过一张：下标数每一张图片，跳过已经卸载的
        events.push(Event::new(
            "image/offload",
            json!({ "targets": [{ "seq": 0, "imageIndexes": [0] }] }),
        ));
        events[2].seq = 2;
        let offload = offload_oldest_images(&events, [0, 1], expected).unwrap();
        let selected: Vec<usize> = (1..=expected).collect();
        assert_eq!(
            offload.data,
            json!({ "targets": [{ "seq": 0, "imageIndexes": selected }] })
        );
        let mut offload = offload;
        offload.seq = 3;
        events.push(offload);
        assert!(build(&events, vision).await.is_ok());
        // 不收图的路由不卸载
        assert!(
            build(
                &events[..2],
                Projection {
                    attachments: Some(&store),
                    images: false
                }
            )
            .await
            .is_ok()
        );
    }
}
