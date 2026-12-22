//! 各方法的参数与结果。字段一律 snake_case；可省略的字段省略即为 `None`。
//!
//! 坐标单位都是「点」（macOS 的逻辑坐标），不是像素；截图像素与点的换算看 `Screenshot::scale`。

use crate::rpc::ErrorData;
use serde::{Deserialize, Serialize};

/// 系统权限的种类。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionKind {
    /// 辅助功能：读 AX 树、列窗口都要它。
    Accessibility,
    /// 屏幕录制：截图要它。
    ScreenRecording,
    /// 输入监控：监听系统事件流要它，用来判断用户是不是正在操作键鼠。
    ///
    /// 与辅助功能是两项独立授权。缺这项时小程序照常工作，只是「用户正在操作时让路」这层
    /// 保护失效（它拿不到事件流），所以要把状态报给调用方，好提示用户去授权。
    InputMonitoring,
}

/// 小程序核对调用方的方式。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerCheck {
    /// 正式：macOS 只认编译时注入的开发者团队（`FTAI_APPLE_TEAM_ID`，见 helper 的 `peer.rs`）签名的对端，
    /// Windows 只认同一安装目录里的 FtAi 宿主（见 helper 的 `peer_win.rs`）。
    Team,
    /// 开发版（`dev-peer` 构建）：只要求同一用户。
    SameUser,
}

/// 固定拒绝清单里的应用被拒的原因（`apps.list` 的 `blocked`、`blocked_app` 的 `data.reason`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BlockReason {
    /// 钥匙串访问、系统的「密码」与第三方密码管理器。
    Credentials,
    /// 系统设置：能改系统与隐私授权。
    SystemSettings,
    /// 登录窗口与系统授权弹框。
    SystemAuth,
}

/// 矩形，单位是点。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

// ---------- hello ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HelloResult {
    /// 协议版本，见 `PROTOCOL_VERSION`。
    pub protocol_version: u32,
    /// 小程序版本（crate 版本）。
    pub helper_version: String,
    /// 系统版本，如 `15.3.1`。
    pub os_version: String,
    pub peer_check: PeerCheck,
    /// 能否按窗口截图（系统支持 ScreenCaptureKit）。不代表已有屏幕录制权限。
    pub can_capture_window: bool,
    /// 能否走后台原始点击与后台滚轮（带 Cmd 的按下、未公开字段 51、58）。
    ///
    /// macOS 15 以上且配置开关 `background_raw` 开着才为 `true`；为 `false` 时本该后台原始投递的
    /// 动作改走自动短抢前台。旧版小程序没有这个字段，读到缺省按 `false`。
    #[serde(default)]
    pub background_raw: bool,
}

// ---------- permissions.* ----------

/// `permissions.status` 的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionsStatus {
    pub accessibility: bool,
    pub screen_recording: bool,
    /// 输入监控：缺它时「用户正在操作时让路」失效，其余功能不受影响。
    pub input_monitoring: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionsRequestParams {
    pub kind: PermissionKind,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PermissionsRequestResult {
    /// 是否弹出了系统授权框（第一次申请才会弹）。
    pub prompted: bool,
    /// 是否打开了系统设置的对应页（拒绝过再申请时）。
    pub opened_settings: bool,
    /// 申请之后这一项当前是否已授权。
    pub granted: bool,
}

// ---------- apps.list ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppsListResult {
    pub apps: Vec<AppEntry>,
}

/// 一个应用。运行中与已安装的合在一起，按包名去重；不含窗口标题；FtAi 与小程序自己不列。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppEntry {
    pub bundle_id: String,
    /// 本地化的显示名。
    pub name: String,
    pub running: bool,
    /// 运行时的进程号。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pid: Option<i32>,
    /// 在固定拒绝清单里的照常列出，带上原因。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub blocked: Option<BlockReason>,
}

