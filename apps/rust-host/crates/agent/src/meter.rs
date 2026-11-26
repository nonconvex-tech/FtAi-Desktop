//! 上下文用量的计量（0.12 的 `token-meter` 的 `measure`），压缩据此判断压力、挑逐字保留的尾部、核对摘要是否更短。
//!
//! 每个模型可见的节点按固定密度估算：4 个字符一个 token（字符按 JS 的 UTF-16 单元计），每块再加 4 个 token 的结构开销；
//! 工具定义按最后一个请求头估算。最近一次带用量的回复是基线：此后日志里的请求头没变时，用服务端报的用量加上那之后
//! 节点的估算增量，否则整个重新估算。
//!
//! 附件：文件按发给模型的句柄文本计价（0.12 的 fileRequestText）。图片在 0.12 的路由（pi-ai）上没有定价，按引用的 JSON
//! 估算，卸载的标记不影响；路由给这个模型声明了图片定价时（只有 TS 插件的路由会声明）按它算（0.12 的 priceSurface）。所以每个节点有
//! 两个估算：启发式的（`heuristic_tokens`，记进压缩事件）与按请求计价的（`tokens`，判断压力、挑保留的尾部、核对摘要是否更短）。

use std::collections::{BTreeSet, HashMap};

use ftai_ext::LlmImageRequestPricing;
use ftai_llm::routes::ModelRoutes;
use ftai_session::{Event, SurfaceOp};
use serde_json::Value;

use crate::attachments::request::{
    file_handle_text, image_handle_text, offloaded_image_text, text_only_image_text,
};
use crate::attachments::{AttachmentStore, FileRef, ImageRef};
use crate::context::{derived_message, harness_message, offload_marks};

/// 文本密度：4 个字符一个 token。
const CHARS_PER_TOKEN: u64 = 4;
/// 每块的结构开销（JSON 外壳与类型标记）。
const BLOCK_OVERHEAD: u64 = 4;

/// JS 字符串的 `length`（UTF-16 单元数）。
pub fn js_len(text: &str) -> u64 {
    text.encode_utf16().count() as u64
}

fn per_token(chars: u64) -> u64 {
    chars.div_ceil(CHARS_PER_TOKEN)
}

/// `JSON.stringify(value).length`：键序与数字写法不影响长度以外的部分，转义规则与 serde_json 相同。
fn json_len(value: &Value) -> u64 {
    js_len(&value.to_string())
}

/// 文本、推理与工具调用以外的块按 JSON 估算；图片去掉卸载标记再算（0.12 的 estimateStructuralBlock）。
fn estimate_structural(block: &Value) -> u64 {
    let mut reference = block.clone();
    if block["type"] == "image"
        && let Some(object) = reference.as_object_mut()
    {
        object.remove("offloaded");
    }
    BLOCK_OVERHEAD + per_token(json_len(&reference))
}

/// 内容块的估算（0.12 的 estimateContent）。
pub fn estimate_content(blocks: &[Value]) -> u64 {
    blocks
        .iter()
        .map(|block| {
            let text = |key: &str| js_len(block[key].as_str().unwrap_or_default());
            match block["type"].as_str() {
                Some("text" | "reasoning") => per_token(text("text")) + BLOCK_OVERHEAD,
                Some("tool-call") => {
                    per_token(text("name")) + per_token(text("arguments")) + BLOCK_OVERHEAD
                }
                _ => estimate_structural(block),
            }
        })
        .sum()
}

fn content(message: &Value) -> &[Value] {
    message["content"].as_array().map_or(&[], Vec::as_slice)
}

/// 一条模型可见消息的估算（0.12 的 estimateMessage）：系统提示按纯文本加角色开销，不算每块的开销；其余是内容加 4。
pub fn estimate_message(message: &Value) -> u64 {
    let blocks = content(message);
    if message["role"] == "system" {
        if blocks.is_empty() {
            return 0;
        }
        let chars: u64 = blocks
            .iter()
            .map(|block| match block["text"].as_str() {
                Some(text) if block["type"] == "text" => js_len(text),
                _ => json_len(block),
            })
            .sum();
        return per_token(chars) + 4;
    }
    estimate_content(blocks) + 4
}

