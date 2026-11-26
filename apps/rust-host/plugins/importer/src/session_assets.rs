//! 会话要用的图片与文件先存进附件存储（同 0.12 导入器的 `session-assets.ts`），写日志时按引用写进内容块
//! （[`crate::session_log`]）。附件按内容寻址（id 是内容的摘要），重跑时存同样的字节得到同样的引用，写了一半的会话才能逐字
//! 比较、续写。附件存储本身的故障照常报错，这个会话记为失败、下次重试；图片被准入规则拒收只影响那一张。
//!
//! - 工具结果里的图片（浏览器截图）：旧缓存里是 data URL。格式不支持或内容坏了的不存，这一段结果里就没有这张图。
//! - 用户的图片附件：从旧消息记下的本机绝对路径读，存成新版的持久附件，原来的剪贴板临时文件之后没了也能显示。不在、格式不支持
//!   或不合规的图片由日志写成旧内容记录。
//! - 用户的文件附件：旧版发送前把文件复制到 `desktop/attachments/<用户消息 id>/<序号>/<文件名>`（序号是它在这条消息的文件附件
//!   里的位置，见旧版 `stageAttachmentFiles`），从这份副本读。副本已经不在的不导入，由日志写成旧内容记录。

use std::collections::HashMap;

use base64::Engine as _;
use ftai_agent::attachments::{AttachmentStore, ImageInput};
use indexmap::IndexSet;
use serde_json::Value;

use crate::errors::ImportError;
use crate::legacy::js::str_of;
use crate::legacy_files::LegacyFiles;
use crate::session_log::{SessionAssets, attachment_key};

/// 附件存储收的图片格式。
const IMAGE_MEDIA_TYPES: [&str; 4] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/// 存一张图片；被拒收时为 None。
async fn save_image(
    store: &AttachmentStore,
    input: ImageInput,
) -> Result<Option<Value>, ImportError> {
    match store.save_image(input).await {
        Ok(image) => Ok(Some(
            serde_json::to_value(image).map_err(ImportError::unexpected)?,
        )),
        Err(error) if error.code.is_image_admission() => Ok(None),
        Err(error) => Err(ImportError::unexpected(error.to_string())),
    }
}

/// 工具结果里的图片地址（动态工具的结果段），按首次出现的顺序。
fn tool_image_urls(messages: &[Value]) -> IndexSet<&str> {
    let parts = messages
        .iter()
        .filter_map(|message| message.get("blocks").and_then(Value::as_array))
        .flatten()
        .filter(|block| str_of(block, "type") == Some("tool"))
        .filter_map(|block| block.get("item"))
        .filter(|item| str_of(item, "type") == Some("dynamicToolCall"))
        .filter_map(|item| item.get("contentItems").and_then(Value::as_array))
        .flatten();
    parts
        .filter(|part| str_of(part, "type") == Some("inputImage"))
        .filter_map(|part| str_of(part, "imageUrl"))
        .collect()
}

/// 截图的 data URL 拆成媒体类型与字节（同 0.12 的 `^data:(image/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]*)$` 加
/// `Buffer.from(…, 'base64')`：空白不算，解不出的当作坏图）；不是这个样子的为 None。
fn data_url(url: &str) -> Option<(&'static str, Vec<u8>)> {
    let (media_type, payload) = url.strip_prefix("data:")?.split_once(";base64,")?;
    let media_type = IMAGE_MEDIA_TYPES
        .into_iter()
        .find(|known| *known == media_type)?;
    if !payload.bytes().all(|byte| {
        byte.is_ascii_alphanumeric() || b"+/=".contains(&byte) || byte.is_ascii_whitespace()
    }) {
        return None;
    }
    let compact: String = payload
        .chars()
        .filter(|char| !char.is_ascii_whitespace())
        .collect();
    // Node 的解法不要求补齐，也不管末尾多出的位
    let lenient = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    Some((media_type, lenient.decode(compact).unwrap_or_default()))
}

