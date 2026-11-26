//! 工具桥的纯逻辑，同 0.12 的 tools.ts（派生自 `mcp-client`）：模型看到的工具名、工具结果交给模型的文本、绕过工具运行时的
//! 主动调用（MCP App、插件登记方）的结果形状。注册与重新同步在 connection.rs。
//!
//! 命名约定：每个 MCP 工具的身份是 `(服务器名, 工具名)`；模型看到的名字是 `mcp__<服务器>__<工具>`，按 DeepSeek 的函数名约束
//! 规范化。工具名只用在线上（`tools/call`），从不反解模型看到的名字。
//!
//! 结果里的图片照 0.12 存进附件服务交给模型（[`project_images`]）；当前模型不收图、存不下时整批换成说明文字。
//!
//! 带界面的工具另把服务器的完整结果写进 `tool/result.meta`（connection.rs，同 0.12 的 presentationMeta），交给模型的内容仍是
//! 这里的投影，不受影响。

use std::collections::HashMap;
use std::sync::Arc;

use base64::Engine as _;
use ftai_agent::attachments::{AttachmentStore, ImageInput};
use ftai_agent::engine::CurrentModel;
use ftai_agent::registry::ToolContent;
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};

use crate::app::McpAppToolResult;

/// DeepSeek 函数名的约束：至多 64 个字符，只能是 `[A-Za-z0-9_-]`。线上协议的常量，不是配置。
const MAX_PUBLIC_NAME_LENGTH: usize = 64;
/// 有损规范化时附上的身份摘要（SHA-256 的十六进制前 12 位）。
const HASH_LENGTH: usize = 12;

/// 模型看到的工具名：`(服务器名, 工具名)` 的确定性函数。原样合规时就是 `mcp__<服务器>__<工具>`；替换了字符或截断时附上
/// 身份摘要，不同的身份不会撞成同一个名字。
pub fn public_tool_name(server: &str, raw: &str) -> String {
    let joined = format!("mcp__{server}__{raw}");
    // 同 0.12 的正则替换按 UTF-16 码元进行：一个非 BMP 字符换成两个 `_`。结果只剩 ASCII，按字节截断即按字符截断
    let normalized: String = joined
        .encode_utf16()
        .map(|unit| match u8::try_from(unit) {
            Ok(byte) if byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-' => {
                char::from(byte)
            }
            _ => '_',
        })
        .collect();
    if normalized == joined && normalized.len() <= MAX_PUBLIC_NAME_LENGTH {
        return normalized;
    }
    let digest = Sha256::digest(format!("{server}\0{raw}").as_bytes());
    let hash: String = digest.iter().map(|byte| format!("{byte:02x}")).collect();
    let keep = MAX_PUBLIC_NAME_LENGTH - HASH_LENGTH - 1;
    let prefix = normalized.get(..keep).unwrap_or(&normalized);
    format!("{prefix}_{}", &hash[..HASH_LENGTH])
}

/// 一条图片内容没有交给模型时的说明（同 0.12 的 imageDiagnostic）。
fn image_diagnostic(block: &Map<String, Value>, reason: &str) -> String {
    let media = block
        .get("mimeType")
        .and_then(Value::as_str)
        .unwrap_or("unknown media type");
    format!(
        "[image unavailable: {media}; {reason}; raw image data remains available to programmatic callers]"
    )
}