/// 请求头里工具定义的估算（0.12 的 estimateToolsTokens）。
fn estimate_tools(header: Option<&Value>) -> u64 {
    match header.and_then(|header| header["tools"].as_array()) {
        Some(tools) if !tools.is_empty() => {
            per_token(js_len(&Value::Array(tools.clone()).to_string())) + BLOCK_OVERHEAD
        }
        _ => 0,
    }
}

/// 请求头的规范形（0.12 的 `session` 的 canonicalHeader）：config、显式声明的适配器默认值、非空的工具。
pub fn canonical_header(header: &Value) -> Value {
    let mut canonical = serde_json::json!({ "config": header["config"] });
    let defaults = &header["adapterDefaults"];
    if defaults["reasoningEffort"] == true || defaults["maxTokens"] == true {
        canonical["adapterDefaults"] = defaults.clone();
    }
    if header["tools"]
        .as_array()
        .is_some_and(|tools| !tools.is_empty())
    {
        canonical["tools"] = header["tools"].clone();
    }
    canonical
}

/// 两个规范的请求头是否相同（0.12 的 `session` 的 headerEquals）：工具按顺序比 JSON 文本，键序不同也算不同。
fn header_equals(a: &Value, b: &Value) -> bool {
    let tools = |header: &Value| {
        header["tools"]
            .as_array()
            .map(|tools| tools.iter().map(Value::to_string).collect::<Vec<_>>())
            .unwrap_or_default()
    };
    a["config"] == b["config"]
        && a["adapterDefaults"]["reasoningEffort"] == b["adapterDefaults"]["reasoningEffort"]
        && a["adapterDefaults"]["maxTokens"] == b["adapterDefaults"]["maxTokens"]
        && tools(a) == tools(b)
}

/// 日志里最后一个请求头的规范形。
pub fn latest_header(events: &[Event]) -> Option<Value> {
    events
        .iter()
        .rev()
        .find(|event| event.kind == "request/header")
        .map(|event| canonical_header(&event.data["header"]))
}

/// 拼回中的一块（0.12 的 `llm` 的 BlockAssembler 的 partial）。
#[derive(Default)]
struct Partial {
    kind: String,
    text: String,
    id: Option<String>,
    name: Option<String>,
    arguments: String,
    block: Option<Value>,
}

impl Partial {
    fn delta(&mut self, text: &str) {
        if self.block.is_none() {
            self.text += text;
        }
    }

    fn call_delta(&mut self, id: &Value, name: &Value, arguments: &str) {
        if self.block.is_none() {
            self.id = id.as_str().map(str::to_owned);
            if let Some(name) = name.as_str().filter(|name| !name.is_empty()) {
                self.name = Some(name.to_owned());
            }
            self.arguments += arguments;
        }
    }

    fn assemble(&self, index: u64) -> Value {
        if let Some(block) = &self.block {
            return block.clone();
        }
        match self.kind.as_str() {
            "tool-call" => serde_json::json!({
                "type": "tool-call",
                "id": self.id.clone().unwrap_or_else(|| format!("call-{index}")),
                "name": self.name.clone().unwrap_or_default(),
                "arguments": self.arguments,
            }),
            kind => serde_json::json!({ "type": kind, "text": self.text }),
        }
    }
}

