//! 暂存附件与定位历史里的文件附件（宿主协议 `ftaiSessions.stageAttachments`、`ftaiSessions.fileAttachmentPath`）。
//! 输入框里的附件是本地路径，宿主与界面在同一台机器上，由宿主直接核对并按类型分流：
//!
//! - 普通文件不拷贝进附件库、不设大小上限，核对路径与会话可用后直接返回 `localFile` 原路径引用，由模型用文件工具按需读取。
//! - 按扩展名决定是否走图片通道，按文件签名声明实际格式，读成 base64 的图片内容块，由界面原样拼进提示词。宿主在接收提示词时
//!   做图片准入检查。其余扩展名（如 BMP）按普通文件发。

use std::path::{Path, PathBuf};

use base64::Engine as _;
use ftai_agent::attachments::{AttachmentStore, FileRef, ImageMediaType, sniff_image_media_type};
use ftai_agent::engine::Engine;
use ftai_remote::RemoteError;
use serde::Deserialize;
use serde_json::{Value, json};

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

/// 把相对路径补成绝对路径；原本就是绝对路径时原样保留（避免 Windows `canonicalize` 加 `\\?\` 前缀）。
fn absolute_path(path: &Path) -> Result<PathBuf, std::io::Error> {
    if path.is_absolute() {
        Ok(path.to_path_buf())
    } else {
        Ok(std::env::current_dir()?.join(path))
    }
}

/// 把一次发送的本地附件准备为提示词的内容块，顺序与入参一致。
///
/// 先核对全部附件（在不在、是不是文件、单张图片是否超限），有一个不行就一个都不处理；
/// 若包含普通文件，同时核对目标会话存在且不是子 agent 会话。普通文件直接返回 `localFile` 原路径引用，不拷贝、不限大小。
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

    let has_files = entries
        .iter()
        .any(|(_, media_type, _)| media_type.is_none());
    if has_files {
        engine.ensure_accepts_files(&params.session_id)?;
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
        let abs =
            absolute_path(&attachment.path).map_err(|error| unreadable(&attachment.name, error))?;
        let path_str = abs.to_string_lossy().into_owned();
        staged.push(json!({ "type": "localFile", "path": path_str, "name": name }));
    }
    Ok(Value::Array(staged))
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 历史消息里存盘文件附件的只读副本路径（兼容旧会话副本）。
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
