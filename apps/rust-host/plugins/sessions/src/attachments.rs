//! 暂存附件与定位历史里的文件附件（宿主协议 `ftaiSessions.stageAttachments`、`ftaiSessions.fileAttachmentPath`），照 0.12 的
//! 同名方法。输入框里的附件是本地路径，界面读不到文件内容，宿主与界面在同一台机器上，由宿主直接读。
//!
//! - 普通文件交给 Agent 核心的文件上传（[`Engine::upload_file`]）分块存进附件库，换回这个会话的收据；收据只能用一次，界面在
//!   同一次发送里紧接着带上它（`session.prompt` 的 `attachments`）。
//! - 按扩展名决定是否走图片通道，按文件签名声明实际格式，读成 base64 的图片内容块，由界面原样拼进提示词。宿主在接收提示词时
//!   做图片准入检查。其余扩展名（如 BMP）按普通文件发，由模型用文件工具读取。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use ftai_agent::attachments::{AttachmentStore, FileRef, ImageMediaType, sniff_image_media_type};
use ftai_agent::engine::Engine;
use ftai_remote::RemoteError;
use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::AsyncReadExt;

/// 一次发送的普通文件合计上限，同 0.12（沿用旧版主进程暂存的上限）；文件上传本身不限大小。
pub const MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;

/// 读文件时每块的大小：整个文件不进内存。
const CHUNK_BYTES: usize = 64 * 1024;

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum AttachmentKind {
    Image,
    File,
}

/// 输入框里的一个附件。
#[derive(Deserialize)]
struct LocalAttachment {
    kind: AttachmentKind,
    path: PathBuf,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StageParams {
    /// 接收这次发送的会话（要已经建好）。
    session_id: String,
    attachments: Vec<LocalAttachment>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FilePathParams {
    /// 用户消息里文件块的附件 id。
    attachment_id: String,
    /// 同一文件块的文件名。
    name: String,
}

/// 读不了的附件，按界面给的名字报（同 0.12）。
fn unreadable(name: &str, cause: impl std::fmt::Display) -> RemoteError {
    RemoteError::new(
        "ftai-sessions/attachment-unreadable",
        format!("cannot read attachment \"{name}\": {cause}"),
    )
    .with_details(json!({ "name": name }))
}

/// 扩展名提示的图片格式：输入框里是图片、扩展名是附件库收的四种格式之一（不分大小写）；其余按普通文件发。
fn image_media_type(attachment: &LocalAttachment) -> Option<ImageMediaType> {
    if !matches!(attachment.kind, AttachmentKind::Image) {
        return None;
    }
    match attachment
        .path
        .extension()?
        .to_str()?
        .to_lowercase()
        .as_str()
    {
        "png" => Some(ImageMediaType::Png),
        "jpg" | "jpeg" => Some(ImageMediaType::Jpeg),
        "webp" => Some(ImageMediaType::Webp),
        "gif" => Some(ImageMediaType::Gif),
        _ => None,
    }
}

/// 一个文件按块读出的流；读到一半失败时上传随之失败。
fn file_chunks(
    file: tokio::fs::File,
) -> impl futures::Stream<Item = Result<Vec<u8>, std::io::Error>> {
    futures::stream::try_unfold(file, |mut file| async move {
        let mut chunk = vec![0; CHUNK_BYTES];
        let read = file.read(&mut chunk).await?;
        if read == 0 {
            return Ok(None);
        }
        chunk.truncate(read);
        Ok(Some((chunk, file)))
    })
}

/// 把一次发送的本地附件暂存为提示词的内容块，顺序与入参一致。先核对全部附件（在不在、是不是文件、单张图片与文件合计的
/// 大小），有一个不行就一个都不暂存；会话不在、子 agent 的会话等由文件上传给出的错误原样交给界面。
pub async fn stage_attachments(
    engine: &Engine,
    store: &AttachmentStore,
    params: StageParams,
) -> Result<Value, RemoteError> {
    let mut entries = Vec::with_capacity(params.attachments.len());
    for attachment in &params.attachments {
        let metadata = tokio::fs::metadata(&attachment.path)
            .await
            .map_err(|error| unreadable(&attachment.name, error))?;
        if !metadata.is_file() {
            return Err(unreadable(&attachment.name, "not a file"));
        }
        entries.push((attachment, image_media_type(attachment), metadata.len()));
    }
    let max_image_bytes = store.image_limits().max_image_bytes;
    if let Some((image, _, _)) = entries
        .iter()
        .find(|(_, media_type, size)| media_type.is_some() && *size > max_image_bytes)
    {
        return Err(RemoteError::new(
            "ftai-sessions/image-too-large",
            format!("image \"{}\" exceeds {max_image_bytes} bytes", image.name),
        )
        .with_details(json!({ "name": image.name, "limitBytes": max_image_bytes })));
    }
    let file_bytes: u64 = entries
        .iter()
        .filter(|(_, media_type, _)| media_type.is_none())
        .map(|(_, _, size)| size)
        .sum();
    if file_bytes > MAX_FILE_BYTES {
        return Err(RemoteError::new(
            "ftai-sessions/files-too-large",
            format!("files exceed {MAX_FILE_BYTES} bytes"),
        )
        .with_details(json!({ "limitBytes": MAX_FILE_BYTES })));
    }

    let mut staged = Vec::with_capacity(entries.len());
    for (attachment, media_type, _) in entries {
        let name = if attachment.name.is_empty() {
            file_name(&attachment.path)
        } else {
            attachment.name.clone()
        };
        if let Some(media_type) = media_type {
            let data = tokio::fs::read(&attachment.path)
                .await
                .map_err(|error| unreadable(&attachment.name, error))?;
            // 表情文件可能以 .gif 命名却实际是 WebP。只纠正已支持的图片格式，签名不明时仍交给准入检查，不能降级成普通文件。
            let media_type = sniff_image_media_type(&data).unwrap_or(media_type);
            let data = base64::engine::general_purpose::STANDARD.encode(data);
            staged.push(
                json!({ "type": "image", "mediaType": media_type, "data": data, "name": name }),
            );
            continue;
        }
        let file = tokio::fs::File::open(&attachment.path)
            .await
            .map_err(|error| unreadable(&attachment.name, error))?;
        let upload = engine
            .upload_file(&params.session_id, file_chunks(file), Some(&name))
            .await?;
        staged.push(json!({ "type": "file", "receiptId": upload.receipt_id }));
    }
    Ok(Value::Array(staged))
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 文件附件在附件库里的只读副本的本机路径。副本按内容寻址，是发送时的内容；位置只由摘要与文件名决定，大小不参与。
pub fn file_attachment_path(
    store: &AttachmentStore,
    params: FilePathParams,
) -> Result<Value, RemoteError> {
    let file = FileRef {
        attachment_id: params.attachment_id,
        name: params.name,
        bytes: 0,
    };
    store
        .file_host_path(&file)
        .map(|path| json!(path))
        .map_err(|error| unreadable(&file.name, error))
}
