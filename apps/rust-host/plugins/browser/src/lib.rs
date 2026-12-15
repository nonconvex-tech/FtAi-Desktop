//! Agent 浏览器工具（remote 命名空间 `ftaiBrowser`），照 0.12 的 `@ftai/plugin-browser`（翻译旧版渲染进程的 `ftai_browser`
//! 动态工具）。
//!
//! - **工具与说明在宿主**：注册 `browser_*`，其中 `browser_open`、`browser_navigate` 与 `browser_keep` 常驻，其余 17 个（开扩展时 18 个）
//!   通过 `register_deferred` 按需加载，在索引表里占一行，经 `tool_search` 加载；系统提示词段 `tool:browser`
//!   （`namespace`、`namespaceWithChrome`）放宽了 0.12 动态工具的 1024 字符上限，统一承载完整用法与换路规则；给模型的
//!   结果在这里整理（result.rs）。工具定义与提示词在 `browser.json`（改自 0.12 的
//!   `browserTools(chromeEnabled, …)` 与 `BROWSER_PROMPTS`，0.12 的 TS 实现已删，改动直接改这份文件）。什么时候用浏览器
//!   照联网工具的分工，与 web_fetch、web_search 的说明一致：先按页面类型选工具
//!   （网页应用、要登录的站点、用户要看的页面直接用浏览器），从 `browser_open` 开始，只有用户提到正在看的页面或之前开过
//!   这个站点时才先查标签。管所有浏览器动作的确认策略（`confirmationPolicy`）是紧随其后的另一段 `tool:browser-confirmation`。
//!   防重复开标签交给机制：界面的 `browser_open` 遇到本对话已开着同一地址的内置标签就复用它。
//! - **执行在界面**：标签页归属、内置浏览器与 Chrome 两个后端都在渲染进程，所以界面开一条 `serve` 流，每次调用推一帧，界面执行完
//!   经 `complete` 交回结构化结果。多个界面连着时交给最近打开的那条；没有界面时工具报浏览器不可用。流断开时这条流上还没交回的
//!   调用按不可用结束。用过浏览器的一轮结束时推一帧轮末，带上这一轮是不是正常做完，界面据此收尾：做完时关掉这一轮用过、
//!   没显示给用户、也没标「留下」（`browser_keep`）的 Agent 标签，其余被用过的标签只释放；没做完（用户停止、出错）时只释放。
//! - **显示给用户由模型决定，能不能显示在这里判定**（照 Codex）：`browser_open` 的 `visible` 与 `browser_show` 在界面执行，
//!   但子 agent、侧聊、定时任务发起的一轮没有人在看，Chrome 的标签也显示不了，这些情况在交给界面之前处理，并在结果里
//!   告诉模型没有显示（见 [`FtaiBrowser::screen_display`]）。
//! - **权限在这里判定**（permissions.rs）：界面执行时要进一个还没允许的站点或要上传，经 `requestPermission` 问。完全访问放行；
//!   其余经核心的工具执行中途审批（`Engine::request_approval`，记 asked/decided、这一轮取消时撤卡）出卡，卡上选的范围由界面先经
//!   `chooseGrant` 交来。「本对话内允许」记在会话日志（`plugin:ftai/browser-grant`），「总是允许」存设置文件（sites.rs）。
//!   「替我审批」交 guardian 插件审查（`FTAI_GUARDIAN`，照旧版包成一次伪工具调用 `access_browser_origin` /
//!   `upload_browser_files`），结论即最终结论；guardian 没有组合时按审查失败拒绝，不弹用户卡（同核心对 guardian 会话的约定）。
//! - **Chrome 的状态只给用过它的对话**：`browser_tabs` 的结果在这个对话没用过 Chrome 时去掉 Chrome 不可用的说明（见
//!   [`uses_chrome`]），免得模型把与它无关的连接问题当成要处理的事。
//! - **谁能用**：子 agent 与侧聊收起浏览器工具（标签页归属对话，子 agent 的审批卡在界面上不弹）；侧聊经 sessions 插件的
//!   [`FTAI_SESSIONS`] 认出，没有组合 sessions 时没有侧聊。
//! - **Chrome 开不开放**跟随能力键 [`AVAILABILITY_KEY`] 的可用性（[`ftai_ext::availability`]，管理端开关或安装说明的强制开关）：
//!   开放时是 Chrome 套（多 `browser_dialog`、`browser_open` 可选 Chrome，几个工具的说明带上 Chrome 的用法），不开放时是内置套，
//!   运行中当场切换。两套里一字不差的工具注册在插件作用域上，切换时不动；只有两套不同的工具与 `tool:browser` 段注册在跟随
//!   可用性的子作用域里，切换时撤下重注册（注册表会中止被撤下那份上还在执行的调用）。宿主没提供可用性时按不开放。
//! - **边界类型**：调用帧（[`BrowserServeFrame`]）、执行结果（[`result::BrowserToolOutcome`]）、权限请求与答复
//!   （permissions.rs）、「总是允许的网站」（sites.rs）都是带 serde derive 的类型，界面的类型由它们生成（tests/typescript.rs）。
//!
//! 与 0.12 的差别（等别的线）：
//! - 子 agent 按会话日志里的 `subagent/descriptor` 认出（会话头还没公开）。

pub mod permissions;
pub mod result;
pub mod sites;

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::task::Poll;

use base64::Engine as _;
use ftai_agent::approval::{ApprovalRequest, GUARDIAN_PRESET, ReviewDecision};
use ftai_agent::attachments::{ATTACHMENTS, ImageInput};
use ftai_agent::engine::Engine;
use ftai_agent::interactions::Outcome;
use ftai_agent::registry::{
    Assemble, TOOLS, Tool, ToolContent, ToolExecutor, ToolGroup, ToolRegistry, ToolResult,
};
use ftai_agent::remote::ENGINE;
use ftai_ext::{
    PreAssemble, PreAssemblePoint, SessionEventNotice, SessionEventPoint, ToolErrorInfo,
    ToolExecution, ToolFilter, ToolSchema,
};
use ftai_framework::{Context, PluginSpec};
use ftai_plugin_guardian::{FTAI_GUARDIAN, ReviewedOperation};
use ftai_plugin_sessions::FTAI_SESSIONS;
use ftai_remote::{REMOTE, RemoteError};
use futures::FutureExt;
use futures::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};
use tokio::sync::{mpsc, oneshot};
use ts_rs::TS;