// ---------- app.windows ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppWindowsParams {
    pub bundle_id: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppWindowsResult {
    pub windows: Vec<WindowInfo>,
    /// 应用在不在运行。没在运行时 `windows` 一定为空，插件据此让模型用不带窗口号的 `app.state`
    /// 在后台启动它；在运行却没有窗口时启动也变不出窗口，两种情况要分开说。
    ///
    /// 旧版小程序不带这个字段（升级后旧进程可能还在跑，闲置 5 分钟才退出）：缺省按「在运行」读，
    /// 插件照旧只报没有窗口，不会让模型去启动一个其实在运行的应用。
    #[serde(default = "running_by_default")]
    pub running: bool,
}

fn running_by_default() -> bool {
    true
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct WindowInfo {
    /// 即 `CGWindowID`，系统内唯一，`app.state` / `app.find` 用它指定窗口。
    pub window_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// 是否该应用的主窗口。
    pub main: bool,
    /// 是否有键盘焦点。
    pub focused: bool,
    pub minimized: bool,
    /// 是否在当前屏幕（当前桌面空间）上。
    pub on_screen: bool,
    /// 屏幕坐标，单位点。
    pub frame: Rect,
}

// ---------- app.state ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppStateParams {
    pub bundle_id: String,
    /// 不给 = 主窗口。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub window_id: Option<u32>,
    /// 摘要最多列多少个元素，不给 = `DEFAULT_MAX_ELEMENTS`。编号表本身不受它限制。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_elements: Option<usize>,
    /// 不给就不截图。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<ScreenshotParams>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct ScreenshotParams {
    /// 截图长边上限（像素），不给 = `DEFAULT_MAX_EDGE`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_edge: Option<u32>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppStateResult {
    pub app: AppInfo,
    /// 实际读的窗口；没指定时是主窗口。`app.find` 用它指定同一个窗口。
    pub window_id: u32,
    /// 应用是小程序在后台启动的，这是窗口出现后第一次回报。只给一次，之后为 `false`。
    pub launched: bool,
    /// 从发起启动到窗口首次出现的耗时（毫秒）。只跟着 `launched: true` 给一次。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launched_ms: Option<u64>,
    /// 小程序启动的应用抢走前台的情况，每次被抢回报一次；没被抢为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_stolen: Option<FocusStolen>,
    /// 编号表里的元素总数（整个窗口裁剪后）。
    pub total_elements: usize,
    /// 编号表的前 K 个（K = `max_elements`）。
    pub elements: Vec<Element>,
    /// 有键盘焦点的元素。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focused: Option<Element>,
    /// 焦点元素里选中的文字。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected_text: Option<String>,
    /// 遍历被截断的原因；没截断为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<Truncation>,
    /// 可滚动的列表、表格只读了看得见的那部分时，滚出可视区、没读也没编号的子元素个数（行）。
    /// 模型要用它们得先滚动；为 0 时不写。旧版小程序不给这一项。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub hidden_items: usize,
    /// 要了截图且截成功时有。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<Screenshot>,
    /// 要了截图但没截成时有（如缺屏幕录制）；元素照常返回。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_error: Option<ErrorData>,
    /// 相对这个窗口上一次读状态的变化；这个窗口之前没读过时为 `None`。
    /// 旧版小程序不给，按没有处理。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub changes: Option<StateChanges>,
    /// 这次读状态前等界面稳定的情况：只在上次读之后对这个应用做过动作时等，没等为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settle: Option<Settle>,
}

/// 「变化」最多列出多少条（新增、消失、变化合计），超出的只给个数（30，无依据）。
pub const MAX_LISTED_CHANGES: usize = 30;

/// 相对上一次读状态的变化。元素按角色、子角色、标题、说明对上（重复的按出现顺序），值、可用、选中、焦点
/// 变了算变化；只挪了位置不算。三个列表合计最多 [`MAX_LISTED_CHANGES`] 条，个数字段是全部的数目。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Default)]
pub struct StateChanges {
    pub added_count: usize,
    pub removed_count: usize,
    pub changed_count: usize,
    /// 新出现的元素，编号是这次的。
    #[serde(default)]
    pub added: Vec<Element>,
    /// 不见了的元素，取自上一次读状态，编号已经作废。
    #[serde(default)]
    pub removed: Vec<Element>,
    /// 还在但状态变了的元素。
    #[serde(default)]
    pub changed: Vec<ElementChange>,
}

