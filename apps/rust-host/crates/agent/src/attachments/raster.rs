//! 栅格图片的检查与变换：0.12 用 sharp（libvips）做的那几步（`attachment-local` 的 image.js、normalization.js 与
//! encoding.js），规范化与请求版本共用。
//!
//! - **检查**（[`inspect`]）：只读容器头，取 0.12 判断要用的事实，即 sharp 的 metadata 里的格式、尺寸、方向、帧数、元数据、
//!   位深、颜色解释与透明通道。透传与否全看这些事实，判断不同，模型看到的图片与尺寸就与 0.12 不同，所以这里照 libvips 的
//!   读法逐项判断，不用解码库的结论：
//!   - 元数据：PNG 的 iCCP、eXIf 与全部文本块；JPEG 的 Exif、XMP（含扩展段）、ICC 与 Photoshop（IPTC）段，注释段不算；WebP 的
//!     ICCP、EXIF、XMP 块。
//!   - 透明通道：PNG 的带 alpha 的颜色类型或 tRNS；WebP 的 alpha；GIF 任一帧有透明色。
//! - **解码**（[`decode`]）：完整解码一次，坏数据在准入时就报出来（同 sharp 的 `failOn: error`）。
//! - **转成 8 位 sRGB**（[`to_srgb`]）：按 EXIF 方向转正，内嵌的 RGB 色彩配置文件按感知意图转到 sRGB（同 sharp 的
//!   `rotate().toColourspace('srgb')`），灰度、16 位、调色板一律展开成 8 位 RGB 或 RGBA。
//! - **缩放**（[`resized_dimensions`]、[`resize`]）：尺寸逐个照 sharp 算，包括 JPEG 与 WebP 解码时的预缩小，与 sharp 实际
//!   输出的尺寸一致（对照过上千组）。像素做不到与 libvips 一致：缩到一半以下用面积平均，否则 Lanczos3，带透明通道时先预乘。
//! - **编码**（[`encode_within`]）：有透明通道用 WebP（libwebp，与 0.12 同一个版本，method 0），否则 JPEG（4:2:0，同 sharp
//!   的默认）；质量 85、75、60 依次试，取第一个不超过字节目标的，都超过时取最小的（0.12 的
//!   encodingLadder 与 encodeFirstWithinLimit）。像素不同，字节与 id 也就与 0.12 不同，两边各存各的，互相读得懂。

use std::io::Cursor;

use image::{DynamicImage, ImageDecoder, RgbImage, RgbaImage, imageops};

use super::ImageMediaType;
use super::webp;

/// 质量阶梯（0.12 的 IMAGE_ENCODING_QUALITIES），规范化与请求版本共用。
const QUALITIES: [u8; 3] = [85, 75, 60];

/// 从容器头读出的事实。宽高已按 EXIF 方向对调（同 sharp 的 metadata 经 0.12 的 imageMetadata）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) struct Facts {
    pub media_type: ImageMediaType,
    pub width: u32,
    pub height: u32,
    /// EXIF 里的方向，没有这一项时为 None。
    pub orientation: Option<u16>,
    pub animated: bool,
    /// 带着规范化要去掉的元数据（EXIF、XMP、IPTC、ICC、PNG 文本、方向）。
    pub carries_metadata: bool,
    /// 每个通道 8 位（libvips 的 `uchar`）。
    pub eight_bit: bool,
    /// 颜色解释是 sRGB：灰度、16 位 RGB、CMYK 都不是。
    pub srgb: bool,
    pub has_alpha: bool,
}

/// 只按文件签名识别附件支持的格式，供本地文件暂存时声明类型。签名不能替代准入时的容器检查与解码。
pub fn sniff_image_media_type(data: &[u8]) -> Option<ImageMediaType> {
    if data.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some(ImageMediaType::Png)
    } else if data.starts_with(&[0xff, 0xd8, 0xff]) {
        Some(ImageMediaType::Jpeg)
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        Some(ImageMediaType::Webp)
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some(ImageMediaType::Gif)
    } else {
        None
    }
}

/// 读容器头；不是四种格式之一或头坏了时为 None。
pub(super) fn inspect(data: &[u8]) -> Option<Facts> {
    let facts = match sniff_image_media_type(data)? {
        ImageMediaType::Png => png(data)?,
        ImageMediaType::Jpeg => jpeg(data)?,
        ImageMediaType::Webp => webp_facts(data)?,
        ImageMediaType::Gif => gif(data)?,
    };
    (facts.width > 0 && facts.height > 0).then_some(facts)
}

