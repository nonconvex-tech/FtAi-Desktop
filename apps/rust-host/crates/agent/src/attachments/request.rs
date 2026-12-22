//! 附件到模型请求的那一段：图片的请求版本（0.12 的 `attachment-local` 的 readImageRequest）、模型看到的文本（`llm` 的
//! content.js）与按请求预算卸载的条数（0.12 的 `llm` 的 offloadedImagePrefixCount）。文字与算法逐字照 0.12。
//!
//! 请求版本：存下的图片已经规范化（不超过 2048² 像素），路由的像素预算同样是 2048²，所以只有超过 1 MiB 的才要重新编码：
//! 按长边缩到目标尺寸，按质量阶梯编码到 1 MiB 以内（都超过时取最小的），缓存在 `cache/attachments/request-images`。缓存与
//! 0.12 共用：版本 id 照 0.12 算，先找缓存（谁先生成就用谁的），找不到才生成并写进去。

use std::path::Path;

use ftai_ext::ImageRequestTarget;
use sha2::{Digest, Sha256};

use super::raster;
use super::{
    AttachmentError, AttachmentErrorCode, AttachmentStore, FileRef, ImageMediaType, ImageRef, hex,
};

/// 整个请求里图片 base64 的上限（0.12 的 `llm-pi-ai` 的 DEFAULT_MAX_REQUEST_IMAGE_BYTES，组合包没改）。
pub const MAX_REQUEST_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// 一张请求图片的像素预算与字节目标（0.12 的 `llm-pi-ai` 的默认值）。
const REQUEST_IMAGE_PIXEL_BUDGET: u64 = 2048 * 2048;
const REQUEST_IMAGE_MAX_BYTES: u64 = 1024 * 1024;
/// 请求版本的变换版本（0.12 的 `attachment-local` 的 REQUEST_IMAGE_TRANSFORM_VERSION），是缓存 id 的一部分。
const TRANSFORM_VERSION: &str = "request-image-v6";

/// 发给模型的一张图片。
#[derive(Debug, Clone)]
pub struct RequestImage {
    pub data: Vec<u8>,
    pub media_type: ImageMediaType,
    pub width: u32,
    pub height: u32,
}

/// 调用方定目标时读到的请求版本（0.12 的 RequestImageAttachment）。
#[derive(Debug, Clone)]
pub struct TargetedImage {
    pub variant_id: String,
    pub version: RequestImage,
    pub has_alpha: bool,
}

/// 路由给一张图片定的目标（0.12 的 ImageRequestTarget）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Target {
    width: u32,
    height: u32,
    max_bytes: u64,
}

impl AttachmentStore {
    /// 一张图片这次请求发的版本（0.12 的 readImageRequest，目标按 `llm-pi-ai` 的默认预算）。
    pub async fn read_image_request(
        &self,
        image: &ImageRef,
    ) -> Result<RequestImage, AttachmentError> {
        let (width, height) =
            request_dimensions(image.width, image.height, REQUEST_IMAGE_PIXEL_BUDGET);
        self.request_version(
            image,
            Target {
                width,
                height,
                max_bytes: REQUEST_IMAGE_MAX_BYTES,
            },
        )
        .await
    }

    /// 按调用方定的目标读请求版本（0.12 的 readImageRequest）。目标同模型请求的一样时共用一份缓存；宽、高、字节目标都要是正数。
    pub async fn read_image_request_for(
        &self,
        image: &ImageRef,
        target: ImageRequestTarget,
    ) -> Result<TargetedImage, AttachmentError> {
        for (value, name) in [
            (u64::from(target.width), "width"),
            (u64::from(target.height), "height"),
            (target.max_bytes, "maxBytes"),
        ] {
            if value == 0 {
                return Err(AttachmentError::with_message(
                    AttachmentErrorCode::InvalidAttachmentRef,
                    format!("Image request {name} must be a positive integer."),
                ));
            }
        }
        let target = Target {
            width: target.width,
            height: target.height,
            max_bytes: target.max_bytes,
        };
        let version = self.request_version(image, target).await?;
        let variant_id = format!("sha256:{}", variant_id(&image.attachment_id, target));
        tokio::task::spawn_blocking(move || {
            let facts = raster::inspect(&version.data).ok_or_else(|| {
                AttachmentError::new(
                    AttachmentErrorCode::InvalidImage,
                    "Unsupported or malformed image data.",
                )
            })?;
            Ok(TargetedImage {
                variant_id,
                has_alpha: facts.has_alpha,
                version,
            })
        })
        .await
        .unwrap_or_else(|error| Err(super::read_failed(error)))
    }