/// 一个元素变化前后的样子：`before` 来自上一次读状态，`after` 是这次的（编号是这次的）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ElementChange {
    pub before: Element,
    pub after: Element,
}

/// 读状态前等界面稳定的结果。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Settle {
    /// 从第一次遍历到返回等了多久（毫秒）。
    pub waited_ms: u64,
    /// 等到上限界面仍在变：返回的是最后一次读到的样子，可能还在加载。
    pub still_changing: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppInfo {
    pub bundle_id: String,
    pub name: String,
    pub pid: i32,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct FocusStolen {
    /// 抢走前台的应用包名。
    pub by: String,
    /// 是否已用公开接口把前台还给了之前的应用。
    pub restored: bool,
    /// 抢前台的不是被操作的应用，而是别的应用（如被操作的应用打开的浏览器）。模型要知道这件事：
    /// 可能是它的动作打开了别的应用。为假时不写，旧版小程序的回报按目标自己跳上来读。
    #[serde(default, skip_serializing_if = "is_false")]
    pub other_app: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

fn is_zero(value: &usize) -> bool {
    *value == 0
}

/// 遍历被截断的原因。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Truncation {
    /// 访问的节点数到了上限。
    NodeLimit,
    /// 遍历时间到了上限。
    TimeLimit,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Screenshot {
    /// JPEG 文件的绝对路径。不内联图像：多步任务里图片累积会撞上游的请求体积上限。
    ///
    /// 文件只在小程序运行期间有效，每个窗口只留最近 5 张，要留着就趁早读走或拷走。
    pub path: String,
    /// 像素宽高。
    pub width: u32,
    pub height: u32,
    /// 截图像素 / 窗口内的点。
    pub scale: f64,
}

/// 编号表里的一个元素。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Element {
    /// 编号，一次 `app.state` 内从 1 起连续。
    pub index: u32,
    /// AX 角色，如 `AXButton`。
    pub role: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub subrole: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// 最多 `MAX_VALUE_CHARS` 个字符，超出截断。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// 能否操作（AXEnabled）。
    pub enabled: bool,
    pub focused: bool,
    pub selected: bool,
    /// AX 动作名，如 `AXPress`。
    pub actions: Vec<String>,
    /// 值可写（AXValue 可设置），如文本框，可以直接写入文字。渲染时这一行带独立的词 `editable`。
    #[serde(default)]
    pub value_settable: bool,
    /// 相对窗口左上角的位置，单位点。
    #[serde(
        default,
        deserialize_with = "deserialize_frame",
        skip_serializing_if = "Option::is_none"
    )]
    pub frame: Option<Rect>,
    /// 裁剪后的层级深度：窗口的直接下层为 0。
    pub depth: u32,
}

/// `Element.frame` 的反序列化：四个数值里任何一个为 `null` 时整块取 `None`。
///
/// 为什么需要：AX 树里会出现位置为 NaN / ±inf 的元素（如系统「天气」的 0×0 分组），旧版小程序
/// 把它们原样装进 `Rect`，`serde_json` 序列化时写成 `null`；照类型严格反序列化会让整条
/// `app.state` / `app.find` 回复失败，而不是只丢这一个元素的位置。
///
/// 放宽的范围只有 `frame` 里的四个数值：字段整体缺失或为 `null` 仍是 `None`（`Option` 原语义），
/// 类型不对（如字符串）照旧报错；其它字段（如 `Screenshot.scale`）仍走严格反序列化。
fn deserialize_frame<'de, D>(deserializer: D) -> Result<Option<Rect>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    /// 与 `Rect` 同形，但每个数值都可以缺省或为 `null`，用来分辨是哪一位丢了。
    #[derive(Deserialize)]
    struct FrameWire {
        #[serde(default)]
        x: Option<f64>,
        #[serde(default)]
        y: Option<f64>,
        #[serde(default)]
        width: Option<f64>,
        #[serde(default)]
        height: Option<f64>,
    }

    // 外层仍是 `Option`：字段缺失（由 `default` 处理）或显式 `null` 都得到 `None`。
    let frame = Option::<FrameWire>::deserialize(deserializer)?;
    Ok(frame.and_then(|frame| {
        Some(Rect {
            x: frame.x?,
            y: frame.y?,
            width: frame.width?,
            height: frame.height?,
        })
    }))
}