fn be16(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_be_bytes(data.get(at..at + 2)?.try_into().ok()?))
}

fn be32(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_be_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

fn le16(data: &[u8], at: usize) -> Option<u16> {
    Some(u16::from_le_bytes(data.get(at..at + 2)?.try_into().ok()?))
}

fn le24(data: &[u8], at: usize) -> Option<u32> {
    let bytes = data.get(at..at + 3)?;
    Some(u32::from(bytes[0]) | u32::from(bytes[1]) << 8 | u32::from(bytes[2]) << 16)
}

fn le32(data: &[u8], at: usize) -> Option<u32> {
    Some(u32::from_le_bytes(data.get(at..at + 4)?.try_into().ok()?))
}

/// 方向 5 到 8 要转 90 度，宽高对调。
fn oriented(width: u32, height: u32, orientation: Option<u16>) -> (u32, u32) {
    match orientation {
        Some(5..=8) => (height, width),
        _ => (width, height),
    }
}

/// TIFF 头（EXIF 的正文）里 IFD0 的 Orientation（0x0112）。
fn tiff_orientation(tiff: &[u8]) -> Option<u16> {
    let big = match tiff.get(..2)? {
        b"MM" => true,
        b"II" => false,
        _ => return None,
    };
    let read16 = |at: usize| {
        let bytes: [u8; 2] = tiff.get(at..at + 2)?.try_into().ok()?;
        Some(if big {
            u16::from_be_bytes(bytes)
        } else {
            u16::from_le_bytes(bytes)
        })
    };
    let read32 = |at: usize| {
        let bytes: [u8; 4] = tiff.get(at..at + 4)?.try_into().ok()?;
        Some(if big {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        })
    };
    let ifd = read32(4)? as usize;
    let count = read16(ifd)? as usize;
    (0..count)
        .map(|index| ifd + 2 + index * 12)
        .find(|entry| read16(*entry) == Some(0x0112))
        .and_then(|entry| read16(entry + 8))
}

fn png(data: &[u8]) -> Option<Facts> {
    let mut at = 8;
    let mut header = None;
    let (mut transparency, mut metadata, mut orientation) = (false, false, None);
    while let Some(length) = be32(data, at) {
        let kind = data.get(at + 4..at + 8)?;
        let body = data.get(at + 8..at + 8 + length as usize)?;
        at += 12 + length as usize;
        match kind {
            b"IHDR" => {
                header = Some((be32(body, 0)?, be32(body, 4)?, *body.get(8)?, *body.get(9)?))
            }
            b"tRNS" => transparency = true,
            b"iCCP" | b"tEXt" | b"zTXt" | b"iTXt" => metadata = true,
            b"eXIf" => {
                metadata = true;
                orientation = tiff_orientation(body);
            }
            b"IEND" => break,
            _ => {}
        }
    }
    let (width, height, depth, colour) = header?;
    let (width, height) = oriented(width, height, orientation);
    Some(Facts {
        media_type: ImageMediaType::Png,
        width,
        height,
        orientation,
        animated: false,
        carries_metadata: metadata,
        // 调色板展开成 8 位；1、2、4 位的灰度同样按 8 位读
        eight_bit: depth <= 8,
        srgb: matches!(colour, 2 | 6) && depth == 8 || colour == 3,
        has_alpha: matches!(colour, 4 | 6) || transparency,
    })
}

fn jpeg(data: &[u8]) -> Option<Facts> {
    let mut at = 2;
    let mut frame = None;
    let (mut metadata, mut orientation) = (false, None);
    loop {
        if *data.get(at)? != 0xff {
            return None;
        }
        let marker = *data.get(at + 1)?;
        at += 2;
        match marker {
            // 填充字节与不带长度的标记
            0xff => at -= 1,
            0x01 | 0xd0..=0xd8 => {}
            0xd9 | 0xda => break,
            _ => {
                let length = be16(data, at)? as usize;
                let body = data.get(at + 2..at + length)?;
                at += length;
                match marker {
                    0xc0..=0xcf if !matches!(marker, 0xc4 | 0xc8 | 0xcc) => {
                        frame = Some((
                            *body.first()?,
                            be16(body, 1)?,
                            be16(body, 3)?,
                            *body.get(5)?,
                        ));
                    }
                    0xe1 if body.starts_with(b"Exif\0\0") => {
                        metadata = true;
                        orientation = tiff_orientation(&body[6..]);
                    }
                    0xe1 if body.starts_with(b"http://ns.adobe.com/xap/1.0/\0")
                        || body.starts_with(b"http://ns.adobe.com/xmp/extension/\0") =>
                    {
                        metadata = true
                    }
                    0xe2 if body.starts_with(b"ICC_PROFILE\0") => metadata = true,
                    0xed if body.starts_with(b"Photoshop 3.0\0") => metadata = true,
                    _ => {}
                }
            }
        }
    }
    let (precision, height, width, components) = frame?;
    let (width, height) = oriented(u32::from(width), u32::from(height), orientation);
    Some(Facts {
        media_type: ImageMediaType::Jpeg,
        width,
        height,
        orientation,
        animated: false,
        carries_metadata: metadata,
        eight_bit: precision == 8,
        // 一个分量是灰度，四个是 CMYK
        srgb: components == 3,
        has_alpha: false,
    })
}

fn webp_facts(data: &[u8]) -> Option<Facts> {
    let mut at = 12;
    let mut size = None;
    let (mut alpha, mut metadata, mut orientation, mut frames) = (false, false, None, 0);
    while let Some(length) = le32(data, at + 4) {
        let kind = data.get(at..at + 4)?;
        let body = data.get(at + 8..at + 8 + length as usize)?;
        at += 8 + length as usize + (length as usize & 1);
        match kind {
            b"VP8X" => {
                alpha |= body.first()? & 0x10 != 0;
                size = Some((le24(body, 4)? + 1, le24(body, 7)? + 1));
            }
            b"VP8 " if size.is_none() => {
                size = Some((
                    u32::from(le16(body, 6)? & 0x3fff),
                    u32::from(le16(body, 8)? & 0x3fff),
                ));
            }
            b"VP8L" if size.is_none() => {
                let bits = le32(body, 1)?;
                alpha |= bits >> 28 & 1 != 0;
                size = Some(((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1));
            }
            b"ICCP" | b"XMP " => metadata = true,
            b"EXIF" => {
                metadata = true;
                orientation = tiff_orientation(body);
            }
            b"ANMF" => frames += 1,
            _ => {}
        }
    }
    let (width, height) = size?;
    let (width, height) = oriented(width, height, orientation);
    Some(Facts {
        media_type: ImageMediaType::Webp,
        width,
        height,
        orientation,
        animated: frames > 1,
        carries_metadata: metadata,
        eight_bit: true,
        srgb: true,
        has_alpha: alpha,
    })
}

fn gif(data: &[u8]) -> Option<Facts> {
    let (width, height) = (u32::from(le16(data, 6)?), u32::from(le16(data, 8)?));
    let packed = *data.get(10)?;
    let mut at = 13
        + if packed & 0x80 != 0 {
            3 << ((packed & 7) + 1)
        } else {
            0
        };
    let (mut frames, mut transparency) = (0, false);
    // 跳过一串数据子块，返回之后的位置
    let skip_blocks = |mut at: usize| -> Option<usize> {
        loop {
            let length = *data.get(at)? as usize;
            at += 1 + length;
            if length == 0 {
                return Some(at);
            }
        }
    };
    loop {
        match *data.get(at)? {
            0x21 => {
                if *data.get(at + 1)? == 0xf9 && *data.get(at + 2)? == 4 {
                    transparency |= data.get(at + 3)? & 1 != 0;
                }
                at = skip_blocks(at + 2)?;
            }
            0x2c => {
                frames += 1;
                let local = *data.get(at + 9)?;
                at += 10
                    + if local & 0x80 != 0 {
                        3 << ((local & 7) + 1)
                    } else {
                        0
                    };
                // LZW 的最小码长一个字节，之后是数据子块
                at = skip_blocks(at + 1)?;
            }
            0x3b => break,
            _ => return None,
        }
    }
    (frames > 0).then_some(Facts {
        media_type: ImageMediaType::Gif,
        width,
        height,
        orientation: None,
        animated: frames > 1,
        carries_metadata: false,
        eight_bit: true,
        srgb: true,
        has_alpha: transparency,
    })
}

/// 解码好的一张图（动图只有第一帧），连同内嵌的色彩配置文件。
pub(super) struct Decoded {
    image: DynamicImage,
    icc: Option<Vec<u8>>,
}

/// 完整解码一次（同 sharp 的 `failOn: error` 加 `raw().toBuffer()`）：数据坏了、截断了都在这里失败。像素数在调用方已按
/// 准入限制检查过，这里不再限制内存。
pub(super) fn decode(data: &[u8], media_type: ImageMediaType) -> image::ImageResult<Decoded> {
    let format = match media_type {
        ImageMediaType::Png => image::ImageFormat::Png,
        ImageMediaType::Jpeg => image::ImageFormat::Jpeg,
        ImageMediaType::Webp => image::ImageFormat::WebP,
        ImageMediaType::Gif => image::ImageFormat::Gif,
    };
    let mut reader = image::ImageReader::with_format(Cursor::new(data), format);
    reader.no_limits();
    let mut decoder = reader.into_decoder()?;
    let icc = decoder.icc_profile().ok().flatten();
    let image = DynamicImage::from_decoder(decoder)?;
    Ok(Decoded { image, icc })
}

/// 8 位 sRGB 的像素：来源有透明通道时是 RGBA，否则 RGB。
pub(super) enum Pixels {
    Rgb(RgbImage),
    Rgba(RgbaImage),
}

impl Pixels {
    pub fn dimensions(&self) -> (u32, u32) {
        match self {
            Pixels::Rgb(image) => image.dimensions(),
            Pixels::Rgba(image) => image.dimensions(),
        }
    }
}

/// 转正、转到 8 位 sRGB。是否保留透明通道按来源的事实（GIF 解码出来总是 RGBA，没有透明色时去掉）。
pub(super) fn to_srgb(decoded: Decoded, facts: &Facts) -> Pixels {
    let Decoded { mut image, icc } = decoded;
    if let Some(orientation) = facts
        .orientation
        .and_then(|value| u8::try_from(value).ok())
        .and_then(image::metadata::Orientation::from_exif)
    {
        image.apply_orientation(orientation);
    }
    let transform = icc
        .as_deref()
        .and_then(|icc| srgb_transform(icc, facts.has_alpha));
    if facts.has_alpha {
        let mut pixels = image.to_rgba8();
        if let Some(transform) = transform {
            transform_in_place(&*transform, &mut pixels);
        }
        Pixels::Rgba(pixels)
    } else {
        let mut pixels = image.to_rgb8();
        if let Some(transform) = transform {
            transform_in_place(&*transform, &mut pixels);
        }
        Pixels::Rgb(pixels)
    }
}

type Transform = std::sync::Arc<moxcms::Transform8BitExecutor>;

/// 内嵌的 RGB 色彩配置文件到 sRGB 的变换；配置文件读不了、不是 RGB 的（灰度、CMYK 解码时已经展开成 RGB）时不转。
fn srgb_transform(icc: &[u8], alpha: bool) -> Option<Transform> {
    let profile = moxcms::ColorProfile::new_from_slice(icc).ok()?;
    if profile.color_space != moxcms::DataColorSpace::Rgb {
        return None;
    }
    let layout = if alpha {
        moxcms::Layout::Rgba
    } else {
        moxcms::Layout::Rgb
    };
    profile
        .create_transform_8bit(
            layout,
            &moxcms::ColorProfile::new_srgb(),
            layout,
            moxcms::TransformOptions::default(),
        )
        .ok()
}

fn transform_in_place<P: image::Pixel<Subpixel = u8>>(
    transform: &moxcms::Transform8BitExecutor,
    image: &mut image::ImageBuffer<P, Vec<u8>>,
) {
    let source = image.as_raw().clone();
    // 变换失败（不该发生）时保留原样
    let _ = transform.transform(&source, image.as_mut());
}

/// sharp 缩放到给定的框里（`fit: inside`、`withoutEnlargement`）实际输出的尺寸；只给一边时另一边按比例（请求版本的
/// 「只给长边」）。照 sharp 的 ResolveShrink 与 JPEG、WebP 解码时的预缩小（`fastShrinkOnLoad` 默认开）：
/// - JPEG：公共缩放比到 2、4、8 时先在解码时按 2、4、8 缩小（向下取整），比例正好是整数时退一档（libjpeg 的取整问题）；
/// - WebP：在解码时按比例缩小（四舍五入）；
/// - 之后按缩小后的尺寸重新算缩放比，最后的尺寸四舍五入。
pub(super) fn resized_dimensions(
    media_type: ImageMediaType,
    width: u32,
    height: u32,
    target_width: Option<u32>,
    target_height: Option<u32>,
) -> (u32, u32) {
    let resolve = |width: f64, height: f64| {
        let (mut horizontal, mut vertical) = match (target_width, target_height) {
            (Some(w), Some(h)) => {
                let shrink = (width / f64::from(w)).max(height / f64::from(h));
                (shrink, shrink)
            }
            (Some(w), None) => (width / f64::from(w), width / f64::from(w)),
            (None, Some(h)) => (height / f64::from(h), height / f64::from(h)),
            (None, None) => (1.0, 1.0),
        };
        horizontal = horizontal.max(1.0).min(width);
        vertical = vertical.max(1.0).min(height);
        (horizontal, vertical)
    };
    let (mut w, mut h) = (f64::from(width), f64::from(height));
    let (mut horizontal, mut vertical) = resolve(w, h);
    let shrink = horizontal.min(vertical);
    match media_type {
        ImageMediaType::Jpeg => {
            let mut factor = if shrink >= 8.0 {
                8
            } else if shrink >= 4.0 {
                4
            } else if shrink >= 2.0 {
                2
            } else {
                1
            };
            if factor > 1 && shrink.trunc() as u32 == factor {
                factor /= 2;
            }
            if factor > 1 {
                w = (w / f64::from(factor)).floor();
                h = (h / f64::from(factor)).floor();
                (horizontal, vertical) = resolve(w, h);
            }
        }
        ImageMediaType::Webp if shrink > 1.0 => {
            w = (w / shrink + 0.5).floor();
            h = (h / shrink + 0.5).floor();
            (horizontal, vertical) = resolve(w, h);
        }
        _ => {}
    }
    let round = |value: f64| ((value + 0.5).floor() as u32).max(1);
    (round(w * (1.0 / horizontal)), round(h * (1.0 / vertical)))
}

/// 缩放到给定尺寸，尺寸不变时原样返回。缩到一半以下用面积平均（快，不起振铃），否则 Lanczos3；带透明通道时预乘后再缩，
/// 透明处的颜色不会渗到边上（libvips 同样先预乘）。
pub(super) fn resize(pixels: Pixels, width: u32, height: u32) -> Pixels {
    if pixels.dimensions() == (width, height) {
        return pixels;
    }
    let (source_width, _) = pixels.dimensions();
    let area = source_width >= width * 2;
    fn scale<P>(
        image: &image::ImageBuffer<P, Vec<u8>>,
        width: u32,
        height: u32,
        area: bool,
    ) -> image::ImageBuffer<P, Vec<u8>>
    where
        P: image::Pixel<Subpixel = u8> + 'static,
    {
        if area {
            imageops::thumbnail(image, width, height)
        } else {
            imageops::resize(image, width, height, imageops::FilterType::Lanczos3)
        }
    }
    match pixels {
        Pixels::Rgb(image) => Pixels::Rgb(scale(&image, width, height, area)),
        Pixels::Rgba(mut image) => {
            for pixel in image.pixels_mut() {
                let alpha = u16::from(pixel[3]);
                for channel in &mut pixel.0[..3] {
                    *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
                }
            }
            let mut scaled = scale(&image, width, height, area);
            for pixel in scaled.pixels_mut() {
                let alpha = u16::from(pixel[3]);
                if alpha > 0 {
                    for channel in &mut pixel.0[..3] {
                        *channel = ((u16::from(*channel) * 255 + alpha / 2) / alpha).min(255) as u8;
                    }
                }
            }
            Pixels::Rgba(scaled)
        }
    }
}

/// 编码好的一张图。
pub(super) struct Encoded {
    pub data: Vec<u8>,
    pub media_type: ImageMediaType,
    pub width: u32,
    pub height: u32,
}

/// 按质量阶梯编码（0.12 的 encodeFirstWithinLimit）：取第一个不超过 `max_bytes` 的；都超过时取最小的，由发送的路由去管字节
/// 上限。
pub(super) fn encode_within(pixels: &Pixels, max_bytes: u64) -> Result<Encoded, String> {
    let mut smallest: Option<Encoded> = None;
    for quality in QUALITIES {
        let candidate = encode(pixels, quality)?;
        if candidate.data.len() as u64 <= max_bytes {
            return Ok(candidate);
        }
        if smallest
            .as_ref()
            .is_none_or(|smallest| candidate.data.len() < smallest.data.len())
        {
            smallest = Some(candidate);
        }
    }
    Ok(smallest.expect("the ladder has at least one quality"))
}

fn encode(pixels: &Pixels, quality: u8) -> Result<Encoded, String> {
    let (width, height) = pixels.dimensions();
    let (data, media_type) = match pixels {
        Pixels::Rgba(image) => (
            webp::encode_rgba(image.as_raw(), width, height, f32::from(quality))?,
            ImageMediaType::Webp,
        ),
        // 同 sharp 的 jpeg() 默认：4:2:0 色度抽样、标准量化表。sharp 还会优化 Huffman 表（只小 4% 左右），这里不开：
        // jpeg-encoder 开了以后按分量分几次扫描写，image 的解码器（zune-jpeg 0.5.15）解带色度抽样的这种写法出错，而请求
        // 版本要再解一次存下的 JPEG。zune-jpeg 0.5.16 的预发布版已修，正式版出来升级后再打开
        Pixels::Rgb(image) => {
            let mut data = Vec::new();
            let mut encoder = jpeg_encoder::Encoder::new(&mut data, quality);
            encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_2_2);
            encoder
                .encode(
                    image.as_raw(),
                    width as u16,
                    height as u16,
                    jpeg_encoder::ColorType::Rgb,
                )
                .map_err(|error| error.to_string())?;
            (data, ImageMediaType::Jpeg)
        }
    };
    Ok(Encoded {
        data,
        media_type,
        width,
        height,
    })
}

/// 编码结果的透明通道与来源相容（0.12 的 encodedAlphaIsCompatible）：只有 WebP 可以去掉全不透明的 alpha（libwebp 的写法）。
/// 来源是 GIF 时不查。
pub(super) fn alpha_compatible(source_alpha: Option<bool>, output: &Facts) -> bool {
    match source_alpha {
        None => true,
        Some(alpha) => {
            output.has_alpha == alpha
                || alpha && !output.has_alpha && output.media_type == ImageMediaType::Webp
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 期望值是 sharp 0.35.5 实际输出的尺寸（scratchpad 的 dims.mjs 对照过 1500 组，这里留几组典型的）。
    #[test]
    fn resized_dimensions_follow_sharp() {
        let inside =
            |media_type, w, h, tw, th| resized_dimensions(media_type, w, h, Some(tw), Some(th));
        // PNG 没有预缩小
        assert_eq!(
            inside(ImageMediaType::Png, 3000, 2000, 2508, 1672),
            (2508, 1672)
        );
        // JPEG 先按 2 缩小（向下取整）再缩
        assert_eq!(
            inside(ImageMediaType::Jpeg, 8130, 6197, 2345, 1787),
            (2345, 1787)
        );
        assert_eq!(
            inside(ImageMediaType::Jpeg, 6962, 5817, 2240, 1872),
            (2240, 1871)
        );
        assert_eq!(
            inside(ImageMediaType::Jpeg, 4000, 3000, 2364, 1773),
            (2364, 1773)
        );
        // WebP 解码时按比例缩小
        assert_eq!(
            inside(ImageMediaType::Webp, 3000, 2400, 2289, 1831),
            (2289, 1831)
        );
        // 不放大
        assert_eq!(inside(ImageMediaType::Png, 100, 80, 200, 160), (100, 80));
    }

    #[test]
    fn exif_orientation_is_read_from_both_byte_orders() {
        let big = [
            0x4d, 0x4d, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0,
        ];
        let little = [
            0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 3, 0, 0, 0,
        ];
        assert_eq!(tiff_orientation(&big), Some(6));
        assert_eq!(tiff_orientation(&little), Some(3));
        assert_eq!(tiff_orientation(b"MM\0*"), None);
    }
}