    /// 读出这个目标的请求版本：够小的直接用存下的字节，否则找缓存，找不到才生成。
    async fn request_version(
        &self,
        image: &ImageRef,
        target: Target,
    ) -> Result<RequestImage, AttachmentError> {
        let data = self.read_image(image).await?;
        let original = || RequestImage {
            media_type: image.media_type,
            width: image.width,
            height: image.height,
            data: data.clone(),
        };
        if target.width >= image.width
            && target.height >= image.height
            && data.len() as u64 <= target.max_bytes
        {
            return Ok(original());
        }
        let variant = variant_id(&image.attachment_id, target);
        let path = self
            .home
            .join("cache")
            .join("attachments")
            .join("request-images")
            .join(&variant[..2])
            .join(&variant);
        let permit = self
            .compression
            .clone()
            .acquire_owned()
            .await
            .expect("the semaphore is never closed");
        tokio::task::spawn_blocking(move || {
            // 许可随阻塞任务持有，到变换真正做完才放：组装上下文能被停止打断，打断时外层 future 被丢掉，阻塞线程上的变换却
            // 照样跑完；许可挂在外层的话会提前放掉，停止后马上重发就会有超过上限的变换同时在跑
            let _permit = permit;
            let source = raster::inspect(&data).ok_or_else(|| {
                AttachmentError::new(
                    AttachmentErrorCode::InvalidImage,
                    "Unsupported or malformed image data.",
                )
            })?;
            if let Some(cached) = read_cached(&path, target, source.has_alpha) {
                return Ok(cached);
            }
            let created = create(&data, &source, target)?;
            // 缓存写不进去不影响这次请求
            if let Err(error) = write_cached(&path, &created.data) {
                tracing::warn!("could not cache a request image: {error:#}");
            }
            Ok(created)
        })
        .await
        .unwrap_or_else(|error| Err(AttachmentError::write_failed(error)))
    }
}

/// 生成请求版本（0.12 的 createRequestImage 与 verifyRequestImage）：只给长边，短边由比例定（与路由算的目标一致）。
fn create(
    data: &[u8],
    source: &raster::Facts,
    target: Target,
) -> Result<RequestImage, AttachmentError> {
    let (width, height) = if source.width >= source.height {
        raster::resized_dimensions(
            source.media_type,
            source.width,
            source.height,
            Some(target.width),
            None,
        )
    } else {
        raster::resized_dimensions(
            source.media_type,
            source.width,
            source.height,
            None,
            Some(target.height),
        )
    };
    let decoded = raster::decode(data, source.media_type).map_err(|error| {
        AttachmentError::caused(
            AttachmentErrorCode::InvalidImage,
            "Unsupported or malformed image data.",
            error,
        )
    })?;
    let pixels = raster::resize(raster::to_srgb(decoded, source), width, height);
    let encoded = raster::encode_within(&pixels, target.max_bytes).map_err(|error| {
        AttachmentError::caused(
            AttachmentErrorCode::AttachmentWriteFailed,
            "Encoded model-request image does not match its verified 8-bit sRGB metadata.",
            anyhow::anyhow!(error),
        )
    })?;
    let verified = raster::inspect(&encoded.data).is_some_and(|output| {
        output.eight_bit
            && output.srgb
            && (output.width, output.height) == (encoded.width, encoded.height)
            && output.media_type == encoded.media_type
            && raster::alpha_compatible(Some(source.has_alpha), &output)
    });
    if !verified {
        return Err(AttachmentError::new(
            AttachmentErrorCode::AttachmentWriteFailed,
            "Encoded model-request image does not match its verified 8-bit sRGB metadata.",
        ));
    }
    Ok(RequestImage {
        data: encoded.data,
        media_type: encoded.media_type,
        width: encoded.width,
        height: encoded.height,
    })
}

/// 写缓存（0.12 的 writeCached）：目录 0700，先写到同目录的临时名（0600）再改名，并发写同一个版本时后到的覆盖先到的，内容
/// 等价。
fn write_cached(path: &Path, data: &[u8]) -> std::io::Result<()> {
    let parent = path.parent().expect("cache paths have a parent");
    let mut builder = std::fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(parent)?;
    let temporary =
        super::durable::Temporary(path.with_extension(format!("{}.tmp", uuid::Uuid::new_v4())));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    std::io::Write::write_all(&mut options.open(&temporary.0)?, data)?;
    std::fs::rename(&temporary.0, path)
}

