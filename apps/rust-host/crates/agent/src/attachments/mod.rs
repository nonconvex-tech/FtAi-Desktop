//! 附件存储（0.12 的 `attachment` 的 `ctx.attachments` 与本机后端 `attachment-local`）：用户消息与工具结果里的图片、文件按
//! 内容寻址存在 `$FTAI_HOST_HOME/attachments/v1`，会话日志只记引用。布局、引用的字段与键序、文件名的清洗与 0.12 逐字一致，
//! 两个宿主读写同一个目录。
//!
//! - 图片：`objects/<前两位>/<hex>`，id 是规范化之后字节的 `sha256:<hex>`。读时核对摘要，再从文件头取格式与尺寸，与引用
//!   不符按损坏报错。保存时的准入与规范化见 [`images`]，读图片与变换见 [`raster`]。
//! - 文件：原样存在 `file-objects/<前两位>/<hex>`，再以清洗过的文件名硬链接到 `files/<前两位>/<hex>/<名字>`，给模型与用户的
//!   路径以真实文件名结尾。不设大小限制。
//! - 写入的协议见 [`durable`]：暂存、落盘、独占硬链接发布，目标已存在时核对摘要（并发或另一个宿主先写了同样的内容）。
//! - 发给模型的请求版本与模型看到的文本见 [`request`]。
//! - 给 TS 插件的 `ctx.attachments` 见 [`api`]，分块读写的块大小见 [`FILE_CHUNK_BYTES`]。

mod api;
mod durable;
mod images;
mod names;
mod raster;
pub(crate) mod request;
mod webp;

use std::borrow::Cow;
use std::fmt;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use ftai_ext::{ATTACHMENTS_API, AttachmentsApi};
use ftai_framework::{Context, PluginSpec, ServiceKey};
use futures::{Stream, StreamExt};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

// 引用的类型在扩展点表里：TS 插件经 `attachments.saveImages` 拿到、放进工具结果的也是它们
pub use ftai_ext::{Dimensions, FileRef, ImageMediaType, ImageRef};
pub use images::{IMAGE_LIMITS, ImageInput, ImageLimits, decode_image_base64};
pub use names::file_leaf_name;
pub use raster::sniff_image_media_type;
pub use request::{RequestImage, TargetedImage};

use durable::{Temporary, ensure_durable_directory};

pub const ATTACHMENTS: ServiceKey<AttachmentStore> = ServiceKey::new("attachments");

/// 插件分块读写文件时一块的大小（同 0.12 按块读文件的 highWaterMark）。一块一次调用：宿主与插件进程之间不积压，一条协议消息
/// 也不会太长。
pub const FILE_CHUNK_BYTES: u64 = 64 * 1024;

/// 附件失败的稳定错误码（0.12 的 `AttachmentErrorCode`），随用到的步骤补齐。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttachmentErrorCode {
    TooManyImages,
    ImagesTooLarge,
    UnsupportedImageType,
    InvalidImageBase64,
    InvalidImage,
    ImageTypeMismatch,
    ImageTooLarge,
    ImageTooManyPixels,
    ImageDimensionTooLarge,
    InvalidFileBase64,
    InvalidAttachmentRef,
    AttachmentCorrupt,
    AttachmentWriteFailed,
    AttachmentNotFound,
    AttachmentReadFailed,
}

