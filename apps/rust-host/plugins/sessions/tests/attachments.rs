//! 暂存附件与定位文件附件（`ftaiSessions.stageAttachments`、`ftaiSessions.fileAttachmentPath`），由 0.12 的
//! `sessions.test.ts` 翻译：图片读成图片内容块、文件换成这个会话的收据，按入参顺序；先核对全部附件，读不了、是目录、单张图片
//! 或文件合计超限时一个都不暂存；会话不在时文件上传的错误原样交给界面。
//! 0.12 用替身记下上传了什么，这里用真的附件库：同样的内容只存一份，按内容找回副本核对。

mod common;

use std::path::Path;

use common::{call, host, session};
use ftai_agent::attachments::{
    ATTACHMENTS, AttachmentStore, FileRef, ImageInput, decode_image_base64,
};
use serde_json::{Value, json};

fn attachment(kind: &str, path: &Path, name: &str) -> Value {
    json!({ "kind": kind, "path": path, "name": name })
}

fn stage(attachments: Vec<Value>) -> Value {
    json!({ "sessionId": "s1", "attachments": attachments })
}

/// 附件库里这份内容的副本（同样的内容存过就是同一份）。
async fn stored(store: &AttachmentStore, bytes: &[u8], name: &str) -> FileRef {
    store.save_file(bytes.to_vec(), Some(name)).await.unwrap()
}

#[tokio::test]
async fn images_become_image_parts_and_files_become_local_path_refs_without_copying() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    drop(session(&home, "s1", &home));
    let (notes, report) = (home.join("notes.txt"), home.join("report.md"));
    std::fs::write(&notes, "hello").unwrap();
    std::fs::write(&report, "# report").unwrap();
    // 名字为空时取文件名；0.12 不认的图片格式（BMP）按普通文件发
    let bmp = home.join("old.bmp");
    std::fs::write(&bmp, "BM").unwrap();
    // 扩展名不分大小写
    let png = home.join("shot.PNG");
    std::fs::write(&png, [0x89, 0x50, 0x4e, 0x47]).unwrap();
    let (app, remote) = host(&home).await;

    let staged = call(
        &remote,
        "ftaiSessions.stageAttachments",
        stage(vec![
            attachment("file", &notes, "notes.txt"),
            attachment("image", &png, "shot.png"),
            attachment("file", &report, ""),
            attachment("image", &bmp, "old.bmp"),
        ]),
    )
    .await
    .unwrap();
    assert_eq!(
        staged,
        json!([
            { "type": "localFile", "path": notes, "name": "notes.txt" },
            { "type": "image", "mediaType": "image/png", "data": "iVBORw==", "name": "shot.png" },
            { "type": "localFile", "path": report, "name": "report.md" },
            { "type": "localFile", "path": bmp, "name": "old.bmp" },
        ])
    );

    // 本地普通文件不再拷贝进附件库
    let store = app.context().get(ATTACHMENTS).unwrap();
    let probe = stored(
        &AttachmentStore::new(&home.join("probe")),
        b"hello",
        "notes.txt",
    )
    .await;
    assert!(!store.file_host_path(&probe).unwrap().exists());

    // 历史存盘副本仍可通过 fileAttachmentPath 找回
    let saved = stored(&store, b"legacy", "legacy.txt").await;
    let path = call(
        &remote,
        "ftaiSessions.fileAttachmentPath",
        json!({ "attachmentId": saved.attachment_id, "name": "legacy.txt" }),
    )
    .await
    .unwrap();
    assert_eq!(path, json!(store.file_host_path(&saved).unwrap()));
    assert_eq!(std::fs::read(path.as_str().unwrap()).unwrap(), b"legacy");
}

