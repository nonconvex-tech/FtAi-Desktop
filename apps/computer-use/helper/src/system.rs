//! 小程序依赖的全部系统能力的抽象。
//!
//! 为什么要抽象：CI 的 macOS runner 没有任何系统权限，而开发机上 cargo 测试可能
//! 从继承了权限的终端里跑。依赖系统的东西（AX 树、权限状态、应用列表、截图）
//! 全部经这里注入，测试换成假的，结果才不随机器的权限变化。
//! macOS 上的真实实现在 `crate::macos`。
//!
//! 给 trait 加方法时优先带默认实现，假系统才不必跟着改。只有「每个平台的真实实现都
//! 必须自己写」的方法（如合成事件的投递）才不带：那时给默认实现反而会把「这边还没做」
//! 藏起来，留下一句「能编译、跑起来什么都不做」的假成功。

use crate::cursor::CursorSlot;
use crate::focus_guard::{FrontApp, PointerOwner, SwitchSignals};
use cu_protocol::{
    PermissionKind, PermissionsRequestResult, PermissionsStatus, Point, Rect, ViewFrame,
    ViewStreamConfig, WindowInfo,
};
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 一个 AX 节点上读到的属性（与平台无关的快照）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct NodeInfo {
    /// AX 角色，如 `AXButton`。
    pub role: String,
    pub subrole: Option<String>,
    pub title: Option<String>,
    /// 已转成文字的值（数字、勾选状态等也转成文字）；原样，不截断。
    pub value: Option<String>,
    pub description: Option<String>,
    /// AXEnabled。
    pub enabled: bool,
    pub focused: bool,
    pub selected: bool,
    pub actions: Vec<String>,
    /// AXValue 可设置（如文本框）。空文本框通常没有任何 AX 动作，靠它才算「可操作」：
    /// 「可操作」= 动作列表非空或值可写。
    pub value_settable: bool,
    /// 屏幕坐标，单位点；取不到为 `None`。
    pub frame: Option<Rect>,
    /// 节点里选中的文字（AXSelectedText），一般只有焦点元素有。
    pub selected_text: Option<String>,
    /// 展开状态（AXExpanded），只有可展开的元素（树、列表分组）读得到。
    /// `None` = 读不到：判断「动作有没有副作用」时读不到就跳过，不拿它当「没展开」。
    pub expanded: Option<bool>,
    /// 元素自己报的 `AXFocused`。
    ///
    /// 与 `focused` 是两件事：`focused` 以应用级焦点（`AXFocusedUIElement`）为准。应用级焦点
    /// 读不到时（Chromium 内核的应用在后台）才采信这一项；读得到时不看它（访达侧栏的每个格子
    /// 都报自己有焦点）。
    pub self_focused: bool,
}

/// AX 的返回码（`AXError.h`）。
///
/// 放在这里而不是 macOS 实现里：服务层要按「属性不支持」与「动作不支持」分开处理
/// （前者的动作可能已经生效，要核对副作用），而服务层与平台无关、不能引用只在 macOS 编译的模块。
pub mod ax_code {
    pub const SUCCESS: i32 = 0;
    pub const INVALID_UI_ELEMENT: i32 = -25202;
    pub const CANNOT_COMPLETE: i32 = -25204;
    /// 属性不支持。真机上滚动区域的 `AXScrollDownByPage` 一类动作回报的就是它。
    pub const ATTRIBUTE_UNSUPPORTED: i32 = -25205;
    /// 动作不支持。
    pub const ACTION_UNSUPPORTED: i32 = -25206;
    pub const API_DISABLED: i32 = -25211;
    pub const NO_VALUE: i32 = -25212;
}

/// AX 调用失败的原因。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AxError {
    /// 对方应用在单次调用超时内没有响应。
    Timeout,
    /// 元素已失效（窗口关了、界面刷新了）。
    Invalid,
    /// 没有辅助功能权限。
    NotTrusted,
    /// 其他错误，带系统错误码。
    Other(i32),
}

/// 被读应用的一个 AX 节点。每次调用都可能跨进程问对方应用，
/// 慢应用会让它变慢，所以遍历时要计数、计时。
///
/// `Send`：编号表要跨连接线程保留（动作落在 `app.state` 当时读到的元素上），
/// 所以节点会被放进服务的全局状态里。同一时刻只有一个请求在动它（服务层串行）。
pub trait AxNode: Sized + Send {
    fn info(&self) -> Result<NodeInfo, AxError>;
    fn children(&self) -> Result<Vec<Self>, AxError>;

    /// 读状态时要遍历的子元素：容器报了「看得见的那部分」时只给那部分。
    /// 规则见 [`visible_subset`]。默认是全部子元素：不报这类属性的平台与节点照旧。
    fn visible_children(&self) -> Result<Vec<Self>, AxError> {
        self.children()
    }

    /// 刚才 [`Self::visible_children`] 没给出的子元素个数：容器只报了看得见的那部分时，滚出可视区的行。
    /// 读状态把它们累加起来告诉模型「还有几行没读，要用先滚动」。默认 0：不报这类属性的平台与节点照旧。
    fn hidden_children(&self) -> usize {
        0
    }

    /// 是不是附着在窗口上的模态弹窗（角色为 [`SHEET_ROLE`]）。
    ///
    /// 不能拿 `info` 来判：`info` 会占用「焦点元素一次遍历只认一次」的名额，先读一遍再遍历，焦点就认不出来了。
    /// 默认不是：只有 macOS 把弹窗挂在所属窗口的 AX 树里，Windows 的模态对话框本来就是单列的窗口。
    fn is_sheet(&self) -> bool {
        false
    }

    /// 对这个元素执行一个 AX 动作（如 `AXPress`、`AXScrollDownByPage`）。
    ///
    /// 服务层先用 `NodeInfo.actions` 判断元素有没有这个动作（没有就回 `action_unsupported`），
    /// 这里只管真的去做；系统不给做时返回错误，由服务层按 AX 错误码归类。
    fn perform_action(&self, action: &str) -> Result<(), AxError>;

    /// 是不是同一个界面元素。
    ///
    /// macOS 上等价于 CFEqual：两个 AXUIElement 指向同一个元素时相等。
    fn is_same(&self, other: &Self) -> bool;

    /// 给「是不是同一个界面元素」用的哈希：同一个元素一定相等，不同的元素可能撞上，最后以 [`Self::is_same`] 为准。
    /// 两次读状态之间按它先把元素分桶，再在桶里用 `is_same` 对上，免得逐个两两比较。
    /// macOS 上是 CFHash。默认 `None`：算不出时不按元素引用对，只按角色与名字对。
    fn identity_hash(&self) -> Option<u64> {
        None
    }

    /// 写这个元素的 AXValue（文本框的内容），成功后回读到的值与写进去的一致。
    fn set_value(&self, value: &str) -> Result<(), AxError>;

    /// 写这个元素的 AXSelectedText（替换选中的文字）。不支持这条写路径的元素返回错误，
    /// 服务层据此退到 `set_value`。
    fn set_selected_text(&self, text: &str) -> Result<(), AxError>;

    /// 写滚动条的数值位置：`0.0`～`1.0` 的浮点数，AXValue 要按数字写，写成字符串不生效。
    ///
    /// 这是不碰焦点时滚动**唯一**的方式：滚动不再调用 AX 滚动动作（那条路在真机上会假失败）。
    /// 默认返回「属性不支持」：不假装成功，只有真的支持这条写路径的实现（真实系统与假系统）才覆盖。
    fn set_scroll_position(&self, position: f64) -> Result<(), AxError> {
        let _ = position;
        Err(AxError::Other(-25205))
    }

    /// 这个元素是不是 `window_frame` 这个窗口里的。
    ///
    /// 调用方用它排掉「点落在请求的窗口里、系统却返回了别的窗口的元素」（窗口重叠、浮在
    /// 窗口上的对话框）。判出不属于之后怎么做由调用方定，这里不下结论。现有两处：
    /// - 按坐标点击（服务层 `hit_test`）：那种元素上的动作会落到别的窗口上，不做任何动作，报
    ///   `element_not_actionable`；这一点上压着本应用的另一个窗口时报 `window_covered`；
    /// - 拖拽前看起点、终点是不是同一个原生文本框（服务层 `text_field_at`）：不属于就当作不是
    ///   文本框，照常用真实光标拖。
    ///
    /// 默认按几何判断：元素自己的 frame 与窗口的 frame 相交。这个判据分不开重叠的窗口，
    /// 真实系统覆写成问 AX 树里的窗口祖先（见 macOS 实现）。frame 读不到的元素算不属于：
    /// 判不了就按不属于算，由调用方换条路。
    fn belongs_to_window(&self, window_frame: Rect) -> Result<bool, AxError> {
        Ok(self
            .info()
            .ok()
            .and_then(|info| info.frame)
            .is_some_and(|frame| frames_intersect(&frame, &window_frame)))
    }