// ---------- app.find ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppFindParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// AX 角色，整串相等才算匹配。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub role: Option<String>,
    /// 在标题、值、说明里找包含这段文字的元素，不区分大小写。`role` 与 `text` 至少给一个。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text: Option<String>,
    /// 不给 = `DEFAULT_FIND_LIMIT`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppFindResult {
    /// 编号来自最近一次 `app.state` 的编号表，不另编新号；搜不到为空列表。
    pub elements: Vec<Element>,
    /// 最近一次 `app.state` 的编号表没读全：没读到的部分不在搜索范围里。
    /// 旧版小程序不给这一项。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated: Option<Truncation>,
    /// 最近一次 `app.state` 里滚出可视区、没读到的子元素个数：它们不在搜索范围里。为 0 时不写。
    #[serde(default, skip_serializing_if = "is_zero")]
    pub hidden_items: usize,
}

// ---------- 写入动作 ----------

/// 窗口内的一个点，单位点；坐标相对窗口左上角（与 `Element.frame` 同一套坐标）。
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct Point {
    pub x: f64,
    pub y: f64,
}

/// `app.click` 用哪个鼠标键。不给 = 左键。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

/// 这一轮允不允许自动短抢前台。所有写动作都收这个参数，不给就是 `Never`：
/// 漏传时不会在无人值守时抢前台，交互轮由插件明确传 `Auto`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Foreground {
    /// 后台走不通、必须抢前台的那一步，允许抢一下、做完立刻还。
    Auto,
    /// 不许抢：必须抢的那一步报 `foreground_not_allowed`。
    Never,
}

/// `app.click` 指定走哪条路。不给就按分层走（AX 动作 → 后台原始点击 → 需要时短抢）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClickVia {
    /// 跳过 AX，直接后台原始点击（AX 报成功却没效果时用）。
    Raw,
    /// 直接短抢前台点击（定向投递、不带 Cmd）。要 `foreground: auto`。
    Foreground,
}

/// `app.scroll` 的方向。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ScrollDirection {
    Up,
    Down,
    Left,
    Right,
}

/// 一个动作实际走的路。调用方靠它判断这次动作是怎么做成的。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionMethod {
    /// 对元素执行它自己的 AX 动作（点击带编号的元素）。
    AxAction,
    /// 写 `AXSelectedText`（打字的首选路径）。
    AxSelectedText,
    /// 写 `AXValue`（打字退到的路径、`app.setValue`，以及滚动时写滚动条的数值位置）。
    AxValue,
    /// 模拟键盘输入。
    Keyboard,
    /// 按坐标命中测试后，对命中的元素（或它最近的可操作祖先）执行动作。
    HitTest,
    /// 真实光标：移动系统光标的鼠标事件（拖拽、悬停、短抢前台时的全局滚轮）。
    Mouse,
    /// 用 AX 把插入点或选区放到文本框里指定的字（原生文本框的点击、双击、三击），不发鼠标事件。
    AxCaret,
    /// 原始事件定向投给目标进程（后台原始点击、后台滚轮、短抢前台时的定向点击），光标不动。
    RawEvent,
}

impl ActionMethod {
    /// 线上的取值（与 serde 序列化一致），渲染动作回报也用它。
    pub fn as_str(self) -> &'static str {
        match self {
            ActionMethod::AxAction => "ax_action",
            ActionMethod::AxSelectedText => "ax_selected_text",
            ActionMethod::AxValue => "ax_value",
            ActionMethod::Keyboard => "keyboard",
            ActionMethod::HitTest => "hit_test",
            ActionMethod::Mouse => "mouse",
            ActionMethod::AxCaret => "ax_caret",
            ActionMethod::RawEvent => "raw_event",
        }
    }
}

