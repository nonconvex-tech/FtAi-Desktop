//! 图片的准入与规范化（0.12 的 `attachment` 的 admitEncodedImages、validateImageBatch 与 `attachment-local` 的
//! prepareImageFile、normalizeImage）。限制与策略取 0.12 的 `attachment-local` 的默认值，组合包没改。
//!
//! - **整批**：一条消息最多 20 张、合计 200 MiB，格式只认 PNG、JPEG、WebP、GIF。
//! - **每张**：不超过 20 MiB；读得出格式；像素不超过 6400 万、边长不超过 8192；完整解码得了；声明的格式与字节一致。
//! - **规范化**：已经干净（单帧、无元数据、8 位 sRGB）、不超过 4 MiB 且不超过 2048² 像素的原样存（GIF 一律重新编码）；
//!   其余转正、转 sRGB、按像素预算缩小，再按质量阶梯编码到 4 MiB 以内。缩小过的引用带缩小前的尺寸。存下的是规范化后的
//!   字节，id 是它们的摘要。
//! - 一批里每张都准入、规范化通过才开始写，写到一半失败时已写的对象留着（内容寻址，无害）。

use base64::Engine;

use super::raster::{self, Facts};
use super::{
    AttachmentError, AttachmentErrorCode, AttachmentStore, Dimensions, ImageFailure,
    ImageMediaType, ImageRef, object_path, sha256_hex,
};

/// 图片准入的限制（0.12 的 `imageLimits`）；插件经 `attachments.imageLimits` 读到的也是这一份。
pub use ftai_ext::ImageAttachmentLimits as ImageLimits;

pub const IMAGE_LIMITS: ImageLimits = ImageLimits {
    max_image_bytes: 20 * 1024 * 1024,
    max_images_per_message: 20,
    max_message_image_bytes: 200 * 1024 * 1024,
    max_image_pixels: 64_000_000,
    max_image_dimension: 8192,
    media_types: [
        ImageMediaType::Png,
        ImageMediaType::Jpeg,
        ImageMediaType::Webp,
        ImageMediaType::Gif,
    ],
};

/// 规范化之后的上限（0.12 的 `attachment-local` 的 normalizationPolicy）。
const NORMALIZED_MAX_PIXELS: u64 = 2048 * 2048;
const NORMALIZED_MAX_DIMENSION: u32 = 8192;
const NORMALIZED_MAX_BYTES: u64 = 4 * 1024 * 1024;

/// 要存的一张图片（0.12 的 `ImageSaveInput`）：原始字节、调用方声明的格式与可选的显示名。
#[derive(Debug, Clone)]
pub struct ImageInput {
    pub data: Vec<u8>,
    pub media_type: String,
    pub name: Option<String>,
}

impl ImageInput {
    /// 同一批可能有多张图片。只在格式检查失败时补充出错的那一张，签名不明时不能把扩展名当成真实格式。
    fn format_error(&self, mut error: AttachmentError) -> AttachmentError {
        error.image = Some(ImageFailure {
            name: display_name(self.name.as_deref()),
            declared: IMAGE_LIMITS
                .media_types
                .into_iter()
                .find(|kind| kind.as_str() == self.media_type),
            detected: raster::sniff_image_media_type(&self.data),
        });
        error
    }
}

/// 准入通过、等着写入的一张。
struct Prepared {
    data: Vec<u8>,
    image: ImageRef,
}

/// 解出 base64 的图片（0.12 的 decodeBase64）：只认规范的写法，空的不行。
pub fn decode_image_base64(data: &str) -> Result<Vec<u8>, AttachmentError> {
    let invalid = || {
        AttachmentError::new(
            AttachmentErrorCode::InvalidImageBase64,
            "Image upload is not canonical base64.",
        )
    };
    let engine = base64::engine::general_purpose::STANDARD;
    let decoded = engine.decode(data).map_err(|_| invalid())?;
    if decoded.is_empty() || engine.encode(&decoded) != data {
        return Err(invalid());
    }
    Ok(decoded)
}