use crate::permissions::{
    BrowserPermissionAsk, BrowserPermissionGrant, BrowserPermissions, CANCELLED, CardAnswer, Kind,
    Mode, PermissionCall, PermissionDeps, PermissionResult, normalize_site_origin,
};
use crate::result::{
    BrowserToolOutcome, Part, UNAVAILABLE_CODE, browser_tool_result, content_nonce, definitions,
};
use crate::sites::SitePermissionStore;

/// 「本对话内允许」的日志记录。
pub const GRANT_RECORD: &str = "plugin:ftai/browser-grant";
/// 完全访问对应的权限预设。
const FULL_ACCESS_PRESET: &str = "danger-full-access";
/// 失败结果的错误名与错误码：内容是整理好的 JSON（不带 `Error: `，同 0.12 的 finalizeContent）。
const FAILURE_NAME: &str = "BrowserToolFailure";
const FAILURE_CODE: &str = "FTAI_BROWSER_FAILED";
/// 提示词段（MCP_SERVERS 之后 20）。
const SECTION: &str = "tool:browser";
const SECTION_ORDER: i32 = 3100 + 20;
/// 按需加载的浏览器工具在索引表里的组。
const GROUP: &str = "browser";
/// 确认策略的提示词段，紧跟在上一段后面。
const POLICY_SECTION: &str = "tool:browser-confirmation";
/// Chrome 扩展的能力键：就是扩展自己的包名（apps/browser-extension/package.json 的 `name`）。宿主登记它（crates/host 的
/// `provide_capability_availability`），渲染进程按同一个键读 `tsPlugins.availability`，两侧由契约测试核对。
pub const AVAILABILITY_KEY: &str = "@ftai/browser-extension";

/// 这一步的工具里有浏览器（子 agent 与侧聊收起了全部 `browser_*` 工具；同时检查常驻与延迟清单）。
fn shows_browser(input: &Assemble<'_>) -> bool {
    input
        .tools
        .iter()
        .chain(input.deferred.iter())
        .any(|tool| tool.schema.name == "browser_tabs")
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// 「总是允许」的设置文件。
    pub site_permissions_path: PathBuf,
    /// 旧版主进程的偏好文件：设置文件还不存在时从它导入。
    #[serde(default)]
    pub legacy_preferences_path: Option<PathBuf>,
}

/// 模型能调的浏览器工具：取值就是 browser.json 声明的工具名（tests/typescript.rs 核对）。`browser_dialog` 只有 Chrome 支持，
/// Chrome 扩展开放时（[`AVAILABILITY_KEY`]）才声明。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum BrowserToolName {
    BrowserOpen,
    BrowserNavigate,
    BrowserReload,
    BrowserSnapshot,
    BrowserRead,
    BrowserScreenshot,
    BrowserClick,
    BrowserHover,
    BrowserFill,
    BrowserType,
    BrowserSelect,
    BrowserUpload,
    BrowserPress,
    BrowserScroll,
    BrowserDrag,
    BrowserWait,
    BrowserTabs,
    BrowserClose,
    /// 把标签显示给用户或收起（界面执行，宿主先判定这一轮能不能显示）。
    BrowserShow,
    /// 标记轮末要留下的 agent 标签（交付或交接，界面执行）。
    BrowserKeep,
    BrowserDialog,
}

/// 宿主经 `serve` 流推给界面的一帧。
#[derive(Debug, Clone, PartialEq, Serialize, TS)]
#[serde(
    tag = "type",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum BrowserServeFrame {
    /// 每一代流的第一帧；界面收到新一代的这一帧，说明宿主重启过或连接断过，上一代的调用都已作废。
    Ready,
    /// 执行一次工具调用，结果经 `complete` 交回；`turn` 是会话内的轮次序号。
    Call {
        call_id: String,
        session_id: String,
        turn: u64,
        tool: BrowserToolName,
        arguments: Map<String, Value>,
    },
    /// 这次调用被取消（模型停止、轮次结束）：界面中止执行，不必再交回结果。
    Cancel { call_id: String },
    /// 用过浏览器的一轮结束：收尾这一轮用过的 Agent 标签与 Chrome。`completed` 是这一轮正常做完（结束原因为 completed）；
    /// 用户停止、出错、宿主退出时为 false，界面只释放、不关标签——用户可能正要接手，下一轮也可能接着用。
    TurnEnd {
        session_id: String,
        turn: u64,
        completed: bool,
    },
}

/// 一条 serve 流：往界面推帧，记着这条流上还没交回的调用。
struct Executor {
    id: u64,
    frames: mpsc::UnboundedSender<BrowserServeFrame>,
    calls: HashSet<String>,
}

/// 交给界面、还没交回的一次调用。
struct Pending {
    session_id: String,
    /// 发起它的工具调用：出卡用它的工具名，送审按它的会话、模型与回合。
    exec: ToolExecution,
    turn: u64,
    executor: u64,
    settle: oneshot::Sender<BrowserToolOutcome>,
}

#[derive(Default)]
struct State {
    executors: Vec<Executor>,
    pending: HashMap<String, Pending>,
    /// 卡上选的授权范围，界面在应答审批之前交来；按调用 id 记，取出即删。
    card_grants: HashMap<String, BrowserPermissionGrant>,
    /// 每个会话用过浏览器的那一轮：轮末据此通知界面。
    used_turns: HashMap<String, u64>,
    /// 收起了浏览器工具的 agent 与收起所在的作用域。
    hidden: HashMap<String, Context>,
}

fn unavailable() -> BrowserToolOutcome {
    BrowserToolOutcome::tool_error(UNAVAILABLE_CODE, None)
}

/// 截图按媒体类型落盘成文件附件时的文件名，保证扩展名与字节一致，供 Markdown 本机图片与 `send_file` 按扩展名识别为图片。
fn screenshot_file_name(media_type: &str) -> &'static str {
    match media_type {
        "image/jpeg" => "screenshot.jpg",
        "image/webp" => "screenshot.webp",
        "image/gif" => "screenshot.gif",
        _ => "screenshot.png",
    }
}

