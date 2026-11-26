//! read_image（0.12 的 `tool-fs` 的 read-image）：读一个 PNG、JPEG、WebP 或 GIF 文件，经附件服务准入、规范化后把图片本身交给
//! 模型。说明、参数、各处的报错、给模型的文本与 `meta` 照搬。
//!
//! - 格式：有扩展名时按扩展名声明（不认识的扩展名直接拒绝），没有扩展名时按文件签名认；附件服务的完整解码说了算。
//! - 模型：当前路由没有明确声明收图时拒绝。比上传的检查更严，因为读出来模型看不了就没有意义。
//! - 顺序同 0.12：先查路由，再定位、读文件、存图片，存下之后发 `fs/observed`（在）。

use std::path::Path;
use std::sync::Arc;

use ftai_ext::{FsObservation, ToolExecution, ToolSchema};
use ftai_framework::Context;
use futures::FutureExt;
use futures::future::BoxFuture;
use serde_json::{Value, json};

use super::{Call, Failure, file_path, regular_target};
use crate::args;
use crate::attachments::{ATTACHMENTS, AttachmentErrorCode, ImageInput, ImageRef};
use crate::fs::FileSystem;
use crate::registry::{ToolContent, ToolExecutor, ToolResult};
use crate::remote::ENGINE;

pub(super) fn schema() -> ToolSchema {
    ToolSchema {
        name: "read_image".into(),
        description: "Read a PNG/JPEG/WebP/GIF file (up to 20 MiB, 8192 px per side, and 64 MP; read .svg files as text with `read` instead) and return the image itself. Accepted images are downscaled automatically when needed; do not install image libraries or create thumbnails unless a size or dimension limit error asks you to downscale.".into(),
        parameters: json!({
            "type": "object",
            "properties": {
                "file_path": { "type": "string", "description": "Path to the image file: absolute, or relative to the current working directory." }
            },
            "required": ["file_path"]
        }),
    }
}

pub(super) struct ReadImageTool {
    pub(super) fs: Arc<FileSystem>,
    pub(super) ctx: Context,
}

impl ToolExecutor for ReadImageTool {
    fn execute(
        &self,
        exec: ToolExecution,
        cwd: std::path::PathBuf,
    ) -> BoxFuture<'static, ToolResult> {
        let (fs, ctx) = (self.fs.clone(), self.ctx.clone());
        async move {
            let value = args::parse(&exec.arguments);
            let violations = args::violations(&schema().parameters, &value);
            if !violations.is_empty() {
                return ToolResult::failed(
                    &format!("invalid arguments: {}", violations.join("; ")),
                    "ToolArgsError",
                    "INVALID_ARGS",
                );
            }
            let call = Call {
                fs: &fs,
                ctx: &ctx,
                exec: &exec,
                cwd: &cwd,
            };
            read_image(&call, &value)
                .await
                .unwrap_or_else(Failure::into_result)
        }
        .boxed()
    }

    fn concurrency_safe(&self, _arguments: &str) -> bool {
        true
    }
}