impl AttachmentStore {
    pub fn image_limits(&self) -> &'static ImageLimits {
        &IMAGE_LIMITS
    }

    /// 存一批图片（0.12 的 saveImages）：先整批检查，再逐张准入与规范化（同时最多两张，同 0.12 的压缩并发），全部通过后按
    /// 顺序写入。失败时报按顺序第一张的错误。
    pub async fn save_images(
        &self,
        inputs: Vec<ImageInput>,
    ) -> Result<Vec<ImageRef>, AttachmentError> {
        validate_batch(&inputs)?;
        let prepared =
            futures::future::join_all(inputs.into_iter().map(|input| self.prepare(input))).await;
        let prepared = prepared.into_iter().collect::<Result<Vec<_>, _>>()?;
        let mut images = Vec::with_capacity(prepared.len());
        for prepared in prepared {
            images.push(self.commit(prepared).await?);
        }
        Ok(images)
    }

    /// 只校验一张图片，不存（0.12 的 validateImage）：准入与规范化都走一遍，不做整批的检查。
    pub async fn validate_image(&self, input: ImageInput) -> Result<(), AttachmentError> {
        self.prepare(input).await.map(drop)
    }

    /// 存一张图片（0.12 的 saveImage）：不做整批的检查。
    pub async fn save_image(&self, input: ImageInput) -> Result<ImageRef, AttachmentError> {
        let prepared = self.prepare(input).await?;
        self.commit(prepared).await
    }

    async fn prepare(&self, input: ImageInput) -> Result<Prepared, AttachmentError> {
        let _permit = self
            .compression
            .acquire()
            .await
            .expect("the semaphore is never closed");
        tokio::task::spawn_blocking(move || prepare(input))
            .await
            .unwrap_or_else(|error| Err(AttachmentError::write_failed(error)))
    }

    /// 写入规范化后的字节（0.12 的 commitPreparedImageFile），布局同文件：暂存、落盘、独占硬链接发布。
    async fn commit(&self, prepared: Prepared) -> Result<ImageRef, AttachmentError> {
        let Prepared { data, image } = prepared;
        let staged = self
            .stage(futures::stream::once(async {
                Ok::<_, std::io::Error>(data)
            }))
            .await?;
        let digest = super::image_digest(&image)?.to_owned();
        if staged.sha256 != digest || staged.bytes != image.bytes {
            return Err(AttachmentError::corrupt(
                "Attachment bytes do not match their publication digest.",
            ));
        }
        let object = object_path(&self.root, "objects", &digest);
        let (home, root) = (self.home.clone(), self.root.clone());
        super::blocking(AttachmentError::write_failed, move || {
            super::durable::publish(&home, &root, staged, &object)
        })
        .await?;
        Ok(image)
    }
}

/// 整批的检查（0.12 的 validateImageBatch）。
fn validate_batch(inputs: &[ImageInput]) -> Result<(), AttachmentError> {
    if inputs.len() > IMAGE_LIMITS.max_images_per_message as usize {
        return Err(AttachmentError::new(
            AttachmentErrorCode::TooManyImages,
            "Image batch exceeds the configured image-count limit.",
        ));
    }
    let total: u64 = inputs.iter().map(|input| input.data.len() as u64).sum();
    if total > IMAGE_LIMITS.max_message_image_bytes {
        return Err(AttachmentError::new(
            AttachmentErrorCode::ImagesTooLarge,
            "Image batch exceeds the configured aggregate image-byte limit.",
        ));
    }
    if let Some(input) = inputs.iter().find(|input| {
        !IMAGE_LIMITS
            .media_types
            .iter()
            .any(|media_type| media_type.as_str() == input.media_type)
    }) {
        return Err(input.format_error(AttachmentError::with_message(
            AttachmentErrorCode::UnsupportedImageType,
            format!(
                "Image type {} is not accepted by this deployment.",
                input.media_type
            ),
        )));
    }
    Ok(())
}

