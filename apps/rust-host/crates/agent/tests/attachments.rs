//! 附件存储（crate::attachments）：文件原样存下的布局、去重与失败时的清理，图片读出时的核对，图片的准入、规范化与请求
//! 版本。

use std::io::Cursor;

use ftai_agent::attachments::{
    AttachmentErrorCode, AttachmentStore, Dimensions, FileRef, ImageInput, ImageMediaType, ImageRef,
};
use sha2::{Digest, Sha256};

fn hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

#[tokio::test]
async fn invalid_file_references_are_refused() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let digest = hex(b"x");
    for (attachment_id, name) in [
        (format!("sha256:{digest}"), "../escape"),
        (format!("sha256:{digest}"), "a. "),
        (format!("sha256:{}", digest.to_uppercase()), "a"),
        (format!("md5:{digest}"), "a"),
    ] {
        let file = FileRef {
            attachment_id,
            name: name.into(),
            bytes: 1,
        };
        let error = store.file_host_path(&file).unwrap_err();
        assert_eq!(error.code, AttachmentErrorCode::InvalidAttachmentRef);
        assert_eq!(error.to_string(), "File attachment reference is invalid.");
    }
}

#[tokio::test]
async fn images_are_verified_when_read() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let mut png = Vec::new();
    image::RgbImage::new(3, 2)
        .write_to(&mut Cursor::new(&mut png), image::ImageFormat::Png)
        .unwrap();
    let image = ImageRef {
        attachment_id: format!("sha256:{}", hex(&png)),
        media_type: ImageMediaType::Png,
        width: 3,
        height: 2,
        bytes: png.len() as u64,
        name: Some("a.png".into()),
        original_dimensions: None,
    };
    assert_eq!(
        serde_json::to_value(&image).unwrap(),
        serde_json::json!({ "attachmentId": image.attachment_id, "mediaType": "image/png", "width": 3, "height": 2, "bytes": png.len(), "name": "a.png" })
    );
    let path = store.image_host_path(&image).unwrap();
    let digest = hex(&png);
    assert_eq!(
        path,
        home.path()
            .join("attachments/v1/objects")
            .join(&digest[..2])
            .join(&digest)
    );

    let code = |result: Result<Vec<u8>, ftai_agent::attachments::AttachmentError>| {
        let error = result.unwrap_err();
        (error.code, error.to_string())
    };
    assert_eq!(
        code(store.read_image(&image).await),
        (
            AttachmentErrorCode::AttachmentNotFound,
            "Attachment object is missing.".into()
        )
    );
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(&path, &png).unwrap();
    assert_eq!(store.read_image(&image).await.unwrap(), png);

    let mismatched = [
        ImageRef {
            width: 4,
            ..image.clone()
        },
        ImageRef {
            bytes: 1,
            ..image.clone()
        },
        ImageRef {
            media_type: ImageMediaType::Jpeg,
            ..image.clone()
        },
    ];
    for other in mismatched {
        assert_eq!(
            code(store.read_image(&other).await),
            (
                AttachmentErrorCode::AttachmentCorrupt,
                "Stored attachment metadata does not match its reference.".into()
            )
        );
    }
    let invalid = ImageRef {
        attachment_id: "sha256:abc".into(),
        ..image.clone()
    };
    assert_eq!(
        code(store.read_image(&invalid).await).0,
        AttachmentErrorCode::InvalidAttachmentRef
    );

    let mut tampered = png.clone();
    *tampered.last_mut().unwrap() ^= 0xff;
    std::fs::write(&path, &tampered).unwrap();
    assert_eq!(
        code(store.read_image(&image).await),
        (
            AttachmentErrorCode::AttachmentCorrupt,
            "Stored attachment failed integrity verification.".into()
        )
    );
}

