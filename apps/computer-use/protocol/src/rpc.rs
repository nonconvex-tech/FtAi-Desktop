//! JSON-RPC 2.0 的信封、方法名与错误。
//!
//! 错误分两层：协议层（JSON 坏了、方法不存在、参数不对）用 JSON-RPC 标准码；
//! 业务错误一律用 `-32000`，稳定的错误码字符串放在 `error.data.code`，
//! 调用方按它分支、在界面一侧翻译，不依赖 `message` 的措辞。

use crate::types::{BlockReason, PermissionKind};
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const JSONRPC_VERSION: &str = "2.0";

/// JSON-RPC 2.0 标准错误码与本协议的业务错误码。
pub mod rpc_code {
    /// 收到的一行不是合法 JSON。
    pub const PARSE_ERROR: i64 = -32700;
    /// 是 JSON，但不是合法的请求对象（如缺 `method`）。
    pub const INVALID_REQUEST: i64 = -32600;
    /// 方法不存在。
    pub const METHOD_NOT_FOUND: i64 = -32601;
    /// 参数缺失、类型不对或取值不认识。
    pub const INVALID_PARAMS: i64 = -32602;
    /// 小程序自身出错（不该发生的情况）。
    pub const INTERNAL_ERROR: i64 = -32603;
    /// 业务错误一律用这个码，具体原因看 `error.data.code`。
    pub const BUSINESS_ERROR: i64 = -32000;
}