/// 回复的流式记录拼回的块（0.12 的 `llm` 的 assembleAssistantStream）：按首次出现的块序号，有定稿的取定稿，否则用增量拼；
/// 到了输出上限时去掉工具调用。0.12 的回复带着完整的流，Rust 写的为空。
fn stream_blocks(stream: &Value) -> Vec<Value> {
    let mut order: Vec<u64> = Vec::new();
    let mut partials: std::collections::HashMap<u64, Partial> = Default::default();
    let mut truncated = false;
    fn ensure<'a>(
        order: &mut Vec<u64>,
        partials: &'a mut std::collections::HashMap<u64, Partial>,
        index: u64,
        kind: &str,
    ) -> &'a mut Partial {
        partials.entry(index).or_insert_with(|| {
            order.push(index);
            Partial {
                kind: kind.to_owned(),
                ..Partial::default()
            }
        })
    }
    let joined = |record: &Value, key: &str| -> String {
        record[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect()
    };
    for record in stream.as_array().into_iter().flatten() {
        let index = record["index"].as_u64().unwrap_or_default();
        match record["type"].as_str() {
            Some("text-chunks") => {
                ensure(&mut order, &mut partials, index, "text").delta(&joined(record, "texts"))
            }
            Some("reasoning-chunks") => ensure(&mut order, &mut partials, index, "reasoning")
                .delta(&joined(record, "texts")),
            Some("tool-call-chunks") => ensure(&mut order, &mut partials, index, "tool-call")
                .call_delta(&record["id"], &record["name"], &joined(record, "args")),
            Some("chunk") => {
                let chunk = &record["chunk"];
                let index = chunk["index"].as_u64().unwrap_or_default();
                let text = chunk["text"].as_str().unwrap_or_default();
                match chunk["type"].as_str() {
                    Some("block-start") => {
                        let kind = chunk["blockType"].as_str().unwrap_or_default();
                        ensure(&mut order, &mut partials, index, kind);
                    }
                    Some("text-delta") => {
                        ensure(&mut order, &mut partials, index, "text").delta(text)
                    }
                    Some("reasoning-delta") => {
                        ensure(&mut order, &mut partials, index, "reasoning").delta(text)
                    }
                    Some("tool-call-delta") => {
                        ensure(&mut order, &mut partials, index, "tool-call").call_delta(
                            &chunk["id"],
                            &chunk["name"],
                            chunk["argumentsDelta"].as_str().unwrap_or_default(),
                        )
                    }
                    Some("block-end") => {
                        let block = &chunk["block"];
                        let kind = block["type"].as_str().unwrap_or_default();
                        let partial = ensure(&mut order, &mut partials, index, kind);
                        if partial.block.is_none() {
                            partial.block = Some(block.clone());
                        }
                    }
                    Some("finish") => truncated = chunk["reason"]["kind"] == "max-tokens",
                    _ => {}
                }
            }
            _ => {}
        }
    }
    order
        .iter()
        .map(|index| partials[index].assemble(*index))
        .filter(|block| !(truncated && block["type"] == "tool-call"))
        .collect()
}

/// 一个 surface 节点：事件 seq 与它的两个估算。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PricedNode {
    pub seq: u64,
    /// 按请求计价（文件按句柄文本）。
    pub tokens: u64,
    /// 启发式的（附件按引用的 JSON）。
    pub heuristic_tokens: u64,
}

/// 一次计量：这时发请求的估算总量，与当前 surface 逐个节点的估算（按模型可见的顺序）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Measurement {
    pub total_tokens: u64,
    pub nodes: Vec<PricedNode>,
}

/// 最近一次回复时的状态：那时的请求头、回复之前的节点、回复本身的估算与服务端报的用量。
struct Anchor {
    header: Option<Value>,
    nodes_tokens: u64,
    assistant_tokens: u64,
    usage: Option<u64>,
}

/// 用量的四项之和：未命中缓存的输入、缓存读写与输出（推理已计在输出里）。
fn usage_tokens(usage: &Value) -> Option<u64> {
    let count = |key: &str| usage[key].as_u64().unwrap_or_default();
    usage.is_object().then(|| {
        count("inputTokens")
            + count("cacheReadTokens")
            + count("cacheWriteTokens")
            + count("outputTokens")
    })
}

/// 节点的启发式估算：事件对应的模型可见消息（没有的算 0）。
pub fn price(event: &Event) -> u64 {
    harness_message(event).map_or(0, estimate_message)
}

/// 路由声明的图片定价（最后一次请求的路由与模型，0.12 的 priceSurface 对整个表层用同一份）。
struct ImagePrices {
    pricing: LlmImageRequestPricing,
    /// 路由的模型收图。
    images: bool,
    marks: HashMap<u64, BTreeSet<usize>>,
}

impl ImagePrices {
    fn of(events: &[Event], routes: &ModelRoutes) -> Option<ImagePrices> {
        let header = latest_header(events)?;
        let provider = header["config"]["provider"].as_str()?;
        let model = header["config"]["model"].as_str()?;
        Some(ImagePrices {
            pricing: routes.image_pricing(provider, model)?,
            images: routes.resolve(provider, model)?.model.images,
            marks: offload_marks(events),
        })
    }