impl AttachmentErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            AttachmentErrorCode::TooManyImages => "TOO_MANY_IMAGES",
            AttachmentErrorCode::ImagesTooLarge => "IMAGES_TOO_LARGE",
            AttachmentErrorCode::UnsupportedImageType => "UNSUPPORTED_IMAGE_TYPE",
            AttachmentErrorCode::InvalidImageBase64 => "INVALID_IMAGE_BASE64",
            AttachmentErrorCode::InvalidImage => "INVALID_IMAGE",
            AttachmentErrorCode::ImageTypeMismatch => "IMAGE_TYPE_MISMATCH",
            AttachmentErrorCode::ImageTooLarge => "IMAGE_TOO_LARGE",
            AttachmentErrorCode::ImageTooManyPixels => "IMAGE_TOO_MANY_PIXELS",
            AttachmentErrorCode::ImageDimensionTooLarge => "IMAGE_DIMENSION_TOO_LARGE",
            AttachmentErrorCode::InvalidFileBase64 => "INVALID_FILE_BASE64",
            AttachmentErrorCode::InvalidAttachmentRef => "INVALID_ATTACHMENT_REF",
            AttachmentErrorCode::AttachmentCorrupt => "ATTACHMENT_CORRUPT",
            AttachmentErrorCode::AttachmentWriteFailed => "ATTACHMENT_WRITE_FAILED",
            AttachmentErrorCode::AttachmentNotFound => "ATTACHMENT_NOT_FOUND",
            AttachmentErrorCode::AttachmentReadFailed => "ATTACHMENT_READ_FAILED",
        }
    }

    /// 图片被准入规则拒收（0.12 的 `isImageAdmissionError`）：只影响这批图片，调用方换成说明；其余是附件存储的故障。
    pub fn is_image_admission(self) -> bool {
        matches!(
            self,
            AttachmentErrorCode::TooManyImages
                | AttachmentErrorCode::ImagesTooLarge
                | AttachmentErrorCode::UnsupportedImageType
                | AttachmentErrorCode::InvalidImageBase64
                | AttachmentErrorCode::InvalidImage
                | AttachmentErrorCode::ImageTypeMismatch
                | AttachmentErrorCode::ImageTooLarge
                | AttachmentErrorCode::ImageTooManyPixels
                | AttachmentErrorCode::ImageDimensionTooLarge
        )
    }
}

/// 图片格式错误的展示信息。只返回清洗后的文件名和已知格式，不回传本机路径、原始字节或解码器报错。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub(crate) struct ImageFailure {
    pub name: Option<String>,
    pub declared: Option<ImageMediaType>,
    pub detected: Option<ImageMediaType>,
}

/// 附件失败（0.12 的 `AttachmentError`）：调用方按 `code` 分流；说明照抄 0.12，不含字节与本机路径。
#[derive(Debug)]
pub struct AttachmentError {
    pub code: AttachmentErrorCode,
    pub(crate) image: Option<ImageFailure>,
    message: Cow<'static, str>,
    cause: Option<anyhow::Error>,
}

impl AttachmentError {
    fn new(code: AttachmentErrorCode, message: &'static str) -> AttachmentError {
        AttachmentError::with_message(code, message)
    }

    fn with_message(
        code: AttachmentErrorCode,
        message: impl Into<Cow<'static, str>>,
    ) -> AttachmentError {
        AttachmentError {
            code,
            image: None,
            message: message.into(),
            cause: None,
        }
    }

    fn caused(
        code: AttachmentErrorCode,
        message: &'static str,
        cause: impl Into<anyhow::Error>,
    ) -> AttachmentError {
        AttachmentError::caused_with_message(code, message, cause)
    }

    fn caused_with_message(
        code: AttachmentErrorCode,
        message: impl Into<Cow<'static, str>>,
        cause: impl Into<anyhow::Error>,
    ) -> AttachmentError {
        AttachmentError {
            code,
            image: None,
            message: message.into(),
            cause: Some(cause.into()),
        }
    }

    fn corrupt(message: &'static str) -> AttachmentError {
        AttachmentError::new(AttachmentErrorCode::AttachmentCorrupt, message)
    }

    fn write_failed(cause: impl Into<anyhow::Error>) -> AttachmentError {
        AttachmentError::caused(
            AttachmentErrorCode::AttachmentWriteFailed,
            "Unable to persist attachment.",
            cause,
        )
    }
}

impl fmt::Display for AttachmentError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for AttachmentError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.cause.as_ref().map(|cause| cause.as_ref())
    }
}

