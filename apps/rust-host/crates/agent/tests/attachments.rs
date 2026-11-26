//! 附件存储（crate::attachments）：文件原样存下的布局、去重与失败时的清理，图片读出时的核对，图片的准入、规范化与请求
//! 版本。

use std::io::Cursor;
use std::path::Path;

use ftai_agent::attachments::{
    AttachmentErrorCode, AttachmentStore, Dimensions, FileRef, ImageInput, ImageMediaType, ImageRef,
};
use futures::StreamExt;
use sha2::{Digest, Sha256};

fn hex(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

fn leftovers(home: &Path) -> usize {
    std::fs::read_dir(home.join("attachments/v1/tmp"))
        .map(|entries| entries.count())
        .unwrap_or(0)
}

#[tokio::test]
async fn files_are_stored_verbatim_under_their_name() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let file = store
        .save_file(b"hello\n".to_vec(), Some("C:\\Users\\a\\报告?.txt"))
        .await
        .unwrap();
    let digest = hex(b"hello\n");
    assert_eq!(
        serde_json::to_string(&file).unwrap(),
        format!(r#"{{"attachmentId":"sha256:{digest}","name":"报告_.txt","bytes":6}}"#)
    );
    let path = store.file_host_path(&file).unwrap();
    assert_eq!(
        path,
        home.path()
            .join("attachments/v1/files")
            .join(&digest[..2])
            .join(&digest)
            .join("报告_.txt")
    );
    assert_eq!(std::fs::read(&path).unwrap(), b"hello\n");
    let object = home
        .path()
        .join("attachments/v1/file-objects")
        .join(&digest[..2])
        .join(&digest);
    assert_eq!(std::fs::read(&object).unwrap(), b"hello\n");
    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&object), 0o400);
        assert_eq!(mode(path.parent().unwrap()), 0o700);
        assert_eq!(mode(home.path()), 0o700);
        // 叶子名是同一个对象的硬链接
        assert_eq!(std::fs::metadata(&object).unwrap().nlink(), 2);
    }
    assert_eq!(leftovers(home.path()), 0);

    // 同样的内容再存一次、换个名字存：引用照旧给出，对象只有一份
    assert_eq!(
        store
            .save_file(b"hello\n".to_vec(), Some("C:\\Users\\a\\报告?.txt"))
            .await
            .unwrap(),
        file
    );
    let copy = store
        .save_file(b"hello\n".to_vec(), Some("copy.txt"))
        .await
        .unwrap();
    assert_eq!(copy.attachment_id, file.attachment_id);
    assert_eq!(
        std::fs::read(store.file_host_path(&copy).unwrap()).unwrap(),
        b"hello\n"
    );

    // 分块存：没有名字时叫 file，空文件也是一个对象
    let chunks = futures::stream::iter(
        [b"hel".to_vec(), Vec::new(), b"lo\n".to_vec()].map(Ok::<_, std::io::Error>),
    );
    let streamed = store.save_file_stream(chunks, None).await.unwrap();
    assert_eq!(
        (
            streamed.attachment_id.as_str(),
            streamed.name.as_str(),
            streamed.bytes
        ),
        (file.attachment_id.as_str(), "file", 6)
    );
    let empty = store.save_file(Vec::new(), Some("empty")).await.unwrap();
    assert_eq!(empty.bytes, 0);
    assert_eq!(
        std::fs::read(store.file_host_path(&empty).unwrap()).unwrap(),
        b""
    );
}

#[tokio::test]
async fn failed_or_dropped_saves_leave_nothing_behind() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let chunks = futures::stream::iter([
        Ok(b"partial".to_vec()),
        Err(std::io::Error::other("upload broke")),
    ]);
    let error = store
        .save_file_stream(chunks, Some("a.txt"))
        .await
        .unwrap_err();
    assert_eq!(error.code, AttachmentErrorCode::AttachmentWriteFailed);
    assert_eq!(error.to_string(), "Unable to persist attachment.");
    assert_eq!(leftovers(home.path()), 0);

    // 来源一直不结束时丢掉 future：暂存文件随之删掉
    let chunks = futures::stream::iter([Ok::<_, std::io::Error>(b"partial".to_vec())])
        .chain(futures::stream::pending());
    let save = store.save_file_stream(chunks, Some("a.txt"));
    assert!(
        tokio::time::timeout(std::time::Duration::from_millis(200), save)
            .await
            .is_err()
    );
    assert_eq!(leftovers(home.path()), 0);
    assert!(!home.path().join("attachments/v1/file-objects").exists());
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