/// 编码一张 PNG：`pixel` 给出每个像素。
fn png<P: image::Pixel<Subpixel = u8> + image::PixelWithColorType>(
    width: u32,
    height: u32,
    pixel: impl Fn(u32, u32) -> P,
) -> Vec<u8> {
    let mut data = Vec::new();
    image::ImageBuffer::from_fn(width, height, pixel)
        .write_to(&mut Cursor::new(&mut data), image::ImageFormat::Png)
        .unwrap();
    data
}

/// 压不小的 PNG（伪随机噪点）。
fn noise_png(width: u32, height: u32) -> Vec<u8> {
    png(width, height, |x, y| {
        let mut seed = (x * 7919 + y * 104_729) as u64;
        seed = seed
            .wrapping_mul(6_364_136_223_846_793_005)
            .wrapping_add(1_442_695_040_888_963_407);
        let bytes = (seed >> 24).to_le_bytes();
        image::Rgb([bytes[0], bytes[1], bytes[2]])
    })
}

/// 在 IHDR 之后插一个 tEXt 块（libvips 把 PNG 的文本块当作元数据，规范化要去掉）。
fn with_text(png: &[u8]) -> Vec<u8> {
    let body = b"Comment\0hello";
    let mut chunk = (body.len() as u32).to_be_bytes().to_vec();
    chunk.extend_from_slice(b"tEXt");
    chunk.extend_from_slice(body);
    chunk.extend_from_slice(&png_crc(b"tEXt", body).to_be_bytes());
    let end = 8 + 8 + 13 + 4;
    [&png[..end], &chunk, &png[end..]].concat()
}

/// PNG 块的 CRC（CRC-32，多项式 0xEDB88320）。
fn png_crc(kind: &[u8], body: &[u8]) -> u32 {
    let mut crc = 0xffff_ffffu32;
    for byte in kind.iter().chain(body) {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = if crc & 1 != 0 {
                (crc >> 1) ^ 0xedb8_8320
            } else {
                crc >> 1
            };
        }
    }
    !crc
}

fn input(data: Vec<u8>, media_type: &str, name: Option<&str>) -> ImageInput {
    ImageInput {
        data,
        media_type: media_type.into(),
        name: name.map(str::to_owned),
    }
}

/// 解出存下的图片：格式与尺寸。
fn decoded(data: &[u8]) -> (image::ImageFormat, u32, u32, image::ColorType) {
    let image = image::load_from_memory(data).unwrap();
    (
        image::guess_format(data).unwrap(),
        image.width(),
        image.height(),
        image.color(),
    )
}

/// 准入与规范化：干净的原样存，带元数据的重新编码（不透明的成 JPEG、透明的成 WebP），超过像素预算的按比例缩小并记下原
/// 尺寸。期望值与 0.12 对同类样本的结果相同（见报告的对照）。
#[tokio::test]
async fn images_are_admitted_and_normalized() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let clean = png(64, 48, |x, y| image::Rgb([x as u8 * 4, y as u8 * 5, 90]));
    let opaque = with_text(&clean);
    let transparent = with_text(&png(40, 30, |x, _| image::Rgba([200, 60, 30, x as u8 * 6])));
    let large = png(2049, 2049, |x, y| {
        image::Rgb([(x / 8) as u8, (y / 8) as u8, 40])
    });
    let images = store
        .save_images(vec![
            input(clean.clone(), "image/png", Some("dir/shot.png")),
            input(opaque, "image/png", None),
            input(transparent, "image/png", None),
            input(large, "image/png", None),
        ])
        .await
        .unwrap();

    // 干净的：原样存，id 是原字节的摘要
    assert_eq!(
        images[0],
        ImageRef {
            attachment_id: format!("sha256:{}", hex(&clean)),
            media_type: ImageMediaType::Png,
            width: 64,
            height: 48,
            bytes: clean.len() as u64,
            name: Some("shot.png".into()),
            original_dimensions: None,
        }
    );
    assert_eq!(store.read_image(&images[0]).await.unwrap(), clean);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(store.image_host_path(&images[0]).unwrap())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o400);
    }

    // 带元数据的：重新编码，尺寸不变
    assert_eq!(images[1].media_type, ImageMediaType::Jpeg);
    let data = store.read_image(&images[1]).await.unwrap();
    assert_eq!(
        decoded(&data),
        (image::ImageFormat::Jpeg, 64, 48, image::ColorType::Rgb8)
    );
    assert_eq!(images[2].media_type, ImageMediaType::Webp);
    let data = store.read_image(&images[2]).await.unwrap();
    assert_eq!(
        decoded(&data),
        (image::ImageFormat::WebP, 40, 30, image::ColorType::Rgba8)
    );

    // 超过 2048² 像素：缩到预算以内，引用带原尺寸
    assert_eq!((images[3].width, images[3].height), (2048, 2048));
    assert_eq!(
        images[3].original_dimensions,
        Some(Dimensions {
            width: 2049,
            height: 2049
        })
    );
    assert_eq!(
        store.read_image(&images[3]).await.unwrap().len() as u64,
        images[3].bytes
    );
}