/// 全部方法：读取方法，加上写入动作。
///
/// 写动作先走后台（AX、定向发键、后台原始点击与后台滚轮），后台走不通时按 `foreground` 参数决定
/// 能不能自动短抢前台：不许抢就回 `foreground_not_allowed`。没有单独的「激活应用」方法（原有的
/// `app.activate` 已删掉）：抢前台只在动作内部发生，做完立刻还。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Method {
    /// `hello`：协议版本、小程序版本、系统版本、核对方式、能否按窗口截图。
    Hello,
    /// `permissions.status`：辅助功能、屏幕录制是否已授权。
    PermissionsStatus,
    /// `permissions.request`：申请一项权限。
    PermissionsRequest,
    /// `apps.list`：运行中与已安装的应用。
    AppsList,
    /// `app.windows`：某个应用的窗口。
    AppWindows,
    /// `app.state`：读一个窗口的元素（裁剪、编号），可附截图。
    AppState,
    /// `app.find`：在最近一次 `app.state` 的编号表里搜元素。
    AppFind,
    /// `app.restoreWindow`：取消最小化，不切空间、不抢前台。
    AppRestoreWindow,
    /// `app.click`：点一个元素，或点窗口内的一个坐标。
    AppClick,
    /// `app.performAction`：对元素执行它的一个 AX 动作。
    AppPerformAction,
    /// `app.setValue`：写元素的值（文本框内容）。
    AppSetValue,
    /// `app.typeText`：往文本框里打字。
    AppTypeText,
    /// `app.scroll`：滚动。
    AppScroll,
    /// `app.pressKey`：按键。
    AppPressKey,
    /// `app.drag`：拖拽。要短抢前台（真实光标）。
    AppDrag,
    /// `app.menu`：走菜单栏。
    AppMenu,
    /// `app.hover`：悬停并截图。要短抢前台（真实光标）。
    AppHover,
    /// `app.paste`：把一段文字粘贴进目标窗口（写系统剪贴板 → 发 Cmd+V → 恢复原剪贴板）。
    AppPaste,
    /// `view.stream`（画中画）：按窗口取流，一条连接一直推帧（协议里第一个「一次请求、多次回复」的方法，
    /// 行的格式见 `ViewStreamLine`）。取流只读，不受让路、占用与审批影响。`view.stream` 独占这条连接，取流结束
    /// （窗口关掉、取流失败、客户端断开）后关掉连接：哪怕它是一条用过的连接上的第 N 行，之后这条连接也只推帧，
    /// 不再处理别的请求，所以要另开一条连接发。参数 `ViewStreamParams`（`max_edge` 为 0 回 -32602，超过
    /// `VIEW_STREAM_MAX_EDGE` 按它取）；窗口属于拒绝清单里的应用回 `blocked_app`、属于 FtAi 自己回 `self_app`（与
    /// `app.state` 同一道固定拒绝，按窗口的属主判，认不出属主按窗口不存在），缺屏幕录制权限回 `permission_missing`，
    /// 窗口不存在回 `window_unavailable`，都是一行错误之后关连接。
    ViewStream,
    /// `cursor.show`（画中画）：显示或挪动真实屏幕上的光标，参数 `CursorShowParams`，结果是空对象。
    /// 光标按 `caller` 分对话：每个对话最多一个光标，跟着这个对话最近一次 `cursor.show` 走，换了窗口就挪过去、
    /// 旧窗口上不再有它；不带 `caller` 的是匿名对话的那一个。一个窗口上只留一个光标：别的对话先停在这个窗口上的
    /// 光标让给后来的（被收掉），挪自己的光标不算替掉谁。
    /// 窗口不存在回 `window_unavailable`；窗口此刻最小化或不在当前桌面时照样成功，窗口回来后再显示。
    /// 只画在屏幕上、不碰应用，不过让路。
    CursorShow,
    /// `cursor.hide`（画中画）：收回真实屏幕上的光标，不再盯着目标窗口。参数 `CursorHideParams`，结果是空对象，
    /// 可重复调用。只收发请求的对话（按 `caller`，不带算匿名对话）的光标，别的对话的照旧；`all` 为真时收全部对话的：
    /// 设置里关掉光标、插件停用这类收尾不属于哪个对话，要一次把所有对话的光标都收干净。
    CursorHide,
    /// `app.focus`（画中画）：把应用连同窗口切到前台，参数 `AppFocusParams`，结果是空对象。只给用户点画中画时
    /// 用，不开放给模型，不过让路。成功时应用在前台、这个窗口是应用的主窗口；应用没到前台、或到了前台但这个窗口
    /// 没成为主窗口，回 `activation_denied`。应用不在运行回 `app_not_found`，窗口不在了回 `window_unavailable`，
    /// 拒绝清单里的应用照常回 `blocked_app` / `self_app`。用户自己切的前台：正在盯着的善后都停掉，不会被切回去。
    AppFocus,
    /// `app.icon`（画中画）：应用图标，一张小尺寸 PNG（`AppIconParams` → `AppIconResult`）。只给画中画的卡片用，
    /// 不开放给模型，不过让路。没有这个应用回 `app_not_found`。
    AppIcon,
    /// `view.watch`（画中画）：盯一个窗口，窗口关掉时回一行 `{"end": "window_closed"}`
    /// （格式同 `view.stream` 的结束行 `ViewStreamEnd`），之后关掉连接。参数 `ViewWatchParams`。
    /// 窗口一直开着就一直不回；开始时窗口已经不在、应用没在运行，立刻回结束行；拒绝清单里的应用照常回
    /// `blocked_app` / `self_app`（与 `app.windows` 同一道固定拒绝），一行错误之后关连接。插件为画中画里每张卡片的
    /// 窗口各盯一路，卡片不在最前、没在取流时也能在窗口关掉的当下退场。只读，不经串行锁，不受让路、占用与
    /// 审批影响；与 `view.stream` 一样独占这条连接，客户端断开就停。
    ViewWatch,
}

impl Method {
    pub const ALL: [Method; 24] = [
        Method::Hello,
        Method::PermissionsStatus,
        Method::PermissionsRequest,
        Method::AppsList,
        Method::AppWindows,
        Method::AppState,
        Method::AppFind,
        Method::AppRestoreWindow,
        Method::AppClick,
        Method::AppPerformAction,
        Method::AppSetValue,
        Method::AppTypeText,
        Method::AppScroll,
        Method::AppPressKey,
        Method::AppDrag,
        Method::AppMenu,
        Method::AppHover,
        Method::AppPaste,
        Method::ViewStream,
        Method::CursorShow,
        Method::CursorHide,
        Method::AppFocus,
        Method::AppIcon,
        Method::ViewWatch,
    ];