/// 动作回报。每个动作方法都回这个形状。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ActionReport {
    /// 实际走的路。
    pub method: ActionMethod,
    /// 事后核对的结果：`false` 不是错误，方法照常返回成功。
    ///
    /// 它保证的只是「这一次写入/动作确实落到了系统里」，按动作分：
    /// - 滚动：滚动条的值确实发生了变化（不保证等于请求的目标值——系统会量化）；
    /// - 点击：事后仍能读到目标元素，且角色没变；
    /// - 打字（`AXSelectedText` / `AXValue`）：回读到的内容就是写入的内容（应用规范化过的
    ///   大小写、引号也算）；
    /// - 打字退到键盘投递（`method: keyboard`）：**同样要回读核对**，`confirmed` 就是回读
    ///   结果，不是「事件已投出」；
    /// - 按键（`app.pressKey`）：没有可回读的东西，投出去生没生效没法核对，固定为 `false`
    ///   （照 Claude，原来投递成功即为 `true`，「打开」面板上 Esc 根本没送到也报了已确认）；
    /// - 菜单（`app.menu`）：按下成功即为 `true`——它说的是「动作已经发出」，不是「回读核对过」；
    /// - 用 AX 放插入点或选区（`method: ax_caret`）：回读到的选区就是写进去的；
    /// - 原始事件（`method: raw_event`，后台原始点击、后台滚轮、短抢前台时的定向点击）：
    ///   没法核对，固定为 `false`。
    ///
    /// **以上都不等价于「业务效果已经发生」**：点了按钮不代表按钮对应的功能执行完了，
    /// 滚动了不代表用户看到了想看的内容，按下菜单项不代表命令执行成功。业务效果只能由调用方
    /// 再看界面、再读状态确认。
    pub confirmed: bool,
    /// 动作后回读到的东西，最多 `MAX_VALUE_CHARS` 个字符；没回读到就没有这个字段。
    ///
    /// 除了一种情况，它都是动作**之后**读到的值：读不到就不给，不会拿动作前的旧值顶上。
    /// 那一例外是滚动已经到边界：什么都没写进滚动条，回读到的就是当前（也就是动作前）的滚动
    /// 位置，此时 `confirmed` 为 `false`——没有写入，也就没有「动作后的变化」可确认。给出这个值
    /// 是为了让模型知道现在停在哪儿，不必为此再读一次状态。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub value_after: Option<String>,
    /// 这次动作发过按下时带 Command 的原始点击（后台原始点击）。
    ///
    /// 带 Cmd 可能有副作用（列表多选、编辑器加光标），回报给模型的文字里要提醒它打字或删除前
    /// 先看选区和光标。原始点击的 `confirmed` 固定为 `false`。
    #[serde(default)]
    pub press_carried_command: bool,
    /// 带 Cmd 的这一下可能改了选区：点中的是文本类或列表类元素（含文字）时为真，
    /// 点画布、按钮、空处时为假，回报给模型的文字只在为真时附那句提醒。旧版小程序不给（`None`），照旧附。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command_may_change_selection: Option<bool>,
    /// 自动短抢前台时目标占着前台的时长（毫秒）。没抢过前台就没有这个字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground_held_ms: Option<u64>,
    /// 动作前等用户停下等了多久（毫秒）。没等过就没有这个字段。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waited_ms: Option<u64>,
    /// 点完后目标弹出了菜单（第 101 层窗口），已经定向发 Esc 关掉并回读确认。
    #[serde(default)]
    pub menu_closed: bool,
    /// 之前的动作做完后，目标自己跳到前台、被善后处理过的情况，只报一次；没有为 `None`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub focus_stolen: Option<FocusStolen>,
    /// 画中画：这次动作的落点，窗口内坐标（单位点，相对窗口左上角，与 `Point` 同一套坐标）。
    /// 按编号点击时是小程序实际点的位置。没有落点的动作（按键、菜单、粘贴）为 `None`。
    ///
    /// 只给插件算光标位置用（真实屏幕上的光标、画中画里的光标）：`render_action` 不输出它，
    /// 模型看到的回报文字不变。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub landing: Option<Point>,
}

// ---------- app.restoreWindow ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppRestoreWindowParams {
    pub bundle_id: String,
    pub window_id: u32,
}

// ---------- app.click ----------

