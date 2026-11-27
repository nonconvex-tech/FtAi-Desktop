//! 两种浏览器的工具结果只有一套格式，照 0.12 的 result.ts 与 boundary.ts（翻译旧版渲染进程的 browser-tool-result 与
//! browser-content-boundary）。界面执行动作后交回结构化的结果（[`BrowserToolOutcome`]，界面的类型由它生成），这里把它变成发给
//! 模型的结果：来自网页的文字包进不可信边界、按对照表把内部错误码翻成模型看到的 `browser_*` 码、附上提示与「停下来问用户」。

use std::collections::HashMap;
use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::{Map, Number, Value, json};
use ts_rs::TS;

use crate::permissions::BrowserDeclineDecision;

/// 工具定义与提示词（browser.json，见 lib.rs 的说明）。
#[derive(Deserialize)]
pub struct Definitions {
    pub tools: DefinitionSets,
    pub prompts: Prompts,
}

#[derive(Deserialize)]
pub struct DefinitionSets {
    /// Chrome 扩展不开放时（能力键 `@ftai/browser-extension` 不可用）的 20 个工具。
    pub builtin: Vec<Value>,
    /// 开放时的 21 个（多 browser_dialog，说明里带 Chrome 的用法）。
    pub chrome: Vec<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Prompts {
    pub namespace: String,
    pub namespace_with_chrome: String,
    /// 浏览器动作的确认策略，单独一段系统提示词。
    pub confirmation_policy: String,
    pub not_closed: String,
    pub stop_on_failure: String,
    pub stop_on_failure_builtin: String,
    pub error_hints: HashMap<String, String>,
    pub chrome_error_hints: HashMap<String, String>,
    pub review_denied_hint: String,
    pub review_denied_without_reason: String,
    /// 带 `{detail}` 占位的模板。
    pub review_failed: String,
}

pub fn definitions() -> &'static Definitions {
    static DEFINITIONS: OnceLock<Definitions> = OnceLock::new();
    DEFINITIONS.get_or_init(|| {
        serde_json::from_str(include_str!("browser.json")).expect("valid browser definitions")
    })
}

/// 没有界面连着（FtAi 窗口没开或宿主还连不上它）：浏览器在界面里，只能等用户。
pub const UNAVAILABLE_CODE: &str = "unavailable";

/// 结果里的任意 JSON 字段：缺省为 None，给了 null 是 `Some(Null)`。0.12 按 `!== undefined` 判断字段在不在，null 也算给了
/// （例如 `selected: null` 照样包进边界、`details: null` 照样交给模型），而 serde 默认把 Option 的 null 读成 None，所以单独读。
mod present {
    use serde::{Deserialize, Deserializer};
    use serde_json::Value;

    pub fn deserialize<'de, D: Deserializer<'de>>(
        deserializer: D,
    ) -> Result<Option<Value>, D::Error> {
        Value::deserialize(deserializer).map(Some)
    }
}

/// 包进不可信边界的页面内容来自哪里（只帮模型知道这块数据的来源，不参与防逃逸）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum BrowserContentSource {
    Read,
    Snapshot,
    Tabs,
    Open,
    Navigate,
    Dialog,
    PageText,
}

impl BrowserContentSource {
    fn as_str(self) -> &'static str {
        match self {
            BrowserContentSource::Read => "read",
            BrowserContentSource::Snapshot => "snapshot",
            BrowserContentSource::Tabs => "tabs",
            BrowserContentSource::Open => "open",
            BrowserContentSource::Navigate => "navigate",
            BrowserContentSource::Dialog => "dialog",
            BrowserContentSource::PageText => "page-text",
        }
    }
}

/// 错误从哪一层来，决定按哪张对照表翻译：
/// - builtin：内置主进程、传输层与内置后端的码（去掉 `browser_agent_` 前缀）；
/// - chrome：扩展协议码、Chrome 动作层的码，以及 Chrome 后端在工具层判定的码；
/// - tool：统一入口自己判定的码（认不出的编号、未知工具、选浏览器参数不对），已经是新码去掉前缀的写法。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum BrowserToolErrorSource {
    Builtin,
    Chrome,
    Tool,
}