async fn read_image(call: &Call<'_>, value: &Value) -> Result<ToolResult, Failure> {
    let path = file_path(value)?;
    let extension = extname(path).to_lowercase();
    let declared = declared_media_type(&extension);
    if declared.is_none() && !extension.is_empty() {
        let svg_hint = if extension == ".svg" {
            "; use read for SVG text files"
        } else {
            ""
        };
        return Err(Failure::Plain(format!(
            "cannot read \"{path}\": the {extension} extension does not declare a supported image format; read_image accepts PNG/JPEG/WebP/GIF files, including extension-less files in those formats{svg_hint}"
        )));
    }
    let Some(store) = call.ctx.get(ATTACHMENTS) else {
        return Err(Failure::Plain(format!(
            "cannot read \"{path}\" as an image: no attachment service is mounted"
        )));
    };
    let limits = store.image_limits();
    let accepts = |media_type: &str, shown: &str| {
        if limits
            .media_types
            .iter()
            .any(|allowed| allowed.as_str() == media_type)
        {
            Ok(())
        } else {
            Err(Failure::Plain(format!(
                "cannot read \"{shown}\": {media_type} images are not accepted by this deployment"
            )))
        }
    };
    if let Some(declared) = declared {
        accepts(declared, path)?;
    }
    check_route(call, path)?;
    let (target, info) = regular_target(call, path).await?;
    let byte_cap = limits.max_image_bytes.min(limits.max_message_image_bytes);
    // 预读超过字节上限时与附件存盘超限给出一致的缩小提示，避免只报底层 TooLarge。
    let data = call
        .fs
        .read_bytes(&target, byte_cap)
        .await
        .map_err(|error| {
            if error.code == ftai_ext::FsErrorCode::TooLarge {
                Failure::Plain(image_too_large_message(&target.display_path))
            } else {
                Failure::Fs(error)
            }
        })?;
    let shown = &target.display_path;
    let Some(media_type) = declared.or_else(|| sniff_media_type(&data)) else {
        return Err(Failure::Plain(format!(
            "cannot read \"{shown}\": the file content is not a supported image format; read_image accepts PNG/JPEG/WebP/GIF"
        )));
    };
    if declared.is_none() {
        accepts(media_type, shown)?;
    }
    let name = Path::new(shown)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned());
    let saved = store
        .save_image(ImageInput {
            data,
            media_type: media_type.to_owned(),
            name,
        })
        .await;
    let image = saved.map_err(|error| {
        // 同 0.12：几种常见的失败换成告诉模型怎么办的说明，其余原样
        let message = match error.code {
            AttachmentErrorCode::ImageDimensionTooLarge => format!(
                "cannot read \"{shown}\": at least one image side exceeds the {}px limit; downscale the image and read the smaller copy",
                limits.max_image_dimension
            ),
            AttachmentErrorCode::ImageTooManyPixels => format!(
                "cannot read \"{shown}\": the image exceeds the {}-pixel decoded-size limit; downscale the image and read the smaller copy",
                limits.max_image_pixels
            ),
            AttachmentErrorCode::ImageTooLarge => image_too_large_message(shown),
            AttachmentErrorCode::InvalidImage if declared.is_none() => format!(
                "cannot read \"{shown}\": the bytes do not decode as a supported PNG/JPEG/WebP/GIF image; the file may be truncated or corrupt"
            ),
            AttachmentErrorCode::ImageTypeMismatch if declared.is_none() => format!(
                "cannot read \"{shown}\": the file signature claims {media_type}, but the bytes decode as a different image format; the file may be corrupt"
            ),
            AttachmentErrorCode::ImageTypeMismatch => format!(
                "cannot read \"{shown}\": the {extension} extension declares {media_type}, but the bytes use a different image format; rename the file to match its actual format if it is PNG/JPEG/WebP/GIF, or convert it to one of those formats"
            ),
            // 0.12 另把 16 位 PNG 转换失败换成一句说明；Rust 的规范化转得了 16 位，碰不到
            _ => error.to_string(),
        };
        Failure::Plain(message)
    })?;
    call.observe(
        &target,
        FsObservation::Present {
            version: info.version,
        },
    )
    .await;
    let path = call.path(&target);
    let envelope = envelope(&path, &image);
    Ok(ToolResult::with_content(vec![
        ToolContent::text(envelope),
        ToolContent::Image { attachment: image },
    ])
    .with_meta(json!({ "path": path })))
}

fn image_too_large_message(shown: &str) -> String {
    format!(
        "cannot read \"{shown}\": the image cannot be stored within the deployment's byte limits; downscale the image and read the smaller copy"
    )
}

/// 当前路由明确声明收图（0.12 的 assertImageCapableRoute）：路由取最后一次请求头，还没请求过时用会话的模型选择；查不到
/// 路由与模型时的失败同 0.12 的 `llm` 的 resolveModelInfo（`NO_ADAPTER`、`UNKNOWN_MODEL`，文本同 pi-ai）。
fn check_route(call: &Call<'_>, path: &str) -> Result<(), Failure> {
    let unresolved = || {
        Failure::Plain(format!(
            "cannot read \"{path}\" as an image: the current model route could not be resolved"
        ))
    };
    let engine = call.ctx.get(ENGINE).ok_or_else(unresolved)?;
    let current = engine
        .current_model(&call.exec.agent.id)
        .ok_or_else(unresolved)?;
    let (provider, model) = (&current.provider, &current.model);
    match current.images {
        Some(true) => Ok(()),
        Some(false) => Err(Failure::Plain(format!(
            "cannot read \"{path}\" as an image: model \"{model}\" does not declare image input; switch to an image-capable model to read images"
        ))),
        None if !engine.routes.has_provider(provider) => Err(Failure::Llm(
            format!("no adapter registered for provider \"{provider}\""),
            "NO_ADAPTER",
        )),
        None => Err(Failure::Llm(
            format!("pi-ai provider \"{provider}\" has no configured model \"{model}\""),
            "UNKNOWN_MODEL",
        )),
    }
}

/// 扩展名声明的格式（0.12 的 IMAGE_EXTENSIONS）；`extension` 已转成小写。
fn declared_media_type(extension: &str) -> Option<&'static str> {
    match extension {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        _ => None,
    }
}

/// 按文件签名认格式（0.12 的 sniffImageMediaType），只用于没有扩展名的路径。
fn sniff_media_type(data: &[u8]) -> Option<&'static str> {
    if data.starts_with(&[0x89, b'P', b'N', b'G', b'\r', b'\n', 0x1a, b'\n']) {
        Some("image/png")
    } else if data.starts_with(&[0xff, 0xd8, 0xff]) {
        Some("image/jpeg")
    } else if data.starts_with(b"GIF87a") || data.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if data.starts_with(b"RIFF") && data.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