/// 给 `element` 就在这个元素上执行它的主动作，给 `point` 就在这个坐标做命中测试，拿不到可用元素
/// （元素不在 AX 树上等）时在这个坐标原始点击；两者只能给一个（由服务层校验）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppClickParams {
    pub bundle_id: String,
    pub window_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<Point>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub button: Option<MouseButton>,
    /// 连点几次：1、2、3（双击选词、三击选段），不给 = 1。其他值报 -32602。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub count: Option<u32>,
    /// 指定走哪条路，不给 = 按分层走。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via: Option<ClickVia>,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- app.performAction ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppPerformActionParams {
    pub bundle_id: String,
    pub window_id: u32,
    pub element: u32,
    /// AX 动作名，如 `AXShowMenu`；必须是该元素动作列表里的一项。
    pub action: String,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- app.setValue ----------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppSetValueParams {
    pub bundle_id: String,
    pub window_id: u32,
    pub element: u32,
    pub value: String,
    /// 元素已有内容时必须明确给 `true`，否则回 `would_replace_content`。
    #[serde(default)]
    pub allow_replace: bool,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- app.typeText ----------

/// 不给 `element` 就用当前焦点元素。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppTypeTextParams {
    pub bundle_id: String,
    pub window_id: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element: Option<u32>,
    pub text: String,
    /// 退到写 `AXValue` 时会覆盖原有内容，那时必须明确给 `true`。
    #[serde(default)]
    pub allow_replace: bool,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- app.scroll ----------

/// 给 `element` 就在这个元素上优先写滚动条、不行再投滚轮；给 `point` 就在窗口内该坐标直接投滚轮
/// （适用于自绘/Canvas 等未暴露可滚无障碍元素的区域）；两者只能给一个（由服务层校验）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppScrollParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// 滚哪个元素；与 `point` 二选一。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element: Option<u32>,
    /// 滚轮落点（窗口内坐标，由插件按截图比例换算）；与 `element` 二选一。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<Point>,
    pub direction: ScrollDirection,
    /// 滚几步，每步为可滚范围的 1/10；不给时滚 1 步。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub amount: Option<f64>,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- 其余四个写动作 ----------
//
// `pressKey`：没有修饰键（或只有 shift）的字符键定向投给目标进程，不要求前台；组合键只能全局
// 投递，要短抢前台（目标本来就在前台、用户没在操作时直接投）。`menu` 走 AX 按下，后台应用的
// 菜单项被系统置灰时短抢前台再按。`drag`、`hover` 要真实光标，一律短抢前台，做完把光标放回原位。
// 不许抢（`foreground` 没给或为 `never`）而这一步必须抢时报 `foreground_not_allowed`。

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppPressKeyParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// 键名，只收两类值：
    /// - 单个可打印 ASCII 字符，如 `a`、`Z`、`1`（大小写是同一个键位的两种按法，
    ///   `a` 与 `A` 投递出去并不相同）；单个空格字符 `" "` 按 `space` 键发；
    /// - 名字：`return`、`tab`、`escape`、`delete`、`space`、`left`、`right`、`up`、`down`。
    ///   名字不分大小写，另认 `enter`、`esc`、`backspace`（分别同 `return`、`escape`、`delete`）。
    ///
    /// 认不出来的值报参数错误（-32602），说明里带上这个值与能用的写法；不猜、不退成别的键。
    pub key: String,
    /// 修饰键，与 `key` 一起按下。收 `cmd`、`shift`、`alt`、`ctrl`，不分大小写，另认 `command`、
    /// `option`、`control`（分别同 `cmd`、`alt`、`ctrl`），顺序原样保留；认不出的同 `key` 报参数错误。
    #[serde(default)]
    pub modifiers: Vec<String>,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

/// 从窗口内的一点拖到另一点（`from` → `to`），按住左键移动后抬起。
///
/// `from` 与 `to` 都是**窗口内坐标**（相对窗口左上角，与 `Element.frame` 同一套），换算成
/// 屏幕坐标由服务层做。两端都必须在窗口的闭区间 `[0,width] × [0,height]` 内，任一端出界报
/// `element_not_actionable`——不支持跨窗口拖拽。
///
/// 投递的是系统鼠标事件（真实光标），要短抢前台：起止都在同一个原生文本框里时改用 AX 设选区。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppDragParams {
    pub bundle_id: String,
    pub window_id: u32,
    pub from: Point,
    pub to: Point,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppMenuParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// 菜单路径，从菜单栏的第一层开始，如 `["文件", "导出"]`。
    pub path: Vec<String>,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

/// 把系统光标移到元素中心（`element`）或窗口内的指定坐标（`point`），停留 `dwell_ms` 后截图，
/// 再把光标放回原位。
///
/// `element` 与 `point` **二选一**，与 `app.click` 同一口径：两个都给、或者一个都不给，
/// 都是参数错误（`-32602`）。`point` 是窗口内坐标，服务层负责换算成屏幕坐标；
/// `element` 路径用元素自己位置的屏幕坐标中心。
///
/// 投递的是系统鼠标事件（真实光标），要短抢前台；目标本来就在前台、用户没在操作时直接做。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppHoverParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// 要悬停的元素编号（相对最近一次 `app.state`）。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub element: Option<u32>,
    /// 要悬停的窗口内坐标。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub point: Option<Point>,
    /// 光标停留多久再截图（毫秒）。不给 = `DEFAULT_HOVER_DWELL_MS`，超过 `MAX_HOVER_DWELL_MS` 报 -32602。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dwell_ms: Option<u64>,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

/// `app.hover` 的结果：动作回报加上停留之后的截图。
///
/// 截图没截成不让整个动作失败（同 `app.state`）：原因放进 `screenshot_error`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HoverResult {
    #[serde(flatten)]
    pub report: ActionReport,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot: Option<Screenshot>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_error: Option<ErrorData>,
}