/// browser_tabs 里 Chrome 用不了的原因。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
pub struct BrowserChromeUnavailable {
    /// 内部码（按 Chrome 的对照表翻译）。
    pub code: String,
    /// 协议版本不符时该升级哪一方。
    #[serde(default, with = "present")]
    #[ts(as = "Option<Value>", optional)]
    pub upgrade: Option<Value>,
}

/// 执行失败。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct BrowserToolError {
    pub source: BrowserToolErrorSource,
    /// 内部码（按 source 对应的对照表翻译）。
    pub code: String,
    /// 我们自己产生的结构化信息（参数名、超时的命令……），原样交给模型。
    #[serde(default, with = "present")]
    #[ts(as = "Option<Value>", optional)]
    pub details: Option<Value>,
    /// 来自网页的结构化信息（遮挡者、可选项、弹窗类型与文字），包进边界。
    #[serde(default, with = "present")]
    #[ts(as = "Option<Value>", optional)]
    pub page_details: Option<Value>,
    /// 我们自己产生的说明。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub message: Option<String>,
    /// 可能含网页文字的说明（页面脚本报错、导航失败原因……），包进边界。
    #[serde(default)]
    #[ts(optional = nullable)]
    pub page_message: Option<String>,
    /// 协议版本不符时该升级哪一方。
    #[serde(default, with = "present")]
    #[ts(as = "Option<Value>", optional)]
    pub upgrade: Option<Value>,
}

/// 界面执行一次调用后经 `complete` 交回的结果。只有结构，没有给模型的话：错误码翻译、提示、不可信边界都由这里加。
#[derive(Debug, Clone, PartialEq, Deserialize, TS)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum BrowserToolOutcome {
    /// 动作成功。selected、dialog 来自网页，各自包进边界；其余字段原样进 JSON。
    Ok {
        #[serde(default)]
        #[ts(optional = nullable)]
        fields: Option<Map<String, Value>>,
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        selected: Option<Value>,
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        dialog: Option<Value>,
    },
    /// 成功且整份结果都来自网页（读取、取结构、打开与导航后的页面信息）：整体包进边界。fields 是我们自己产生的字段
    /// （例如开标签时要求显示、要等用户切回这个对话才显示的 `pending`），放在边界外另起一段，免得模型把它当成网页内容。
    Page {
        source: BrowserContentSource,
        body: String,
        #[serde(default)]
        #[ts(optional = nullable)]
        fields: Option<Map<String, Value>>,
    },
    /// 两种浏览器的标签页列表；Chrome 用不了时带上原因（内部码与该升级哪一方）。
    Tabs {
        tabs: Vec<Value>,
        #[serde(default)]
        #[ts(optional = nullable)]
        chrome_unavailable: Option<BrowserChromeUnavailable>,
    },
    /// 截图。shot 是视口 / 整页 / 区域（给模型的结果里叫 kind），整页带整页 CSS 尺寸，内置整页被窗口限制没截全时带
    /// truncated。宽、高与缩放取自后端的截图数据，没给时给模型的结果里也没有。
    Image {
        data_url: String,
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        width: Option<Value>,
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        height: Option<Value>,
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        scale: Option<Value>,
        #[serde(default)]
        #[ts(optional = nullable)]
        shot: Option<String>,
        #[serde(default)]
        #[ts(optional = nullable)]
        truncated: Option<bool>,
        // 用 Number 原样交给模型：界面给的整数不能变成 `1280.0`
        #[serde(default)]
        #[ts(optional = nullable)]
        page_width: Option<Number>,
        #[serde(default)]
        #[ts(optional = nullable)]
        page_height: Option<Number>,
    },
    /// 用户拒绝了权限：作为正常结果返回，模型要知道是人拒绝的才会换思路而不是原样重试。
    Declined {
        decision: BrowserDeclineDecision,
    },
    /// 「替我审批」模式下被自动审查拒绝（含超时、未配置审批模型、审查失败），reason 是审查给的理由。
    ReviewDenied {
        reason: String,
    },
    /// Chrome 关页被「离开此网站？」拦下：页面保留，带上拦下它的弹窗。
    NotClosed {
        #[serde(default, with = "present")]
        #[ts(as = "Option<Value>", optional)]
        dialog: Option<Value>,
    },
    Error(BrowserToolError),
}