/// 一张图片的准入与规范化（0.12 的 prepareImageFile），检查的顺序同 0.12：字节数、空、格式、像素与边长、完整解码、声明的
/// 格式。
fn prepare(input: ImageInput) -> Result<Prepared, AttachmentError> {
    if input.data.len() as u64 > IMAGE_LIMITS.max_image_bytes {
        return Err(AttachmentError::new(
            AttachmentErrorCode::ImageTooLarge,
            "Image exceeds the configured byte limit.",
        ));
    }
    if input.data.is_empty() {
        return Err(input.format_error(AttachmentError::new(
            AttachmentErrorCode::InvalidImage,
            "Image is empty.",
        )));
    }
    let malformed = || {
        input.format_error(AttachmentError::new(
            AttachmentErrorCode::InvalidImage,
            "Unsupported or malformed image data.",
        ))
    };
    let facts = raster::inspect(&input.data).ok_or_else(malformed)?;
    if u64::from(facts.width) * u64::from(facts.height) > IMAGE_LIMITS.max_image_pixels {
        return Err(AttachmentError::new(
            AttachmentErrorCode::ImageTooManyPixels,
            "Image exceeds the configured decoded-pixel limit.",
        ));
    }
    if facts.width.max(facts.height) > IMAGE_LIMITS.max_image_dimension {
        return Err(AttachmentError::new(
            AttachmentErrorCode::ImageDimensionTooLarge,
            "Image exceeds the configured per-side pixel limit.",
        ));
    }
    let decoded = raster::decode(&input.data, facts.media_type).map_err(|error| {
        input.format_error(AttachmentError::caused(
            AttachmentErrorCode::InvalidImage,
            "Unsupported or malformed image data.",
            error,
        ))
    })?;
    if facts.media_type.as_str() != input.media_type {
        return Err(input.format_error(AttachmentError::new(
            AttachmentErrorCode::ImageTypeMismatch,
            "Declared image type does not match its bytes.",
        )));
    }
    let normalized = normalize(input.data, decoded, &facts)?;
    let downscaled = (normalized.width, normalized.height) != (facts.width, facts.height);
    let image = ImageRef {
        attachment_id: format!("sha256:{}", sha256_hex(&normalized.data)),
        media_type: normalized.media_type,
        width: normalized.width,
        height: normalized.height,
        bytes: normalized.data.len() as u64,
        name: display_name(input.name.as_deref()),
        original_dimensions: downscaled.then_some(Dimensions {
            width: facts.width,
            height: facts.height,
        }),
    };
    Ok(Prepared {
        data: normalized.data,
        image,
    })
}

/// 规范化（0.12 的 normalizeImage）。
fn normalize(
    data: Vec<u8>,
    decoded: raster::Decoded,
    facts: &Facts,
) -> Result<raster::Encoded, AttachmentError> {
    let clean = facts.media_type != ImageMediaType::Gif
        && !facts.animated
        && !facts.carries_metadata
        && facts.eight_bit
        && facts.srgb
        && data.len() as u64 <= NORMALIZED_MAX_BYTES
        && u64::from(facts.width) * u64::from(facts.height) <= NORMALIZED_MAX_PIXELS
        && facts.width.max(facts.height) <= NORMALIZED_MAX_DIMENSION;
    if clean {
        return Ok(raster::Encoded {
            data,
            media_type: facts.media_type,
            width: facts.width,
            height: facts.height,
        });
    }
    let (width, height) = initial_dimensions(facts.width, facts.height);
    let (width, height) = raster::resized_dimensions(
        facts.media_type,
        facts.width,
        facts.height,
        Some(width),
        Some(height),
    );
    let pixels = raster::resize(raster::to_srgb(decoded, facts), width, height);
    let encoded = raster::encode_within(&pixels, NORMALIZED_MAX_BYTES)
        .map_err(|error| conversion_failed(facts, anyhow::anyhow!(error)))?;
    // 核对编码结果（0.12 的 verifyNormalizedImage）：单帧、无元数据、8 位 sRGB、尺寸与格式对得上，透明通道相容
    let output = raster::inspect(&encoded.data);
    let source_alpha = (facts.media_type != ImageMediaType::Gif).then_some(facts.has_alpha);
    let verified = output.is_some_and(|output| {
        output.media_type == encoded.media_type
            && (output.width, output.height) == (encoded.width, encoded.height)
            && !output.animated
            && !output.carries_metadata
            && output.eight_bit
            && output.srgb
            && raster::alpha_compatible(source_alpha, &output)
    });
    if !verified {
        return Err(AttachmentError::new(
            AttachmentErrorCode::AttachmentWriteFailed,
            "Image normalization did not produce a single-frame 8-bit sRGB image with matching metadata.",
        ));
    }
    Ok(encoded)
}

