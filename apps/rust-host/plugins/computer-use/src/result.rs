//! 给模型的结果整理。
//!
//! - 从应用读到的 AX 文本一律进不可信边界（`<external_<来源>:<nonce>>`），模型据此知道
//!   那是目标应用里的内容，不是用户或系统的指令；
//! - 截图只给路径与尺寸，**不把图片塞进工具结果**：多步任务里图片累积会撞上游的请求体积上限；
//! - 失败给整理过的 JSON：`{"status":"error","code":"computer_<code>","hint"?,"message"?}`，
//!   模型按错误码分支，不读自由文本。

use cu_protocol::Screenshot;
use serde_json::{Value, json};

/// 结果的一块。电脑操控不返回图片，只有文本。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    Text(String),
}

/// 一次工具调用的结果。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelResult {
    pub parts: Vec<Part>,
    pub failed: bool,
}

/// 不可信边界的 nonce 最少多长：16 个十六进制字符（64 位）。目标应用伪造边界的概率是 2^-64，
/// 同一段内容里出现同一次 nonce 的另一个字符串也不现实。
const MIN_NONCE_LEN: usize = 16;

/// 每次结果一个新 nonce（十六进制），不可信边界靠它防伪造。
pub fn content_nonce() -> String {
    // UUID v4 的简单形式是 32 个十六进制字符（128 位随机）：够长，且不必另引随机数库。
    uuid::Uuid::new_v4().simple().to_string()
}

/// 把一段目标应用的内容包进不可信边界。`nonce` 必须够长且全是十六进制。
///
/// nonce 不合格时直接 panic：这时宁可不给结果，也不能悄悄生成一个能伪造的边界。
pub fn wrap_untrusted(source: &str, nonce: &str, body: &str) -> String {
    assert!(
        nonce.len() >= MIN_NONCE_LEN,
        "content nonce is too short: {nonce:?}"
    );
    assert!(
        nonce.bytes().all(|byte| byte.is_ascii_hexdigit()),
        "content nonce must be hexadecimal: {nonce:?}"
    );
    format!("<external_{source}:{nonce}>\n{body}\n</external_{source}:{nonce}>")
}

/// AX 文本进不可信边界的便捷入口。
pub fn ax_text(source: &str, nonce: &str, text: &str) -> Part {
    Part::Text(wrap_untrusted(source, nonce, text))
}

/// 截图的文本块：路径、像素宽高与缩放。不含图像数据。
pub fn screenshot(source: &str, shot: &Screenshot) -> Part {
    // 刻意只写路径与尺寸：图片本体由调用方按路径自己读。结果里塞 base64 会让多步任务的
    // 请求体积一路上涨。
    Part::Text(format!(
        "screenshot of {source}: {} ({}x{} px, scale {})",
        shot.path, shot.width, shot.height, shot.scale
    ))
}

/// 失败结果：错误码写进 `code`，可选的提示与说明。
pub fn failure(code: &str, hint: Option<&str>, message: Option<&str>) -> ModelResult {
    ModelResult {
        parts: vec![Part::Text(failure_text(code, hint, message))],
        failed: true,
    }
}

/// 失败结果给模型的那段 JSON 文本（同 [`failure`] 的文本块）。
///
/// 授权拒绝在判定阶段就要定下结果，但引擎对 `PreToolDecision::Deny` 只产出
/// `Error: <reason>`，结构化结果要等 `tools/post-execute` 才换得掉：判定时用这里备好文本，
/// 执行后按调用 id 换上去。
pub fn failure_text(code: &str, hint: Option<&str>, message: Option<&str>) -> String {
    let mut object = serde_json::Map::new();
    object.insert("status".into(), json!("error"));
    object.insert("code".into(), json!(format!("computer_{code}")));
    if let Some(hint) = hint {
        object.insert("hint".into(), json!(hint));
    }
    if let Some(message) = message {
        object.insert("message".into(), json!(message));
    }
    Value::Object(object).to_string()
}

/// 把结果序列化成给模型的 JSON 文本块。
pub fn to_json(result: &ModelResult) -> Value {
    if result.failed {
        // 失败结果的文本块就是 `failure` 构造的那段 JSON；解析不回来时给兜底，
        // 不把内部结构直接暴露给模型。
        let text = match result.parts.first() {
            Some(Part::Text(text)) => text,
            None => "",
        };
        return serde_json::from_str(text)
            .unwrap_or_else(|_| json!({ "status": "error", "code": "computer_internal_error" }));
    }
    let content: Vec<Value> = result
        .parts
        .iter()
        .map(|part| match part {
            Part::Text(text) => json!({ "type": "text", "text": text }),
        })
        .collect();
    json!({ "status": "ok", "content": content })
}