impl BrowserToolOutcome {
    /// 统一入口（宿主这一侧）判定的失败。
    pub fn tool_error(code: &str, message: Option<&str>) -> BrowserToolOutcome {
        BrowserToolOutcome::Error(BrowserToolError {
            source: BrowserToolErrorSource::Tool,
            code: code.to_owned(),
            details: None,
            page_details: None,
            message: message.map(str::to_owned),
            page_message: None,
            upgrade: None,
        })
    }

    /// 读界面交回的结果。认不出（种类不对、字段不合类型）时按命令失败交给模型：这次调用照样结束，模型不会一直等。
    pub fn from_ui(value: Value) -> BrowserToolOutcome {
        serde_json::from_value(value).unwrap_or_else(|error| {
            tracing::warn!("ftai-browser: the UI returned an invalid outcome: {error}");
            BrowserToolOutcome::tool_error(
                "command_failed",
                Some("the browser returned an invalid result"),
            )
        })
    }
}

/// 结果的一段：文字，或截图（data URL）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Part {
    Text(String),
    Image(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelResult {
    /// 按顺序交给模型的内容。
    pub parts: Vec<Part>,
    /// 失败：工具结果按失败记，界面显示成出错。
    pub failed: bool,
}

/// 一次结果用的随机 nonce（十六进制，不含标记字符）。
pub fn content_nonce() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// 把页面内容包成不可信数据块：形状同 0.12 的 untrusted additional context（`<external_{key}>…</external_{key}>`），key 里带一个
/// 由我们生成的 nonce——页面内容早于 nonce 存在，猜不到该写什么才能提前闭合边界。正文原样保留，不做任何删改。界面显示工具
/// 结果时去掉最外一层，格式改动要两边一起改。
pub fn wrap_untrusted_page_content(source: &str, nonce: &str, body: &str) -> String {
    assert!(
        nonce.len() >= 16
            && nonce
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
        "invalid untrusted content nonce"
    );
    let key = format!("browser-{source}:{nonce}");
    format!("<external_{key}>\n{body}\n</external_{key}>")
}

/// 内置内部码 → 新码（去掉 `browser_` 前缀）。`invalid_*` 一律并成 invalid_params，单独处理。
fn builtin_code(code: &str) -> &'static str {
    match code {
        "unknown_tool" => "unknown_tool",
        "tab_not_found" => "tab_not_found",
        "tab_unavailable" => "tab_unavailable",
        "guest_unavailable" => "page_crashed",
        "tab_not_closable" => "tab_not_closable",
        "file_not_found" => "file_not_found",
        "no_snapshot" => "no_snapshot",
        "ref_unknown" => "ref_unknown",
        "ref_wrong_tab" => "ref_wrong_tab",
        "node_stale" => "node_stale",
        "element_occluded" => "element_occluded",
        "not_select" => "not_select",
        "option_not_found" => "option_not_found",
        "wait_timeout" => "wait_timeout",
        "navigation_failed" => "navigation_failed",
        "no_history" => "no_history",
        "command_timeout" => "command_timeout",
        "debugger_failed" => "debugger_attach_failed",
        "dialog_pending" => "dialog_pending",
        // 授权后、执行前页面跳到了别的站点（主进程核对 expectedOrigin）
        "page_navigated" => "page_navigated",
        // 内置后端在工具层判定：内置标签页上处理网页弹窗
        "action_unsupported" => "action_unsupported",
        "screenshot_required" => "screenshot_required",
        "coordinate_out_of_range" => "coordinate_out_of_range",
        // 传输层的 ipc_unavailable / ipc_invalid_response / unknown_error 与主进程的 command_failed 合并，认不出的同样处理
        _ => "command_failed",
    }
}

