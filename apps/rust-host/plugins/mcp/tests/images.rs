//! 结果里的图片交给模型，照 0.12 的 tests/mcp-client.test.ts 里图片的几条：按原顺序存成附件引用、文字在图片处断开；解不出的
//! 整批不存、逐张说明；不能交给模型（没有附件服务、路由查不到或核实不了、模型不收图）与整批存不下时全部换成说明。
//! 0.12 用记录替身代替附件服务，这里用真的：存得下要真图片，准入规则拒收的用解得出但不是图片的字节触发。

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