/// 本机附件存储。
pub struct AttachmentStore {
    /// 宿主数据目录（`FTAI_HOST_HOME`）：新建目录逐级落盘到这里为止。
    home: PathBuf,
    /// `FTAI_HOST_HOME/attachments/v1`。
    root: PathBuf,
    /// 本进程已把 `FTAI_HOST_HOME` 到文件系统根的每一级目录项落盘过（0.12 的 durableHomes）。只是存在不够：别的进程可能刚建了
    /// 它而还没落盘父目录。
    home_durable: AtomicBool,
    /// 同时做的图片变换（解码、缩放、编码）最多两个（0.12 的 imageCompressionConcurrency 默认值），一批大图不会占满 CPU 与内存。
    compression: Arc<tokio::sync::Semaphore>,
}

impl AttachmentStore {
    pub fn new(home: &Path) -> Arc<AttachmentStore> {
        Arc::new(AttachmentStore {
            home: home.to_path_buf(),
            root: home.join("attachments").join("v1"),
            home_durable: AtomicBool::new(false),
            compression: Arc::new(tokio::sync::Semaphore::new(2)),
        })
    }

    /// 图片对象在本机的绝对路径（0.12 的 `imageHostPath`），不读对象。
    pub fn image_host_path(&self, image: &ImageRef) -> Result<PathBuf, AttachmentError> {
        Ok(object_path(&self.root, "objects", image_digest(image)?))
    }

    /// 文件在本机的绝对路径（0.12 的 `fileHostPath`），以文件名结尾，不读对象。
    pub fn file_host_path(&self, file: &FileRef) -> Result<PathBuf, AttachmentError> {
        Ok(alias_path(&self.root, file_digest(file)?, &file.name))
    }