/// 准入失败的错误码同 0.12；整批里有一张不行就一张都不写。
#[tokio::test]
async fn image_admission_reports_0_12_error_codes() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let clean = png(8, 8, |_, _| image::Rgb([1, 2, 3]));
    let code = |result: Result<Vec<ImageRef>, ftai_agent::attachments::AttachmentError>| {
        result.unwrap_err().code
    };
    let one = |data: Vec<u8>, media_type: &str| {
        vec![
            input(clean.clone(), "image/png", None),
            input(data, media_type, None),
        ]
    };

    let many = (0..21)
        .map(|_| input(clean.clone(), "image/png", None))
        .collect();
    assert_eq!(
        code(store.save_images(many).await),
        AttachmentErrorCode::TooManyImages
    );
    let error = store
        .save_images(one(clean.clone(), "image/bmp"))
        .await
        .unwrap_err();
    assert_eq!(error.code, AttachmentErrorCode::UnsupportedImageType);
    assert_eq!(
        error.to_string(),
        "Image type image/bmp is not accepted by this deployment."
    );
    assert_eq!(
        code(store.save_images(one(Vec::new(), "image/png")).await),
        AttachmentErrorCode::InvalidImage
    );
    assert_eq!(
        code(
            store
                .save_images(one(b"not an image".to_vec(), "image/png"))
                .await
        ),
        AttachmentErrorCode::InvalidImage
    );
    assert_eq!(
        code(store.save_images(one(clean.clone(), "image/jpeg")).await),
        AttachmentErrorCode::ImageTypeMismatch
    );
    let truncated = clean[..clean.len() - 20].to_vec();
    assert_eq!(
        code(store.save_images(one(truncated, "image/png")).await),
        AttachmentErrorCode::InvalidImage
    );
    let wide = png(8193, 1, |_, _| image::Rgb([0, 0, 0]));
    assert_eq!(
        code(store.save_images(one(wide, "image/png")).await),
        AttachmentErrorCode::ImageDimensionTooLarge
    );
    assert!(!home.path().join("attachments/v1/objects").exists());

    assert_eq!(
        ftai_agent::attachments::decode_image_base64("not base64!")
            .unwrap_err()
            .code,
        AttachmentErrorCode::InvalidImageBase64
    );
}

/// 超过 1 MiB 的图片发给模型前重新编码到 1 MiB 以内，结果缓存在 0.12 同一个位置，第二次直接读缓存。
#[tokio::test]
async fn request_versions_are_encoded_once_and_cached() {
    let home = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(home.path());
    let noise = noise_png(700, 700);
    assert!(noise.len() > 1024 * 1024);
    let [image] = store
        .save_images(vec![input(noise.clone(), "image/png", None)])
        .await
        .unwrap()
        .try_into()
        .unwrap();
    // 干净且不超过 4 MiB：存的是原图
    assert_eq!(image.bytes, noise.len() as u64);
    let first = store.read_image_request(&image).await.unwrap();
    assert_eq!(first.media_type, ImageMediaType::Jpeg);
    assert_eq!((first.width, first.height), (700, 700));
    assert!(first.data.len() <= 1024 * 1024);
    let cached: Vec<_> = walk(&home.path().join("cache/attachments/request-images"));
    assert_eq!(cached.len(), 1);
    assert_eq!(std::fs::read(&cached[0]).unwrap(), first.data);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&cached[0]).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // 第二次读缓存：把缓存换成另一张合格的图，读到的就是它
    let other = {
        let mut data = Vec::new();
        image::RgbImage::new(10, 10)
            .write_to(&mut Cursor::new(&mut data), image::ImageFormat::Jpeg)
            .unwrap();
        data
    };
    std::fs::write(&cached[0], &other).unwrap();
    assert_eq!(store.read_image_request(&image).await.unwrap().data, other);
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

fn walk(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut files = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap().flatten() {
        if entry.path().is_dir() {
            files.extend(walk(&entry.path()));
        } else {
            files.push(entry.path());
        }
    }
    files
}