/// 请求版本的缓存 id（0.12 的 requestImageVariantId）：变换的全部输入按 0.12 的 JSON 写法取 sha256。
fn variant_id(attachment_id: &str, target: Target) -> String {
    let descriptor = serde_json::json!({
        "transformVersion": TRANSFORM_VERSION,
        "attachmentId": attachment_id,
        "targetWidth": target.width,
        "targetHeight": target.height,
        "encodedByteBudget": target.max_bytes,
        "encoding": {
            "webpQualities": [85, 75, 60],
            "webpEffort": 0,
            "jpegQualities": [85, 75, 60],
            "order": ["alpha:webp", "opaque:jpeg"],
            "colourspace": "srgb",
        },
    });
    hex(&Sha256::digest(descriptor.to_string()))
}

/// 读缓存下的请求版本（0.12 的 readCached）：8 位 sRGB、不超过目标尺寸、透明通道与原图相容才用，否则当作没有。
fn read_cached(path: &Path, target: Target, source_alpha: bool) -> Option<RequestImage> {
    let data = std::fs::read(path).ok()?;
    let facts = raster::inspect(&data)?;
    (facts.eight_bit
        && facts.srgb
        && facts.width <= target.width
        && facts.height <= target.height
        && raster::alpha_compatible(Some(source_alpha), &facts))
    .then_some(RequestImage {
        data,
        media_type: facts.media_type,
        width: facts.width,
        height: facts.height,
    })
}

/// 总像素不超过预算、保持比例的整数尺寸，小图不放大（0.12 的 `attachment` 的 requestImageDimensions）。
pub(crate) fn request_dimensions(width: u32, height: u32, max_pixels: u64) -> (u32, u32) {
    let (w, h) = (f64::from(width), f64::from(height));
    let scale = (max_pixels as f64 / (w * h)).sqrt().min(1.0);
    if scale == 1.0 {
        return (width, height);
    }
    let fits = |a: f64, b: f64| a * b > max_pixels as f64;
    if width >= height {
        let mut projected_width = (w * scale).floor().max(1.0);
        let mut projected_height = (projected_width * h / w).round().max(1.0);
        while fits(projected_width, projected_height) && projected_width > 1.0 {
            projected_width -= 1.0;
            projected_height = (projected_width * h / w).round().max(1.0);
        }
        (projected_width as u32, projected_height as u32)
    } else {
        let mut projected_height = (h * scale).floor().max(1.0);
        let mut projected_width = (projected_height * w / h).round().max(1.0);
        while fits(projected_width, projected_height) && projected_height > 1.0 {
            projected_height -= 1.0;
            projected_width = (projected_height * w / h).round().max(1.0);
        }
        (projected_width as u32, projected_height as u32)
    }
}

/// 超过预算时要卸载最早的几张（0.12 的 `llm` 的 offloadedImagePrefixCount，只有字节预算、量子为 1）：从最早的一张起累计，
/// 够了就停。`lengths` 是每张还在发的图片按 base64 计的长度，按模型看到的顺序。
pub(crate) fn offload_count(lengths: &[u64], max_bytes: u64) -> usize {
    let total: u64 = lengths.iter().sum();
    let excess = total.saturating_sub(max_bytes);
    if excess == 0 {
        return 0;
    }
    let mut removed = 0;
    let mut count = 0;
    for bytes in lengths {
        if removed >= excess {
            break;
        }
        removed += bytes;
        count += 1;
    }
    count
}

/// base64 之后的长度（含补齐）。
pub(crate) fn base64_len(bytes: usize) -> u64 {
    bytes.div_ceil(3) as u64 * 4
}

/// JSON.stringify 一个字符串。
fn quoted(value: &str) -> String {
    serde_json::to_string(value).expect("strings serialize")
}

fn identity(image: &ImageRef) -> String {
    match &image.name {
        None => image.attachment_id.clone(),
        Some(name) => format!("{} ({})", quoted(name), image.attachment_id),
    }
}

fn extension(media_type: ImageMediaType) -> &'static str {
    match media_type {
        ImageMediaType::Png => ".png",
        ImageMediaType::Jpeg => ".jpg",
        ImageMediaType::Webp => ".webp",
        ImageMediaType::Gif => ".gif",
    }
}

fn normalized_access_text(image: &ImageRef, path: &str) -> String {
    format!(
        " Normalized copy (read-only; may be resized or re-encoded): {} ({}x{}px, {}). Source dimensions, format, and byte size may differ. Copy to a writable path ending in {} before editing.",
        quoted(path),
        image.width,
        image.height,
        image.media_type.as_str(),
        extension(image.media_type)
    )
}

