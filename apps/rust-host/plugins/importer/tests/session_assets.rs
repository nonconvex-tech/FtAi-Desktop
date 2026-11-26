//! 旧版的用户图片，由 0.12 的 `session-assets.test.ts` 翻译：读带中文与空格的本机路径与 file URL，存成持久的图片引用，原来的临时
//! 文件没了照样读得出；不出网、不读相对路径，坏图保留旧内容记录、不造图片引用。附件存储用真的。

use ftai_agent::attachments::{AttachmentStore, ImageRef};
use ftai_plugin_importer::legacy_files::LegacyFiles;
use ftai_plugin_importer::session_assets::save_session_assets;
use ftai_plugin_importer::session_log::{
    HistoryModel, SessionLogInput, attachment_key, build_session_log,
};
use ftai_plugin_importer::session_tools::NATIVE_COMMAND_TOOL;
use serde_json::{Value, json};

/// 1×1 的 PNG。
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn png() -> Vec<u8> {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD
        .decode(PNG)
        .unwrap()
}

fn image(id: &str, path: &str, name: &str) -> Value {
    json!({ "id": id, "kind": "image", "path": path, "name": name, "mimeType": "image/png", "createdAt": 1 })
}

#[tokio::test]
async fn local_paths_and_file_urls_become_lasting_image_references() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let home = root.join(".ftai");
    std::fs::create_dir(&home).unwrap();
    let path = root.join("截图 图片.png");
    std::fs::write(&path, png()).unwrap();
    let store = AttachmentStore::new(&root.join("host"));
    let legacy = LegacyFiles::new(&home, None);
    let name = "截图 图片.png";
    let message = json!({
        "id": "u1", "sessionId": "s1", "role": "user", "content": "图里有什么", "createdAt": 1,
        "attachments": [
            image("img0", path.to_str().unwrap(), name),
            image("img1", url::Url::from_file_path(&path).unwrap().as_str(), name),
            image("img2", root.join("missing.png").to_str().unwrap(), name),
        ],
    });
    let messages = [message];
    let assets = save_session_assets(&messages, &legacy, &store)
        .await
        .unwrap();
    let first = &assets.user_images[&attachment_key("u1", "img0")];
    assert_eq!(
        (&first["width"], &first["height"], &first["mediaType"]),
        (&json!(1), &json!(1), &json!("image/png"))
    );
    assert_eq!(
        assets.user_images[&attachment_key("u1", "img1")]["attachmentId"],
        first["attachmentId"]
    );
    assert!(
        !assets
            .user_images
            .contains_key(&attachment_key("u1", "img2"))
    );

    let log = build_session_log(&SessionLogInput {
        id: "import-s1",
        created_at: 1,
        cwd: root.to_str().unwrap(),
        working_directory: None,
        title: "图片",
        messages: &messages,
        model: &HistoryModel {
            provider: "p".into(),
            model: "m".into(),
        },
        origin: json!({ "importer": 2, "sessionId": "s1", "source": "cache" }),
        assets: &assets,
        child: &|_| None,
        subagent: None,
        settings: &[],
        command_tool: NATIVE_COMMAND_TOOL,
    });
    let input = log
        .events
        .iter()
        .find(|event| event.kind == "user/message")
        .unwrap();
    let kinds: Vec<&Value> = input.data["content"]
        .as_array()
        .unwrap()
        .iter()
        .map(|block| &block["type"])
        .collect();
    assert_eq!(kinds, [&json!("text"), &json!("image"), &json!("image")]);

    // 原来的文件没了，附件存储里的照样读得出（读的时候核对摘要与文件头）
    std::fs::remove_file(&path).unwrap();
    let reference: ImageRef = serde_json::from_value(first.clone()).unwrap();
    store.read_image(&reference).await.unwrap();
}

#[tokio::test]
async fn urls_relative_paths_and_broken_images_are_not_imported() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let legacy = LegacyFiles::new(root, None);
    assert_eq!(
        legacy
            .read_image_attachment("https://example.invalid/image.png")
            .await
            .unwrap(),
        None
    );
    assert_eq!(
        legacy.read_image_attachment("relative.png").await.unwrap(),
        None
    );
    let path = root.join("broken.png");
    std::fs::write(&path, "not an image").unwrap();
    let store = AttachmentStore::new(&root.join("host"));
    let message = json!({
        "id": "u", "sessionId": "s", "role": "user", "content": "", "createdAt": 1,
        "attachments": [{ "id": "bad", "kind": "image", "path": path, "name": "broken.png", "createdAt": 1 }],
    });
    let assets = save_session_assets(&[message], &legacy, &store)
        .await
        .unwrap();
    assert!(assets.user_images.is_empty());
}
