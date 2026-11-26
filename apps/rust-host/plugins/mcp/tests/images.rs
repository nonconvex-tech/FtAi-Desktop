//! 结果里的图片交给模型，照 0.12 的 tests/mcp-client.test.ts 里图片的几条：按原顺序存成附件引用、文字在图片处断开；解不出的
//! 整批不存、逐张说明；不能交给模型（没有附件服务、路由查不到或核实不了、模型不收图）与整批存不下时全部换成说明。
//! 0.12 用记录替身代替附件服务，这里用真的：存得下要真图片，准入规则拒收的用解得出但不是图片的字节触发。

use std::sync::Arc;

use ftai_agent::attachments::AttachmentStore;
use ftai_agent::engine::CurrentModel;
use ftai_agent::registry::ToolContent;
use ftai_plugin_mcp::tools::{contains_image, image_admission, project_images};
use serde_json::{Value, json};

/// 1×1 的 PNG。
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

fn model(images: Option<bool>) -> Option<CurrentModel> {
    Some(CurrentModel {
        provider: "visual".into(),
        model: "vision".into(),
        images,
    })
}

/// 各块：图片记成 `image <媒体类型>`，文字原样。
fn blocks(content: &[ToolContent]) -> Vec<String> {
    content
        .iter()
        .map(|block| match block {
            ToolContent::Text { text } => text.clone(),
            ToolContent::Image { attachment: image } => {
                format!("image {}", image.media_type.as_str())
            }
        })
        .collect()
}

fn unavailable(media: &str, reason: &str) -> String {
    format!(
        "[image unavailable: {media}; {reason}; raw image data remains available to programmatic callers]"
    )
}

fn png(data: &str) -> Value {
    json!({ "type": "image", "mimeType": "image/png", "data": data })
}

#[tokio::test]
async fn images_become_stored_references_in_their_original_order() {
    let dir = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(dir.path());
    let content = [
        json!({ "type": "text", "text": "before" }),
        json!({ "type": "image", "mimeType": "image/png", "data": PNG, "annotations": { "audience": ["assistant"] } }),
        json!({ "type": "text", "text": "between" }),
        json!({ "type": "text", "text": "still between" }),
        png(PNG),
        json!({ "type": "text", "text": "after" }),
    ];
    assert!(contains_image(&content));
    let admission = image_admission(Some(store.clone()), model(Some(true)));
    let projected = project_images(&content, "img", admission).await;
    assert_eq!(
        blocks(&projected),
        [
            "before",
            "image image/png",
            "between\nstill between",
            "image image/png",
            "after"
        ]
    );
    // 存进了附件服务，读得出；原始的 base64 不进交给模型的内容
    for block in &projected {
        if let ToolContent::Image { attachment: image } = block {
            store.read_image(image).await.unwrap();
        }
    }
    let serialized: Vec<Value> = projected
        .iter()
        .map(|block| serde_json::to_value(block).unwrap())
        .collect();
    assert!(!json!(serialized).to_string().contains(PNG));
}

#[tokio::test]
async fn a_batch_with_an_undecodable_image_is_refused_as_a_whole() {
    let dir = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(dir.path());
    let admission = || image_admission(Some(store.clone()), model(Some(true)));
    let projected = project_images(&[png(PNG), png("AQ")], "img", admission()).await;
    assert_eq!(
        blocks(&projected),
        [
            unavailable("image/png", "another image in the same result was invalid"),
            unavailable("image/png", "the image data is not canonical base64"),
        ]
    );
    // 格式不收、base64 的别名写法
    let content = [
        json!({ "type": "image", "mimeType": "image/tiff", "data": "AQ==" }),
        png("AB=="),
        png("AQ"),
    ];
    assert_eq!(
        blocks(&project_images(&content, "img", admission()).await),
        [
            unavailable(
                "image/tiff",
                "the declared media type is not PNG, JPEG, WebP, or GIF"
            ),
            unavailable("image/png", "the image data is not canonical base64"),
            unavailable("image/png", "the image data is not canonical base64"),
        ]
    );
    // 一张都没存
    assert!(!dir.path().join("attachments").exists());
}

#[test]
fn images_reach_the_model_only_through_a_store_and_a_route_that_accepts_images() {
    let dir = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(dir.path());
    let reason = |store: Option<Arc<AttachmentStore>>, model: Option<CurrentModel>| {
        image_admission(store, model).err()
    };
    assert_eq!(
        reason(None, model(Some(true))).as_deref(),
        Some("no attachment store is mounted")
    );
    assert_eq!(
        reason(Some(store.clone()), None).as_deref(),
        Some("the current model route could not be resolved")
    );
    assert_eq!(
        reason(Some(store.clone()), model(None)).as_deref(),
        Some("the current model route could not be verified")
    );
    assert_eq!(
        reason(Some(store.clone()), model(Some(false))).as_deref(),
        Some("model \"vision\" does not declare image input")
    );
    assert_eq!(reason(Some(store), model(Some(true))), None);
}

#[tokio::test]
async fn refusals_describe_every_image_and_keep_the_text() {
    let content = [json!({ "type": "text", "text": "caption" }), png(PNG)];
    let projected = project_images(
        &content,
        "img",
        Err("no attachment store is mounted".into()),
    )
    .await;
    assert_eq!(
        blocks(&projected),
        [
            "caption".to_owned(),
            unavailable("image/png", "no attachment store is mounted")
        ]
    );
    // 准入规则拒收（解得出、但不是图片）：说明带上附件服务的原文，不说成存储故障
    let dir = tempfile::tempdir().unwrap();
    let store = AttachmentStore::new(dir.path());
    let projected = project_images(&[png("AQ==")], "img", Ok(store)).await;
    let [ToolContent::Text { text: note }] = projected.as_slice() else {
        panic!("{projected:?}")
    };
    assert!(
        note.starts_with("[image unavailable: image/png; image admission rejected the result: "),
        "{note}"
    );
    assert!(!note.contains("storage rejected"));
    // 整批存不下（附件目录的位置被一个文件占着）
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("attachments"), "").unwrap();
    let projected = project_images(&[png(PNG)], "img", Ok(AttachmentStore::new(dir.path()))).await;
    assert_eq!(
        blocks(&projected),
        [unavailable(
            "image/png",
            "durable image storage rejected the result"
        )]
    );
}