#[tokio::test]
async fn gif_and_webp_images_are_staged_with_their_encoded_format() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    let (app, remote) = host(&home).await;
    let store = app.context().get(ATTACHMENTS).unwrap();
    // 同一张纯色图分别存成 GIF87a 和 WebP，模拟导出时统一使用 .gif 后缀的表情包。
    let gif = "R0lGODdhBAAEAIEAAACAAAAAAAAAAAAAACwAAAAABAAEAAAICQABCBxIsCCAgAA7";
    let webp = "UklGRhwAAABXRUJQVlA4TA8AAAAvA8AAAAdQwIj+ByKi/wEA";
    for (name, media_type, encoded) in [
        ("sticker.gif", "image/gif", gif),
        ("sticker.WEBP", "image/webp", webp),
        ("sticker.gif", "image/webp", webp),
        ("sticker.webp", "image/gif", gif),
    ] {
        let path = home.join(name);
        std::fs::write(&path, decode_image_base64(encoded).unwrap()).unwrap();
        let staged = call(
            &remote,
            "ftaiSessions.stageAttachments",
            stage(vec![attachment("image", &path, name)]),
        )
        .await
        .unwrap();
        let part = &staged[0];
        store
            .validate_image(ImageInput {
                data: decode_image_base64(part["data"].as_str().unwrap()).unwrap(),
                media_type: part["mediaType"].as_str().unwrap().to_owned(),
                name: None,
            })
            .await
            .unwrap();
        assert_eq!(part["mediaType"], media_type);
        assert_eq!(part["name"], name);
        assert_eq!(part["data"], encoded);
    }
}

#[tokio::test]
async fn nothing_is_staged_when_an_attachment_is_missing_a_directory_or_too_large() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    drop(session(&home, "s1", &home));
    let notes = home.join("notes.txt");
    std::fs::write(&notes, "hello").unwrap();
    let (app, remote) = host(&home).await;

    let refused = |attachments: Vec<Value>| {
        let remote = remote.clone();
        async move {
            call(&remote, "ftaiSessions.stageAttachments", stage(attachments))
                .await
                .unwrap_err()
        }
    };
    // 不在：按界面给的名字报
    let error = refused(vec![
        attachment("file", &notes, "notes.txt"),
        attachment("file", &home.join("gone.txt"), "gone.txt"),
    ])
    .await;
    assert_eq!(error["code"], "ftai-sessions/attachment-unreadable");
    assert_eq!(error["details"], json!({ "name": "gone.txt" }));
    // 目录
    let error = refused(vec![attachment("file", &home, "folder")]).await;
    assert_eq!(error["code"], "ftai-sessions/attachment-unreadable");
    // 本地超大普通文件（超过旧版 64 MiB）直接放行，不拷贝也不拒发
    let big = home.join("big.tar.gz");
    std::fs::File::create(&big)
        .unwrap()
        .set_len(80 * 1024 * 1024)
        .unwrap();
    let staged_big = call(
        &remote,
        "ftaiSessions.stageAttachments",
        stage(vec![attachment("file", &big, "big.tar.gz")]),
    )
    .await
    .unwrap();
    assert_eq!(
        staged_big,
        json!([{ "type": "localFile", "path": big, "name": "big.tar.gz" }])
    );
    // 单张图片超过附件库的上限（20 MiB），读之前就拒
    let large = home.join("large.png");
    std::fs::File::create(&large)
        .unwrap()
        .set_len(20 * 1024 * 1024 + 1)
        .unwrap();
    let error = refused(vec![
        attachment("file", &notes, "notes.txt"),
        attachment("image", &large, "large.png"),
    ])
    .await;
    assert_eq!(error["code"], "ftai-sessions/image-too-large");
    assert_eq!(
        error["details"],
        json!({ "name": "large.png", "limitBytes": 20 * 1024 * 1024 })
    );

    // 会话不在：文件上传的错误原样交给界面
    let error = call(
        &remote,
        "ftaiSessions.stageAttachments",
        json!({ "sessionId": "nobody", "attachments": [attachment("file", &notes, "notes.txt")] }),
    )
    .await
    .unwrap_err();
    assert_eq!(error["code"], "session_not_found");

    // 排在前面、读得了的那个也没有存：同样的内容在附件库里的位置上没有文件（另起一个附件库算出它的位置）
    let probe = stored(
        &AttachmentStore::new(&home.join("probe")),
        b"hello",
        "notes.txt",
    )
    .await;
    let store = app.context().get(ATTACHMENTS).unwrap();
    assert!(!store.file_host_path(&probe).unwrap().exists());
}

#[tokio::test]
async fn a_reference_the_store_rejects_is_reported_by_name() {
    let dir = tempfile::tempdir().unwrap();
    let home = dunce::canonicalize(dir.path()).unwrap();
    let (_app, remote) = host(&home).await;
    let error = call(
        &remote,
        "ftaiSessions.fileAttachmentPath",
        json!({ "attachmentId": "sha256:abc", "name": "notes.txt" }),
    )
    .await
    .unwrap_err();
    assert_eq!(error["code"], "ftai-sessions/attachment-unreadable");
    assert_eq!(error["details"], json!({ "name": "notes.txt" }));
}