/// 内置主进程参数校验码 → 出问题的参数（details.field）。
fn builtin_param_field(code: &str) -> Option<&'static str> {
    Some(match code {
        "invalid_target" => "tabId",
        "invalid_ref" => "ref",
        "invalid_click" => "button",
        "invalid_text" => "text",
        "invalid_key" => "key",
        "invalid_select" => "value",
        "invalid_upload" => "paths",
        "invalid_scroll" => "deltaY",
        "invalid_navigation" => "url",
        "invalid_wait" => "until",
        "invalid_coordinate" => "x",
        "invalid_screenshot" => "region",
        "invalid_drag" => "fromX",
        _ => return None,
    })
}

/// Chrome 内部码 → 新码。连接类改名带上 chrome，免得模型把「Chrome 没连上」读成浏览器整体不可用。
fn chrome_renamed(code: &str) -> Option<&'static str> {
    Some(match code {
        "browser_disconnected" => "chrome_disconnected",
        "protocol_version_mismatch" => "chrome_version_mismatch",
        "extension_channel_mismatch" => "chrome_channel_mismatch",
        "unsupported_platform" => "chrome_unsupported_platform",
        _ => return None,
    })
}

/// 其余 Chrome 内部码与新码同名（去掉前缀）。
const CHROME_SAME_NAME: &[&str] = &[
    "unknown_tool",
    "invalid_params",
    "tab_not_found",
    "tab_not_in_group",
    "tab_discarded",
    "file_not_found",
    "no_snapshot",
    "ref_unknown",
    "ref_wrong_tab",
    "node_stale",
    "element_occluded",
    "not_select",
    "option_not_found",
    "wait_timeout",
    "navigation_failed",
    "no_history",
    "command_failed",
    "command_timeout",
    "debugger_attach_failed",
    "dialog_pending",
    "page_navigated",
    "page_not_readable",
    "site_access_denied",
    "read_timeout",
    "page_too_large",
    "debugger_cancelled",
    "command_not_allowed",
    "action_unsupported",
    "screenshot_required",
    "coordinate_out_of_range",
    // 用户点了停止 / 这一轮已经收尾，动作没有完成；不属于「停下来问用户」
    "turn_stopped",
];

/// Chrome 这条路走不通、只能等用户处理的错误：附「停下来问用户」，不许自行换到内置浏览器或别的途径。
const CHROME_STOP_CODES: &[&str] = &[
    "chrome_disconnected",
    "chrome_version_mismatch",
    "chrome_channel_mismatch",
    "chrome_unsupported_platform",
    "site_access_denied",
    "page_not_readable",
    "tab_discarded",
    "read_timeout",
    "page_too_large",
    "debugger_cancelled",
    "debugger_attach_failed",
    "command_not_allowed",
    "command_timeout",
    "action_unsupported",
];

/// 内置这边只能等用户处理的错误：网页弹窗挂着，以及在内置标签页上处理弹窗。
const BUILTIN_STOP_CODES: &[&str] = &["dialog_pending", "action_unsupported"];

/// 提示按浏览器分开写的码：来自 Chrome 时用 Chrome 那一版。
const PER_BROWSER_HINT_CODES: &[&str] = &[
    "command_timeout",
    "debugger_attach_failed",
    "dialog_pending",
];

/// 按来源翻成模型看到的错误码（不带 `browser_` 前缀）。认不出的内部码按命令失败处理，不把陌生码透给模型。
fn translate_code(source: BrowserToolErrorSource, code: &str) -> String {
    match source {
        BrowserToolErrorSource::Tool => code.to_owned(),
        BrowserToolErrorSource::Builtin if code.starts_with("invalid_") => {
            "invalid_params".to_owned()
        }
        BrowserToolErrorSource::Builtin => builtin_code(code).to_owned(),
        BrowserToolErrorSource::Chrome => {
            chrome_renamed(code).map(str::to_owned).unwrap_or_else(|| {
                if CHROME_SAME_NAME.contains(&code) {
                    code.to_owned()
                } else {
                    "command_failed".to_owned()
                }
            })
        }
    }
}

fn next_step_for(source: BrowserToolErrorSource, code: &str) -> Option<&'static str> {
    let prompts = &definitions().prompts;
    match source {
        BrowserToolErrorSource::Chrome => CHROME_STOP_CODES
            .contains(&code)
            .then_some(prompts.stop_on_failure.as_str()),
        BrowserToolErrorSource::Builtin => BUILTIN_STOP_CODES
            .contains(&code)
            .then_some(prompts.stop_on_failure_builtin.as_str()),
        BrowserToolErrorSource::Tool => {
            (code == UNAVAILABLE_CODE).then_some(prompts.stop_on_failure_builtin.as_str())
        }
    }
}