/// 按顺序把 MCP 的内容块投成交给模型的内容（同 0.12 的 projectContent）：连续的文字段以换行并成一块，图片按 `image` 投、在
/// 原来的位置把文字断开，其他块换成说明。一块都没有时给出占位。
fn project_content(
    content: &[Value],
    tool: &str,
    mut image: impl FnMut(&Map<String, Value>, usize) -> ToolContent,
) -> Vec<ToolContent> {
    let mut projected = Vec::new();
    let mut text: Vec<String> = Vec::new();
    let flush = |projected: &mut Vec<ToolContent>, text: &mut Vec<String>| {
        if !text.is_empty() {
            projected.push(ToolContent::text(
                text.drain(..).collect::<Vec<_>>().join("\n"),
            ));
        }
    };
    for (index, value) in content.iter().enumerate() {
        let Some(block) = value.as_object() else {
            text.push("[unsupported MCP content block: expected an object]".into());
            continue;
        };
        let field = |key: &str| block.get(key).and_then(Value::as_str);
        match field("type").unwrap_or_default() {
            "text" => {
                if let Some(item) = field("text") {
                    text.push(item.to_owned());
                }
            }
            "image" => {
                flush(&mut projected, &mut text);
                projected.push(image(block, index));
            }
            "resource_link" => match (field("name"), field("uri")) {
                (Some(name), Some(uri)) => text.push(format!("Resource link: {name} ({uri})")),
                _ => text.push(
                    "[resource link unavailable: the MCP block is missing its name or URI]".into(),
                ),
            },
            "audio" => text.push(format!(
                "[audio result unsupported: {}; raw audio data remains available to programmatic callers]",
                field("mimeType").unwrap_or("unknown media type")
            )),
            "resource" => text.push(
                "[embedded resource unsupported; raw resource data remains available to programmatic callers]"
                    .into(),
            ),
            other => text.push(format!("[unsupported MCP content type: {other}]")),
        }
    }
    flush(&mut projected, &mut text);
    // 一段都没有（没有内容，或文字块都缺 `text`）时同 0.12 给出占位
    if projected.is_empty() {
        projected.push(ToolContent::text(format!(
            "({tool} returned no model-visible content)"
        )));
    }
    projected
}

/// 把 MCP 的内容块投成交给模型的文本（同 0.12 的 extractText）：图片也换成说明，各块以换行连接。
pub fn extract_text(content: &[Value], tool: &str) -> String {
    let projected = project_content(content, tool, |block, _| {
        ToolContent::text(image_diagnostic(
            block,
            "this result was not admitted to durable model context",
        ))
    });
    let texts: Vec<String> = projected
        .into_iter()
        .filter_map(|block| match block {
            ToolContent::Text { text } => Some(text),
            ToolContent::Image { .. } => None,
        })
        .collect();
    texts.join("\n")
}

/// 结果里有没有图片块（同 0.12 的 containsImage）。
pub fn contains_image(content: &[Value]) -> bool {
    content
        .iter()
        .any(|value| value.get("type").and_then(Value::as_str) == Some("image"))
}

/// 附件服务收的图片格式。
const IMAGE_MEDIA_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// 解出一张图片（同 0.12 的 decodeImage）：只认四种格式与规范的 base64，不收别名写法。
fn decode_image(block: &Map<String, Value>) -> Result<ImageInput, &'static str> {
    let media_type = block.get("mimeType").and_then(Value::as_str).unwrap_or("");
    if !IMAGE_MEDIA_TYPES.contains(&media_type) {
        return Err("the declared media type is not PNG, JPEG, WebP, or GIF");
    }
    let not_canonical = "the image data is not canonical base64";
    let data = block
        .get("data")
        .and_then(Value::as_str)
        .ok_or(not_canonical)?;
    let engine = base64::engine::general_purpose::STANDARD;
    let decoded = engine.decode(data).map_err(|_| not_canonical)?;
    if engine.encode(&decoded) != data {
        return Err(not_canonical);
    }
    Ok(ImageInput {
        data: decoded,
        media_type: media_type.to_owned(),
        name: None,
    })
}

/// 带图片的结果能不能存进附件服务交给模型（同 0.12 的 resolveImageAdmission）：要有附件服务，当前模型路由查得到、明确收图。
/// 不能时给出原因，写进每张图片的说明。
pub fn image_admission(
    store: Option<Arc<AttachmentStore>>,
    model: Option<CurrentModel>,
) -> Result<Arc<AttachmentStore>, String> {
    let store = store.ok_or("no attachment store is mounted")?;
    let model = model.ok_or("the current model route could not be resolved")?;
    match model.images {
        Some(true) => Ok(store),
        Some(false) => Err(format!(
            "model \"{}\" does not declare image input",
            model.model
        )),
        // 路由目录里没有这个模型（0.12 查模型信息出错）
        None => Err("the current model route could not be verified".into()),
    }
}