    /// 图片块的价钱（0.12 的 `LlmImageRequestPrice`）：留在请求里的算视觉 token，加上随它发的文本；只有文本代表它时只算文本。
    fn price(&self, block: &Value, attachments: Option<&AttachmentStore>) -> Option<u64> {
        let image: ImageRef = serde_json::from_value(block["attachment"].clone()).ok()?;
        let path = attachments.and_then(|store| store.image_host_path(&image).ok());
        let path = path.as_deref().map(|path| path.to_string_lossy());
        let path = path.as_deref();
        let (visual, text) = if !self.images {
            (0, text_only_image_text(&image))
        } else if block["offloaded"] == true {
            (0, offloaded_image_text(&image, path))
        } else {
            (
                self.pricing.visual_tokens(image.width, image.height),
                image_handle_text(&image, image.width, image.height, path),
            )
        };
        Some(visual + estimate_content(&[serde_json::json!({ "type": "text", "text": text })]))
    }

    /// 图片块去掉引用的估算，换成定价的；读不出引用的图片照启发式算。
    fn apply(&self, event: &Event, tokens: u64, attachments: Option<&AttachmentStore>) -> u64 {
        let Some(message) = derived_message(event, &self.marks) else {
            return tokens;
        };
        content(&message)
            .iter()
            .filter(|block| block["type"] == "image")
            .filter_map(|block| Some((estimate_structural(block), self.price(block, attachments)?)))
            .fold(tokens, |tokens, (structural, price)| {
                tokens - structural + price
            })
    }
}

/// 节点按请求的计价（0.12 的 priceSurface）：文件去掉引用的估算，换成句柄文本的；读不出引用的文件照启发式算。路由声明了图片定价时
/// 图片同样换成定价的。
fn request_price(
    event: &Event,
    heuristic: u64,
    attachments: Option<&AttachmentStore>,
    images: Option<&ImagePrices>,
) -> u64 {
    let tokens = file_price(event, heuristic, attachments);
    images.map_or(tokens, |images| images.apply(event, tokens, attachments))
}

fn file_price(event: &Event, heuristic: u64, attachments: Option<&AttachmentStore>) -> u64 {
    let Some(message) = harness_message(event) else {
        return heuristic;
    };
    content(message)
        .iter()
        .filter(|block| block["type"] == "file")
        .filter_map(|block| {
            let file: FileRef = serde_json::from_value(block["attachment"].clone()).ok()?;
            let path = attachments.and_then(|store| store.file_host_path(&file).ok());
            let text = file_handle_text(
                &file,
                path.as_deref()
                    .map(|path| path.to_string_lossy())
                    .as_deref(),
            );
            Some((
                estimate_structural(block),
                estimate_content(&[serde_json::json!({ "type": "text", "text": text })]),
            ))
        })
        .fold(heuristic, |tokens, (structural, text)| {
            tokens - structural + text
        })
}

/// 计量到日志末尾（0.12 的 TokenMeter.measure，不带请求头覆盖）。`attachments` 给出文件的路径。
pub fn measure(events: &[Event], attachments: Option<&AttachmentStore>) -> Measurement {
    measure_priced(events, attachments, None)
}

/// 同 [`measure`]，图片按最后一次请求的路由给模型声明的定价算；没有声明时结果相同。
pub fn measure_routed(
    events: &[Event],
    attachments: Option<&AttachmentStore>,
    routes: &ModelRoutes,
) -> Measurement {
    measure_priced(
        events,
        attachments,
        ImagePrices::of(events, routes).as_ref(),
    )
}