fn hint_for(code: &str, from_chrome: bool) -> Option<&'static str> {
    let prompts = &definitions().prompts;
    if from_chrome && PER_BROWSER_HINT_CODES.contains(&code) {
        return prompts.chrome_error_hints.get(code).map(String::as_str);
    }
    prompts.error_hints.get(code).map(String::as_str)
}

fn text(value: String) -> ModelResult {
    ModelResult {
        parts: vec![Part::Text(value)],
        failed: false,
    }
}

fn plain(value: Value) -> ModelResult {
    text(serde_json::to_string(&value).expect("serializable"))
}

/// 包进边界的正文：字符串原样，其余写成 JSON（同 0.12 的 `typeof value === 'string' ? value : JSON.stringify(value)`）。
fn page_text(value: &Value) -> String {
    match value {
        Value::String(text) => text.clone(),
        other => serde_json::to_string(other).expect("serializable"),
    }
}

/// 把界面交回的结果变成发给模型的结果。失败结果只用 `{ status, code, hint?, nextStep?, details?, message?, upgrade? }`：错误码、
/// 提示与「停下来」留在边界外让模型读得到，来自网页的部分包进边界，页面伪造的闭合标记逃不出去。
pub fn browser_tool_result(
    outcome: &BrowserToolOutcome,
    nonce: &mut dyn FnMut() -> String,
) -> ModelResult {
    let mut bounded = |source: BrowserContentSource, body: &str| -> String {
        wrap_untrusted_page_content(source.as_str(), &nonce(), body)
    };
    match outcome {
        BrowserToolOutcome::Page {
            source,
            body,
            fields,
        } => {
            let mut parts = vec![Part::Text(bounded(*source, body))];
            if let Some(fields) = fields.as_ref().filter(|fields| !fields.is_empty()) {
                parts.push(Part::Text(
                    serde_json::to_string(fields).expect("serializable"),
                ));
            }
            ModelResult {
                parts,
                failed: false,
            }
        }
        BrowserToolOutcome::Tabs {
            tabs,
            chrome_unavailable,
        } => {
            // 标题与地址来自网页，整份列表包进边界；Chrome 用不了的说明是我们自己的话，放在边界外，不附「停下来问用户」
            let mut parts = vec![Part::Text(bounded(
                BrowserContentSource::Tabs,
                &page_text(&json!({ "tabs": tabs })),
            ))];
            if let Some(note) = chrome_unavailable {
                let translated = translate_code(BrowserToolErrorSource::Chrome, &note.code);
                let mut unavailable = json!({ "code": format!("browser_{translated}") });
                if let Some(hint) = hint_for(&translated, true) {
                    unavailable["hint"] = hint.into();
                }
                if let Some(upgrade) = &note.upgrade {
                    unavailable["upgrade"] = upgrade.clone();
                }
                parts.push(Part::Text(
                    serde_json::to_string(&json!({ "chromeUnavailable": unavailable }))
                        .expect("serializable"),
                ));
            }
            ModelResult {
                parts,
                failed: false,
            }
        }
        BrowserToolOutcome::Image {
            data_url,
            width,
            height,
            scale,
            shot,
            truncated,
            page_width,
            page_height,
        } => {
            // 截图留在折叠的执行轨迹里供模型查看与取坐标；宿主落盘成文件附件后在 `execute` 里往这段摘要补上本机 `path`
            let mut summary = Map::new();
            summary.insert("status".into(), "ok".into());
            if let Some(shot) = shot {
                summary.insert("kind".into(), shot.clone().into());
            }
            for (key, value) in [("width", width), ("height", height), ("scale", scale)] {
                if let Some(value) = value {
                    summary.insert(key.into(), value.clone());
                }
            }
            if *truncated == Some(true) {
                summary.insert("truncated".into(), true.into());
            }
            for (key, value) in [("pageWidth", page_width), ("pageHeight", page_height)] {
                if let Some(value) = value {
                    summary.insert(key.into(), Value::Number(value.clone()));
                }
            }
            ModelResult {
                parts: vec![
                    Part::Image(data_url.clone()),
                    Part::Text(serde_json::to_string(&summary).expect("serializable")),
                ],
                failed: false,
            }
        }
        BrowserToolOutcome::Declined { decision } => {
            plain(json!({ "status": "declined", "decision": decision }))
        }
        // 理由来自我们自己的审查模型，不是网页内容，不包不可信边界；提示让模型换思路而不是换个说法再要
        BrowserToolOutcome::ReviewDenied { reason } => plain(json!({
            "status": "declined",
            "by": "auto_review",
            "reason": reason,
            "hint": definitions().prompts.review_denied_hint,
        })),
        BrowserToolOutcome::NotClosed { dialog } => {
            let mut result = json!({ "status": "not_closed" });
            if let Some(dialog) = dialog {
                result["dialog"] = bounded(BrowserContentSource::Dialog, &page_text(dialog)).into();
            }
            result["nextStep"] = definitions().prompts.not_closed.clone().into();
            plain(result)
        }
        BrowserToolOutcome::Ok {
            fields,
            selected,
            dialog,
        } => {
            // 没有网页文字时不多包：边界只给真正来自网页的值
            let mut result = Map::new();
            result.insert("status".into(), "ok".into());
            for (key, value) in fields.iter().flatten() {
                result.insert(key.clone(), value.clone());
            }
            if let Some(selected) = selected {
                result.insert(
                    "selected".into(),
                    bounded(BrowserContentSource::PageText, &page_text(selected)).into(),
                );
            }
            if let Some(dialog) = dialog {
                result.insert(
                    "dialog".into(),
                    bounded(BrowserContentSource::Dialog, &page_text(dialog)).into(),
                );
            }
            plain(Value::Object(result))
        }
        BrowserToolOutcome::Error(error) => failure(error, &mut bounded),
    }
}