/// 用户图片的媒体类型：旧消息声明的类型是收的四种之一就用它，否则按文件名最后一段扩展名（同 0.12 的 `name.split('.').pop()`）。
fn user_image_media_type(attachment: &Value) -> Option<&'static str> {
    if let Some(declared) = str_of(attachment, "mimeType")
        && let Some(known) = IMAGE_MEDIA_TYPES
            .into_iter()
            .find(|known| *known == declared)
    {
        return Some(known);
    }
    let name = str_of(attachment, "name").unwrap_or("");
    match name.rsplit('.').next()?.to_lowercase().as_str() {
        "png" => Some("image/png"),
        "jpg" | "jpeg" => Some("image/jpeg"),
        "webp" => Some("image/webp"),
        "gif" => Some("image/gif"),
        _ => None,
    }
}

/// 旧版暂存目录名的格式（`stageAttachmentFiles` 只接受这种消息 id）。
fn stage_dir(dir: &str) -> bool {
    (1..=80).contains(&dir.len())
        && dir
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

/// 旧版暂存的一份附件副本：暂存目录用发送时的消息 id，旧缓存里多半就是用户消息的 id。
async fn staged_copy(
    legacy: &LegacyFiles,
    message: &Value,
    index: usize,
) -> Result<Option<Vec<u8>>, ImportError> {
    let dirs: IndexSet<&str> = [
        str_of(message, "clientUserMessageId"),
        str_of(message, "id"),
    ]
    .into_iter()
    .flatten()
    .collect();
    for dir in dirs {
        if !stage_dir(dir) {
            continue;
        }
        let files = legacy
            .list_files(&format!("desktop/attachments/{dir}/{index}"))
            .await?;
        if let [file] = files.as_slice() {
            return legacy.read_bytes(file).await;
        }
    }
    Ok(None)
}

/// 存好会话要用的图片与文件，返回存好的引用（存不了的不在其中）。
pub async fn save_session_assets(
    messages: &[Value],
    legacy: &LegacyFiles,
    store: &AttachmentStore,
) -> Result<SessionAssets, ImportError> {
    let mut images = HashMap::new();
    for url in tool_image_urls(messages) {
        let Some((media_type, data)) = data_url(url) else {
            continue;
        };
        let input = ImageInput {
            data,
            media_type: media_type.to_owned(),
            name: None,
        };
        if let Some(image) = save_image(store, input).await? {
            images.insert(url.to_owned(), image);
        }
    }
    let mut files = HashMap::new();
    let mut user_images = HashMap::new();
    for message in messages
        .iter()
        .filter(|message| str_of(message, "role") == Some("user"))
    {
        let attachments = message
            .get("attachments")
            .and_then(Value::as_array)
            .map(Vec::as_slice)
            .unwrap_or_default();
        let key_of = |attachment: &Value| {
            attachment_key(
                str_of(message, "id").unwrap_or(""),
                str_of(attachment, "id").unwrap_or(""),
            )
        };
        for attachment in attachments
            .iter()
            .filter(|attachment| str_of(attachment, "kind") == Some("image"))
        {
            let Some(media_type) = user_image_media_type(attachment) else {
                continue;
            };
            // 旧消息记下的规范路径优先（`canonicalPath ?? path`）
            let path = match attachment.get("canonicalPath") {
                Some(Value::String(path)) => Some(path.as_str()),
                Some(Value::Null) | None => str_of(attachment, "path"),
                Some(_) => None,
            };
            let Some(data) = (match path {
                Some(path) => legacy.read_image_attachment(path).await?,
                None => None,
            }) else {
                continue;
            };
            // 附件存储按解出的字节核对声明的类型，不只信扩展名或旧的 MIME
            let input = ImageInput {
                data,
                media_type: media_type.to_owned(),
                name: str_of(attachment, "name").map(str::to_owned),
            };
            if let Some(image) = save_image(store, input).await? {
                user_images.insert(key_of(attachment), image);
            }
        }
        let file_attachments = attachments
            .iter()
            .filter(|attachment| str_of(attachment, "kind") == Some("file"));
        for (index, attachment) in file_attachments.enumerate() {
            let Some(data) = staged_copy(legacy, message, index).await? else {
                continue;
            };
            let saved = store
                .save_file(data, str_of(attachment, "name"))
                .await
                .map_err(|error| ImportError::unexpected(error.to_string()))?;
            files.insert(
                key_of(attachment),
                serde_json::to_value(saved).map_err(ImportError::unexpected)?,
            );
        }
    }
    Ok(SessionAssets {
        images,
        files,
        user_images,
        ..SessionAssets::default()
    })
}