// ---------- app.paste ----------

/// 把一段纯文本粘贴进目标窗口：写系统剪贴板 → 发一次 Cmd+V → 恢复原来的剪贴板。
///
/// 走真实的粘贴快捷键，而不是把文字塞进目标进程：网页、自绘控件这类写不进 `AXValue`
/// 的地方，粘贴是唯一能落字的通道。剪贴板是全局的，粘贴期间别处读到的都是这次的文字，
/// 所以无论成败都要恢复。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppPasteParams {
    pub bundle_id: String,
    pub window_id: u32,
    /// 要粘贴的纯文本。
    pub text: String,
    /// 不给 = `Never`。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub foreground: Option<Foreground>,
}

// ---------- 画中画：view.stream、cursor.show、cursor.hide、app.focus ----------

/// 取流的长边上限（像素）：请求的 `max_edge` 更大时小程序按这个取。界面一半按卡片实际显示的像素要（卡片长边 × 屏幕倍数），
/// 上限与它一致：卡片长边最大 400 点，留到 4 倍屏。小程序声明的 H.264 档次按这个上限选，改它要一起看编码串。
/// 无依据，验收时按观感与 CPU 调。
pub const VIEW_STREAM_MAX_EDGE: u32 = 1600;

/// 取流的帧率上限：请求里给得更高时按这个取。无依据，验收时按观感调。
pub const VIEW_STREAM_MAX_FPS: u32 = 30;

/// `view.stream` 的参数：按窗口取流，长边不超过 `max_edge` 像素（也不超过 [`VIEW_STREAM_MAX_EDGE`]；窗口比这小不放大；
/// 为 0 回 -32602），帧率不超过 `fps`（也不超过 [`VIEW_STREAM_MAX_FPS`]，给 0 按 1）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewStreamParams {
    pub window_id: u32,
    pub max_edge: u32,
    pub fps: u32,
}