#[tokio::test]
async fn animated_gif_and_webp_are_normalized_to_their_first_frame() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let mut gif = Vec::new();
    {
        let mut encoder = image::codecs::gif::GifEncoder::new(&mut gif);
        encoder
            .set_repeat(image::codecs::gif::Repeat::Infinite)
            .unwrap();
        for alpha in [0, 255] {
            let frame = image::RgbaImage::from_fn(4, 4, |x, y| {
                image::Rgba([255, 0, 0, if (x, y) == (0, 0) { alpha } else { 255 }])
            });
            encoder.encode_frame(image::Frame::new(frame)).unwrap();
        }
    }
    // 两帧无损 WebP：首帧左上角透明，其余为红色；第二帧全蓝且不透明。
    let webp = ftai_agent::attachments::decode_image_base64(concat!(
        "UklGRoYAAABXRUJQVlA4WAoAAAASAAAAAwAAAwAAQU5JTQYAAAAAAAAAAABBTk1GKgAA",
        "AAAAAAAAAAMAAAMAAGQAAAJWUDhMEgAAAC8DwAAQDxDzH/MfjDs8RPQ/HEFOTUYoAAAA",
        "AAAAAAAAAwAAAwAAZAAAAFZQOEwPAAAALwPAAAAHENH//gciov8BAA=="
    ))
    .unwrap();
    let images = store
        .save_images(vec![
            input(gif, "image/gif", None),
            input(webp, "image/webp", None),
        ])
        .await
        .unwrap();
    for image in images {
        assert_eq!(image.media_type, ImageMediaType::Webp);
        let data = store.read_image(&image).await.unwrap();
        let decoder = image::codecs::webp::WebPDecoder::new(Cursor::new(data)).unwrap();
        assert!(!decoder.has_animation());
        let preview = image::DynamicImage::from_decoder(decoder)
            .unwrap()
            .into_rgba8();
        assert_eq!(preview.dimensions(), (4, 4));
        assert_eq!(preview.get_pixel(0, 0)[3], 0);
        assert_eq!(preview.get_pixel(3, 0)[3], 255);
    }
}

#[tokio::test]
async fn image_admission_still_rejects_invalid_or_misdeclared_images() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    for (data, expected, detected) in [
        (
            b"not an image".to_vec(),
            AttachmentErrorCode::InvalidImage,
            None,
        ),
        (
            b"GIF89a".to_vec(),
            AttachmentErrorCode::InvalidImage,
            Some("image/gif"),
        ),
        (
            noise_png(4, 4),
            AttachmentErrorCode::ImageTypeMismatch,
            Some("image/png"),
        ),
    ] {
        let error = store
            .save_images(vec![
                input(noise_png(2, 2), "image/png", Some("ok.png")),
                input(data, "image/gif", Some("dir/sticker.gif")),
            ])
            .await
            .unwrap_err();
        assert_eq!(error.code, expected);
        let remote =
            ftai_remote::RemoteError::from(ftai_agent::uploads::AttachmentInvalid::from(error));
        assert_eq!(
            remote.details,
            Some(serde_json::json!({
                "reason": expected.as_str(),
                "image": { "name": "sticker.gif", "declared": "image/gif", "detected": detected },
            }))
        );
    }
}