    /// 父节点（`AXParent`）；没有或读不到为 `None`。
    ///
    /// 点击要知道元素上层有没有 `AXWebArea`（网页文字走后台带 Cmd 的原始点击，不走 AX 定位）。
    /// 默认没有父节点：真实系统与假系统覆写。
    fn parent(&self) -> Option<Self> {
        None
    }

    /// 文本框里屏幕坐标 `point` 处是第几个字（`AXRangeForPosition` 的起点），单位同 `TextRange`。
    /// 默认「属性不支持」：不假装换算成功。
    fn char_index_at(&self, point: Point) -> Result<usize, AxError> {
        let _ = point;
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    /// 当前的选区（`AXSelectedTextRange`），插入点是长度为 0 的选区；读不到值为 `Ok(None)`。
    fn selection(&self) -> Result<Option<TextRange>, AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    /// 写选区（`AXSelectedTextRange`）。成功不等于生效，调用方要回读 `selection` 核对。
    fn set_selection(&self, range: TextRange) -> Result<(), AxError> {
        let _ = range;
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    /// 让这个元素成为应用内的键盘焦点（写 `AXFocused`）。不切前台。
    fn set_focused(&self) -> Result<(), AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    /// 让这个窗口成为应用的主窗口（写窗口根节点的 `AXMain`）。不切前台。只对窗口根节点有意义。
    ///
    /// 画中画点卡片切前台用（`app.focus`）：实机文本编辑在后台时，只做 `AXRaise` 会把窗口排到最前，主窗口却不变，
    /// 激活应用后切到前台的是原来的主窗口。默认「属性不支持」：调用方尽力而为，成没成以回读的主窗口为准。
    fn set_main(&self) -> Result<(), AxError> {
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }

    /// 一段文字在屏幕上占的矩形（`AXBoundsForRange`），单位点。
    ///
    /// 点击文本框时用它判断点是不是落在文字之外（如最后一行下面的空白）：那时 `char_index_at`
    /// 给的位置不可信（实机给的是开头）。默认「属性不支持」：判断不了就照 `char_index_at` 的。
    fn bounds_for_range(&self, range: TextRange) -> Result<Rect, AxError> {
        let _ = range;
        Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED))
    }
}

/// 文本里的一段范围，同 AX 的 `AXSelectedTextRange`：单位是 UTF-16 码元，插入点是长度为 0 的范围。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TextRange {
    pub location: usize,
    pub length: usize,
}

/// 一次原始点击：鼠标事件定向投给目标进程（`CGEventPostToPid`）。投递本身不移动系统光标；
/// 服务层投之前把光标瞬移到落点、投完放回。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawClick {
    pub pid: i32,
    /// 写进未公开事件字段 51 的窗口号：真正收这一下的窗口，窗口上挂着弹窗时是弹窗的（见 [`event_receiver`]）。
    /// 字段 58（手势编号）由平台层自己填。
    pub window_id: u32,
    /// 屏幕坐标，单位点。
    pub point: Point,
    /// 连点几次，1～3。
    pub count: u32,
    /// 按下事件带不带 Command。后台点击带（目标不在前台时靠它让应用收下点击），
    /// 目标在前台、或短抢前台时不带。抬起事件一律不带。
    pub command: bool,
}

/// 一次后台滚轮：定向投给目标进程，写字段 51、58，不带 Cmd，不移动系统光标。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawWheel {
    pub pid: i32,
    /// 同 [`RawClick::window_id`]。
    pub window_id: u32,
    /// 屏幕坐标，单位点。
    pub point: Point,
    /// 列、行，正值向右、向下（与 `scroll_wheel` 同一约定）。
    pub dx: i32,
    pub dy: i32,
}

/// 附着在窗口上的模态弹窗（macOS 的 sheet，如企业微信的选人弹窗）的角色。
///
/// 它在 AX 树里挂在所属窗口下面，列窗口时不单列，模型看到的是「窗口里的一块」；但在窗口系统里它是
/// 另一个窗口，有自己的窗口号。它开着时所属窗口被它锁住，写着所属窗口号的鼠标事件会被 AppKit 直接丢掉。
pub const SHEET_ROLE: &str = "AXSheet";

/// 弹窗上还能再挂弹窗，最多往里找几层。**无依据**：只防 AX 树异常成环，正常不会超过两三层。
const MAX_SHEET_DEPTH: usize = 8;

/// 窗口上此刻挂着的最里层弹窗：几层弹窗叠着时只有它收得到事件。
pub struct AttachedSheet<N: AxNode> {
    pub node: N,
    /// 屏幕坐标，单位点。
    pub frame: Rect,
    /// 它自己的窗口号；和窗口列表对不上时为 `None`。
    pub window_id: Option<u32>,
}

/// 沿 `window` 的直接子元素往里找最里层的弹窗与它的位置；没有弹窗，或读不到它的位置时为 `None`。
pub fn innermost_sheet<N: AxNode>(window: &N) -> Option<(N, Rect)> {
    let child_sheet = |parent: &N| parent.children().ok()?.into_iter().find(AxNode::is_sheet);
    let mut sheet = child_sheet(window)?;
    for _ in 1..MAX_SHEET_DEPTH {
        let Some(inner) = child_sheet(&sheet) else {
            break;
        };
        sheet = inner;
    }
    let frame = sheet.info().ok()?.frame?;
    Some((sheet, frame))
}

/// 屏幕上一点的鼠标事件该由谁收（见 [`event_receiver`]）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EventReceiver {
    /// 请求的窗口自己。
    Window,
    /// 挂在它上面的弹窗。
    Sheet,
    /// 要点的元素在窗口里，却被弹窗盖住：投给谁都点不到它，投给弹窗还会点到别的东西。
    Covered,
}

/// 窗口上挂着弹窗时，落在 `point`（屏幕坐标）的鼠标事件该由谁收。
///
/// `sheet` 是弹窗的位置，没有弹窗为 `None`；`in_sheet` 是要点的元素在不在弹窗里，按坐标点、没有元素时为 `None`，
/// 只看位置。落点在弹窗外时仍归请求的窗口。
pub fn event_receiver(sheet: Option<&Rect>, point: Point, in_sheet: Option<bool>) -> EventReceiver {
    let over_sheet = sheet.is_some_and(|sheet| {
        point.x >= sheet.x
            && point.y >= sheet.y
            && point.x <= sheet.x + sheet.width
            && point.y <= sheet.y + sheet.height
    });
    match (over_sheet, in_sheet) {
        (false, _) => EventReceiver::Window,
        (true, Some(false)) => EventReceiver::Covered,
        (true, _) => EventReceiver::Sheet,
    }
}

/// 两个 frame 有没有交集。边挨着不算相交：这样窗口外的元素与窗口贴边时不占用窗口里的点。
fn frames_intersect(a: &Rect, b: &Rect) -> bool {
    a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/// 屏幕坐标处一个窗口的身份：窗口号、属主进程号、窗口层（`CGWindowLayer`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowAtPoint {
    pub window_id: u32,
    pub pid: i32,
    pub layer: i64,
}

/// 判断「左键按下时光标下面是谁」时不看的窗口层：层号大于等于它的窗口一律跳过。
///
/// 程序坞在第 20 层常驻一个铺满整屏、不接鼠标的窗口（11-04 实机窗口列表实测到的是第 20 层），
/// 它总是第一个含住屏幕上的点。拿它当「用户点的是程序坞」，每一次左键都会被判成用户自己切了
/// 应用，动作之后的善后就基本不还前台。跳过看的是层号、不管窗口属于哪个
/// 进程：别的应用的浮层落在这一层同样不算。
pub const POINTER_SKIP_MIN_LAYER: i64 = 20;

/// 左键按下那一刻光标下面是谁。与平台无关的判定规则，实参只有两个原始事实：
/// 含住这一点的窗口（从前往后）与程序坞的 AX 命中结果。
///
/// 规则必须留在这里（或本方法的调用方里）：写进某个平台的实现，假系统就测不到它，
/// `tests/reverify_fixes.rs` 的那组用例会永远是红的。
pub fn pointer_owner(windows: &[WindowAtPoint], on_dock_icon: bool) -> PointerOwner {
    // 程序坞图标压在最上层，先认它：那一点上也可能同时有目标的窗口。
    if on_dock_icon {
        return PointerOwner::Dock;
    }
    windows
        .iter()
        // 跳过铺满屏幕的高层窗口（程序坞那一层及更高层），看第一个真正的应用窗口。
        .find(|window| window.layer < POINTER_SKIP_MIN_LAYER)
        .map_or(PointerOwner::Unknown, |window| {
            PointerOwner::App(window.pid)
        })
}