/// 把带图片的结果投成交给模型的内容（同 0.12 的 prepareImageProjection）：先逐张解码，再整批存进附件服务，图片在原来的位置
/// 换成附件引用。有一张解不出、不能交给模型（`admission` 是 [`image_admission`] 的结论）或整批存不下时，这一结果的全部图片都
/// 换成说明，一张也不存；原始数据留给程序调用方。
pub async fn project_images(
    content: &[Value],
    tool: &str,
    admission: Result<Arc<AttachmentStore>, String>,
) -> Vec<ToolContent> {
    let refuse = |reason: &str| {
        project_content(content, tool, |block, _| {
            ToolContent::text(image_diagnostic(block, reason))
        })
    };
    let mut decoded = Vec::new();
    let mut indexes = Vec::new();
    let mut invalid: HashMap<usize, &str> = HashMap::new();
    for (index, value) in content.iter().enumerate() {
        let Some(block) = value
            .as_object()
            .filter(|block| block.get("type").and_then(Value::as_str) == Some("image"))
        else {
            continue;
        };
        indexes.push(index);
        match decode_image(block) {
            Ok(input) => decoded.push(input),
            Err(reason) => {
                invalid.insert(index, reason);
            }
        }
    }
    if !invalid.is_empty() {
        return project_content(content, tool, |block, index| {
            let reason = invalid
                .get(&index)
                .copied()
                .unwrap_or("another image in the same result was invalid");
            ToolContent::text(image_diagnostic(block, reason))
        });
    }
    let store = match admission {
        Ok(store) => store,
        Err(reason) => return refuse(&reason),
    };
    match store.save_images(decoded).await {
        Ok(images) => {
            let mut by_index: HashMap<usize, _> = indexes.into_iter().zip(images).collect();
            project_content(content, tool, |_, index| ToolContent::Image {
                attachment: by_index
                    .remove(&index)
                    .expect("one stored image per image block"),
            })
        }
        Err(error) if error.code.is_image_admission() => {
            refuse(&format!("image admission rejected the result: {error}"))
        }
        Err(_) => refuse("durable image storage rejected the result"),
    }
}

/// 交给 App 或登记方的工具结果（MCP 的 CallToolResult）：只保留规范的四个字段，`isError` 原样交回。`raw` 是 rmcp 的
/// CallToolResult 的 JSON，没有内容时为空数组。
pub fn call_tool_result(raw: &Value) -> McpAppToolResult {
    McpAppToolResult {
        content: raw
            .get("content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default(),
        structured_content: raw
            .get("structuredContent")
            .filter(|value| !value.is_null())
            .cloned(),
        is_error: raw.get("isError").and_then(Value::as_bool),
        meta: raw.get("_meta").and_then(Value::as_object).cloned(),
    }
}

/// 资源工具的结果交给模型的文本：二进制内容仅提示已略去并给出 base64 字符数，避免误导模型调用内部接口。
pub fn render_resource_result(server: &str, value: &Value) -> String {
    fn strip(value: &Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .iter()
                    .map(|(key, item)| match item {
                        Value::String(blob) if key == "blob" => (
                            key.clone(),
                            Value::String(format!(
                                "[binary resource omitted ({} base64 chars); cannot be read inline]",
                                blob.encode_utf16().count()
                            )),
                        ),
                        other => (key.clone(), strip(other)),
                    })
                    .collect(),
            ),
            Value::Array(items) => Value::Array(items.iter().map(strip).collect()),
            other => other.clone(),
        }
    }
    format!("MCP server: {server}\n{}", strip(value))
}