fn failure(
    error: &BrowserToolError,
    bounded: &mut dyn FnMut(BrowserContentSource, &str) -> String,
) -> ModelResult {
    let code = translate_code(error.source, &error.code);
    let mut result = json!({ "status": "error", "code": format!("browser_{code}") });
    if let Some(hint) = hint_for(&code, error.source == BrowserToolErrorSource::Chrome) {
        result["hint"] = hint.into();
    }
    if let Some(next_step) = next_step_for(error.source, &code) {
        result["nextStep"] = next_step.into();
    }
    let details = match &error.page_details {
        Some(page) => Some(Value::String(bounded(
            if code == "dialog_pending" {
                BrowserContentSource::Dialog
            } else {
                BrowserContentSource::PageText
            },
            &page_text(page),
        ))),
        None => error_details(error, &code),
    };
    if let Some(details) = details {
        result["details"] = details;
    }
    let message = match &error.page_message {
        Some(page) if !page.is_empty() => Some(bounded(BrowserContentSource::PageText, page)),
        _ => error.message.clone(),
    };
    if let Some(message) = message.filter(|message| !message.is_empty()) {
        result["message"] = message.into();
    }
    if let Some(upgrade) = &error.upgrade {
        result["upgrade"] = upgrade.clone();
    }
    ModelResult {
        parts: vec![Part::Text(
            serde_json::to_string(&result).expect("serializable"),
        )],
        failed: true,
    }
}

/// 参数错误要指出是哪个参数：工具层校验已带上的照用；内置主进程只报码的按码补上；Chrome 报的补 "arguments"。
fn error_details(error: &BrowserToolError, code: &str) -> Option<Value> {
    if code != "invalid_params" {
        return error.details.clone();
    }
    let mut given = match &error.details {
        Some(Value::Object(object)) => object.clone(),
        _ => Map::new(),
    };
    if given.get("field").is_some_and(Value::is_string) {
        return error.details.clone();
    }
    let field = if error.source == BrowserToolErrorSource::Builtin {
        builtin_param_field(&error.code).unwrap_or("arguments")
    } else {
        "arguments"
    };
    given.insert("field".into(), field.into());
    Some(Value::Object(given))
}