/// 菜单栏所在的窗口层（`kCGMainMenuWindowLevel`）。菜单栏是窗口服务器自己的窗口，右边的状态栏图标
/// 在它上面一层（`kCGStatusWindowLevel`，25），属于各自的进程。
pub const MAIN_MENU_WINDOW_LAYER: i64 = 24;

/// 弹出菜单所在的窗口层（`kCGPopUpMenuWindowLevel`）。一个进程开没开着菜单，就看它有没有这一层的窗口
/// （早先探针实测的判法）。实测这一层只有菜单：下拉列表、输入补全、联想列表都在第 0 层，不在这里。
pub const MENU_WINDOW_LAYER: i64 = 101;

/// 这一点在不在菜单栏上。`windows` 是含住这一点的窗口，从前往后。
/// 规则：第 20 层以上、第 101 层以下最靠前的那个窗口是第 24 层，才算在菜单栏上。
///
/// 菜单栏要另判：`pointer_owner` 跳过第 20 层及以上的窗口（它找的是应用窗口），判不出它。
/// 状态栏图标在第 25 层、盖在菜单栏上、属于各自的进程，点它不算操作前台应用，所以要求最靠前的是第
/// 24 层而不只是「有第 24 层」；第 101 层及以上（展开的菜单、全屏的透明浮层）不参与，免得一层浮层
/// 把菜单栏判没了。展开的菜单本身不算菜单栏。
///
/// 与 `pointer_owner` 一样是与平台无关的纯函数：写进某个平台的实现，假系统就测不到它。
pub fn on_menu_bar(windows: &[WindowAtPoint]) -> bool {
    windows
        .iter()
        .find(|window| window.layer > POINTER_SKIP_MIN_LAYER && window.layer < MENU_WINDOW_LAYER)
        .is_some_and(|window| window.layer == MAIN_MENU_WINDOW_LAYER)
}

/// 输入监视看到的一次用户输入属于哪一类，给 [`input_target`] 判它算在哪个应用头上。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum InputKind {
    /// 按键（按下或抬起），不含只按修饰键。
    Key,
    /// 鼠标按下（左、右、其他键）。
    MouseDown,
    /// 滚轮。
    Scroll,
    /// 其余：鼠标移动（含拖动中的移动）、只按修饰键等。
    Other,
}

/// 这次用户输入算在哪个进程头上（「用户在操作这个应用」）；不算任何应用时为 `None`。
///
/// 与平台无关的纯函数：实机的输入监视与测试的假系统走同一条规则（先例：`focus_guard::user_switched`）。
/// 规则对齐 Codex 实测的让路口径（只有用户正在操作被操作的应用时才让，操作别的应用不挡）：
/// - 按键进的是前台应用，与光标在哪无关；读不到前台就不算；
/// - 鼠标按下与滚动落在光标下的窗口上。光标在菜单栏上时例外：菜单栏属于前台应用（它在第 24 层，
///   `pointer_owner` 跳过高层窗口判不出它，由调用方另判后传 `on_menu_bar`）；
///   程序坞（点它的图标是切应用，不是操作应用）与判断不了的位置都不算；
/// - 移动、拖动中的移动、只按修饰键不改应用里的任何东西，一律不算。
pub fn input_target(
    kind: InputKind,
    front_pid: Option<i32>,
    pointer: PointerOwner,
    on_menu_bar: bool,
) -> Option<i32> {
    match kind {
        InputKind::Key => front_pid,
        InputKind::MouseDown | InputKind::Scroll if on_menu_bar => front_pid,
        InputKind::MouseDown | InputKind::Scroll => match pointer {
            PointerOwner::App(pid) => Some(pid),
            PointerOwner::Dock | PointerOwner::Unknown => None,
        },
        InputKind::Other => None,
    }
}

/// 按坐标点击时 AX 命中测试（`AXUIElementCopyElementAtPosition`）的结果怎么用。与平台无关的
/// 归类规则：实机的 AX 返回码进不了单测，靠它锁住归类。
///
/// - `Ok(true)`：用命中的元素（返回码成功、元素属于目标进程），之后照现有分层走；
/// - `Ok(false)`：这一点没有可用元素，服务层在该坐标走原始点击；
/// - `Err`：只有超时（`Timeout`）与缺辅助功能权限（`NotTrusted`）两种定论。
///
/// `hit_pid` 为 `None` 表示没拿到元素或读不出它的进程号。
///
/// 为什么只有两种错误：照 Codex「优先模拟物理点击」，拿不到元素不等于点不了。企业微信会议卡片上的
/// 按钮不在 AX 树上，系统回 `kAXErrorNoValue`，以前归成 AX 错误报 `window_unavailable`，模型被引去
/// 反复列窗口。只有超时（对方应用没答上来，在这一点原始点击也可能落在它没准备好的界面上）与缺辅助
/// 功能权限（后面什么都做不了）是定论。
///
/// 元素属于别的进程（远程视图、网页内容由别的进程托管）时不对它执行 AX 动作，也照 Codex 按物理点击
/// 处理：在这个坐标定向投给目标进程，等于用户在这里点一下，点击可能落到目标窗口里由别的进程托管的
/// 内容上。这是取舍，不是说这样一定安全。
pub fn classify_hit(code: i32, hit_pid: Option<i32>, target_pid: i32) -> Result<bool, AxError> {
    match code {
        ax_code::CANNOT_COMPLETE => Err(AxError::Timeout),
        ax_code::API_DISABLED => Err(AxError::NotTrusted),
        // 返回码不是成功时，哪怕带出了进程号也不用这个元素。
        ax_code::SUCCESS => Ok(hit_pid == Some(target_pid)),
        _ => Ok(false),
    }
}

/// 屏幕上某一点处，`pid` 自己最上面的那个窗口：从前往后，第一个属于 `pid`、且是请求的窗口
/// `requested` 或层号小于 [`POINTER_SKIP_MIN_LAYER`] 的窗口；这一点上没有这样的窗口为
/// `None`。`windows` 是含住这一点的窗口，从前往后。
///
/// 坐标点击退回原始点击前用它核对：返回的不是请求的窗口，就是目标应用自己的另一个窗口（对话框、
/// 浮动面板）压在这一点上，不点。与 `pointer_owner` 一样是纯函数，实机与假系统共用。
///
/// 只看目标应用自己的窗口：原始点击定向投给目标进程、写请求的窗口号，别的应用的窗口盖在上面不影响
/// 投递（后台点击本就是为被挡住的窗口设计的）；而目标应用自己的对话框、浮动面板盖住这一点时，应用
/// 多半按位置把点击交给盖在上面的那个窗口，点到的不是模型在截图里看到的东西。层号界线沿用让路判定的
/// [`POINTER_SKIP_MIN_LAYER`]（第 20 层起是程序坞、菜单栏、展开的菜单这类，不是应用的普通窗口），
/// 无新依据。请求的窗口自己不受这条界线限制：它可能本来就在第 20 层以上（如浮动工具窗口），按层号
/// 跳过它会把压在它下面的本应用主窗口误当成盖住它的窗口。
pub fn topmost_own_window(windows: &[WindowAtPoint], pid: i32, requested: u32) -> Option<u32> {
    windows
        .iter()
        .find(|window| {
            window.pid == pid
                && (window.window_id == requested || window.layer < POINTER_SKIP_MIN_LAYER)
        })
        .map(|window| window.window_id)
}

// ---------- 画中画：按窗口取流、真实屏幕上的光标 ----------

/// 真实屏幕上的光标静止多久之后降透明度（照现有浏览器光标）。
pub const CURSOR_IDLE_FADE: Duration = Duration::from_secs(2);

/// 静止之后光标的透明度（不透明度 0.4）。
pub const CURSOR_IDLE_OPACITY: f64 = 0.4;

/// 光标正常显示时的不透明度。
pub const CURSOR_ACTIVE_OPACITY: f64 = 1.0;