    /// 线上的方法名，如 `app.state`。
    pub fn as_str(self) -> &'static str {
        match self {
            Method::Hello => "hello",
            Method::PermissionsStatus => "permissions.status",
            Method::PermissionsRequest => "permissions.request",
            Method::AppsList => "apps.list",
            Method::AppWindows => "app.windows",
            Method::AppState => "app.state",
            Method::AppFind => "app.find",
            Method::AppRestoreWindow => "app.restoreWindow",
            Method::AppClick => "app.click",
            Method::AppPerformAction => "app.performAction",
            Method::AppSetValue => "app.setValue",
            Method::AppTypeText => "app.typeText",
            Method::AppScroll => "app.scroll",
            Method::AppPressKey => "app.pressKey",
            Method::AppDrag => "app.drag",
            Method::AppMenu => "app.menu",
            Method::AppHover => "app.hover",
            Method::AppPaste => "app.paste",
            Method::ViewStream => "view.stream",
            Method::CursorShow => "cursor.show",
            Method::CursorHide => "cursor.hide",
            Method::AppFocus => "app.focus",
            Method::AppIcon => "app.icon",
            Method::ViewWatch => "view.watch",
        }
    }

    /// 按线上的方法名认方法；不认识返回 `None`（服务端回 -32601）。
    pub fn parse(name: &str) -> Option<Method> {
        // 方法名区分大小写：JSON-RPC 的方法名是精确匹配的字符串。
        Method::ALL
            .into_iter()
            .find(|method| method.as_str() == name)
    }
}

/// 这个请求是哪个对话发来的，放在请求最外层的 `caller`。不带 `caller` 的请求都算同一个匿名对话。
///
/// 打印（`Debug`）时不写对话 id：带着它的 `Request` 可能被整个打进日志。
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Caller {
    /// 对话的 id，只用来认「是不是同一个对话」，不进小程序日志。
    pub conversation: String,
    /// 同一应用里正被别的对话占着的窗口号。
    #[serde(default)]
    pub others: Vec<u32>,
}

impl std::fmt::Debug for Caller {
    /// 只写对话 id 是不是空的、`others` 有几个。
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let conversation = if self.conversation.is_empty() {
            "<empty>"
        } else {
            "<hidden>"
        };
        f.debug_struct("Caller")
            .field("conversation", &format_args!("{conversation}"))
            .field("others", &self.others.len())
            .finish()
    }
}

/// 一个请求。没有 `id` 的是通知，服务端不回复。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Request {
    pub jsonrpc: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<Value>,
    pub method: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub params: Option<Value>,
    /// 是哪个对话发来的。不给时不上线；线上为 null 等于没给。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub caller: Option<Caller>,
}

impl Request {
    /// 调用方用：构造一个带 `id` 的请求。
    pub fn new(id: Value, method: Method, params: Option<Value>) -> Request {
        Request {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id: Some(id),
            method: method.as_str().to_string(),
            params,
            caller: None,
        }
    }
}

/// 一个回复：成功时只有 `result`，失败时只有 `error`。
/// 解析失败等拿不到请求 id 的情况，`id` 为 `null`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Response {
    pub jsonrpc: String,
    pub id: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<RpcError>,
}

impl Response {
    pub fn success(id: Value, result: Value) -> Response {
        Response {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: Some(result),
            error: None,
        }
    }