/// `view.stream` 回的第一行：H.264 解码配置，渲染进程拿它配置 WebCodecs 的 `VideoDecoder`。
///
/// 窗口尺寸变了（用户拖大小）、编码器重建时在帧之间再来一行，之后的帧按新尺寸，客户端照新的重新配置。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewStreamConfig {
    /// WebCodecs 的编解码器字符串，如 `avc1.640032`。
    pub codec: String,
    /// 编码后的像素宽高（已按长边上限算好，见小程序的 `stream_size`）。
    pub width: u32,
    pub height: u32,
    /// avcC 解码器配置记录（SPS/PPS），base64。帧是长度前缀（AVCC）格式时必有；
    /// 帧是带起始码的 Annex B 格式时不给。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// `view.stream` 配置之后的每一行：一帧。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewFrame {
    /// 编码后的 H.264 数据，base64。配置里没有 `description` 时是带起始码的 Annex B（关键帧前带 SPS/PPS），
    /// 有时是长度前缀的 AVCC。
    pub data: String,
    /// 是不是关键帧。每条新连接的第一帧一定是关键帧。
    pub key: bool,
    /// 时间戳，微秒，从这条连接开始取流算起（同 WebCodecs `EncodedVideoChunk.timestamp` 的单位）。
    pub ts: u64,
}

/// 帧推送为什么结束。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewStreamEndReason {
    /// 被取流的窗口关掉了（插件据此让卡片立刻退场，不显示完成效果）。
    WindowClosed,
}

/// `view.stream` 正常结束时的最后一行：`{"end": "window_closed"}`，之后小程序关掉这条连接。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewStreamEnd {
    pub end: ViewStreamEndReason,
}

/// `view.stream` 的一行结果（JSON-RPC 回复的 `result`），按字段区分三种：
/// - 解码配置（[`ViewStreamConfig`]，有 `codec`）：第一行，之后尺寸变了可以再来；
/// - 一帧（[`ViewFrame`]，有 `data`）；
/// - 结束（[`ViewStreamEnd`]，有 `end`）：窗口关掉时的最后一行。
///
/// 「一次请求、多次回复」：每一行都是同一个 `id` 的 JSON-RPC 回复。窗口属于拒绝清单里的应用或 FtAi 自己、取流失败
/// （缺屏幕录制权限、窗口不存在、编码出错）回一行业务错误（`error.data.code` 为 `blocked_app` / `self_app` /
/// `permission_missing` / `window_unavailable` 等），之后关掉连接。窗口最小化、不在当前桌面时不出新帧、也不报错，
/// 连接保持；客户端断开连接，小程序就停止取流、释放资源。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum ViewStreamLine {
    Config(ViewStreamConfig),
    Frame(ViewFrame),
    End(ViewStreamEnd),
}

/// `view.watch` 的参数：盯 `bundle_id` 这个应用的窗口 `window_id`，关掉时回一行 [`ViewStreamEnd`]。
/// 包名用来找应用的进程、挂「窗口销毁」通知；应用没在运行按窗口已关掉算。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ViewWatchParams {
    pub bundle_id: String,
    pub window_id: u32,
}

/// `cursor.show` 的参数：在真实屏幕上显示或挪动光标，落在窗口 `window_id` 内的 (`x`, `y`)
/// （窗口内坐标，单位点）。`pulse` 为真时播一次点击脉冲。
///
/// 请求的是发这个请求的对话自己的光标：按请求最外层的 `caller` 认是哪个对话（不带算匿名对话），参数里不写对话。
///
/// 显示之后小程序自己盯着目标窗口：层级变了持续跟随；窗口最小化、不在当前桌面或关掉时隐藏，
/// 回来后再出现；静止一段时间后降透明度。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CursorShowParams {
    pub window_id: u32,
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub pulse: bool,
}

/// `cursor.hide` 的参数。`all` 为真时收全部对话的光标，否则只收发请求的对话的（按请求最外层的 `caller`）。
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct CursorHideParams {
    #[serde(default)]
    pub all: bool,
}

/// `app.focus` 的参数：把应用连同这个窗口切到前台。只给用户点画中画时用，不是模型的工具。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppFocusParams {
    pub bundle_id: String,
    pub window_id: u32,
}

/// `app.icon` 回的图标边长（像素，正方形）：画中画完成效果里的应用图标是 32 点，2 倍屏取 64。
pub const APP_ICON_SIZE: u32 = 64;

/// `app.icon` 的参数：要哪个应用的图标（包名不区分大小写；运行中、已安装的都行）。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppIconParams {
    pub bundle_id: String,
}

/// `app.icon` 的结果：边长 [`APP_ICON_SIZE`] 的 PNG，base64。没有这个应用回 `app_not_found`。
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct AppIconResult {
    pub png: String,
}