/// 一次取流里平台交上来的一件事（见 [`ViewCapture::next`]）。
#[derive(Debug, Clone, PartialEq)]
pub enum CaptureEvent {
    /// 编码好的一帧。
    Frame(ViewFrame),
    /// 等到时限也没有新帧：窗口最小化、不在当前桌面，或画面没变。不是错误，接着等。
    Idle,
    /// 窗口尺寸变了（用户拖大小），编码器按新尺寸重建：服务层把新的解码配置作为一行推出去，之后的帧按新尺寸。
    Config(ViewStreamConfig),
    /// 被取流的窗口关掉了：服务层回最后一行 `{"end": "window_closed"}` 并结束这条连接。
    Closed,
    /// 取流中途失败（编码出错、运行中撤销了屏幕录制）：服务层回一行业务错误并结束。
    Failed(SystemError),
}

/// 一路正在进行的按窗口取流（ScreenCaptureKit 取流 + VideoToolbox 编码）。
///
/// 丢弃它就停止取流、释放资源：服务层在客户端断开、窗口关掉、取流失败时丢弃它。
/// 每条 `view.stream` 连接各一路，互不影响；取流只读，不经过串行锁，不受让路与占用影响。
pub trait ViewCapture: Send {
    /// 这一路的解码配置，`view.stream` 回的第一行。
    fn config(&self) -> ViewStreamConfig;
    /// 等下一件事，最多等 `timeout`。等不到新帧回 [`CaptureEvent::Idle`]。
    fn next(&mut self, timeout: Duration) -> CaptureEvent;
    /// 被取流的窗口此刻在不在屏上（没最小化、在当前桌面）。服务层只在它在屏上时计「还没有第一帧」的时限
    /// 。
    fn on_screen(&self) -> bool;
}

/// 一路正在进行的「盯窗口」（`view.watch`）：窗口关掉的当下告诉服务层。
///
/// 丢弃它就停止盯、释放平台资源（无障碍通知的观察者等）。每条 `view.watch` 连接各一路，互不影响；只读，
/// 不经过串行锁，不受让路与占用影响。
///
/// 不要求 `Send`：它只在建它的那个连接线程上用到底（macOS 上无障碍通知挂在这个线程的 run loop 上，换线程就收不到）。
pub trait WindowWatch {
    /// 最多等 `timeout`：这段时间里窗口关掉了（或一开始就不在）回真，到时限窗口还在回假。
    fn wait_closed(&mut self, timeout: Duration) -> bool;
}

/// 真实屏幕上的光标这一刻该怎么画（平台层照着放光标窗口）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CursorOverlay {
    /// 光标中心的屏幕坐标，单位点。
    pub at: Point,
    /// 紧贴哪个窗口的上一层：光标窗口与它同层、排在它正前面，被别的窗口盖住时一起被盖住。
    pub above: u32,
    /// 不透明度，0～1（静止之后是 [`CURSOR_IDLE_OPACITY`]）。
    pub opacity: f64,
    /// 这一次要不要播点击脉冲。
    pub pulse: bool,
}

/// 按窗口取流的尺寸：长边不超过 `max_edge` 像素，窗口比这小不放大，保持宽高比。
///
/// `width`、`height` 是窗口的像素尺寸（窗口的点尺寸乘以所在屏幕的缩放倍数）。结果按四舍五入取整，
/// 短边至少 1。与平台无关的纯函数，实机与假系统共用（同 `input_target`）。
pub fn stream_size(width: f64, height: f64, max_edge: u32) -> (u32, u32) {
    let long_edge = width.max(height);
    // 只缩不放：长边已经不超过上限时按原尺寸取（缩放比例封顶为 1）。
    let shrink = if long_edge > 0.0 {
        (f64::from(max_edge) / long_edge).min(1.0)
    } else {
        1.0
    };
    // 编码器不接受 0 像素的边：极扁的窗口（或读到的尺寸为 0）短边至少给 1。
    let edge = |length: f64| (length * shrink).round().max(1.0) as u32;
    (edge(width), edge(height))
}

/// 实际取流的帧率：请求的 `requested` 不超过 [`cu_protocol::VIEW_STREAM_MAX_FPS`]，至少 1。
pub fn view_fps(requested: u32) -> u32 {
    requested.clamp(1, cu_protocol::VIEW_STREAM_MAX_FPS)
}

/// 实际取流的长边上限：请求的 `requested` 不超过 [`cu_protocol::VIEW_STREAM_MAX_EDGE`]。
/// 编码串声明的 H.264 档次按这个上限选（见 `h264::VIEW_CODEC`），超了会出不合档次的码流，所以一律夹住。
/// 为 0 的请求服务层先拒（-32602），不经过这里。
pub fn view_max_edge(requested: u32) -> u32 {
    requested.min(cu_protocol::VIEW_STREAM_MAX_EDGE)
}

/// 窗口内坐标（单位点，相对窗口左上角）换成屏幕坐标：窗口 `frame` 是屏幕坐标。
pub fn cursor_screen_point(frame: Rect, local: Point) -> Point {
    Point {
        x: frame.x + local.x,
        y: frame.y + local.y,
    }
}

/// 目标窗口此刻的状态下光标该不该显示：窗口关了（`None`）、最小化、不在当前桌面（`on_screen` 为假）
/// 都不显示；窗口回来后再显示。
pub fn cursor_visible(window: Option<&WindowInfo>) -> bool {
    window.is_some_and(|window| !window.minimized && window.on_screen)
}

/// 光标静止了 `idle` 之后的不透明度：不到 `fade_after` 是 [`CURSOR_ACTIVE_OPACITY`]，
/// 满了（含正好等于）是 [`CURSOR_IDLE_OPACITY`]。
pub fn cursor_opacity(idle: Duration, fade_after: Duration) -> f64 {
    if idle >= fade_after {
        CURSOR_IDLE_OPACITY
    } else {
        CURSOR_ACTIVE_OPACITY
    }
}

/// 去掉真实屏幕上的全部光标窗口（`cursors` 是此刻显示着的光标窗口号，没有时为空）。
///
/// 光标窗口是小程序自己的窗口，紧贴目标窗口上一层，常常正好停在下一次要点的位置上；几个对话各有一个。
/// 平台层取「含住某一点的窗口」「某一点最上层的窗口」这类事实时一律先经它去掉全部光标窗口，让路判定
/// （用户的输入落在哪个应用）、按坐标点击前的遮挡核对、真实光标动作的落点核对都看不到它们。假系统不复现
/// 光标窗口，这条规则由本函数的纯函数测试与实机覆盖。
pub fn without_cursor_windows(windows: Vec<WindowAtPoint>, cursors: &[u32]) -> Vec<WindowAtPoint> {
    if cursors.is_empty() {
        return windows;
    }
    windows
        .into_iter()
        .filter(|window| !cursors.contains(&window.window_id))
        .collect()
}

/// 系统调用失败的原因，由 `service` 翻译成业务错误码。
#[derive(Debug, Clone, PartialEq)]
pub enum SystemError {
    /// 没有这个包名的应用 → `app_not_found`。
    AppNotFound,
    /// 取不到所要的窗口 → `window_unavailable`。
    WindowUnavailable,
    /// 缺系统权限 → `permission_missing`。
    PermissionMissing(PermissionKind),
    /// AX 调用失败。
    Ax(AxError),
    /// 其他失败，带说明（只进日志，不含界面文字）。
    Other(String),
    /// 真实光标的动作（拖拽）进行中用户动了鼠标，平台层已经中止：先发 Esc 再松开左键。
    /// → `user_active`。
    UserInterrupted,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunningApp {
    pub bundle_id: String,
    pub name: String,
    pub pid: i32,
}

/// 剪贴板的一份快照，`app.paste` 之前留住、之后放回。
///
/// 用户的剪贴板不是我们的东西：只留纯文本会让「复制的是图片/文件」的人粘贴完丢掉原内容，
/// 所以平台能取完整快照时就取完整快照（所有 item 与类型）。
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub enum ClipboardSnapshot {
    /// 剪贴板本来是空的（或什么都读不到）。
    #[default]
    Empty,
    /// 只有纯文本，且平台只能按文本恢复。
    Text(String),
    /// 完整的 pasteboard：每个 item 的（类型, 原始数据）。
    Items(Vec<ClipboardItem>),
}

/// 剪贴板里的一个 item：同一份内容按多种类型各存一份（如文本 + RTF + HTML）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClipboardItem {
    pub types: Vec<(String, Vec<u8>)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstalledApp {
    pub bundle_id: String,
    pub name: String,
    pub path: PathBuf,
}

/// 截到的窗口图像。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedImage {
    pub jpeg: Vec<u8>,
    /// 像素宽高（已按长边上限缩小）。
    pub width: u32,
    pub height: u32,
}