/// 不收图的模型看到的占位（0.12 的 `llm` 的 textOnlyImageText）。
pub(crate) fn text_only_image_text(image: &ImageRef) -> String {
    let digest: String = image.attachment_id.chars().skip(7).take(8).collect();
    format!("[image omitted because this model accepts text only; attachment sha256:{digest}]")
}

/// 每张发出去的图片前面的说明（0.12 的 `llm` 的 requestImageHandleText）。
pub(crate) fn request_image_handle_text(
    image: &ImageRef,
    version: &RequestImage,
    path: Option<&str>,
) -> String {
    image_handle_text(image, version.width, version.height, path)
}

/// 同 [`request_image_handle_text`]，按给定的尺寸：计量时不读图片，用附件的尺寸。
pub(crate) fn image_handle_text(
    image: &ImageRef,
    width: u32,
    height: u32,
    path: Option<&str>,
) -> String {
    let preview = format!(
        "Image {}; request preview {width}x{height}px.",
        identity(image),
    );
    match path {
        None => format!(
            "{preview} It may be resized or re-encoded; source dimensions, format, and byte size may differ."
        ),
        Some(path) => preview + &normalized_access_text(image, path),
    }
}

/// 卸载了的图片的占位（0.12 的 `llm` 的 offloadedImageText）。
pub(crate) fn offloaded_image_text(image: &ImageRef, path: Option<&str>) -> String {
    let identity = format!(
        "image omitted to fit request image limits; {}.",
        identity(image)
    );
    match path {
        None => format!(
            "[{identity} No local normalized image path is available; ask the user to attach it again if needed.]"
        ),
        Some(path) => format!("[{identity}{}]", normalized_access_text(image, path)),
    }
}

/// 文件交给模型的样子（0.12 的 `llm` 的 fileHandleText）：只有存下的原样副本的路径与读它的说明。
pub(crate) fn file_handle_text(file: &FileRef, path: Option<&str>) -> String {
    let digest: String = file.attachment_id.chars().skip(7).take(8).collect();
    let identity = format!(
        "File {} ({} bytes, sha256:{digest})",
        quoted(&file.name),
        file.bytes
    );
    match path {
        None => format!(
            "[{identity} was uploaded, but the current execution environment cannot access a readable path. Report that limitation if its contents are needed; do not claim to have read it.]"
        ),
        Some(path) => format!(
            "[{identity}: verbatim read-only copy saved at {}. Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it. When delegating file work, include this saved path in the delegation prompt; only subagents sharing this execution environment can read it.]",
            quoted(path)
        ),
    }
}

/// 本机原始文件路径交给模型的样子：直接指向用户磁盘上的原文件，提醒模型按需读取且勿未经要求原地覆盖。
pub(crate) fn local_file_handle_text(name: &str, bytes: u64, path: &str) -> String {
    let identity = format!("File {} ({bytes} bytes)", quoted(name));
    format!(
        "[{identity}: local file at {}. Read that path with your file tools when its contents are needed; this is the user's original file, so avoid modifying or overwriting it in place unless asked. When delegating file work, include this path in the delegation prompt; only subagents sharing this execution environment can read it.]",
        quoted(path)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn dimensions_and_offload_counts_match_0_12() {
        // 期望值由 0.12 的 `attachment` 的 requestImageDimensions 与 `llm` 的 requiredImageOffload 在 Node 里算出
        let budget = 2048 * 2048;
        assert_eq!(request_dimensions(2048, 2048, budget), (2048, 2048));
        assert_eq!(request_dimensions(3000, 1500, budget), (2896, 1448));
        assert_eq!(request_dimensions(1500, 3001, budget), (1448, 2896));
        assert_eq!(request_dimensions(1, 100_000, budget), (1, 100_000));
        assert_eq!(request_dimensions(4097, 1025, budget), (4094, 1024));
        assert_eq!(request_dimensions(2049, 2049, budget), (2048, 2048));
        assert_eq!(request_dimensions(7, 999_999, budget), (5, 774_070));
        assert_eq!(offload_count(&[5, 5, 5], 15), 0);
        assert_eq!(offload_count(&[5, 5, 5], 14), 1);
        assert_eq!(offload_count(&[5, 5, 5], 10), 1);
        assert_eq!(offload_count(&[5, 5, 5], 9), 2);
        assert_eq!(offload_count(&[5, 5, 5], 0), 3);
        assert_eq!(base64_len(0), 0);
        assert_eq!(base64_len(4), 8);
    }
}