/// 给模型的文本（0.12 的 formatImageReadOutput），图片本身在随后的图片块里。缩小过的说明原尺寸与把坐标换回原图的倍数。
fn envelope(path: &str, image: &ImageRef) -> String {
    let scaled = match &image.original_dimensions {
        Some(original) => {
            let x = to_fixed2(f64::from(original.width) / f64::from(image.width));
            let y = to_fixed2(f64::from(original.height) / f64::from(image.height));
            let advice = if x == y {
                format!("multiply coordinates by {x}")
            } else {
                format!("multiply x coordinates by {x} and y coordinates by {y}")
            };
            format!(
                " (downscaled from {}x{} px; {advice} to locate features in the original file)",
                original.width, original.height
            )
        }
        None => String::new(),
    };
    format!(
        "<path>{path}</path>\n<type>image</type>\n<content>\n{} image, {}x{} px, {} bytes{scaled}\n</content>",
        image.media_type.as_str(),
        image.width,
        image.height,
        image.bytes
    )
}

/// JS 的 `toFixed(2)`：按这个双精度数的精确十进制值舍入，正好在中间时取大的（Rust 的格式化取偶数）。倍数不小于 1、
/// 不超过 8192，精确值的小数位不超过 52 位，先展开到 60 位再舍入。
fn to_fixed2(value: f64) -> String {
    let exact = format!("{value:.60}");
    let (whole, fraction) = exact.split_once('.').expect("formatted with a fraction");
    let kept = &fraction[..2];
    let rest = &fraction[2..];
    let round_up = rest.as_bytes()[0] >= b'5';
    let mut cents: u64 = format!("{whole}{kept}").parse().expect("digits");
    if round_up {
        cents += 1;
    }
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// Node 的 `path.extname`：最后一段里最后一个点起到结尾，点在开头（隐藏文件）或只有 `..` 时为空，末尾的分隔符不算。
/// Windows 上同 win32 的写法：`\` 也是分隔符，开头的盘符跳过。
fn extname(path: &str) -> &str {
    let bytes = path.as_bytes();
    let is_separator = |byte: u8| byte == b'/' || (cfg!(windows) && byte == b'\\');
    let start = if cfg!(windows)
        && bytes.len() >= 2
        && bytes[1] == b':'
        && bytes[0].is_ascii_alphabetic()
    {
        2
    } else {
        0
    };
    let mut start_dot = None;
    let mut start_part = start;
    let mut end = None;
    let mut matched_separator = true;
    // 0：还没看到点之前的字符；1：点前面紧挨着别的点；-1：点前面有普通字符
    let mut pre_dot_state = 0;
    for index in (start..bytes.len()).rev() {
        let byte = bytes[index];
        if is_separator(byte) {
            if !matched_separator {
                start_part = index + 1;
                break;
            }
            continue;
        }
        if end.is_none() {
            matched_separator = false;
            end = Some(index + 1);
        }
        if byte == b'.' {
            if start_dot.is_none() {
                start_dot = Some(index);
            } else if pre_dot_state != 1 {
                pre_dot_state = 1;
            }
        } else if start_dot.is_some() {
            pre_dot_state = -1;
        }
    }
    match (start_dot, end) {
        (Some(dot), Some(end))
            if pre_dot_state != 0
                && !(pre_dot_state == 1 && dot == end - 1 && dot == start_part + 1) =>
        {
            &path[dot..end]
        }
        _ => "",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn extensions_follow_node() {
        for (path, ext) in [
            ("a.png", ".png"),
            ("dir/a.b.JPG", ".JPG"),
            (".bashrc", ""),
            ("dir/.hidden.png", ".png"),
            ("noext", ""),
            ("a.", "."),
            ("..", ""),
            ("dir.d/file", ""),
            ("a.png/", ".png"),
            ("/", ""),
            ("...", "."),
        ] {
            assert_eq!(extname(path), ext, "{path}");
        }
    }

    #[test]
    fn signatures_identify_supported_formats() {
        assert_eq!(
            sniff_media_type(b"\x89PNG\r\n\x1a\nrest"),
            Some("image/png")
        );
        assert_eq!(
            sniff_media_type(&[0xff, 0xd8, 0xff, 0xe0]),
            Some("image/jpeg")
        );
        assert_eq!(sniff_media_type(b"GIF89a.."), Some("image/gif"));
        assert_eq!(
            sniff_media_type(b"RIFF\0\0\0\0WEBPVP8 "),
            Some("image/webp")
        );
        assert_eq!(sniff_media_type(b"RIFF\0\0\0\0WAVE"), None);
        assert_eq!(sniff_media_type(b"BM"), None);
    }

    #[test]
    fn fixed_rounds_ties_up_like_js() {
        assert_eq!(to_fixed2(1.125), "1.13");
        assert_eq!(to_fixed2(2.0), "2.00");
        assert_eq!(to_fixed2(4000.0 / 2364.0), "1.69");
        // 1.005 的双精度值略小于 1.005
        assert_eq!(to_fixed2(1.005), "1.00");
        assert_eq!(to_fixed2(1.995), "2.00");
    }
}