#[tokio::test]
async fn request_versions_follow_the_target_of_the_caller() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let [image] = store
        .save_images(vec![input(noise_png(700, 700), "image/png", None)])
        .await
        .unwrap()
        .try_into()
        .unwrap();
    let target = |width, height, max_bytes| ftai_ext::ImageRequestTarget {
        width,
        height,
        max_bytes,
    };
    // 目标比原图大、字节也够：就是存下的字节
    let same = store
        .read_image_request_for(&image, target(4096, 4096, u64::MAX))
        .await
        .unwrap();
    assert_eq!(same.version.data, store.read_image(&image).await.unwrap());
    assert!(same.variant_id.starts_with("sha256:"));
    assert!(!same.has_alpha);
    // 按长边缩小；字节目标达不到时取质量阶梯里最小的
    let small = store
        .read_image_request_for(&image, target(70, 70, 1))
        .await
        .unwrap();
    assert_eq!((small.version.width, small.version.height), (70, 70));
    assert!(small.version.data.len() > 1);
    assert_ne!(small.variant_id, same.variant_id);
    // 同样的目标读缓存，版本 id 不变
    let again = store
        .read_image_request_for(&image, target(70, 70, 1))
        .await
        .unwrap();
    assert_eq!(again.variant_id, small.variant_id);
    assert_eq!(again.version.data, small.version.data);
    for invalid in [target(0, 1, 1), target(1, 0, 1), target(1, 1, 0)] {
        assert_eq!(
            store
                .read_image_request_for(&image, invalid)
                .await
                .unwrap_err()
                .code,
            AttachmentErrorCode::InvalidAttachmentRef
        );
    }
}

#[tokio::test]
async fn validating_an_image_stores_nothing() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    store
        .validate_image(input(noise_png(10, 10), "image/png", None))
        .await
        .unwrap();
    assert!(!home.path().join("attachments").exists());
    assert_eq!(
        store
            .validate_image(input(b"not an image".to_vec(), "image/png", None))
            .await
            .unwrap_err()
            .code,
        AttachmentErrorCode::InvalidImage
    );
}

#[tokio::test]
async fn files_are_read_back_in_chunks() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let content = vec![7u8; ftai_agent::attachments::FILE_CHUNK_BYTES as usize + 10];
    let file = store
        .save_file(content.clone(), Some("big.bin"))
        .await
        .unwrap();
    let first = store.read_file_chunk(&file, 0).await.unwrap();
    assert_eq!(
        first.len() as u64,
        ftai_agent::attachments::FILE_CHUNK_BYTES
    );
    let rest = store
        .read_file_chunk(&file, first.len() as u64)
        .await
        .unwrap();
    assert_eq!(rest.len(), 10);
    assert!(
        store
            .read_file_chunk(&file, content.len() as u64)
            .await
            .unwrap()
            .is_empty()
    );
    let other = FileRef {
        attachment_id: format!("sha256:{}", "0".repeat(64)),
        ..file.clone()
    };
    assert_eq!(
        store.read_file_chunk(&other, 0).await.unwrap_err().code,
        AttachmentErrorCode::AttachmentNotFound
    );
    let escape = FileRef {
        name: "../escape".into(),
        ..file
    };
    assert_eq!(
        store.read_file_chunk(&escape, 0).await.unwrap_err().code,
        AttachmentErrorCode::InvalidAttachmentRef
    );
}