    pub fn failure(id: Value, error: RpcError) -> Response {
        Response {
            jsonrpc: JSONRPC_VERSION.to_string(),
            id,
            result: None,
            error: Some(error),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data: Option<ErrorData>,
}

impl RpcError {
    // `message` 只给开发者排查看（日志、cu-cli 输出），调用方一律按 `code` / `data.code` 分支，
    // 所以用英文短句，不做国际化。

    /// -32700：收到的一行不是合法 JSON。
    pub fn parse_error(detail: &str) -> RpcError {
        RpcError::protocol(rpc_code::PARSE_ERROR, "Parse error", detail)
    }

    /// -32600：是 JSON 但不是合法的请求对象。
    pub fn invalid_request(detail: &str) -> RpcError {
        RpcError::protocol(rpc_code::INVALID_REQUEST, "Invalid request", detail)
    }

    /// -32601：方法不存在。
    pub fn method_not_found(method: &str) -> RpcError {
        RpcError::protocol(rpc_code::METHOD_NOT_FOUND, "Method not found", method)
    }

    /// -32602：参数缺失、类型不对或取值不认识。
    pub fn invalid_params(detail: &str) -> RpcError {
        RpcError::protocol(rpc_code::INVALID_PARAMS, "Invalid params", detail)
    }

    /// -32603：小程序自身出错（不该发生的情况）。
    pub fn internal_error(detail: &str) -> RpcError {
        RpcError::protocol(rpc_code::INTERNAL_ERROR, "Internal error", detail)
    }

    /// -32000：业务错误，`data` 原样放进 `error.data`。
    pub fn business(data: ErrorData) -> RpcError {
        RpcError {
            code: rpc_code::BUSINESS_ERROR,
            message: data.code.as_str().to_string(),
            data: Some(data),
        }
    }

    /// 业务错误的错误码；协议层错误返回 `None`。
    pub fn business_code(&self) -> Option<ErrorCode> {
        if self.code != rpc_code::BUSINESS_ERROR {
            return None;
        }
        self.data.as_ref().map(|data| data.code)
    }

    /// 协议层错误：标准码，不带 `data`；细节拼进 `message`。
    fn protocol(code: i64, title: &str, detail: &str) -> RpcError {
        let message = if detail.is_empty() {
            title.to_string()
        } else {
            format!("{title}: {detail}")
        };
        RpcError {
            code,
            message,
            data: None,
        }
    }
}

/// 业务错误的附加信息，放在 `error.data`。截图失败时也用它（`app.state` 的 `screenshot_error`）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ErrorData {
    pub code: ErrorCode,
    /// `permission_missing`：缺的是哪一项权限。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission: Option<PermissionKind>,
    /// `blocked_app`：被拒的原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<BlockReason>,
    /// `user_interacting`：还差多少毫秒，用户停手才满 `user_quiet`；被开着的菜单挡住时是个固定值（菜单什么时候
    /// 关小程序不知道）。调用方睡这么久再原样重发。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
    /// `user_interacting`：挡住的是另一个对话开着的菜单，不是用户在操作。为假时不上线。
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub other_conversation: bool,
    /// `window_busy`：挡住这次请求的、被别的对话占着的窗口。没有时不上线。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u32>,
}

/// 业务错误码。线上是 snake_case 字符串，调用方按它分支。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    /// 目标是 FtAi 自己或小程序自己。
    SelfApp,
    /// 目标在固定拒绝清单里（密码类、系统设置、登录窗口与授权弹框）。
    BlockedApp,
    /// 缺系统权限，`data.permission` 写明缺哪项。
    PermissionMissing,
    /// 应用在运行但取不到所要的窗口（没有窗口、窗口已关、匹配不上）。
    WindowUnavailable,
    /// 没有这个包名的应用。
    AppNotFound,
    /// 应用是小程序刚启动的，窗口还没出现。过一会儿再查；再查不会再等。
    /// 与 `WindowUnavailable` 分开：那个是等也等不来，或应用不是小程序启动的。
    AppLaunching,
    /// 没先对这个窗口 `app.state` 就做需要编号的动作。
    NoState,
    /// 请求超过最长处理时间。
    Timeout,
    /// 调用方没通过核对，随后连接被断开。
    PeerRejected,
    /// 编号已失效：元素没了、角色变了、位置偏出容差，或动作后编号表已作废。
    StaleElement,
    /// 元素没有这个动作，或动作被禁用。按键、打字退到键盘时，目标窗口不是主窗口、抬了却没成为主窗口
    /// （或应用不让抬）也报它：键会落进别的窗口，不投。
    ActionUnsupported,
    /// 这个位置或这个元素此刻落不下这次动作，换个位置、元素或做法再试。例如：坐标落在窗口外；
    /// 按坐标点击时命中的元素不在请求的这个窗口里；元素没有落点（滚出了可视区）或滚不了；悬停、
    /// 拖拽等真实光标动作的落点被别的窗口盖住；键盘打字的目标元素不是焦点。
    ///
    /// 按坐标点击另有两条：
    /// - 点在没有可用元素的地方不报它，直接在坐标上原始点击；
    /// - 这一点上本应用最上面的窗口（从前往后第一个属于本应用、且是请求的窗口或层号小于 20 的
    ///   窗口）不是请求的窗口时报 `WindowCovered`；命中的元素在本应用别的窗口里时也按这条规则判。
    ///   层号 20 及以上的本应用窗口（如第 101 层的菜单）不算盖住，命中的元素在那种窗口里仍报本码。
    ElementNotActionable,
    /// 会覆盖元素已有的内容，要 `allow_replace`。
    WouldReplaceContent,
    /// 目标是安全输入框，或系统处于安全输入状态。
    SecureInput,
    /// 用户正在操作电脑（最近 1 秒内有键鼠输入，或前台应用开着菜单、弹出框、正在组字），
    /// 等用户停下等到了上限，这次动作没做；也报真实光标的动作进行中用户动了鼠标、动作被中止。
    UserActive,
    /// 短抢前台时请求了激活，但系统没有把目标应用带到前台（激活被拒或没生效）。
    ActivationDenied,
    /// 这一步必须短抢前台，但这一轮不许抢（`foreground` 没给或为 `never`）。前台没动。
    /// 由 `needs_foreground` 改名而来。
    ForegroundNotAllowed,
    /// 短抢前台时暂扣用户的键鼠超过上限（2 秒）：已强制放行、还了前台。
    ForegroundTimeout,
    /// 动作会弹出、或已经弹出了要一直留在前台才能操作的菜单（下拉控件、菜单按钮、右键），
    /// 关不掉时也报它。这类操作要长期占前台，不做。
    MenuPresenting,
    /// 用户正在操作被操作的应用（最近 `user_quiet` 内在它上面按过键、按过鼠标或滚动过），或写动作被它开着的
    /// 菜单挡住。小程序不等，立刻回它，`data.retry_after_ms` 写明还差多久；由调用方睡一会儿再原样重发。
    /// 挡住的是另一个对话弹的菜单时 `data.other_conversation` 为真。
    UserInteracting,
    /// 被操作的应用在这个对话上次 `app.state` 之后被用户操作过：查找与写动作一律不做，先重读状态。
    UserChanged,
    /// 按坐标点击时，这一点被目标应用自己的另一个窗口（对话框、浮动面板）盖住，没有点。
    WindowCovered,
    /// 这个窗口最近一次是另一个对话用的（读过状态，或写动作通过了让路）：查找与写动作一律不做，先重读状态。
    ConversationChanged,
    /// 这个窗口正被另一个对话占着（读状态）；或同一应用里有窗口被别的对话占着，按菜单前没能把请求的窗口
    /// 抬成主窗口。没有做。
    WindowBusy,
}