/// 将已通过图片准入的原始截图字节存成文件附件，返回供模型引用的本机绝对路径。
async fn save_screenshot_file(
    store: &ftai_agent::attachments::AttachmentStore,
    data: Vec<u8>,
    media_type: &str,
) -> Option<String> {
    let file = store
        .save_file(data, Some(screenshot_file_name(media_type)))
        .await
        .ok()?;
    let path = store.file_host_path(&file).ok()?;
    let path = path.to_string_lossy().into_owned();
    // Windows 路径里的 `\`（如 `\.ftai`）拼进 Markdown 图片语法时会被 CommonMark 当成转义符吞掉；
    // 统一成 `/` 后，Markdown 本机图片、`send_file` 与文件预览都能原样解析。
    Some(if cfg!(windows) {
        path.replace('\\', "/")
    } else {
        path
    })
}

struct SavedScreenshot {
    content: Result<ftai_agent::attachments::ImageRef, String>,
    path: Option<String>,
}

/// 截图的 data URL 拆成媒体类型与字节（同 0.12 的 `^data:(image/(png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$` 加
/// `Buffer.from(…, 'base64')`：不要求补齐，末尾多出的位不管）；不是这个样子的为 None。
fn screenshot_data(data_url: &str) -> Option<(&'static str, Vec<u8>)> {
    let (media_type, payload) = data_url.strip_prefix("data:")?.split_once(";base64,")?;
    let media_type = ["image/png", "image/jpeg", "image/webp", "image/gif"]
        .into_iter()
        .find(|known| *known == media_type)?;
    let body = payload.trim_end_matches('=');
    if body.is_empty()
        || payload.len() - body.len() > 2
        || !body
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'+' || byte == b'/')
    {
        return None;
    }
    let lenient = base64::engine::GeneralPurpose::new(
        &base64::alphabet::STANDARD,
        base64::engine::GeneralPurposeConfig::new()
            .with_decode_padding_mode(base64::engine::DecodePaddingMode::Indifferent)
            .with_decode_allow_trailing_bits(true),
    );
    Some((media_type, lenient.decode(body).unwrap_or_default()))
}

pub struct FtaiBrowser {
    ctx: Context,
    engine: Arc<Engine>,
    registry: Arc<ToolRegistry>,
    sites: SitePermissionStore,
    permissions: Mutex<Option<Arc<BrowserPermissions>>>,
    /// 子 agent 与侧聊收起的工具名：内置套与 Chrome 套的并集。可用性翻转时不必重建已有的收起，也不会有一步漏掉新出现的
    /// `browser_dialog`。
    tool_names: Vec<String>,
    next_executor: AtomicU64,
    state: Mutex<State>,
}

/// 会话日志（事件 JSON）。
fn events_of(engine: &Engine, session_id: &str) -> Vec<Value> {
    engine
        .session(session_id)
        .ok()
        .flatten()
        .map(|session| session.events_json())
        .unwrap_or_default()
}

/// 会话里最近一轮的序号（`turn/start`），还没有时为 0。
fn current_turn(events: &[Value]) -> u64 {
    events
        .iter()
        .rev()
        .find(|event| event["type"] == "turn/start")
        .and_then(|event| event["data"]["turn"].as_u64())
        .unwrap_or(0)
}

/// 会话里最近一轮由定时任务发起：最近一个 `turn/start` 之后有 `source.kind` 为 `schedule` 的用户消息（同电脑操控插件）。
/// 轮次一推进就重新算：上一轮是定时任务、这一轮是用户自己发的，就是有人看着。
fn scheduled_turn(events: &[Value]) -> bool {
    let mut scheduled = false;
    for event in events {
        match event["type"].as_str() {
            Some("turn/start") => scheduled = false,
            Some("user/message") if event["data"]["source"]["kind"] == "schedule" => {
                scheduled = true
            }
            _ => {}
        }
    }
    scheduled
}

/// Chrome 标签页编号的前缀（`external:<实例>:<编号>`，界面的 parseExternalTabId）。
const CHROME_TAB_PREFIX: &str = "external:";

/// 这一轮或这个标签不能显示给用户（见 [`FtaiBrowser::screen_display`]），模型看到的是 `browser_show_unavailable`。
const SHOW_UNAVAILABLE_CODE: &str = "show_unavailable";

/// 这次调用里「显示给用户」怎么办（见 [`FtaiBrowser::screen_display`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Display {
    /// 照常交给界面。
    Pass,
    /// `browser_show` 显示不了：在宿主这一侧以 `browser_show_unavailable` 结束，不交给界面。
    Refused,
    /// `browser_open` 带 `visible: true` 而没人看着：标签照常打开但不显示，结果里写明没显示。
    Unseen,
}

/// 这个对话用过 Chrome：之前的浏览器调用点名了 Chrome（`browser: "chrome"`），或用过 Chrome 的标签页。
fn uses_chrome(events: &[Value]) -> bool {
    events
        .iter()
        .filter(|event| event["type"] == "tool/call")
        .any(|event| {
            let data = &event["data"];
            if !data["name"]
                .as_str()
                .is_some_and(|name| name.starts_with("browser_"))
            {
                return false;
            }
            let arguments = ftai_agent::args::parse(data["arguments"].as_str().unwrap_or_default());
            arguments["browser"] == "chrome"
                || arguments["tabId"]
                    .as_str()
                    .is_some_and(|id| id.starts_with(CHROME_TAB_PREFIX))
        })
}

/// 本对话已允许的站点（插件记录折叠）。
fn session_grants(events: &[Value], kind: Kind) -> Vec<String> {
    let mut granted: Vec<String> = Vec::new();
    for event in events.iter().filter(|event| event["type"] == GRANT_RECORD) {
        let data = &event["data"];
        if data["kind"].as_str() != Some(kind.as_str()) {
            continue;
        }
        if let Some(origin) = normalize_site_origin(&data["origin"])
            && !granted.contains(&origin)
        {
            granted.push(origin);
        }
    }
    granted
}

impl FtaiBrowser {
    /// 交给界面、还没交回的那次调用。
    fn pending_exec(&self, call_id: &str) -> Option<ToolExecution> {
        let state = self.state.lock().unwrap();
        state
            .pending
            .get(call_id)
            .map(|pending| pending.exec.clone())
    }