/// `app.pressKey` 认的键名。服务层把字符串校验成它（名字不分大小写、认几个别名），
/// 认不出来的报参数错误并列出能用的写法。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyName {
    Char(char),
    Return,
    Tab,
    Escape,
    Delete,
    Space,
    Left,
    Right,
    Up,
    Down,
}

/// `app.pressKey` 认的修饰键。组合键按下时与键一起投递。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyModifier {
    Cmd,
    Shift,
    Alt,
    Ctrl,
}

/// 「用户正在操作」的判定窗口：这么久之内有过**外部**输入就算。
///
/// 与具体平台无关，真实实现与假系统用同一个值，测试才能锁住行为。
pub const USER_ACTIVE_SECONDS: f64 = 1.0;

/// 拖拽的步数：按下之后分这么多步移到终点。
pub const DRAG_STEPS: usize = 10;

/// 拖拽相邻两步之间的间隔。
pub const DRAG_STEP_INTERVAL: Duration = Duration::from_millis(16);

/// 合成滚轮每一「步」滚几行：`app.scroll` 的 `amount` 是步数，行数是它乘上这个值。
pub const SCROLL_LINES_PER_STEP: i32 = 3;

/// 小程序用到的全部系统能力。
pub trait System: Send + Sync + 'static {
    type Node: AxNode;

    /// 系统版本，如 `15.3.1`。
    fn os_version(&self) -> String;
    /// 能否按窗口截图（系统支持 ScreenCaptureKit），与有没有屏幕录制权限无关。
    fn can_capture_window(&self) -> bool;
    fn permissions(&self) -> PermissionsStatus;
    /// 只查辅助功能。`app.state` 开头只要这一项：查屏幕录制在真实系统上可能要另起子进程
    /// （见 macOS 实现），不截图的请求不该为它付代价。默认取 `permissions()` 里的那一项。
    fn accessibility(&self) -> bool {
        self.permissions().accessibility
    }
    /// 只查输入监控。短抢前台要它（没有它就暂扣不了用户的键鼠），每次抢之前查一次。
    /// 默认取 `permissions()` 里的那一项；真实系统覆写成单查这一项，免得为它去查屏幕录制
    /// （那一项可能要另起子进程）。
    fn input_monitoring(&self) -> bool {
        self.permissions().input_monitoring
    }
    /// 申请一项权限：第一次弹系统框，之后打开系统设置的对应页。
    fn request_permission(&self, kind: PermissionKind) -> PermissionsRequestResult;
    /// 运行中、程序坞里有图标的应用，给 `apps.list` 用。
    fn running_apps(&self) -> Vec<RunningApp>;
    /// 按包名（不区分大小写）找运行中的应用，给按包名找操作目标的地方用。
    /// 不按激活策略过滤：菜单栏小工具这类辅助应用不在 `running_apps()` 里，但在运行时照样要找得到，
    /// 否则会被当成没运行、多走一次启动。默认在 `running_apps()` 里找。
    fn running_app(&self, bundle_id: &str) -> Option<RunningApp> {
        let wanted = bundle_id.to_lowercase();
        self.running_apps()
            .into_iter()
            .find(|app| app.bundle_id.to_lowercase() == wanted)
    }
    /// `/Applications`、`/System/Applications`、`~/Applications` 往下一层的应用。
    fn installed_apps(&self) -> Vec<InstalledApp>;
    /// 进程的父进程号；进程不存在或取不到为 `None`。
    fn parent_pid(&self, pid: i32) -> Option<i32>;
    /// 发起后台启动，不等应用就绪；没有这个应用返回 `AppNotFound`。
    ///
    /// 最多等到 `deadline` 看启动请求有没有当场失败。到点还没结果不算失败：慢应用的启动请求
    /// 本身就可能很慢，进程、窗口什么时候出现由调用方另外盯。
    fn launch_app(&self, bundle_id: &str, deadline: Instant) -> Result<(), SystemError>;
    /// 进程的全部窗口（含最小化的）。
    ///
    /// 先直接读：Chromium 系应用的 AX 树通常已经有窗口，读到就用，不必白等准备（实测 Chrome
    /// 一开始就能列出窗口，先准备会让每次列窗口多等 1.5 秒）。读到空才给 Chromium 系应用做准备
    /// （打开辅助技术开关，否则 AX 树可能是空的），准备后重读一次。准备只对「读到空」发生；
    /// 读出错（应用已退出等）不重试，原样报给调用方。`windows` 没有 deadline 参数，准备的等待
    /// 上限取 `windows_prepare_wait()`；已经准备过的应用由 `prepare_app_for_windows` 自己跳过。
    fn windows(&self, pid: i32) -> Result<Vec<WindowInfo>, SystemError> {
        let windows = self.windows_raw(pid)?;
        if !windows.is_empty() {
            return Ok(windows);
        }
        self.prepare_app_for_windows(pid, Instant::now() + self.windows_prepare_wait());
        self.windows_raw(pid)
    }
    /// 不做准备，直接读窗口列表。平台实现写这个方法，调用方用 `windows`。
    fn windows_raw(&self, pid: i32) -> Result<Vec<WindowInfo>, SystemError>;
    /// 列窗口前准备工作的等待上限。默认不等。
    fn windows_prepare_wait(&self) -> Duration {
        Duration::ZERO
    }
    /// 列窗口前给 Chromium 系应用做准备（打开 AX 开关并等它建树）。
    ///
    /// 默认什么都不做；真实系统按 `prepared` 缓存跳过已经准备过的应用。
    fn prepare_app_for_windows(&self, _pid: i32, _deadline: Instant) {}
    /// 只查这一个窗口的最小化状态，不枚举全部窗口。
    ///
    /// 等窗口恢复时每 `RESTORE_POLL` 查一次，枚举全部窗口会把串行队列堵住。
    /// 返回 `None` 表示**单查没拿到**：窗口可能真的没了，也可能只是单查对这种状态不可靠。
    fn window_minimized_single(
        &self,
        pid: i32,
        window_id: u32,
    ) -> Result<Option<bool>, SystemError>;
    /// 窗口当前是否最小化；窗口读不到（应用退了、窗口关了）为 `None`。
    ///
    /// **单查为空就退回全量**：单窗口查询拿不到最小化的窗口（`kCGWindowListOptionIncludingWindow`：
    /// 实机验收看到回来的信息与它对不上，在 macOS 15.3.1 上看到一条都不回；全部窗口里有它），
    /// 而这时恰恰最需要知道它恢复没有。退回后与 `app.windows`、`restoreWindow` 同一条路。
    /// 代价是窗口最小化期间每轮都枚举一次全部窗口；恢复一般不到 1 秒，最多十来轮，不另做优化。
    ///
    /// 这条策略放在默认实现而不是平台实现里，是因为它与平台无关，放这里才测得到：
    /// 假系统可以模拟「单查对最小化窗口视而不见」，从而覆盖退回分支。
    fn window_minimized(&self, pid: i32, window_id: u32) -> Result<Option<bool>, SystemError> {
        if let Some(minimized) = self.window_minimized_single(pid, window_id)? {
            return Ok(Some(minimized));
        }
        Ok(self
            .windows(pid)?
            .into_iter()
            .find(|window| window.window_id == window_id)
            .map(|window| window.minimized))
    }
    /// 窗口对应的 AX 节点，作为遍历的根。
    ///
    /// `deadline` 同 `launch_app`：返回前的等待（如给 Chromium 应用打开 AX 开关后等它建树）
    /// 不超过剩余时间。单次 AX 调用自身的超时（≤1 秒）不在此列。
    fn window_root(
        &self,
        pid: i32,
        window_id: u32,
        deadline: Instant,
    ) -> Result<Self::Node, SystemError>;
    /// 这个窗口上此刻挂着的最里层弹窗（规则见 [`innermost_sheet`]）；没有或读不到为 `None`。
    ///
    /// 默认没有，理由同 [`AxNode::is_sheet`]。
    fn attached_sheet(
        &self,
        _pid: i32,
        _window_id: u32,
        _deadline: Instant,
    ) -> Option<AttachedSheet<Self::Node>> {
        None
    }

    /// 截一个窗口，长边不超过 `max_edge` 像素，JPEG。
    ///
    /// `deadline` 同 `launch_app`：每段等待不超过剩余时间。截图返回时若已过截止，服务层回 `timeout`。
    fn capture_window(
        &self,
        window_id: u32,
        max_edge: u32,
        deadline: Instant,
    ) -> Result<CapturedImage, SystemError>;

    /// 截图文件放在哪个目录。真实系统按 socket 位置派生（`config::screenshot_dir_for`）。
    fn screenshot_dir(&self) -> PathBuf;

    /// 取消一个窗口的最小化。只取消最小化：不切桌面空间、不抢前台、不动窗口位置。
    ///
    /// 只负责**写一次**属性：窗口真正恢复是异步的，写完立刻回读读到的仍是「最小化」。
    /// 等它恢复、以及等不到时怎么报，交给服务层——只有它知道本次请求的截止时刻。
    /// 已经写完、系统还没反映过来的情况用 `SystemError::Other` 表示，服务层不会当成失败。
    fn restore_window(&self, pid: i32, window_id: u32) -> Result<(), SystemError>;

    /// 请求把 `pid` 这个应用带到前台（短抢前台的入口）。
    ///
    /// 只负责**发一次请求**：`NSRunningApplication.activate` 的返回值不可信——系统允许了
    /// 请求不等于前台真的变了（实测：无效调用同样回 `true`）。是否真的到了前台由服务层
    /// 回读 `frontmost_bundle` 判定，不在这里等。
    ///
    /// 进程必须已经在跑 run loop，这个请求才会有作用：后台线程里发也要等主线程的 run loop
    /// 跑起来之后系统才认这个进程。这条是 2026-10-29 探针对照实验得出的——run loop 没起来时
    /// 十条公开路径全部失败，起来之后同样的调用全部成功；激活策略由 Info.plist 的
    /// `LSUIElement` 提供，代码里不必再设 `setActivationPolicy`。
    fn activate_app(&self, pid: i32) -> Result<(), SystemError>;

    /// 现在的系统前台应用包名。读不到返回 `None`。
    ///
    /// 现查系统事实，不存内存里的「我接管了谁」：用户随时可能自己切走应用，
    /// 存下来的标志会与真实状态脱节。
    fn frontmost_bundle(&self) -> Option<String>;

    /// 现在的系统前台应用，带进程号：要把前台还给它时用得上。读不到返回 `None`。
    ///
    /// 后台监视线程每个轮询周期调一次，不能阻塞；线程自己没有 run loop（见 macOS 实现）。
    fn frontmost_app(&self) -> Option<FrontApp>;

    /// 同步问系统此刻的前台应用，不靠本进程 run loop 更新的缓存。冷启动监视每毫秒调一次，要在
    /// 几十微秒内返回（macOS 上前台没换时约 3 微秒，换了要按进程号查一次包名）。
    ///
    /// `frontmost_app` 读的 NSWorkspace 要等主线程的 run loop 收到通知才更新，冷启动的应用跳上来后
    /// 要几十毫秒才读得到；这里在 macOS 上直接问系统。没有更快的办法的平台（与假系统）用默认实现，
    /// 退回 `frontmost_app`。
    fn frontmost_app_now(&self) -> Option<FrontApp> {
        self.frontmost_app()
    }

    /// 在屏幕坐标 `point`（单位点，不是窗口内的点）处做命中测试，给按坐标的动作找元素。
    ///
    /// 返回**可执行动作**的那个元素：命中的是按钮里的文字时，沿祖先链向上找最近的有 AX 动作的
    /// 节点，动作用在按钮上。命中的元素与祖先都没有动作时，返回命中的那个元素本身（由服务层按
    /// 点击分层处理）。
    ///
    /// 这一点拿不到可用元素时返回 `None`，不算错误：什么都没命中、系统回 `kAXErrorNoValue`
    /// （企业微信会议卡片上的按钮不在 AX 树上）、元素无效、元素属于别的进程、其他意外返回码都算，
    /// 服务层据此在坐标上走原始点击。只有超时与缺辅助功能权限返回错误。归类规则见 [`classify_hit`]。
    ///
    /// `deadline` 同 `launch_app`：返回前的等待不超过剩余时间。
    fn element_at_position(
        &self,
        pid: i32,
        point: Point,
        deadline: Instant,
    ) -> Result<Option<Self::Node>, SystemError>;

    /// 系统是否处于安全输入状态（`IsSecureEventInputEnabled`）：这时任何键盘写都不做，
    /// 服务层回 `secure_input`。默认没有。
    fn secure_input_active(&self) -> bool {
        false
    }

    /// 系统状态要求小程序重启才能生效（如屏幕录制是在本进程运行期间才授权的，要重启才能截图）。
    /// 服务端回完当前请求就退出，下次调用由调用方重新拉起。默认不需要。
    fn needs_restart(&self) -> bool {
        false
    }

    /// 截图因为缺屏幕录制权限失败、而权限查询仍说「已授权」时调用。
    ///
    /// 这是**运行中被撤销**授权的样子：进程内的权限查询给的是缓存值，截图才是真的。
    /// 与「运行中才授权」同理，这种状态下重启一次才能拿到准确结果，所以实现里应当标记待重启。
    /// 默认什么都不做：权限状态与截图结果不一致的处理只属于真实系统，假系统只记录调用。
    fn note_screenshot_permission_missing(&self) {}

    /// 小程序退出前的收尾（如把为读取而打开的 AX 开关关回去）。默认什么都不做。
    fn cleanup(&self) {}

    /// 把一段文字作为键盘输入投递给 `pid`，不需要它是前台。
    ///
    /// 只负责投递：文字原样进目标进程的事件队列。是否真进了输入框由服务层回读确认。
    fn post_text(&self, pid: i32, text: &str) -> Result<(), SystemError>;

    /// 投递一次按键给 `pid`，不需要它是前台。`key` 由服务层校验过，这里只管发。
    ///
    /// 事件上挂着真实键盘按同一个键时应用收到的字符（命名键也挂），AppKit 文本控件按这个字符处理（其他控件未实测）；
    /// 修饰键应用读不到，所以组合键不走这里（见 `post_key_global`）。
    fn post_key(
        &self,
        pid: i32,
        key: KeyName,
        modifiers: &[KeyModifier],
    ) -> Result<(), SystemError>;

    /// 把一次按键投递进系统输入流，效果与真人按键一致。
    ///
    /// 与 `post_key` 是两条**不同性质**的通道，不是同一条通道的两个参数：
    /// - `post_key` 把事件直接塞进目标进程，事件挂着与真实键盘相同的字符（命名键也挂，
    ///   否则别的应用开着菜单、或前台有输入框且是中文输入法时实测会被丢掉），AppKit 文本控件
    ///   按这个字符处理。但修饰键标志位
    ///   应用读不到（实测），快捷键永远匹配不上。好处是不要求应用在前台。
    /// - 全局投递是真的按键：修饰键、菜单快捷键全部正常（实测 `cmd+a` 能全选、
    ///   `shift+a` 能打出大写），但事件只会送给当前前台应用。
    ///
    /// 所以组合键必须走这条，并且由服务层先确认目标应用就在前台。
    fn post_key_global(&self, key: KeyName, modifiers: &[KeyModifier]) -> Result<(), SystemError>;

    /// `app.paste` 粘贴时使用的修饰键：macOS 与假系统默认 `Cmd`（Cmd+V），Windows 覆写为 `Ctrl`（Ctrl+V）。
    fn paste_modifier(&self) -> KeyModifier {
        KeyModifier::Cmd
    }

    /// 最近有没有「不是本进程投的」键鼠输入。
    ///
    /// 判据是系统事件流里事件的来源进程号，不用空闲计时器：本进程投递的事件同样会刷新
    /// 空闲计时器（实机证实），那样每投一次键就把自己判成「用户正在操作」，连续动作互相
    /// 挡死。系统事件流里只看得到全局投递的事件与真实输入，前者的来源是本进程，据此区分。
    fn user_input_recent(&self) -> bool;

    /// 最近 `USER_ACTIVE_SECONDS` 秒内有没有「不是本进程投的」**鼠标**输入（移动、拖动、按下抬起、滚轮），
    /// 不看键盘。判据来源同 `user_input_recent`。
    ///
    /// 原始点击要瞬移光标，只与用户的鼠标冲突、与打字无关，所以只等鼠标停手：用户在别处
    /// 一直打字时 agent 照样能点。
    fn user_mouse_recent(&self) -> bool;

    /// 鼠标键此刻是不是按着（任意一个键）。原始点击据此决定要不要瞬移光标：用户按着键时多半在拖动，
    /// 这时把光标挪走会打断用户的拖动。读的是系统汇总的按键状态，不需要输入监控权限。
    fn mouse_button_down(&self) -> bool;

    /// 进程 `pid` 最后一次被用户操作的时刻（按 [`input_target`] 的规则算在它头上的输入）；
    /// 输入监视开起来之后没被操作过为 `None`。
    ///
    /// 不给默认实现：每个平台的输入监视都要自己接上，默认 `None` 会把「这边还没做」藏成「用户从没操作过」。
    fn last_app_interaction(&self, pid: i32) -> Option<Instant>;

    /// 应用当前的键盘焦点元素（`AXFocusedUIElement`）。没有焦点返回 `None`。
    ///
    /// 每次调用都现问一次应用，不复用遍历时的快照：焦点随时可能被用户挪走，
    /// 而「现在焦点在哪」才是键盘事件会落到哪里的判据。
    fn focused_element(
        &self,
        pid: i32,
        deadline: Instant,
    ) -> Result<Option<Self::Node>, SystemError>;

    /// 应用的菜单栏根节点（`AXMenuBar`）。菜单栏挂在**应用**上而不是窗口上，`window_root` 拿不到。
    fn menu_bar_root(&self, pid: i32, deadline: Instant) -> Result<Self::Node, SystemError>;

    /// 把系统光标移到屏幕坐标。合成事件，真的会挪动用户的光标。
    fn move_mouse(&self, point: Point) -> Result<(), SystemError>;

    /// 把系统光标瞬移到屏幕坐标，不发任何事件（macOS 是 `CGWarpMouseCursorPosition`）。
    ///
    /// 原始点击用：有的控件（企业微信左侧导航）除了看点击事件的位置，还要求
    /// 那一刻真实光标也在它上面，定向投递不动光标就点不动。瞬移不进系统事件流：压在落点上的别的应用
    /// 收不到移动、不出悬停效果，输入监视也不会把它当成用户在动鼠标。
    fn warp_cursor(&self, point: Point) -> Result<(), SystemError>;

    /// 从 `from` 到 `to` 做一次左键拖拽。全部事件先建好再投，投递途中出错也补发抬起。
    ///
    /// 拖拽中监视到用户动了鼠标就中止：先发 Esc、再松开左键，返回 `UserInterrupted`。
    fn drag_mouse(&self, from: Point, to: Point) -> Result<(), SystemError>;

    /// 在屏幕坐标滚 `dx` 列、`dy` 行（正值向下 / 向右）。先移光标过去再滚。
    fn scroll_wheel(&self, point: Point, dx: i32, dy: i32) -> Result<(), SystemError>;

    // ---------- 后台原始投递与自动短抢前台 ----------

    /// 这个进程是不是 Chromium 内核（Electron、CEF、Chrome 一类）。网页文字的点击据此走后台
    /// 带 Cmd 的原始点击，不走 AX 定位插入点。
    fn is_chromium(&self, pid: i32) -> bool;

    /// 投一次原始点击（按下、抬起各一个事件，按 `count` 连点），定向给 `click.pid`。这一步不动光标，
    /// 光标由服务层瞬移（`warp_cursor`）。
    fn post_raw_click(&self, click: RawClick) -> Result<(), SystemError>;

    /// 原始点击（`post_raw_click`）是否经全局真实光标投递（Windows `SendInput` 为真；macOS 定向事件为假）。
    ///
    /// 为真时，`raw_click` 必须把落点传给 `in_foreground`：激活后将指定 `window_id` 抬到最上层并校验
    /// 落点处最上层确实是它（防止点到遮挡窗口），同时在点击前后保存并恢复用户的鼠标光标位置。
    fn raw_click_uses_real_cursor(&self) -> bool {
        false
    }

    /// 系统是否支持将键盘事件定向投递给指定后台进程（不要求目标应用在前台）。
    ///
    /// macOS 通过 `CGEventPostToPid` 支持定向投递（默认 `true`）；Windows 仅有全局 `SendInput`
    /// 通道、没有可靠的跨进程后台键盘投递，覆写为 `false`，使打字与按键始终经 `in_foreground` 短抢前台。
    fn supports_directed_input(&self) -> bool {
        true
    }

    /// 投一次后台滚轮，定向给 `wheel.pid`，光标不动。
    fn post_raw_wheel(&self, wheel: RawWheel) -> Result<(), SystemError>;

    /// 把一段文字作为真实键盘输入投进系统输入流（全局投递），只送给当前前台应用。
    /// 短抢前台打字用：目标此时在前台。
    fn post_text_global(&self, text: &str) -> Result<(), SystemError>;

    /// 读系统剪贴板的纯文本。剪贴板里没有文本（只有图片、文件）或读不到为 `None`。
    fn clipboard_text(&self) -> Option<String> {
        None
    }

    /// 把纯文本写进系统剪贴板，替换掉原有的全部内容。
    ///
    /// 默认实现给没有剪贴板能力的平台：`app.paste` 据此报业务失败、不发按键。
    fn set_clipboard_text(&self, _text: &str) -> Result<(), SystemError> {
        Err(SystemError::Other(
            "the clipboard is not available".to_string(),
        ))
    }

    /// 留住剪贴板现在的全部内容，`app.paste` 做完后用它放回去。
    ///
    /// 默认只能保住纯文本：平台覆写成完整快照（所有 item 与类型），免得用户复制的图片、
    /// 文件在粘贴之后丢掉。默认实现在写回时也只能按文本恢复，恢复的是「读得到的部分」。
    fn clipboard_snapshot(&self) -> ClipboardSnapshot {
        match self.clipboard_text() {
            Some(text) => ClipboardSnapshot::Text(text),
            None => ClipboardSnapshot::Empty,
        }
    }

    /// 把剪贴板恢复成 `clipboard_snapshot` 留住的样。
    ///
    /// 失败只记日志：这时粘贴本身已经有结果了，恢复失败不该盖掉它。
    fn restore_clipboard(&self, snapshot: &ClipboardSnapshot) -> Result<(), SystemError> {
        match snapshot {
            // 默认快照表示不出「本来是空的」（只有 `clipboard_text` 可读），什么也不做。
            ClipboardSnapshot::Empty | ClipboardSnapshot::Items(_) => Ok(()),
            ClipboardSnapshot::Text(text) => self.set_clipboard_text(text),
        }
    }

    /// 开始暂扣用户的键盘与鼠标按下（不扣鼠标移动），扣下的按顺序存着，`release_input` 时放回。
    ///
    /// 需要输入监控权限；没有权限时返回 `PermissionMissing(InputMonitoring)`。
    fn hold_input(&self) -> Result<(), SystemError>;

    /// 结束暂扣，把扣下的输入按原来的顺序放回系统输入流。没在暂扣时什么都不做，可重复调用。
    fn release_input(&self);

    /// 系统光标现在的屏幕坐标。读不到为 `None`。
    fn cursor_position(&self) -> Option<Point>;

    /// 进程此刻有没有第 101 层的窗口（弹出菜单所在的那层，见 `MENU_WINDOW_LAYER`）。
    fn menu_window_open(&self, pid: i32) -> bool;

    /// 前台应用此刻是不是开着菜单（第 101 层窗口）、弹出框（`AXPopover`），或正在组字
    /// （第 20 层候选窗，或 `AXTextInputMarkedRange` 不为空）。短抢前台前要等它们结束。
    ///
    /// 读的是用户前台应用的 AX：只读这两个标记，不读内容、不回传、不写日志。
    fn front_app_busy(&self) -> bool;

    /// 输入监视记下的最近一次「用户自己切应用」的信号：鼠标左键按下（时刻与光标下是谁）、
    /// 松开 Cmd 的时刻。善后据此判断目标跳上来是不是用户自己切的。
    fn switch_signals(&self) -> SwitchSignals;

    /// 从 `since` 起用户有没有动过鼠标（来源不是本进程的鼠标移动）。
    ///
    /// 悬停停留期间据此中止（真实光标的动作进行中用户动了鼠标就中止，报 `user_active`）。
    /// 只看鼠标移动，不看键盘与滚轮：只有鼠标移动会把光标从悬停点挪走。
    fn user_moved_mouse_since(&self, since: Instant) -> bool;

    /// 屏幕坐标 `point` 处最上层的窗口号（`CGWindowID`）；那儿没有窗口为 `None`。
    ///
    /// 真实光标的动作（拖拽、悬停、短抢时的全局滚轮）按坐标落下：投之前核对落点上最上层的是
    /// 目标的窗口，否则事件会落到压在上面的别的窗口上。
    fn topmost_window_at(&self, point: Point) -> Option<u32>;

    // ---------- 左键按下时光标下面是谁 ----------

    /// 屏幕坐标 `point` 处所有含这一点的窗口，**从前往后**（最上层在前）。
    ///
    /// 给「左键按下时光标下面是谁」用。不能只看第一个含点的窗口：程序坞常驻一个铺满整屏、
    /// 不接鼠标的第 20 层窗口，它永远排在最前面，于是用户的任何一次左键都会被判成「点了程序坞」，
    /// 动作之后的善后就基本不还前台了。
    ///
    /// 默认空：不假装读得到窗口，判断不了就按「不知道」处理。
    fn windows_at_point(&self, point: Point) -> Vec<WindowAtPoint> {
        let _ = point;
        Vec::new()
    }

    /// 对程序坞做 AX 命中测试：`point` 处是不是一个程序坞图标。
    ///
    /// 程序坞那个第 20 层的窗口会被上面的过滤跳过，真正点了图标得靠命中测试认出来。
    /// 默认「不是」：判断不了就不当成点了程序坞。
    fn dock_icon_at(&self, point: Point) -> bool {
        let _ = point;
        false
    }

    /// 鼠标左键按下那一刻，屏幕坐标 `point` 下面是谁。由输入监视在按下那一刻问一次。
    ///
    /// 判定规则在本方法的默认实现里（`pointer_owner`），只消费 `windows_at_point` 与
    /// `dock_icon_at` 两个原始事实：平台实现只提供事实，规则写进平台实现的话假系统就测不到。
    /// 输入监视的回调只记按下时刻与坐标，判定放到回调外的线程做（见 macOS 实现）。
    fn pointer_owner_at(&self, point: Point) -> PointerOwner {
        pointer_owner(&self.windows_at_point(point), self.dock_icon_at(point))
    }

    /// 屏幕坐标 `point` 处 `pid` 自己最上面的窗口（请求的窗口 `requested`，或层号小于 20 的
    /// 窗口）的窗口号；没有为 `None`。
    ///
    /// 规则在 [`topmost_own_window`]，这里只接到 `windows_at_point` 这个原始事实上（同 `pointer_owner_at`）。
    fn own_window_on_top(&self, pid: i32, point: Point, requested: u32) -> Option<u32> {
        topmost_own_window(&self.windows_at_point(point), pid, requested)
    }

    /// 诊断用：按窗口号 `window_id` 找到的那个窗口的一段描述，只进日志、不参与任何判定。
    ///
    /// 坐标点击被本应用另一个窗口拦下时记它：半透明、不接鼠标的本应用窗口也会误拦，
    /// 排查实机时要知道盖住的是什么窗口。真实系统按窗口号在屏幕上的窗口列表里找，记层号、尺寸、
    /// 透明度与属主名（透明度是为了认出作为已知局限接受的那种半透明误拦）。默认没有可查的窗口列表，
    /// 只回一句没有细节。
    fn describe_window(&self, window_id: u32) -> String {
        let _ = window_id;
        "no details".to_string()
    }

    /// `text` 里第 `index` 个字（UTF-16 码元）所在的词的范围，按系统的分词（中文按词典分词，
    /// 不是按字符类别）。双击选词用它；分不出为 `None`。
    fn word_range(&self, text: &str, index: usize) -> Option<TextRange>;

    /// 各个显示器的范围（全局屏幕坐标，单位点）。按坐标投递之前核对落点在不在屏幕上。
    fn displays(&self) -> Vec<Rect>;

    // ---------- 画中画：按窗口取流、真实屏幕上的光标 ----------

    /// 开始按窗口取流：H.264，长边不超过 `max_edge` 像素（服务层已按 [`view_max_edge`] 夹过，尺寸由
    /// [`stream_size`] 按窗口的像素尺寸算），帧率 `fps`（服务层已按 [`view_fps`] 夹过）。缺屏幕录制权限回
    /// `PermissionMissing(ScreenRecording)`，窗口不存在回 `WindowUnavailable`。返回的取流句柄丢弃即停止。
    ///
    /// 不带默认实现：每个平台都得自己接取流与编码。
    fn start_view_capture(
        &self,
        window_id: u32,
        max_edge: u32,
        fps: u32,
    ) -> Result<Box<dyn ViewCapture>, SystemError>;

    /// 开始盯进程 `pid` 的窗口 `window_id`（`view.watch`）：窗口关掉时 [`WindowWatch::wait_closed`] 回真。
    /// 盯不上「窗口销毁」通知（缺辅助功能权限、应用不响应）时退回按窗口号定时查，不报错。
    /// 返回的句柄丢弃即停。
    ///
    /// 不带默认实现：每个平台都得自己接窗口通知或定时查询。
    fn watch_window(&self, pid: i32, window_id: u32) -> Box<dyn WindowWatch>;

    /// 显示 `slot` 号光标，或按 `overlay` 挪位置、改层级、改透明度、播脉冲。每个编号一个光标窗口，
    /// 第一次显示时建。光标窗口不接鼠标（点击穿透到下面的窗口），也不进 AX 命中测试。
    fn show_cursor_overlay(
        &self,
        slot: CursorSlot,
        overlay: CursorOverlay,
    ) -> Result<(), SystemError>;

    /// 收回 `slot` 号光标并释放它的光标窗口。没显示时什么都不做，可重复调用。
    fn hide_cursor_overlay(&self, slot: CursorSlot);

    /// 此刻显示着的全部光标窗口的窗口号；没有时为空。光标跟随时用它判断紧贴目标前面的是不是光标窗口。
    fn cursor_windows(&self) -> Vec<u32>;

    /// 按窗口号查窗口此刻的状态（位置、是否最小化、在不在当前桌面）；窗口关了为 `None`。
    /// 光标盯目标窗口时用，只有窗口号、不知道属于哪个进程。光标显示期间每 `Limits::cursor_follow_poll`
    /// 查一次，实现只能查这一个窗口，不得枚举全部窗口。
    fn window_state(&self, window_id: u32) -> Option<WindowInfo>;

    /// 屏幕上紧贴在窗口 `window_id` 前面的那个窗口（含光标窗口）；它最前、不在屏上时为 `None`。
    /// 光标跟随看光标窗口还贴不贴着目标用，同样只取这一个答案、不枚举全部窗口。
    fn window_above(&self, window_id: u32) -> Option<u32>;

    /// 窗口属于哪个在运行的应用（不按激活策略过滤，同 [`System::running_app`]）；窗口不在、属主不是带包名的
    /// 应用时为 `None`。`view.stream` 只给窗口号，靠它找到应用、过固定拒绝。
    fn window_app(&self, window_id: u32) -> Option<RunningApp>;

    /// 进程还在不在。真实屏幕上的光标认发 `cursor.show` 的那个进程：它没了（FtAi 崩溃、被强退）光标随之隐藏。
    fn process_alive(&self, pid: i32) -> bool;

    /// 应用的图标，边长 `size` 像素的 PNG 字节（画中画用，`app.icon`）。按包名找，运行中、已安装的都行；
    /// 找不到这个应用回 `AppNotFound`。
    fn app_icon_png(&self, bundle_id: &str, size: u32) -> Result<Vec<u8>, SystemError>;
}