fn measure_priced(
    events: &[Event],
    attachments: Option<&AttachmentStore>,
    images: Option<&ImagePrices>,
) -> Measurement {
    let mut header: Option<Value> = None;
    let mut nodes: Vec<PricedNode> = Vec::new();
    let mut anchor: Option<Anchor> = None;
    for event in events {
        if event.kind == "request/header" {
            header = Some(canonical_header(&event.data["header"]));
        }
        let Some(op) = &event.surface_op else {
            continue;
        };
        let heuristic_tokens = price(event);
        let tokens = request_price(event, heuristic_tokens, attachments, images);
        if event.kind == "assistant/message" {
            let usage = usage_tokens(&event.data["usage"]);
            let assistant_tokens = if usage.is_some() && header.is_some() {
                let blocks = stream_blocks(&event.data["stream"]);
                if blocks.is_empty() {
                    0
                } else {
                    estimate_content(&blocks) + 4
                }
            } else {
                tokens
            };
            anchor = Some(Anchor {
                header: header.clone(),
                nodes_tokens: nodes.iter().map(|node| node.tokens).sum(),
                assistant_tokens,
                usage,
            });
        }
        let node = PricedNode {
            seq: event.seq,
            tokens,
            heuristic_tokens,
        };
        match op {
            SurfaceOp::Append => nodes.push(node),
            SurfaceOp::Replace { start_seq, end_seq } => {
                let position = |seq: &u64| nodes.iter().position(|node| node.seq == *seq);
                if let (Some(start), Some(end)) = (position(start_seq), position(end_seq))
                    && start <= end
                {
                    nodes.splice(start..=end, [node]);
                }
            }
        }
    }
    let surface_tokens: u64 = nodes.iter().map(|node| node.tokens).sum();
    let tools = estimate_tools(header.as_ref());
    let same_header = |anchor: &Anchor| match (&anchor.header, &header) {
        (None, None) => true,
        (Some(a), Some(b)) => header_equals(a, b),
        _ => false,
    };
    let total = match &anchor {
        Some(anchor) if same_header(anchor) => {
            let anchor_surface = anchor.nodes_tokens + anchor.assistant_tokens;
            let estimated = tools + anchor_surface;
            let baseline = anchor
                .usage
                .filter(|usage| *usage >= estimated)
                .unwrap_or(estimated);
            (baseline + surface_tokens).saturating_sub(anchor_surface)
        }
        _ if header.is_none() && surface_tokens == 0 => 0,
        _ => tools + surface_tokens,
    };
    Measurement {
        total_tokens: total,
        nodes,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// 路由声明了图片定价：图片按它算，没有声明时与不看路由的结果逐项相同。
    #[test]
    fn declared_image_pricing_replaces_the_reference_estimate() {
        use std::sync::Arc;

        use ftai_ext::{
            LlmImageRequestPricing, ModelApi, ModelRoute, ModelSpec, RouteCredentials,
            RouteDeclaration, RouteModelOptions,
        };
        use ftai_framework::App;
        use ftai_llm::LlmError;
        use ftai_llm::routes::CredentialSource;
        use futures::future::BoxFuture;

        struct NoCredentials;
        impl CredentialSource for NoCredentials {
            fn credentials(
                &self,
                _provider: &str,
                _api: ftai_ext::ModelApi,
            ) -> BoxFuture<'static, Result<RouteCredentials, LlmError>> {
                unreachable!("the meter does not request anything")
            }
        }
        let image = json!({ "attachmentId": format!("sha256:{}", "a".repeat(64)), "mediaType": "image/png", "width": 100, "height": 100, "bytes": 3 });
        let mut events = Vec::new();
        push(
            &mut events,
            "request/header",
            json!({ "header": { "config": { "provider": "p", "model": "m" } }, "reason": "initial" }),
            None,
        );
        push(
            &mut events,
            "user/message",
            json!({ "role": "user", "content": [{ "type": "image", "attachment": image }, { "type": "image", "attachment": image }], "source": { "kind": "user" } }),
            Some(SurfaceOp::Append),
        );
        // 第二张卸载了：只算占位文本
        push(
            &mut events,
            "image/offload",
            json!({ "targets": [{ "seq": 1, "imageIndexes": [1] }] }),
            None,
        );
        let unpriced = measure(&events, None);

        let app = App::new();
        let routes = Arc::new(ModelRoutes::default());
        let spec = |images| ModelSpec {
            id: "m".into(),
            name: "m".into(),
            api: ModelApi::OpenaiCompletions,
            context_window: 1000,
            max_output_tokens: 100,
            reasoning_efforts: Vec::new(),
            default_reasoning_effort: None,
            images,
            hidden: false,
            reserve_output: false,
            compat: None,
        };
        let declare = |images: bool, pricing: Option<LlmImageRequestPricing>| RouteDeclaration {
            route: ModelRoute {
                provider: "p".into(),
                display_name: "p".into(),
                models: vec![spec(images)],
            },
            retry_policy: None,
            model_options: pricing.map(|pricing| {
                [(
                    "m".to_owned(),
                    RouteModelOptions {
                        description: None,
                        image_pricing: Some(pricing),
                    },
                )]
                .into()
            }),
        };
        let measured = |images: bool, pricing: Option<LlmImageRequestPricing>| {
            let scope = app.context().child("route");
            routes
                .register_declared(&scope, declare(images, pricing), Arc::new(NoCredentials))
                .unwrap();
            let measurement = measure_routed(&events, None, &routes);
            scope.dispose();
            measurement.nodes[0]
        };

        // 没有声明：同不看路由
        assert_eq!(measured(true, None), unpriced.nodes[0]);
        let pricing = LlmImageRequestPricing {
            base_tokens: 7,
            pixels_per_token: Some(100),
            max_tokens: Some(1000),
        };
        let retained = 7 + 100;
        let text = |text: String| estimate_content(&[json!({ "type": "text", "text": text })]);
        let image: ImageRef = serde_json::from_value(image).unwrap();
        let priced = measured(true, Some(pricing.clone()));
        assert_eq!(
            priced.tokens,
            4 + retained
                + text(image_handle_text(&image, 100, 100, None))
                + text(offloaded_image_text(&image, None))
                // 消息本身的开销不变
                + unpriced.nodes[0].tokens
                - 4
                - 2 * estimate_structural(&json!({ "type": "image", "attachment": image }))
        );
        // 启发式的估算不受影响（记进压缩事件）
        assert_eq!(priced.heuristic_tokens, unpriced.nodes[0].heuristic_tokens);
        // 不收图的模型：两张都只算占位文本
        let text_only = measured(false, Some(pricing));
        assert_eq!(
            text_only.tokens,
            unpriced.nodes[0].tokens + 2 * text(text_only_image_text(&image))
                - 2 * estimate_structural(&json!({ "type": "image", "attachment": image }))
        );
    }

    fn push(events: &mut Vec<Event>, kind: &str, data: Value, op: Option<SurfaceOp>) {
        let mut event = Event::new(kind, data);
        event.seq = events.len() as u64;
        event.surface_op = op;
        events.push(event);
    }

    #[test]
    fn measures_like_the_token_meter() {
        let append = || Some(SurfaceOp::Append);
        let mut events = Vec::new();
        push(
            &mut events,
            "system/message",
            json!({ "turn": 1, "step": 1, "message": { "role": "system", "content": [{ "type": "text", "text": "你是测试助手。Be brief." }] } }),
            append(),
        );
        push(
            &mut events,
            "user/message",
            json!({ "role": "user", "content": [{ "type": "text", "text": "列出文件 😀" }], "source": { "kind": "user" } }),
            append(),
        );
        push(
            &mut events,
            "request/header",
            json!({ "header": { "config": { "provider": "p", "model": "m" }, "tools": [{ "name": "bash", "description": "Run", "parameters": { "type": "object" } }] }, "reason": "initial" }),
            None,
        );
        push(
            &mut events,
            "step/start",
            json!({ "turn": 1, "step": 1 }),
            None,
        );
        // 0.12 写的回复：用量是基线，回复本身按流拼回的块估算（定稿优先于增量）
        push(
            &mut events,
            "assistant/message",
            json!({
                "turn": 1, "step": 1,
                "message": { "role": "assistant", "content": [
                    { "type": "reasoning", "text": "想想" },
                    { "type": "text", "text": "好" },
                    { "type": "tool-call", "id": "c1", "name": "bash", "arguments": "{\"command\":\"ls\"}" },
                ] },
                "usage": { "inputTokens": 500, "outputTokens": 20, "totalTokens": 620, "cacheReadTokens": 100 },
                "stream": [
                    { "type": "chunk", "time": 0, "chunk": { "type": "block-start", "index": 0, "blockType": "reasoning" } },
                    { "type": "reasoning-chunks", "time0": 0, "index": 0, "dt": [0], "texts": ["想", "想多一点"] },
                    { "type": "text-chunks", "time0": 0, "index": 1, "dt": [0], "texts": ["好"] },
                    { "type": "chunk", "time": 0, "chunk": { "type": "block-end", "index": 1, "block": { "type": "text", "text": "好的，列出来" } } },
                    { "type": "tool-call-chunks", "time0": 0, "index": 2, "dt": [0], "id": "c1", "name": "bash", "args": ["{\"command\"", ":\"ls\"}"] },
                    { "type": "chunk", "time": 0, "chunk": { "type": "finish", "reason": { "kind": "tool-calls" } } },
                ],
            }),
            append(),
        );
        push(
            &mut events,
            "tool/call",
            json!({ "turn": 1, "step": 1, "callId": "c1", "name": "bash", "arguments": "{\"command\":\"ls\"}" }),
            None,
        );
        push(
            &mut events,
            "tool/result",
            json!({ "turn": 1, "step": 1, "message": { "role": "tool", "toolCallId": "c1", "content": [{ "type": "text", "text": "a.txt\nb.txt" }] } }),
            append(),
        );
        push(
            &mut events,
            "step/end",
            json!({ "turn": 1, "step": 1 }),
            None,
        );
        // 图片按块的 JSON 估算，卸载标记不算
        push(
            &mut events,
            "user/message",
            json!({ "role": "user", "content": [{ "type": "text", "text": "看图" }, { "type": "image", "attachmentId": "att-1", "mimeType": "image/png", "offloaded": true }], "source": { "kind": "user" } }),
            append(),
        );
        push(
            &mut events,
            "user/message",
            json!({ "role": "user", "content": [{ "type": "text", "text": "checkpoint" }], "source": { "kind": "compact-checkpoint", "compactionId": "x" } }),
            Some(SurfaceOp::Replace {
                start_seq: 1,
                end_seq: 1,
            }),
        );
        // 期望值由 0.12 的 `token-meter` 的 TokenMeter.measure 对同样的日志算出
        let priced = |measurement: &Measurement| {
            measurement
                .nodes
                .iter()
                .map(|node| (node.seq, node.tokens))
                .collect::<Vec<_>>()
        };
        let measurement = measure(&events, None);
        assert_eq!(measurement.total_tokens, 659);
        assert_eq!(
            priced(&measurement),
            [(0, 8), (9, 11), (4, 23), (6, 11), (8, 29)]
        );
        // 请求头变了：用量不再作数，整个重新估算
        push(
            &mut events,
            "request/header",
            json!({ "header": { "config": { "provider": "p", "model": "m" }, "tools": [{ "name": "bash", "description": "Run a command", "parameters": { "type": "object" } }] }, "reason": "change" }),
            None,
        );
        assert_eq!(measure(&events, None).total_tokens, 106);
    }

    #[test]
    fn files_are_priced_as_their_handle_text() {
        let mut events = Vec::new();
        push(
            &mut events,
            "user/message",
            json!({ "role": "user", "content": [
                { "type": "text", "text": "看文件" },
                { "type": "file", "attachment": { "attachmentId": "sha256:bffc61ff16a681ec509e5f20b56017cc17c75f9e9f98bd44450e493acfaf0f71", "name": "notes.txt", "bytes": 18 } },
                { "type": "image", "attachment": { "attachmentId": "sha256:5c3b98dc6a285004aa43479e2b43b431d1dddc0e7fecd5cf0bd438db2616a689", "mediaType": "image/png", "width": 64, "height": 48, "bytes": 203 }, "offloaded": true },
            ], "source": { "kind": "user" } }),
            Some(SurfaceOp::Append),
        );
        // 期望值由 0.12 的 TokenMeter.measure 在 Node 里算出（llm 服务给文件的句柄文本，路由没有图片定价）
        let node = |attachments: Option<&AttachmentStore>| measure(&events, attachments).nodes[0];
        assert_eq!((node(None).tokens, node(None).heuristic_tokens), (115, 100));
        let store = AttachmentStore::new(std::path::Path::new("/home/x"));
        assert_eq!(node(Some(&store)).tokens, 174);
    }
}