    fn permissions(&self) -> Arc<BrowserPermissions> {
        self.permissions
            .lock()
            .unwrap()
            .clone()
            .expect("permissions are set up with the service")
    }

    /// 这一轮有人看着这个对话的浏览器：不是侧聊、不是子 agent，这一轮也不是定时任务发起的。判法同电脑操控插件。
    /// 侧聊与子 agent 本来就收起了浏览器工具（见 [`FtaiBrowser::update_visibility`]），这里是调用仍到了执行这一步时的兜底。
    fn attended(&self, session_id: &str) -> bool {
        let side_chat = self
            .ctx
            .get(FTAI_SESSIONS)
            .is_some_and(|sessions| sessions.is_side_chat(session_id));
        if side_chat {
            return false;
        }
        let events = events_of(&self.engine, session_id);
        let subagent = events
            .iter()
            .any(|event| event["type"] == "subagent/descriptor");
        !subagent && !scheduled_turn(&events)
    }

    /// 照 Codex，要不要把浏览器显示给用户由模型决定，但只给有人看着的轮次。没人看着的轮次（子 agent、侧聊、定时任务）
    /// 与 Chrome 的标签（在用户自己的 Chrome 里，右栏显示不了）：`browser_show` 不论显示还是收起都在这里拒绝，不交给界面；
    /// 带 `visible: true` 开标签时标签照常打开，交给界面的「显示」改成 false，由调用方在结果里写明没显示。
    fn screen_display(
        &self,
        tool: BrowserToolName,
        session_id: &str,
        arguments: &mut Map<String, Value>,
    ) -> Display {
        match tool {
            BrowserToolName::BrowserShow => {
                let chrome_tab = arguments
                    .get("tabId")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.starts_with(CHROME_TAB_PREFIX));
                if chrome_tab || !self.attended(session_id) {
                    Display::Refused
                } else {
                    Display::Pass
                }
            }
            BrowserToolName::BrowserOpen
                if arguments.get("visible") == Some(&Value::Bool(true))
                    && !self.attended(session_id) =>
            {
                arguments.insert("visible".into(), Value::Bool(false));
                Display::Unseen
            }
            _ => Display::Pass,
        }
    }

    /// 交给最近打开的那条流，等界面交回结果；没有流时直接不可用。
    async fn dispatch(
        self: &Arc<Self>,
        tool: BrowserToolName,
        exec: &ToolExecution,
        arguments: Map<String, Value>,
    ) -> BrowserToolOutcome {
        let session_id = exec.agent.id.clone();
        let turn = current_turn(&events_of(&self.engine, &session_id));
        let (settle, outcome) = oneshot::channel();
        {
            let mut state = self.state.lock().unwrap();
            let Some(executor) = state.executors.last_mut() else {
                return unavailable();
            };
            executor.calls.insert(exec.call_id.clone());
            let _ = executor.frames.send(BrowserServeFrame::Call {
                call_id: exec.call_id.clone(),
                session_id: session_id.clone(),
                turn,
                tool,
                arguments,
            });
            let executor = executor.id;
            state.used_turns.insert(session_id.clone(), turn);
            state.pending.insert(
                exec.call_id.clone(),
                Pending {
                    session_id,
                    exec: exec.clone(),
                    turn,
                    executor,
                    settle,
                },
            );
        }
        // 这一轮被取消时丢弃这个 future：通知界面中止执行（见 CancelOnDrop）
        let guard = CancelOnDrop {
            service: Arc::downgrade(self),
            call_id: exec.call_id.clone(),
            armed: true,
        };
        let result = outcome.await.unwrap_or_else(|_| unavailable());
        guard.disarm();
        result
    }

    /// 结束一次调用：从登记里移走，返回它所在的流。
    fn finish(&self, call_id: &str) -> Option<Pending> {
        let mut state = self.state.lock().unwrap();
        state.card_grants.remove(call_id);
        let pending = state.pending.remove(call_id)?;
        if let Some(executor) = state
            .executors
            .iter_mut()
            .find(|executor| executor.id == pending.executor)
        {
            executor.calls.remove(call_id);
        }
        Some(pending)
    }

    async fn execute(self: &Arc<Self>, tool: BrowserToolName, exec: ToolExecution) -> ToolResult {
        let mut arguments = match ftai_agent::args::parse(&exec.arguments) {
            Value::Object(arguments) => arguments,
            _ => Map::new(),
        };
        let display = self.screen_display(tool, &exec.agent.id, &mut arguments);
        let mut outcome = match display {
            Display::Refused => BrowserToolOutcome::tool_error(SHOW_UNAVAILABLE_CODE, None),
            _ => self.dispatch(tool, &exec, arguments).await,
        };
        // 要求了显示却没人看着：标签开好了但用户看不到，照 browser_show 被拒时的说明告诉模型，免得它在回复里说已经打开给
        // 用户看。放在边界外的 fields 里（同界面交回的 pending），开标签失败时没有页面结果，不加
        if display == Display::Unseen
            && let BrowserToolOutcome::Page { fields, .. } = &mut outcome
        {
            let fields = fields.get_or_insert_with(Map::new);
            fields.insert("visible".into(), Value::Bool(false));
            if let Some(hint) = result::definitions()
                .prompts
                .error_hints
                .get(SHOW_UNAVAILABLE_CODE)
            {
                fields.insert("hint".into(), Value::String(hint.clone()));
            }
        }
        // 用户没让这个对话用 Chrome 时，不在标签列表里提 Chrome 连不上：模型会把它当成要处理的问题。真要用 Chrome 时，
        // browser_open 选 Chrome 照样报连不上并要求停下来问用户
        if let BrowserToolOutcome::Tabs {
            chrome_unavailable, ..
        } = &mut outcome
            && chrome_unavailable.is_some()
            && !uses_chrome(&events_of(&self.engine, &exec.agent.id))
        {
            *chrome_unavailable = None;
        }
        let result = browser_tool_result(&outcome, &mut content_nonce);
        let mut texts = Vec::new();
        let mut images = Vec::new();
        let mut saved_path = None;
        for part in result.parts {
            match part {
                Part::Text(text) => texts.push(text),
                Part::Image(data_url) => {
                    let saved = self.save_screenshot(&exec.agent.id, &data_url).await;
                    if saved.path.is_some() {
                        saved_path = saved.path;
                    }
                    match saved.content {
                        Ok(image) => images.push(ToolContent::Image { attachment: image }),
                        Err(note) => texts.push(note),
                    }
                }
            }
        }
        // 截图落盘成功时把本机绝对路径写进末尾摘要 JSON，供模型按需用 Markdown 图片语法或 `send_file` 展示给用户
        if let Some(path) = saved_path
            && matches!(outcome, BrowserToolOutcome::Image { .. })
            && let Some(last) = texts.last_mut()
            && let Ok(Value::Object(mut summary)) = serde_json::from_str::<Value>(last)
        {
            summary.insert("path".into(), Value::String(path));
            *last = serde_json::to_string(&summary).expect("serializable");
        }
        if result.failed {
            // 失败的内容就是给模型的 JSON，不加 `Error: `；截图不进失败结果（同 0.12 抛出的 BrowserToolFailure）
            return ToolResult {
                is_error: true,
                error: Some(ToolErrorInfo::new(FAILURE_NAME, FAILURE_CODE)),
                ..ToolResult::ok(texts.join("\n"))
            };
        }
        // 同 0.12 的 render：先截图，再每段文字各一块
        images.extend(texts.into_iter().map(ToolContent::text));
        ToolResult::with_content(images)
    }

    /// 截图存成图片附件交给模型，并同时将通过准入的原始截图存成带扩展名的文件附件供模型按需交付给用户。
    /// 当前模型不收图但模型路由已解析且图片本身合规时，仍存下文件附件以返回 `path`。
    async fn save_screenshot(&self, agent: &str, data_url: &str) -> SavedScreenshot {
        let unavailable = |reason: &str| format!("[screenshot unavailable: {reason}]");
        let not_stored = || unavailable("the image could not be stored");
        let rejected = |reason: String| SavedScreenshot {
            content: Err(reason),
            path: None,
        };
        let Some((media_type, data)) = screenshot_data(data_url) else {
            return rejected(unavailable("the image data is invalid"));
        };
        let (Some(store), Some(model)) =
            (self.ctx.get(ATTACHMENTS), self.engine.current_model(agent))
        else {
            return rejected(unavailable("the current model route could not be resolved"));
        };
        let input = ImageInput {
            data: data.clone(),
            media_type: media_type.to_owned(),
            name: None,
        };
        match model.images {
            Some(true) => match store.save_images(vec![input]).await {
                Ok(images) => match images.into_iter().next() {
                    Some(image) => SavedScreenshot {
                        content: Ok(image),
                        path: save_screenshot_file(&store, data, media_type).await,
                    },
                    None => rejected(not_stored()),
                },
                Err(error) if error.code.is_image_admission() => {
                    rejected(unavailable(&error.to_string()))
                }
                Err(_) => rejected(not_stored()),
            },
            Some(false) => {
                let note =
                    unavailable(&format!("model \"{}\" does not accept images", model.model));
                let path = match store.validate_image(input).await {
                    Ok(()) => save_screenshot_file(&store, data, media_type).await,
                    Err(_) => None,
                };
                SavedScreenshot {
                    content: Err(note),
                    path,
                }
            }
            // 路由目录里没有这个模型：0.12 查模型信息出错，落到存不下的那一句
            None => rejected(not_stored()),
        }
    }

    /// 在 `scope` 上注册这些浏览器工具，`scope` 撤销时随之撤下（注册表同时中止它们还在执行的调用）。
    fn register_tools(
        self: &Arc<Self>,
        scope: &Context,
        schemas: &[ToolSchema],
    ) -> anyhow::Result<()> {
        for schema in schemas {
            let name: BrowserToolName = serde_json::from_value(Value::String(schema.name.clone()))?;
            let tool = Tool {
                executor: Arc::new(BrowserTool {
                    name,
                    service: Arc::downgrade(self),
                }),
                schema: schema.clone(),
                needs_approval: false,
            };
            // browser_open、browser_navigate 与 browser_keep 常驻；其余（含 browser_tabs）按需经 tool_search 加载。
            // browser_keep 常驻：每一轮用过浏览器都要决定标签留不留，实测模型不会为它先去加载工具。
            // browser_navigate 常驻：同一任务连看几页应在当前标签里跳转，实测它要先加载时，flash 级模型会改用 browser_open，
            // 每一页都新开一个后台标签，用户看着的标签一动不动。
            if matches!(
                name,
                BrowserToolName::BrowserOpen
                    | BrowserToolName::BrowserNavigate
                    | BrowserToolName::BrowserKeep
            ) {
                self.registry.register(scope, None, tool)?;
            } else {
                self.registry.register_deferred(scope, None, GROUP, tool)?;
            }
        }
        self.registry.tool_group(
            scope,
            GROUP,
            ToolGroup {
                purpose: "Read, inspect, or act on browser pages after browser_open, or list and close tabs".into(),
                instructions: String::new(),
            },
        );
        Ok(())
    }

    /// 在 `scope` 上注册 `tool:browser` 段：`chrome` 时是带 Chrome 用法的那段。收起了工具的 agent（子 agent、侧聊）不出现这一段。
    fn register_section(&self, scope: &Context, chrome: bool) {
        self.registry.section_with(
            scope,
            None,
            SECTION,
            SECTION_ORDER,
            Arc::new(move |input| {
                if !shows_browser(input) {
                    return String::new();
                }
                let prompts = &result::definitions().prompts;
                if chrome {
                    prompts.namespace_with_chrome.clone()
                } else {
                    prompts.namespace.clone()
                }
            }),
        );
    }

    /// 每一步组装之前：子 agent 与侧聊收起浏览器工具（每步重新收起，agent 结束时注册表会忘掉它的收起）。
    fn update_visibility(&self, agent: &str) {
        let side_chat = self
            .ctx
            .get(FTAI_SESSIONS)
            .is_some_and(|sessions| sessions.is_side_chat(agent));
        let hide = side_chat
            || events_of(&self.engine, agent)
                .iter()
                .any(|event| event["type"] == "subagent/descriptor");
        let mut state = self.state.lock().unwrap();
        if let Some(scope) = state.hidden.remove(agent) {
            scope.dispose();
        }
        if !hide {
            return;
        }
        let scope = self.ctx.child(&format!("browser:{agent}"));
        let filter = ToolFilter {
            allow: None,
            deny: Some(self.tool_names.clone()),
        };
        if self.registry.restrict(&scope, agent, filter).is_ok() {
            state.hidden.insert(agent.to_owned(), scope);
        }
    }

    /// 一轮结束：本轮的权限记忆作废；用过浏览器的这一轮推一帧轮末，带上这一轮是不是正常做完。
    fn turn_ended(&self, session_id: &str, turn: u64, completed: bool) {
        self.permissions().end_turn(session_id);
        let mut state = self.state.lock().unwrap();
        if state.used_turns.get(session_id) != Some(&turn) {
            return;
        }
        state.used_turns.remove(session_id);
        for executor in &state.executors {
            let _ = executor.frames.send(BrowserServeFrame::TurnEnd {
                session_id: session_id.to_owned(),
                turn,
                completed,
            });
        }
    }

    /// 界面接收浏览器调用的流：先推 `ready`，之后是调用、取消与轮末。
    fn serve(self: &Arc<Self>) -> ServeStream {
        let (frames, receiver) = mpsc::unbounded_channel();
        let _ = frames.send(BrowserServeFrame::Ready);
        let id = self.next_executor.fetch_add(1, Ordering::Relaxed);
        self.state.lock().unwrap().executors.push(Executor {
            id,
            frames,
            calls: HashSet::new(),
        });
        ServeStream {
            receiver,
            service: Arc::downgrade(self),
            id,
        }
    }

    /// 流断开：撤下这条流，它上面还没交回的调用按浏览器不可用结束。
    fn executor_closed(&self, id: u64) {
        let calls: Vec<String> = {
            let mut state = self.state.lock().unwrap();
            let Some(index) = state
                .executors
                .iter()
                .position(|executor| executor.id == id)
            else {
                return;
            };
            state.executors.remove(index).calls.into_iter().collect()
        };
        for call_id in calls {
            if let Some(pending) = self.finish(&call_id) {
                let _ = pending.settle.send(unavailable());
            }
        }
    }

    /// 交回一次调用的结果。调用已结束（取消、流断开后迟到）时忽略。
    fn complete(&self, call_id: &str, outcome: BrowserToolOutcome) {
        if let Some(pending) = self.finish(call_id) {
            let _ = pending.settle.send(outcome);
        }
    }

    /// 执行中要一项权限。调用已结束时按取消。
    async fn request_permission(
        &self,
        call_id: &str,
        ask: BrowserPermissionAsk,
    ) -> PermissionResult {
        let call = {
            let state = self.state.lock().unwrap();
            state.pending.get(call_id).map(|pending| PermissionCall {
                session_id: pending.session_id.clone(),
                turn: pending.turn,
                call_id: call_id.to_owned(),
            })
        };
        let Some(call) = call else {
            return CANCELLED;
        };
        self.permissions().request(call, ask).await
    }

    /// 卡上选的授权范围，在应答这张卡的审批之前交来。
    fn choose_grant(&self, call_id: &str, grant: BrowserPermissionGrant) {
        let mut state = self.state.lock().unwrap();
        if !state.pending.contains_key(call_id) {
            return;
        }
        state.card_grants.insert(call_id.to_owned(), grant);
    }
}