    /// 读出一张图片并核对（0.12 的 `readImage`）：摘要与 id 一致，文件头里的格式、尺寸与字节数与引用一致。
    pub async fn read_image(&self, image: &ImageRef) -> Result<Vec<u8>, AttachmentError> {
        let digest = image_digest(image)?.to_owned();
        let path = object_path(&self.root, "objects", &digest);
        let image = image.clone();
        blocking(read_failed, move || {
            let data = std::fs::read(&path).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    AttachmentError::new(
                        AttachmentErrorCode::AttachmentNotFound,
                        "Attachment object is missing.",
                    )
                } else {
                    AttachmentError::caused(
                        AttachmentErrorCode::AttachmentReadFailed,
                        "Unable to read image attachment.",
                        error,
                    )
                }
            })?;
            if sha256_hex(&data) != digest {
                return Err(AttachmentError::corrupt(
                    "Stored attachment failed integrity verification.",
                ));
            }
            let (media_type, width, height) = probe_image(&data)?;
            if media_type != image.media_type
                || data.len() as u64 != image.bytes
                || width != image.width
                || height != image.height
            {
                return Err(AttachmentError::corrupt(
                    "Stored attachment metadata does not match its reference.",
                ));
            }
            Ok(data)
        })
        .await
    }

    /// 从 `offset` 读一块存下的文件（最多 [`FILE_CHUNK_BYTES`]），读完时为空。摘要由读的一方核对：读完全部才算得出来。
    pub async fn read_file_chunk(
        &self,
        file: &FileRef,
        offset: u64,
    ) -> Result<Vec<u8>, AttachmentError> {
        let path = self.file_host_path(file)?;
        blocking(read_failed, move || {
            let unreadable = |error: io::Error| {
                AttachmentError::caused(
                    AttachmentErrorCode::AttachmentReadFailed,
                    "Unable to read file attachment.",
                    error,
                )
            };
            let mut file = std::fs::File::open(&path).map_err(|error| {
                if error.kind() == io::ErrorKind::NotFound {
                    AttachmentError::new(
                        AttachmentErrorCode::AttachmentNotFound,
                        "File attachment object is missing.",
                    )
                } else {
                    unreadable(error)
                }
            })?;
            file.seek(SeekFrom::Start(offset)).map_err(unreadable)?;
            let mut chunk = Vec::new();
            file.take(FILE_CHUNK_BYTES)
                .read_to_end(&mut chunk)
                .map_err(unreadable)?;
            Ok(chunk)
        })
        .await
    }

    /// 原样存下一个文件（0.12 的 `saveFile`）。
    pub async fn save_file(
        &self,
        data: Vec<u8>,
        name: Option<&str>,
    ) -> Result<FileRef, AttachmentError> {
        self.save_file_stream(
            futures::stream::once(async { Ok::<_, io::Error>(data) }),
            name,
        )
        .await
    }

    /// 按块原样存下一个文件（0.12 的 `saveFileStream`），不把整个文件留在内存里。来源出错按写入失败报。调用方丢掉 future
    /// 时停在块与块之间，暂存文件随之删掉；已经开始的发布做完为止（同 0.12 在发布前后才查 signal）。
    pub async fn save_file_stream<S, E>(
        &self,
        chunks: S,
        name: Option<&str>,
    ) -> Result<FileRef, AttachmentError>
    where
        S: Stream<Item = Result<Vec<u8>, E>>,
        E: Into<anyhow::Error>,
    {
        let name = file_leaf_name(name);
        let staged = self.stage(chunks).await?;
        let digest = staged.sha256.clone();
        let file = FileRef {
            attachment_id: format!("sha256:{digest}"),
            name,
            bytes: staged.bytes,
        };
        let object = object_path(&self.root, "file-objects", &digest);
        let alias = alias_path(&self.root, &digest, &file.name);
        let (home, root) = (self.home.clone(), self.root.clone());
        blocking(AttachmentError::write_failed, move || {
            durable::publish(&home, &root, staged, &object)?;
            durable::publish_alias(&home, &root, &object, &alias, &digest)
        })
        .await?;
        Ok(file)
    }

    /// 把来源写进 `tmp/` 下的暂存文件（0600）并落盘，同时算摘要与字节数。
    async fn stage<S, E>(&self, chunks: S) -> Result<durable::Staged, AttachmentError>
    where
        S: Stream<Item = Result<Vec<u8>, E>>,
        E: Into<anyhow::Error>,
    {
        let staging = self.root.join("tmp");
        let home = self.home.clone();
        let durable_home = self.home_durable.load(Ordering::Acquire);
        blocking(AttachmentError::write_failed, move || {
            if !durable_home {
                ensure_durable_directory(&home, durable::filesystem_root(&home))
                    .map_err(AttachmentError::write_failed)?;
            }
            ensure_durable_directory(&staging, &home).map_err(AttachmentError::write_failed)
        })
        .await?;
        self.home_durable.store(true, Ordering::Release);

        let temporary = Temporary(self.root.join("tmp").join(uuid::Uuid::new_v4().to_string()));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options
            .open(&temporary.0)
            .await
            .map_err(AttachmentError::write_failed)?;
        let mut hash = Sha256::new();
        let mut bytes = 0u64;
        let mut chunks = std::pin::pin!(chunks);
        while let Some(chunk) = chunks.next().await {
            let chunk = chunk.map_err(AttachmentError::write_failed)?;
            file.write_all(&chunk)
                .await
                .map_err(AttachmentError::write_failed)?;
            hash.update(&chunk);
            bytes += chunk.len() as u64;
        }
        // 先 flush：tokio 的写在后台线程完成，失败要在这里拿到
        file.flush().await.map_err(AttachmentError::write_failed)?;
        file.sync_all()
            .await
            .map_err(AttachmentError::write_failed)?;
        drop(file);
        Ok(durable::Staged {
            temporary,
            sha256: hex(&hash.finalize()),
            bytes,
        })
    }
}