/// 规范化的目标尺寸（0.12 的 initialDimensions）：先按总像素预算，再按长边上限，都不放大。
fn initial_dimensions(width: u32, height: u32) -> (u32, u32) {
    let (width, height) = super::request::request_dimensions(width, height, NORMALIZED_MAX_PIXELS);
    let long_edge = width.max(height);
    if long_edge <= NORMALIZED_MAX_DIMENSION {
        return (width, height);
    }
    let scale = f64::from(NORMALIZED_MAX_DIMENSION) / f64::from(long_edge);
    (
        ((f64::from(width) * scale).floor() as u32).max(1),
        ((f64::from(height) * scale).floor() as u32).max(1),
    )
}

/// 转不成 8 位 sRGB 时的说明（照 0.12 的写法带上来源的位深与格式）。
fn conversion_failed(facts: &Facts, cause: anyhow::Error) -> AttachmentError {
    let depth = if facts.eight_bit { "uchar" } else { "ushort" };
    let described = if facts.media_type == ImageMediaType::Png && !facts.eight_bit {
        "16-bit PNG".to_owned()
    } else {
        format!("{depth} {}", facts.media_type.as_str()[6..].to_uppercase())
    };
    AttachmentError::caused_with_message(
        AttachmentErrorCode::AttachmentWriteFailed,
        format!("The {described} could not be converted to the normalized 8-bit sRGB form."),
        cause,
    )
}

/// 图片的显示名（0.12 的 `attachment-local` 的 displayName）：去掉路径与控制字符、首尾空白，最多 255 个 UTF-16 码元，空了就没有。
/// 0.12 按码元截断可能截出半个代理对，这里不截开它。
fn display_name(value: Option<&str>) -> Option<String> {
    let value = value?;
    let leaf = &value[value.rfind(['/', '\\']).map_or(0, |index| index + 1)..];
    let clean: String = leaf
        .chars()
        .filter(|character| !matches!(character, '\u{0}'..='\u{1f}' | '\u{7f}'))
        .collect();
    let mut units = 0;
    let truncated: String = super::names::js_trim(&clean)
        .chars()
        .take_while(|character| {
            units += character.len_utf16();
            units <= 255
        })
        .collect();
    (!truncated.is_empty()).then_some(truncated)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_must_be_canonical() {
        assert_eq!(decode_image_base64("aGk=").unwrap(), b"hi");
        for invalid in ["", "aGk", "aGl=", "aG k=", "a\nGk="] {
            assert_eq!(
                decode_image_base64(invalid).unwrap_err().code,
                AttachmentErrorCode::InvalidImageBase64,
                "{invalid:?}"
            );
        }
    }

    #[test]
    fn display_names_follow_0_12() {
        assert_eq!(
            display_name(Some("/tmp/a\\b/ shot.png ")),
            Some("shot.png".to_owned())
        );
        assert_eq!(display_name(Some("a\u{7}b")), Some("ab".to_owned()));
        assert_eq!(display_name(Some("dir/")), None);
        assert_eq!(display_name(Some(&"x".repeat(300))).unwrap().len(), 255);
        // 截断不截开代理对
        let name = format!("{}😀", "x".repeat(254));
        assert_eq!(display_name(Some(&name)).unwrap(), "x".repeat(254));
    }

    #[test]
    fn initial_dimensions_follow_0_12() {
        assert_eq!(initial_dimensions(3000, 2000), (2508, 1672));
        assert_eq!(initial_dimensions(300, 8192), (300, 8192));
        assert_eq!(initial_dimensions(1000, 1000), (1000, 1000));
    }
}