/// 一次调用在等界面时被丢弃（这一轮取消）：通知界面中止执行，迟到的结果忽略。
struct CancelOnDrop {
    service: Weak<FtaiBrowser>,
    call_id: String,
    armed: bool,
}

impl CancelOnDrop {
    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for CancelOnDrop {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let Some(service) = self.service.upgrade() else {
            return;
        };
        if let Some(pending) = service.finish(&self.call_id) {
            let state = service.state.lock().unwrap();
            if let Some(executor) = state
                .executors
                .iter()
                .find(|executor| executor.id == pending.executor)
            {
                let _ = executor.frames.send(BrowserServeFrame::Cancel {
                    call_id: self.call_id.clone(),
                });
            }
        }
    }
}

/// serve 流：转发帧；被丢弃（连接断开、界面关掉）时撤下这条流。
struct ServeStream {
    receiver: mpsc::UnboundedReceiver<BrowserServeFrame>,
    service: Weak<FtaiBrowser>,
    id: u64,
}

impl futures::Stream for ServeStream {
    type Item = Result<BrowserServeFrame, RemoteError>;

    fn poll_next(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> Poll<Option<Self::Item>> {
        match self.receiver.poll_recv(cx) {
            Poll::Ready(Some(frame)) => Poll::Ready(Some(Ok(frame))),
            Poll::Ready(None) => Poll::Ready(None),
            Poll::Pending => Poll::Pending,
        }
    }
}

impl Drop for ServeStream {
    fn drop(&mut self) {
        if let Some(service) = self.service.upgrade() {
            service.executor_closed(self.id);
        }
    }
}

/// 权限判定要的宿主能力。
struct Deps {
    service: Weak<FtaiBrowser>,
}

impl Deps {
    fn service(&self) -> Option<Arc<FtaiBrowser>> {
        self.service.upgrade()
    }
}

impl PermissionDeps for Deps {
    fn allows_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<bool>> {
        let origin = origin.to_owned();
        async move {
            match self.service() {
                Some(service) => service.sites.allows(kind, &origin).await,
                None => Ok(false),
            }
        }
        .boxed()
    }