impl ErrorCode {
    /// 线上的错误码字符串（与 serde 序列化一致），日志也记这个。
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::SelfApp => "self_app",
            ErrorCode::BlockedApp => "blocked_app",
            ErrorCode::PermissionMissing => "permission_missing",
            ErrorCode::WindowUnavailable => "window_unavailable",
            ErrorCode::AppNotFound => "app_not_found",
            ErrorCode::AppLaunching => "app_launching",
            ErrorCode::NoState => "no_state",
            ErrorCode::Timeout => "timeout",
            ErrorCode::PeerRejected => "peer_rejected",
            ErrorCode::StaleElement => "stale_element",
            ErrorCode::ActionUnsupported => "action_unsupported",
            ErrorCode::ElementNotActionable => "element_not_actionable",
            ErrorCode::WouldReplaceContent => "would_replace_content",
            ErrorCode::SecureInput => "secure_input",
            ErrorCode::UserActive => "user_active",
            ErrorCode::ActivationDenied => "activation_denied",
            ErrorCode::ForegroundNotAllowed => "foreground_not_allowed",
            ErrorCode::ForegroundTimeout => "foreground_timeout",
            ErrorCode::MenuPresenting => "menu_presenting",
            ErrorCode::UserInteracting => "user_interacting",
            ErrorCode::UserChanged => "user_changed",
            ErrorCode::WindowCovered => "window_covered",
            ErrorCode::ConversationChanged => "conversation_changed",
            ErrorCode::WindowBusy => "window_busy",
        }
    }
}

impl ErrorData {
    /// 只有错误码、不带附加信息的业务错误。
    pub fn code(code: ErrorCode) -> ErrorData {
        ErrorData {
            code,
            permission: None,
            reason: None,
            retry_after_ms: None,
            other_conversation: false,
            window_id: None,
        }
    }
}