/// 容器报了「看得见的那部分」时，读状态要遍历哪些子元素（照 Claude）。
///
/// 为什么：长列表里滚出可视区的行也在 `AXChildren` 里，每读一个都要跨进程问对方。实机「打开」面板的文件列表
/// 358 行只有 18 行看得见，完整读一遍 1442 个元素要 13 秒，3 秒时限内走不到列表后面的「取消」；Claude 的电脑操控
/// 同一个面板只读了看得见的 32 个文件条目，「取消」读得到。滚出去的行模型本来也点不到，要用就先滚动。
///
/// - 报了全部行（`AXRows`）与看得见的行（`AXVisibleRows`，表格、大纲）：子元素里的行只留看得见的，列、表头等
///   不是行的子元素照留，顺序不变；
/// - 否则报了看得见的子元素（`AXVisibleChildren`，列表、行）：只用它，可以是空的（整列滚出了可视区）；
/// - 都没报：全部子元素，与原来一样。
///
/// 行可能成千上万，用集合判断，不逐个比较。
pub fn visible_subset<T: Eq + std::hash::Hash>(
    children: Vec<T>,
    visible_children: Option<Vec<T>>,
    rows: Option<Vec<T>>,
    visible_rows: Option<Vec<T>>,
) -> Vec<T> {
    if let (Some(rows), Some(visible_rows)) = (rows, visible_rows) {
        let rows: std::collections::HashSet<T> = rows.into_iter().collect();
        let visible: std::collections::HashSet<T> = visible_rows.into_iter().collect();
        return children
            .into_iter()
            .filter(|child| !rows.contains(child) || visible.contains(child))
            .collect();
    }
    if let Some(visible) = visible_children {
        return visible;
    }
    children
}