    fn grant_always(&self, kind: Kind, origin: &str) -> BoxFuture<'_, anyhow::Result<()>> {
        let origin = origin.to_owned();
        async move {
            let service = self
                .service()
                .ok_or_else(|| anyhow::anyhow!("the browser plugin is gone"))?;
            service.sites.grant(kind, &origin).await
        }
        .boxed()
    }

    fn allows_session(&self, call: &PermissionCall, kind: Kind, origin: &str) -> bool {
        self.service().is_some_and(|service| {
            session_grants(&events_of(&service.engine, &call.session_id), kind)
                .iter()
                .any(|granted| granted == origin)
        })
    }

    fn grant_session(&self, call: &PermissionCall, kind: Kind, origin: &str) {
        let Some(service) = self.service() else {
            return;
        };
        if self.allows_session(call, kind, origin) {
            return;
        }
        if let Err(error) = service.engine.append_plugin_record(
            &call.session_id,
            GRANT_RECORD,
            json!({ "kind": kind.as_str(), "origin": origin }),
        ) {
            tracing::warn!("ftai-browser: recording the session grant failed: {error:#}");
        }
    }

    fn mode(&self, call: &PermissionCall) -> Mode {
        // 按会话此刻生效的权限推出的预设（核心的 Engine::permissions）；会话不在宿主上时按问用户
        let preset = self.service().and_then(|service| {
            service
                .engine
                .permissions(&call.session_id)
                .ok()
                .flatten()
                .map(|permissions| permissions.preset)
        });
        match preset.as_deref() {
            Some(FULL_ACCESS_PRESET) => Mode::Full,
            Some(GUARDIAN_PRESET) => Mode::Guardian,
            _ => Mode::Ask,
        }
    }