/// 宿主组合给出的配置。
#[derive(Deserialize)]
struct Config {
    /// 宿主数据目录（`FTAI_HOST_HOME`），附件在其下的 `attachments/v1`。
    home: PathBuf,
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("attachments", |ctx: Context, config: Config| async move {
        let store = AttachmentStore::new(&config.home);
        ctx.provide(ATTACHMENTS, store.clone())?;
        // 给 TS 插件的 `ctx.attachments`
        ctx.provide(
            ATTACHMENTS_API,
            Arc::new(api::Attachments::new(store)) as Arc<dyn AttachmentsApi>,
        )?;
        Ok(())
    })
}

/// 从 `sha256:<64 位小写十六进制>` 取出摘要。
fn digest_of(attachment_id: &str) -> Option<&str> {
    attachment_id.strip_prefix("sha256:").filter(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    })
}

fn image_digest(image: &ImageRef) -> Result<&str, AttachmentError> {
    digest_of(&image.attachment_id).ok_or_else(|| {
        AttachmentError::new(
            AttachmentErrorCode::InvalidAttachmentRef,
            "Attachment reference is invalid.",
        )
    })
}

/// 文件引用还要求名字已经是清洗过的样子：日志里被改过的名字不能指到存储目录之外。
fn file_digest(file: &FileRef) -> Result<&str, AttachmentError> {
    digest_of(&file.attachment_id)
        .filter(|_| file.name == file_leaf_name(Some(&file.name)))
        .ok_or_else(|| {
            AttachmentError::new(
                AttachmentErrorCode::InvalidAttachmentRef,
                "File attachment reference is invalid.",
            )
        })
}

fn object_path(root: &Path, kind: &str, digest: &str) -> PathBuf {
    root.join(kind).join(&digest[..2]).join(digest)
}

fn alias_path(root: &Path, digest: &str, name: &str) -> PathBuf {
    root.join("files")
        .join(&digest[..2])
        .join(digest)
        .join(name)
}

fn sha256_hex(data: &[u8]) -> String {
    hex(&Sha256::digest(data))
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 只读文件头取格式与尺寸（0.12 的 `probeImage`）：读的是摘要已核对过的字节，准入时已经完整解码过一次。存下的图片都经过
/// 规范化，不带 EXIF 方向，宽高不必按方向对调。
fn probe_image(data: &[u8]) -> Result<(ImageMediaType, u32, u32), AttachmentError> {
    let malformed = |cause: io::Error| {
        AttachmentError::caused(
            AttachmentErrorCode::InvalidImage,
            "Unsupported or malformed image data.",
            cause,
        )
    };
    let reader = image::ImageReader::new(Cursor::new(data))
        .with_guessed_format()
        .map_err(malformed)?;
    let media_type = match reader.format() {
        Some(image::ImageFormat::Png) => ImageMediaType::Png,
        Some(image::ImageFormat::Jpeg) => ImageMediaType::Jpeg,
        Some(image::ImageFormat::WebP) => ImageMediaType::Webp,
        Some(image::ImageFormat::Gif) => ImageMediaType::Gif,
        _ => {
            return Err(AttachmentError::new(
                AttachmentErrorCode::InvalidImage,
                "Unsupported or malformed image data.",
            ));
        }
    };
    let (width, height) = reader
        .into_dimensions()
        .map_err(|error| malformed(io::Error::other(error)))?;
    Ok((media_type, width, height))
}

fn read_failed(cause: tokio::task::JoinError) -> AttachmentError {
    AttachmentError::caused(
        AttachmentErrorCode::AttachmentReadFailed,
        "Unable to read image attachment.",
        cause,
    )
}

/// 在阻塞线程上做一次存储操作；调用方丢掉 future 时它照样做完。线程本身失败（panic）时按 `failed` 报。
async fn blocking<T, F>(
    failed: fn(tokio::task::JoinError) -> AttachmentError,
    operation: F,
) -> Result<T, AttachmentError>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T, AttachmentError> + Send + 'static,
{
    tokio::task::spawn_blocking(operation)
        .await
        .unwrap_or_else(|error| Err(failed(error)))
}