    fn review(
        &self,
        call: &PermissionCall,
        ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, PermissionResult> {
        let call = call.clone();
        let ask = ask.clone();
        async move {
            let prompts = &definitions().prompts;
            let Some(service) = self.service() else {
                return CANCELLED;
            };
            let Some(exec) = service.pending_exec(&call.call_id) else {
                return CANCELLED;
            };
            // guardian 现取：没有组合时按审查失败拒绝，不弹用户卡（0.12 在 Guardian 没挂上时同样如此）
            let Some(guardian) = service.ctx.get(FTAI_GUARDIAN) else {
                return PermissionResult::ReviewDenied {
                    reason: prompts
                        .review_failed
                        .replace("{detail}", "automatic review is not available"),
                };
            };
            let mut arguments = json!({
                "origin": ask.origin,
                "url": ask.url,
                "browser": ask.browser,
            });
            let tool = match ask.kind {
                Kind::Access => "access_browser_origin",
                Kind::Upload => {
                    // 上传要让审查模型看到具体是哪些本机文件，判断是否与任务相关、是否外泄敏感文件
                    arguments["paths"] = json!(ask.paths.clone().unwrap_or_default());
                    "upload_browser_files"
                }
            };
            let operation = ReviewedOperation {
                tool: tool.into(),
                arguments,
            };
            match guardian.review_action(&exec, operation).await {
                ReviewDecision::Allow => PermissionResult::Allowed,
                ReviewDecision::Cancel => CANCELLED,
                ReviewDecision::Deny { reason, .. } if reason.trim().is_empty() => {
                    PermissionResult::ReviewDenied {
                        reason: prompts.review_denied_without_reason.clone(),
                    }
                }
                ReviewDecision::Deny { reason, .. } => PermissionResult::ReviewDenied { reason },
            }
        }
        .boxed()
    }

    fn ask_user(
        &self,
        call: &PermissionCall,
        ask: &BrowserPermissionAsk,
    ) -> BoxFuture<'_, CardAnswer> {
        let call = call.clone();
        let reason = match ask.kind {
            Kind::Access => format!("Allow access to {}", ask.origin),
            Kind::Upload => format!(
                "Allow uploading {} file(s) to {}",
                ask.paths.as_ref().map_or(0, Vec::len),
                ask.origin
            ),
        };
        async move {
            let Some(service) = self.service() else {
                return CardAnswer::Cancel;
            };
            let Some(exec) = service.pending_exec(&call.call_id) else {
                return CardAnswer::Cancel;
            };
            let outcome = service
                .engine
                .request_approval(ApprovalRequest {
                    session_id: call.session_id.clone(),
                    tool_name: exec.name,
                    call_id: Some(call.call_id.clone()),
                    reason: Some(reason),
                    ..ApprovalRequest::default()
                })
                .await
                .map(|decision| decision.outcome);
            match outcome {
                Ok(Outcome::AllowedOnce) => {
                    let grant = service
                        .state
                        .lock()
                        .unwrap()
                        .card_grants
                        .remove(&call.call_id);
                    CardAnswer::Accept(grant.unwrap_or(BrowserPermissionGrant::Once))
                }
                Ok(Outcome::Cancelled) => CardAnswer::Cancel,
                // 不在一轮里（迟到的请求）等申请不出去的情况按拒绝：权限是安全边界，出错不放行
                Ok(Outcome::Rejected | Outcome::Unavailable) | Err(_) => CardAnswer::Decline,
            }
        }
        .boxed()
    }
}

/// 一个 `browser_*` 工具的执行者。
struct BrowserTool {
    name: BrowserToolName,
    service: Weak<FtaiBrowser>,
}

impl ToolExecutor for BrowserTool {
    fn execute(&self, exec: ToolExecution, _cwd: PathBuf) -> BoxFuture<'static, ToolResult> {
        let name = self.name;
        let service = self.service.clone();
        async move {
            match service.upgrade() {
                Some(service) => service.execute(name, exec).await,
                None => ToolResult::error("the browser plugin is not running"),
            }
        }
        .boxed()
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CompleteParams {
    call_id: String,
    /// 先收成 JSON 再读成 [`BrowserToolOutcome`]（[`BrowserToolOutcome::from_ui`]）：读不出来的结果也要结束这次调用，
    /// 交给参数校验的话 remote 直接报错，模型会一直等到这一轮被取消。
    outcome: Value,
}

/// 权限请求读不出来时 remote 直接报错，界面按拒绝处理（browser-tool-bridge.service），同样不放行。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PermissionParams {
    call_id: String,
    ask: BrowserPermissionAsk,
}

/// 范围读不出来时 remote 直接报错，这张卡按「允许一次」处理（同没交来）。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct GrantParams {
    call_id: String,
    grant: BrowserPermissionGrant,
}

#[derive(Deserialize)]
struct OriginParams {
    origin: String,
}

fn internal(error: anyhow::Error) -> RemoteError {
    RemoteError::internal(format!("{error:#}"))
}

pub fn plugin() -> PluginSpec {
    PluginSpec::new("browser", |ctx: Context, config: Config| async move {
        let get = |name: &str| anyhow::anyhow!("{name} is not provided");
        let registry = ctx.get(TOOLS).ok_or_else(|| get("tools"))?;
        let remote = ctx.get(REMOTE).ok_or_else(|| get("remote"))?;
        let definitions = definitions();
        let tool_set = |set: &[Value]| -> anyhow::Result<Vec<ToolSchema>> {
            Ok(set
                .iter()
                .map(|schema| serde_json::from_value(schema.clone()))
                .collect::<Result<_, _>>()?)
        };
        let builtin = tool_set(&definitions.tools.builtin)?;
        let chrome = tool_set(&definitions.tools.chrome)?;
        // browser.json 的工具名都在 BrowserToolName 里（tests/typescript.rs 核对两边一致）：起来时就核对两套，切换时不会再失败
        for schema in builtin.iter().chain(&chrome) {
            serde_json::from_value::<BrowserToolName>(Value::String(schema.name.clone()))?;
        }
        let mut tool_names: Vec<String> = builtin
            .iter()
            .chain(&chrome)
            .map(|schema| schema.name.clone())
            .collect();
        tool_names.sort();
        tool_names.dedup();
        let service = Arc::new(FtaiBrowser {
            ctx: ctx.clone(),
            engine: ctx.get(ENGINE).ok_or_else(|| get("agents"))?,
            registry: registry.clone(),
            sites: SitePermissionStore::new(
                config.site_permissions_path,
                config.legacy_preferences_path,
            ),
            permissions: Mutex::new(None),
            tool_names,
            next_executor: AtomicU64::new(1),
            state: Mutex::default(),
        });
        *service.permissions.lock().unwrap() = Some(BrowserPermissions::new(Arc::new(Deps {
            service: Arc::downgrade(&service),
        })));

        // 两套里一字不差的工具（点击、填写、截图等）挂在插件作用域上：可用性翻转时不撤，模型正在用的调用照常做完。只有两套
        // 不同的工具（说明里带不带 Chrome、只有 Chrome 才有的 browser_dialog）与 tool:browser 段跟随 Chrome 扩展开不开放：每次
        // 变化撤下上一套、在新的子作用域里注册当前那一套，被撤下那份上还在执行的调用随之中止，按工具不可用交给模型。第一套
        // 在这里同步注册好，插件启动完时工具就已就绪
        let shared: Vec<ToolSchema> = builtin
            .iter()
            .filter(|schema| chrome.contains(schema))
            .cloned()
            .collect();
        let only = |set: Vec<ToolSchema>| -> Vec<ToolSchema> {
            set.into_iter()
                .filter(|schema| !shared.contains(schema))
                .collect()
        };
        let (builtin, chrome) = (only(builtin), only(chrome));
        service.register_tools(&ctx, &shared)?;
        let weak = Arc::downgrade(&service);
        ftai_ext::availability::follow(
            &ctx,
            AVAILABILITY_KEY,
            "chrome-availability",
            move |scope, available| {
                if let Some(service) = weak.upgrade() {
                    let schemas = if available { &chrome } else { &builtin };
                    if let Err(error) = service.register_tools(&scope, schemas) {
                        tracing::warn!("registering the browser tools failed: {error:#}");
                    }
                    service.register_section(&scope, available);
                }
                async {}
            },
        );
        // 确认策略管所有浏览器动作，紧跟在 tool:browser 后面单独成段。
        registry.section_with(
            &ctx,
            None,
            POLICY_SECTION,
            SECTION_ORDER + 1,
            Arc::new(|input| {
                if shows_browser(input) {
                    result::definitions().prompts.confirmation_policy.clone()
                } else {
                    String::new()
                }
            }),
        );

        let releasing = service.clone();
        ctx.effect(move || {
            for (_, scope) in releasing.state.lock().unwrap().hidden.drain() {
                scope.dispose();
            }
        });
        let stepping = Arc::downgrade(&service);
        ctx.on::<PreAssemblePoint, _, _>(move |input: PreAssemble| {
            if let Some(service) = stepping.upgrade() {
                service.update_visibility(&input.agent.id);
            }
            async {}
        });
        let ending = Arc::downgrade(&service);
        ctx.on::<SessionEventPoint, _, _>(move |notice: SessionEventNotice| {
            if notice.event["type"] == "turn/end"
                && let (Some(service), Some(turn)) =
                    (ending.upgrade(), notice.event["data"]["turn"].as_u64())
            {
                let completed = notice.event["data"]["reason"]["kind"] == "completed";
                service.turn_ended(&notice.session_id, turn, completed);
            }
            async {}
        });

        let shared = service.clone();
        remote.stream(&ctx, "ftaiBrowser.serve", move |(): ()| shared.serve())?;
        let shared = service.clone();
        remote.call(
            &ctx,
            "ftaiBrowser.complete",
            move |params: CompleteParams| {
                shared.complete(&params.call_id, BrowserToolOutcome::from_ui(params.outcome));
                async { Ok::<_, RemoteError>(()) }
            },
        )?;
        let shared = service.clone();
        remote.call(
            &ctx,
            "ftaiBrowser.requestPermission",
            move |params: PermissionParams| {
                let service = shared.clone();
                async move {
                    Ok::<_, RemoteError>(
                        service
                            .request_permission(&params.call_id, params.ask)
                            .await,
                    )
                }
            },
        )?;
        let shared = service.clone();
        remote.call(
            &ctx,
            "ftaiBrowser.chooseGrant",
            move |params: GrantParams| {
                shared.choose_grant(&params.call_id, params.grant);
                async { Ok::<_, RemoteError>(()) }
            },
        )?;
        let shared = service.clone();
        remote.call(&ctx, "ftaiBrowser.listSitePermissions", move |(): ()| {
            let service = shared.clone();
            async move { service.sites.list().await.map_err(internal) }
        })?;
        let shared = service.clone();
        remote.call(
            &ctx,
            "ftaiBrowser.revokeSitePermission",
            move |params: OriginParams| {
                let service = shared.clone();
                async move {
                    if let Some(origin) = normalize_site_origin(&Value::String(params.origin)) {
                        service.sites.remove(&origin).await.map_err(internal)?;
                    }
                    Ok(())
                }
            },
        )?;
        Ok(())
    })
    .inject(&[TOOLS.name(), REMOTE.name(), ENGINE.name()])
}
