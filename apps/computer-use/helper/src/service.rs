//! JSON-RPC 请求处理：一行进、一行出。与平台无关，与 socket 无关。
//!
//! - 协议层错误（坏 JSON、方法不存在、参数错误）用 JSON-RPC 标准码，业务错误用 -32000；
//! - 请求全局串行处理（多个连接也排队），每个请求最长 `Limits::request_timeout`，
//!   超了回 `timeout`，之后的请求照常处理；
//! - 自动启动应用不干等：最多等 `Limits::launch_wait`，等不到回 `app_launching`，窗口与前台交给
//!   后台监视（`launch_watch`）。这一段等待不占 `request_timeout`，等到窗口后剩余步骤重新取一个；
//! - 编号表保存在服务里，跨连接保留，直到进程退出或被新的 `app.state` 覆盖；
//! - 读状态、查找与写动作开始前给正在操作被操作应用的用户让路（`yield_to_user`）：小程序不等，
//!   立刻回 `user_interacting` 或 `user_changed`，等待由调用方做；
//! - 请求最外层的 `caller` 写明是哪个对话（不带的算同一个匿名对话）。一个窗口最近一次是另一个对话用的，查找与
//!   写动作回 `conversation_changed`，先重读；「用户改过」、前台被抢与冷启动的回报按对话分开（见 `Tables`、
//!   `foreground::Aftercare`、`launch_watch::Launch`）。对话 id 不进日志；
//! - 轮到一个请求（拿到串行锁）时它的客户端已经断开，就不执行、不回复；写动作在动手前的等待里、以及动手前最后一刻
//!   发现客户端已经断开、还没向目标投递过东西的，同样不做、不回复；已经投递过的照旧做完（`handle_line_while`）。
//!
//! 超时的做法是「协作式」的：请求开始时定下截止时刻，耗时的步骤（主要是遍历 AX 树）
//! 自己看着截止时刻停下，而不是另起线程、到点丢下不管。这样超时之后不会有一个还在跑的旧请求
//! 和新请求同时问同一个应用，「全局串行」才成立。它的前提是每次系统调用自身有上限：
//! 单次 AX 调用 1 秒（`Limits::ax_call_timeout`）。读窗口根节点（Chromium 系应用要等建树）、
//! 截图这两步还直接收本次请求的截止时刻：各段等待不超过剩余时间，回来时已过截止就回 `timeout`。

use crate::config::{Limits, background_raw_available};
use crate::conversation::Conversation;
use crate::cursor::{CursorSlot, Cursors};
use crate::focus_guard::{FrontApp, is_own_app};
use crate::foreground::{Acted, Aftercare, Hold};
use crate::launch_watch::{self, Launch};
use crate::refusal::{self, Refusal};
use crate::screenshots::ScreenshotStore;
use crate::snapshot::{self, Snapshot, TraversalLimits};
use crate::system::{
    AxError, AxNode, CURSOR_ACTIVE_OPACITY, CaptureEvent, ClipboardSnapshot, CursorOverlay,
    EventReceiver, KeyModifier, KeyName, NodeInfo, RawClick, RawWheel, RunningApp,
    SCROLL_LINES_PER_STEP, System, SystemError, TextRange, ax_code, cursor_opacity,
    cursor_screen_point, cursor_visible, event_receiver, view_fps, view_max_edge,
};
use cu_protocol::{
    APP_ICON_SIZE, ActionMethod, ActionReport, AppClickParams, AppDragParams, AppEntry,
    AppFindParams, AppFindResult, AppFocusParams, AppHoverParams, AppIconParams, AppIconResult,
    AppInfo, AppMenuParams, AppPasteParams, AppPerformActionParams, AppPressKeyParams,
    AppRestoreWindowParams, AppScrollParams, AppSetValueParams, AppStateParams, AppStateResult,
    AppTypeTextParams, AppWindowsParams, AppWindowsResult, AppsListResult, Caller, ClickVia,
    CursorHideParams, CursorShowParams, DEFAULT_FIND_LIMIT, DEFAULT_HOVER_DWELL_MS,
    DEFAULT_MAX_EDGE, DEFAULT_MAX_ELEMENTS, Element, ErrorCode, ErrorData, Foreground, HelloResult,
    HoverResult, JSONRPC_VERSION, MAX_HOVER_DWELL_MS, Method, MouseButton, PROTOCOL_VERSION,
    PeerCheck, PermissionKind, PermissionsRequestParams, Point, Rect, Response, RpcError,
    Screenshot, ScreenshotParams, ScrollDirection, Settle, Truncation, ViewStreamEnd,
    ViewStreamEndReason, ViewStreamLine, ViewStreamParams, ViewWatchParams, WindowInfo,
    truncate_value,
};
use serde::Serialize;
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};
use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, TryLockError};
use std::time::{Duration, Instant};

/// 最多保留多少个窗口的编号表，超出时丢掉最久没更新的。一张表最多几千个元素，
/// 只为防止长时间连着、读过很多窗口时内存一直涨。无依据。
const MAX_TABLES: usize = 32;
/// 未知方法名在日志里最多记多少个字符。无依据。
const MAX_LOGGED_METHOD_CHARS: usize = 64;
/// 包名在日志里最多记多少个字符。真实包名远短于此，只防超长的包名撑大日志。无依据。
const MAX_LOGGED_BUNDLE_CHARS: usize = 128;
/// 退出收尾等串行锁最多等多久。正在处理的请求一般很快结束；等不到就照常收尾（进程马上退出，
/// 那个请求反正要被打断，而不关回 AX 开关会留下用户看得见的影响）。
/// 取得比开发脚本结束旧实例时等的 3 秒短，免得收尾还没做就被强制结束。无依据。
const CLEANUP_LOCK_TIMEOUT: Duration = Duration::from_secs(2);
/// 等串行锁时的轮询间隔。无依据。
const CLEANUP_LOCK_POLL: Duration = Duration::from_millis(10);
/// 动作之后等多久再回读目标元素做核对（0.5 秒）。
const ACTION_SETTLE: Duration = Duration::from_millis(500);
/// 动作前核对编号指向的元素时，位置允许差多少点（2 点，含）。
const ACTION_FRAME_TOLERANCE: f64 = 2.0;
/// 等窗口恢复时多久回读一次状态。真机上恢复在几十毫秒内完成，取得比这略短。无依据。
const RESTORE_POLL: Duration = Duration::from_millis(50);

/// 等系统把前台交给目标应用（或还给用户的应用）时的回读间隔。沿用 `RESTORE_POLL` 的值：两者
/// 都是一次系统状态改变的等待。实机验收量到普通激活 41–70ms 返回，说明这个量级能及时读到结果；
/// **这个值本身没有独立依据**，是照着相邻常量取的。
const ACTIVATE_POLL: Duration = Duration::from_millis(50);
/// 短抢前台时最多等多久目标真的到前台，等不到报 `activation_denied`。还要受暂扣上限与请求截止
/// 约束，取两者里早的。原型实测窗口抬起 40～90 毫秒；取 1 秒是给慢应用留余量、又只占暂扣上限
/// （2 秒）的一半，留出投递的时间。**无依据**，走查时调。
const ACTIVATE_WAIT: Duration = Duration::from_secs(1);
/// 短抢前台投递之后、还前台之前等多久：全局投递的键鼠按处理那一刻的前台分发，还早了会落到用户的
/// 应用上。取原型实测用的值（投递后等 50 毫秒再还前台，18/18 点中）。
const GRAB_DELIVER_SETTLE: Duration = Duration::from_millis(50);
/// 等用户停下、悬停停留时看用户动没动鼠标，都是多久看一次。**无依据**。
const USER_WAIT_POLL: Duration = Duration::from_millis(50);
/// 被操作的应用开着算用户的菜单时（见 `yield_for_app`），写动作回 `user_interacting` 带的
/// `retry_after_ms`。**无依据**：菜单什么时候关小程序不知道，没有「还差多久」可算，给个固定值让插件
/// 大约每秒重发一次。
const MENU_OPEN_RETRY_AFTER: Duration = Duration::from_millis(1000);
/// 打字改走下一条路之前，等多久再回读一次，看上一条路是不是迟到落地了（防止打两遍）。
/// 300 毫秒，**无依据**，看定向发键的到达延迟调。
const TYPE_RETRY_SETTLE: Duration = Duration::from_millis(300);
/// 原始点击之后等多久再看插入点动没动、有没有弹出第 101 层菜单：事件要等目标应用处理完。**无依据**。
const RAW_CLICK_SETTLE: Duration = Duration::from_millis(100);
/// 原始点击投完（抬起已投出）之后，光标在落点上再停多久才瞬移回原位。
/// 应用处理抬起时才去看真实光标在哪，放回早了就点不动。实机（企业微信左侧导航，被盖住带 Cmd 点，
/// 会议、消息两格交替）：0 毫秒全漏；20 毫秒 19 次漏 1 次；40 毫秒 49 次漏 4 次，漏的都是在会议页点回
/// 消息（推测会议页刚加载、主线程忙，处理抬起晚了）；100 毫秒 39 次全中。取 100。连同投递本身的移动
/// 15 毫秒、按住 28 毫秒，光标离开约 145 毫秒。应用比这还忙时这一下照样可能点不动。
const RAW_CURSOR_HOLD: Duration = Duration::from_millis(100);
/// 定向发 Esc 关弹出菜单之后，最多等多久看它真的关了。**无依据**（原型实测定向 Esc 关菜单 5/5，没量耗时）。
const MENU_CLOSE_WAIT: Duration = Duration::from_millis(500);
/// 用 AX 写完选区之后等多久再回读。取原型实测的做法（写完等 40 毫秒回读，
/// TextKit 1、TextKit 2、TextEdit 都是 3/3）。
const CARET_SETTLE: Duration = Duration::from_millis(40);
/// 短抢后等目标窗口升到落点最上层、还前台后等它退下去，都是多久看一次。**无依据**（实测层级
/// 滞后 24～69 毫秒，取它的零头）。
const LAYER_POLL: Duration = Duration::from_millis(10);
/// 等目标窗口升上来最多等到暂扣上限前这么久：放弃之后还要走到收尾、认领暂扣，留出这段免得和
/// 看门狗撞上，被报成 `foreground_timeout` 而不是 `activation_denied`。**无依据**。
const LAYER_WAIT_MARGIN: Duration = Duration::from_millis(100);
/// `app.click` 的 `count` 上限：三击选段。协议只定义了单击、双击、三击。
const MAX_CLICK_COUNT: u32 = 3;
/// UTF-16 码元里的换行符（`\n`）。`TextRange` 的单位是 UTF-16 码元，判断换行要看码元而不是字符。
const NEWLINE_UNIT: u16 = b'\n' as u16;
/// 点前就要拒绝的角色：点了会弹出要一直留在前台才能接着选的菜单。
const MENU_PRESENTING_ROLES: [&str; 2] = ["AXPopUpButton", "AXMenuButton"];
/// 原生文本框的角色：点击、双击、三击、同框拖拽走 AX 定位，不发鼠标事件。
const TEXT_ROLES: [&str; 2] = ["AXTextArea", "AXTextField"];
/// 网页内容的根角色：文本框上层有它就是网页里的输入框，AX 定位不可靠（原型实测：Electron 换算不了）。
const WEB_AREA_ROLE: &str = "AXWebArea";
/// 找 `AXWebArea` 时最多往上看几层。与 macOS 命中测试找祖先的上限同一个值，**无依据**
/// （界面层级一般不到十层）。
const MAX_TEXT_ANCESTORS: usize = 32;
/// 每个滚动步写多少位置：可滚范围的 1/10（0.0～1.0 的比例）。
/// **无依据**，待实机走查调整。
const SCROLL_STEP_POSITION: f64 = 0.1;
/// 两个滚动位置差多少以内算同一个位置。
///
/// 每步加 0.1 是浮点累加：滚到第十步拿到的不是 1 而是 0.9999999999999999，误差在 1e-16
/// 量级。按精确相等判「是否已经在边界」会漏掉这种情况——把它当成还能滚，写进去 1.0，
/// 回读确实变了，于是报 `confirmed: true`，可内容早就在底部（访达实测踩到）。
/// 一步是 0.1，这个容差比一步小七个数量级，不会把「真的挪了一步」误判成没动。
const SCROLL_POSITION_EPSILON: f64 = 1e-9;
/// 一次 `app.scroll` 最多滚几步。每步写一次滚动条，步数上限只为防止一个离谱的 `amount`
/// 让同一次请求反复跨进程写同一根条。无依据。
const MAX_SCROLL_STEPS: usize = 10;
/// 安全输入框的角色（`AXSecureTextField`）：往上面写任何字都不做。
const SECURE_TEXT_FIELD: &str = "AXSecureTextField";
/// 滚动条不带方向的角色名。访达这类应用只用它报滚动条，方向得从几何看（见 `is_scroll_bar`）。
const SCROLL_BAR: &str = "AXScrollBar";
/// 竖直滚动条的子角色（也可能直接出现在角色上）。
const VERTICAL_SCROLL_BAR: &str = "AXVerticalScrollBar";
/// 水平滚动条的子角色（也可能直接出现在角色上）。
const HORIZONTAL_SCROLL_BAR: &str = "AXHorizontalScrollBar";
/// 元素的「主动作」首选：按一下。没有它的元素退回动作列表里的非滚动动作（见 `primary_action`）。
/// 无依据（协议没规定主动作怎么选）。
const PRIMARY_ACTION: &str = "AXPress";
/// 菜单项下面那层没有标题的容器（`AXMenuBarItem` → `AXMenu` → `AXMenuItem`）。
/// 路径里不写它，找下一层时要穿透它。
const MENU_CONTAINER: &str = "AXMenu";
/// 真正的菜单项角色。路径末节点必须是它：外层的 `AXMenuBarItem` 被按会把整个菜单展开。
const MENU_ITEM: &str = "AXMenuItem";
/// 让窗口成为应用内主窗口（`AXMain`）的动作。激活只保证应用级前台、不指定窗口，
/// 窗口级焦点只能靠它对窗口根节点做一次 raise 来改（实机验收确认）。它**不切前台**——
/// 对后台应用、以及跨应用执行都实测过，前台没有任何变化。
/// 所以短抢前台时是「先 raise、再激活」的组合。
const RAISE_ACTION: &str = "AXRaise";
/// `view.stream` 每次最多等多久新的一件事（帧、改尺寸、关掉）。等不到时回头看一眼客户端断没断开：
/// 窗口最小化期间没有帧可写，靠它及时发现断开、停止取流。**无依据**（只影响断开后多久停）。
const VIEW_STREAM_WAIT: Duration = Duration::from_millis(200);

/// `view.watch` 每次最多等多久窗口关掉。等不到时回头看一眼客户端断没断开（卡片退场后插件断开连接），
/// 只影响断开后多久停下来。**无依据**，取与平台兜底查窗口列表同一个量级。
const VIEW_WATCH_WAIT: Duration = Duration::from_millis(500);

/// `view.stream` 的输出端：服务端接在连接上，测试接在内存里。
pub trait ViewSink {
    /// 写出一行（不含换行）。写不出去（客户端已断开）返回 false，服务层随之停止取流。
    fn send(&mut self, line: &str) -> bool;
    /// 客户端是不是已经断开。没有新帧可写时（窗口最小化等）服务层靠它发现断开、停止取流。
    fn closed(&self) -> bool;
}

/// 发来这一行的调用方（连接对端）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Peer {
    pub pid: i32,
    pub uid: u32,
}

/// 一个请求是谁发来的，发来的那一方还在不在。
struct Origin<'a> {
    /// 连接对端的进程：判 `self_app` 用。
    peer: Peer,
    /// 哪个对话。认的是它，不是连接：同一个对话的请求可能来自不同的连接。
    conversation: Conversation,
    /// 同一应用里正被别的对话占着的窗口号。
    others: Vec<u32>,
    /// 调用方（连接对端）还连着吗：`handle_line_while` 收到的那个判断，原样带下去。拿到串行锁时问一次；写动作在
    /// 动手前的等待里每一轮、以及动手前最后一刻再问（见 `WriteCall::caller_left_undelivered`）。服务端给的是零超时、
    /// 不消费数据的查询，问几次都不改变连接。
    connected: &'a dyn Fn() -> bool,
    /// 这个请求在动手前发现调用方已经离开，放弃了（见 `WriteCall::abandon`）。`handle_line_while` 据此不回复，
    /// `managed_write`、`finish_write` 据此不记账。只在请求线程里置、读，用 `Cell`。
    abandoned: Cell<bool>,
}

/// 一次写动作：由 `managed_write` 建，借给各方法。
struct WriteCall<'a> {
    origin: &'a Origin<'a>,
    /// 真正开始向目标投递的时刻：动作返回后善后的第一眼从它起认用户自己切应用的信号（`Acted::started`）。
    /// 起先是通过让路、开始执行的时刻（`managed_write` 记「写过」用的也是那一刻，那一处不跟着变）；动作前要等用户
    /// 停下的路径（`in_foreground`）等完、重判通过之后改成那一刻。
    ///
    /// 不能早于等待结束：等待期间用户按的 Cmd、点的程序坞是用户在用电脑，与这次动作把谁带到前台无关；
    /// 第一眼若从等待之前算，用户等待期间的这些操作会被当成「用户自己切过去的」，目标或被带起来的应用跳上来也不还了。
    /// 只在请求线程里置、读，用 `Cell`。
    delivery_started: Cell<Instant>,
    /// 这次调用已经向目标投递过东西（见 `Act::mark_delivered`）。只在同一个线程里置、读，用 `Cell`。
    delivered: Cell<bool>,
}

impl WriteCall<'_> {
    /// 调用方已经离开，而这次调用还没向目标投递过任何东西：这一步可以放弃（见 `WriteCall::abandon`）。
    ///
    /// 已经投递过的（后台带 Cmd 点过、定向发过键，之后才改走短抢）不放弃，照旧做完：做到一半停下来比做完更难收拾。
    /// 先看投递标记再问连接：投递过的不必再问。
    fn caller_left_undelivered(&self) -> bool {
        !self.delivered.get() && !(self.origin.connected)()
    }

    /// 放弃这一步：记下「已放弃」，返回一个错误让方法照失败的路退出（不再投递，走各自的失败收尾，如粘贴放回剪贴板）。
    ///
    /// 这个错误只在小程序内部流转，不会回给调用方：`handle_line_while` 看到「已放弃」就不回复（调用方已经不收了），
    /// 与拿锁时就断开一样，所以不新增协议错误码。记账当作没做：`managed_write` 不记写过、用过这个窗口，`finish_write`
    /// 不作废编号表、不起善后。准备阶段已经提起的窗口不回滚。
    ///
    /// `when` 只进日志，说明是在哪一步发现的。
    fn abandon(&self, when: &str) -> RpcError {
        log::info!("the client left {when}; abandoning this step before delivering anything");
        self.origin.abandoned.set(true);
        RpcError::internal_error("the client left before anything was delivered")
    }
}

/// 一次 `raise_window` 的结果。用三态而不是 `bool`，是因为「没 raise 成」有两种来路，
/// 调用方要给模型完全不同的信号：
/// - `AXRaise` 动作被拒是应用不支持窗口级 raise（换招也没用）；
/// - 取窗口根节点失败只是这次没拿到（超时能重试、缺权限要提示、窗口读不到是窗口的事）。
///
/// 挤进一个 `bool` 的话，取根的超时会被调用方报成 `action_unsupported`，模型收到
/// 「做不到」就不重试了，而实际只是「这次没时间」。
enum RaiseOutcome {
    /// 窗口已经立起来了。
    Raised,
    /// 取窗口根节点失败，带失败种类，由调用方决定怎么报。
    RootUnavailable(SystemError),
    /// `AXRaise` 动作本身被系统拒绝。
    ActionRejected,
}

/// `app.state` 要读的应用：已经在运行，有窗口（或确定等不来窗口）。
struct ReadyApp {
    app: RunningApp,
    windows: Vec<WindowInfo>,
    /// 应用是小程序启动的才有：成功时从它取启动耗时与前台被抢。
    launch: Option<Arc<Launch>>,
    /// 接下来的步骤的截止时刻。
    deadline: Instant,
}

pub struct Service<S: System> {
    /// `Arc`：后台监视线程也要用它查前台、读窗口。
    system: Arc<S>,
    limits: Limits,
    peer_check: PeerCheck,
    /// 编号表。处理一个请求的全程都拿着这把锁，所以它同时是「全局串行」的那把锁。
    tables: Mutex<Tables<S::Node>>,
    /// 已经记过 raise 失败 warn 的进程与调用方。不支持 raise 的应用否则每次都刷一行同样的 warn；
    /// 每个进程、每个调用方只留第一条。
    raise_warned: Mutex<HashSet<(i32, String)>>,
    screenshots: ScreenshotStore,
    /// 小程序启动过的应用，键是小写的包名。一个包名只留最近的一次。
    launches: Mutex<HashMap<String, Arc<Launch>>>,
    /// 要退出了：后台监视线程看到就结束。
    shutdown: Arc<AtomicBool>,
    /// 正在短抢前台：启动监视与善后这段时间不看前台（见 `foreground::Aftercare::watch`）。
    grabbing: Arc<AtomicBool>,
    /// 正在进行的暂扣。退出收尾要越过串行锁先放开它（请求线程可能正卡在拖拽里）。
    active_hold: Mutex<Option<Arc<Hold>>>,
    /// 动作之后的善后：盯守线程与等着回报的被抢结果。
    aftercare: Arc<Aftercare>,
    /// 真实屏幕上的光标（每个对话一个）：`cursor.show` 定下目标，跟随线程盯着各自的目标窗口改层级、位置与透明度。
    cursor: Arc<Mutex<CursorState>>,
}

/// 真实屏幕上全部光标此刻的状态。请求线程（`cursor.show` / `cursor.hide`）与跟随线程都只在这把锁里改，
/// 并且拿着锁调平台层，所以两边交给平台层的样子不会交错。
#[derive(Default)]
struct CursorState {
    /// 哪个对话的光标是几号、停在哪个窗口（一个窗口只留一个光标）。
    cursors: Cursors,
    /// 编号 → 这个光标的目标与此刻的样子。与 `cursors` 同进同出：`cursors` 里有的编号这里都有。
    /// 按编号排，跟随线程每次按同样的先后过一遍。
    targets: BTreeMap<CursorSlot, CursorTarget>,
    /// 跟随线程在跑。一个光标都没有时线程自己退出，下一次 `cursor.show` 再起。
    following: bool,
}

/// 一个光标的目标：哪个对话的，落在哪个窗口的哪一点上（窗口内坐标，单位点），最近一次动作在什么时候，
/// 是哪个进程发的，此刻交给平台层的样子。
#[derive(Debug, Clone)]
struct CursorTarget {
    /// 只用来收这个对话的光标（`Cursors::hide`），不进日志（`Debug` 不写 id）。
    conversation: Conversation,
    window_id: u32,
    local: Point,
    moved_at: Instant,
    /// 发 `cursor.show` 的调用方进程（宿主）。光标只有它会收回：它没了（FtAi 崩溃、被强退）就由跟随线程收回它名下的光标。
    owner: i32,
    /// 此刻交给平台层的样子（脉冲只播一次，这里一律记成不带脉冲）；平台层没显示着它时为 `None`。
    shown: Option<CursorOverlay>,
}

impl<S: System> Drop for Service<S> {
    /// 服务没了就不用再盯了。正常退出走 `cleanup`，这里管进程内直接丢弃服务的情况。
    fn drop(&mut self) {
        self.shutdown.store(true, Ordering::SeqCst);
    }
}

impl<S: System> Service<S> {
    /// `peer_check` 只用于 `hello` 回报；真正的核对在 `server` 里做。
    pub fn new(system: S, limits: Limits, peer_check: PeerCheck) -> Self {
        Service {
            screenshots: ScreenshotStore::new(system.screenshot_dir()),
            system: Arc::new(system),
            launches: Mutex::new(HashMap::new()),
            shutdown: Arc::new(AtomicBool::new(false)),
            grabbing: Arc::new(AtomicBool::new(false)),
            active_hold: Mutex::new(None),
            aftercare: Arc::new(Aftercare::default()),
            cursor: Arc::new(Mutex::new(CursorState::default())),
            limits,
            peer_check,
            tables: Mutex::new(Tables::default()),
            raise_warned: Mutex::new(HashSet::new()),
        }
    }

    /// 处理一行请求（不含换行），返回要写回的一行（不含换行）。
    /// 通知（没有 `id` 的请求）不回复，返回 `None`；解析失败时回复的 `id` 为 `null`。
    /// `peer` 用于 `self_app` 的父进程判定。
    pub fn handle_line(&self, line: &str, peer: Peer) -> Option<String> {
        self.handle_line_while(line, peer, &|| true)
    }

    /// 同 [`Service::handle_line`]，多给一个「客户端还在不在」。调用方已经不等结果了，照做只会在没人看着时改界面，所以：
    /// - 轮到这个请求（拿到串行锁）时客户端已经断开：不执行，返回 `None`；
    /// - 写动作在动手前的等待里（短抢前台前、目标在前台时动真实光标前等用户停手）每一轮再问一次，等完之后、动手前的
    ///   最后一刻（准备工作之后、暂扣输入或直接投递之前）不论等没等过也再问一次：发现已经断开、这一步还没向目标投递过
    ///   任何东西，就不做了，同样返回 `None`，记账当作没做（见 `WriteCall::abandon`）；
    /// - 已经投递过一部分的照旧做完、照常回复，别的时候中途断开也不管：做到一半停下来比做完更难收拾。
    pub fn handle_line_while(
        &self,
        line: &str,
        peer: Peer,
        connected: &dyn Fn() -> bool,
    ) -> Option<String> {
        let request = match parse_request(line) {
            Ok(request) => request,
            Err((id, error)) => {
                log::info!("bad request: code={}", error.code);
                return Some(encode(Response::failure(id, error)));
            }
        };
        // 通知没人等结果：不执行，免得它占住串行队列。调用方只发带 id 的请求。
        let id = request.id?;
        let Some(method) = Method::parse(&request.method) else {
            // 方法名来自请求：截短并转义后再记，免得超长或带换行的名字撑大、打乱日志。
            let name: String = request
                .method
                .chars()
                .take(MAX_LOGGED_METHOD_CHARS)
                .collect();
            log::info!("unknown method: {}", name.escape_debug());
            return Some(encode(Response::failure(
                id,
                RpcError::method_not_found(&request.method),
            )));
        };

        // 形状不对就不执行，不论哪个方法：照看得出的那部分做，可能替错了对话、碰了被别的对话占着的窗口。
        let origin = match origin_of(request.caller, peer, connected) {
            Ok(origin) => origin,
            Err(error) => {
                log::info!("{} error={} (caller)", method.as_str(), error.code);
                return Some(encode(Response::failure(id, error)));
            }
        };

        let bundle_id = request
            .params
            .as_ref()
            .and_then(|params| params.get("bundle_id"))
            .and_then(Value::as_str)
            .map(str::to_string);
        let started = Instant::now();
        let outcome = {
            // 全局串行：拿到锁才开始处理，截止时刻也从拿到锁时算起（排队的时间不算进请求时限）。
            // 前一个请求 panic 毒化了锁时照常接着用：编号表只是缓存，最坏是一张表不完整。
            let mut tables = self.tables.lock().unwrap_or_else(|e| e.into_inner());
            if !connected() {
                log::info!("{}: the client is gone; not executed", method.as_str());
                return None;
            }
            let deadline = Instant::now() + self.limits.request_timeout;
            self.dispatch(method, request.params, &origin, &mut tables, deadline)
        };

        // 日志只记方法名、耗时、错误码、包名与结果里的几个协议枚举，不记界面里的任何文字。
        let elapsed = started.elapsed().as_millis();
        let bundle = bundle_id
            .map(|b| format!(" bundle={}", loggable_bundle(&b)))
            .unwrap_or_default();
        // 动手前发现调用方已经离开、放弃了：不回复，与拿锁时就断开一样。手里的错误只是让方法退出用的，不上线。
        if origin.abandoned.get() {
            log::info!("{} {elapsed}ms abandoned{bundle}", method.as_str());
            return None;
        }
        match &outcome {
            Ok(result) => log::info!(
                "{} {elapsed}ms ok{bundle}{}",
                method.as_str(),
                result_notes(result)
            ),
            Err(error) => {
                let code = match error.business_code() {
                    Some(code) => code.as_str().to_string(),
                    None => error.code.to_string(),
                };
                log::info!("{} {elapsed}ms error={code}{bundle}", method.as_str());
            }
        }

        let response = match outcome {
            Ok(result) => Response::success(id, result),
            Err(error) => Response::failure(id, error),
        };
        Some(encode(response))
    }

    /// `view.watch`：盯一个窗口，关掉时回一行结束行后返回；客户端断开也返回。
    /// 由服务端在独占的连接上调用，不经串行锁、不过让路。
    ///
    /// - 参数不对：回一行 -32602 后返回；
    /// - 拒绝清单里的应用、自己（`blocked_app` / `self_app`，与 `app.windows` 同一道 `check_target`）：回一行业务错误后返回，
    ///   不去盯；
    /// - 应用没在运行：它的窗口都已不在，立刻回结束行（与插件查窗口回 `app_not_found` 时卡片退场同一个口径），不去盯；
    /// - 开始时窗口已经不在：平台第一次等就回关掉，同样立刻回结束行；
    /// - 窗口一直开着：一直不回，每 [`VIEW_WATCH_WAIT`] 回头看一眼客户端断没断开。
    ///
    /// 每一路只在结束时记一行日志：卡片开着的整段时间里不往日志里写东西。
    pub fn watch_window(
        &self,
        id: Value,
        params: Option<Value>,
        peer: Peer,
        sink: &mut dyn ViewSink,
    ) {
        let params: ViewWatchParams = match params_of(params) {
            Ok(params) => params,
            Err(error) => {
                send_failure(sink, &id, error);
                return;
            }
        };
        let window_id = params.window_id;
        let started = Instant::now();
        let closed = ViewStreamLine::End(ViewStreamEnd {
            end: ViewStreamEndReason::WindowClosed,
        });
        let running = self.system.running_app(&params.bundle_id);
        let reason = if let Err(error) =
            self.check_target(&params.bundle_id, running.as_ref().map(|app| app.pid), peer)
        {
            send_failure(sink, &id, error);
            "refused"
        } else if let Some(app) = running {
            let mut watch = self.system.watch_window(app.pid, window_id);
            loop {
                if sink.closed() {
                    break "client disconnected";
                }
                if watch.wait_closed(VIEW_WATCH_WAIT) {
                    send_line(sink, &id, closed);
                    break "window closed";
                }
            }
        } else {
            send_line(sink, &id, closed);
            "app not running"
        };
        log::info!(
            "view.watch window {window_id}: {reason} after {} ms",
            started.elapsed().as_millis()
        );
    }

    /// 处理一条 `view.stream` 请求：按行把解码配置、帧与结束交给 `sink`，直到窗口关掉、
    /// 取流失败或客户端断开（`sink.closed()` 为真，或 `sink.send` 返回 false）。返回时取流已经停止、资源已经释放。
    ///
    /// `id` 是请求的 id，每一行都是这个 id 的 JSON-RPC 回复（行的格式见 `cu_protocol::ViewStreamLine`）：
    /// - 第一行：解码配置；之后每行一帧；窗口关掉时最后一行 `{"end": "window_closed"}`；
    /// - 窗口属于拒绝清单里的应用或自己：回一行 `blocked_app` / `self_app` 后结束（见 [`Service::check_window_app`]）；
    /// - 取流失败（缺屏幕录制权限、窗口不存在、中途编码出错）：回一行业务错误后结束；
    /// - 窗口最小化、不在当前桌面：不出新帧也不报错，接着等；
    /// - 开流后窗口一直在屏上满 `Limits::view_first_frame` 还没有第一帧：回一行错误后结束。
    ///   系统取流卡住时（`replayd` 往死掉的客户端推画面，实机遇到过）只回配置、一帧不出，也不报错；
    ///   结束这一路是为了释放取流、留下日志，界面那边这张卡片算没画面、不显示。只看第一帧：静止的窗口出过第一帧之后
    ///   可以很久没有新帧。窗口不在屏上时不计时，回到屏上从头算（「一直在屏上」）。不自动重开，界面下次挂上时再取。
    ///
    /// 长边按 [`view_max_edge`] 夹到协议上限、帧率按 `system::view_fps` 夹到上限。每一路停下时记一行：停的原因、
    /// 出了几帧、第一帧等了多久。取流只读：不拿串行锁，不过让路（`yield_to_user`），不看占用与审批，用户正在操作被控应用、
    /// 别的连接的请求正在处理时照常出帧；固定拒绝照样要过。服务端在连接线程里调它，一条连接一路流。
    pub fn stream_view(
        &self,
        id: Value,
        params: Option<Value>,
        peer: Peer,
        sink: &mut dyn ViewSink,
    ) {
        let params: ViewStreamParams = match params_of(params) {
            Ok(params) => params,
            Err(error) => {
                send_failure(sink, &id, error);
                return;
            }
        };
        if params.max_edge == 0 {
            send_failure(
                sink,
                &id,
                RpcError::invalid_params("max_edge must be positive"),
            );
            return;
        }
        if let Err(error) = self.check_window_app(params.window_id, peer) {
            log::info!("view.stream window {}: refused", params.window_id);
            send_failure(sink, &id, error);
            return;
        }
        let window_id = params.window_id;
        let (max_edge, fps) = (view_max_edge(params.max_edge), view_fps(params.fps));
        let mut capture = match self.system.start_view_capture(window_id, max_edge, fps) {
            Ok(capture) => capture,
            Err(error) => {
                log::info!("view.stream window {window_id}: cannot start: {error:?}");
                send_failure(sink, &id, system_error(error));
                return;
            }
        };
        let config = capture.config();
        log::info!(
            "view.stream window {window_id}: {}x{} at {fps} fps",
            config.width,
            config.height
        );
        let started = Instant::now();
        let mut frames: u64 = 0;
        let mut first_frame: Option<Duration> = None;
        // 窗口这一次连续在屏上是从什么时候起的；不在屏上时为 None。只在还没有第一帧时用到。
        let mut on_screen_since = capture.on_screen().then(Instant::now);
        // 写不出去就是客户端断开了：停止取流。三种结束都在这里汇合，丢弃取流句柄即释放平台资源。
        let reason = if !send_line(sink, &id, ViewStreamLine::Config(config)) {
            "client disconnected"
        } else {
            loop {
                if sink.closed() {
                    break "client disconnected";
                }
                match capture.next(VIEW_STREAM_WAIT) {
                    CaptureEvent::Frame(frame) => {
                        frames += 1;
                        first_frame.get_or_insert_with(|| started.elapsed());
                        if !send_line(sink, &id, ViewStreamLine::Frame(frame)) {
                            break "client disconnected";
                        }
                    }
                    CaptureEvent::Config(config) => {
                        log::info!(
                            "view.stream window {window_id}: resized to {}x{}",
                            config.width,
                            config.height
                        );
                        if !send_line(sink, &id, ViewStreamLine::Config(config)) {
                            break "client disconnected";
                        }
                    }
                    // 最小化、不在当前桌面、画面没变：不是错误，接着等。只有还没出过第一帧、窗口又一直在屏上时，
                    // 到时限算这一路卡住了（见上面的文档）。
                    CaptureEvent::Idle => {
                        if first_frame.is_some() {
                            continue;
                        }
                        if !capture.on_screen() {
                            on_screen_since = None;
                            continue;
                        }
                        let since = *on_screen_since.get_or_insert_with(Instant::now);
                        if since.elapsed() >= self.limits.view_first_frame {
                            log::warn!(
                                "view.stream window {window_id}: no frame after {} ms on screen",
                                since.elapsed().as_millis()
                            );
                            send_failure(
                                sink,
                                &id,
                                RpcError::internal_error("the view stream produced no frame"),
                            );
                            break "no first frame";
                        }
                    }
                    CaptureEvent::Closed => {
                        let end = ViewStreamEnd {
                            end: ViewStreamEndReason::WindowClosed,
                        };
                        let _ = send_line(sink, &id, ViewStreamLine::End(end));
                        break "window closed";
                    }
                    CaptureEvent::Failed(error) => {
                        log::info!("view.stream window {window_id}: capture failed: {error:?}");
                        send_failure(sink, &id, system_error(error));
                        break "capture failed";
                    }
                }
            }
        };
        drop(capture);
        let first = first_frame.map_or_else(
            || "no frame".to_string(),
            |at| format!("first frame after {} ms", at.as_millis()),
        );
        log::info!("view.stream window {window_id}: stopped ({reason}), {frames} frames, {first}");
    }

    /// 系统状态要求小程序重启才能生效（见 `System::needs_restart`）。服务端回完当前请求后退出。
    pub(crate) fn needs_restart(&self) -> bool {
        self.system.needs_restart()
    }

    /// 退出前的收尾，见 `System::cleanup`；截图目录也在这里清空。闲置、终止信号、要求重启
    /// 这几条正常退出的路都经过这里。
    ///
    /// 先拿串行锁，免得和还在处理的请求同时动同一个应用（比如请求正读着，收尾把 AX 开关关掉）。
    /// 最多等 `CLEANUP_LOCK_TIMEOUT`，等不到也照常收尾，并记一笔。
    ///
    /// `pub`：测试要在短抢前台进行中调它，验「退出路径会立刻解除暂扣」。
    pub fn cleanup(&self) {
        // 只通知，不等：后台线程可能正卡在一次 AX 调用上，不能让它拖住退出。
        self.shutdown.store(true, Ordering::SeqCst);
        // 暂扣要在等串行锁之前放开：正在短抢前台的请求拿着锁，可能还要卡好一会儿（一次拖拽、
        // 一次 AX 调用），用户的键鼠不能陪它等。没在暂扣时 `release_input` 什么都不做。
        let hold = self
            .active_hold
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take();
        match hold {
            Some(hold) => hold.force(self.system.as_ref()),
            None => self.system.release_input(),
        }
        let lock = lock_within(&self.tables, CLEANUP_LOCK_TIMEOUT);
        if lock.is_none() {
            log::warn!("cleanup: a request is still running; cleaning up without the lock");
        }
        // 闲置退出、要求重启时屏幕上不留下光标，哪个对话的都不留。
        self.cursor_hide(None);
        self.system.cleanup();
        self.screenshots.clear();
        drop(lock);
    }

    /// 清掉上次崩溃留下的截图。只能在确认自己是唯一实例之后调用，否则会清掉在跑的实例
    /// 刚交出去的路径。
    pub(crate) fn clear_stale_screenshots(&self) {
        self.screenshots.clear();
    }

    pub(crate) fn idle_timeout(&self) -> std::time::Duration {
        self.limits.idle_timeout
    }

    pub(crate) fn peer_check(&self) -> PeerCheck {
        self.peer_check
    }

    fn dispatch(
        &self,
        method: Method,
        params: Option<Value>,
        origin: &Origin<'_>,
        tables: &mut Tables<S::Node>,
        deadline: Instant,
    ) -> Result<Value, RpcError> {
        match method {
            Method::Hello => to_json(HelloResult {
                protocol_version: PROTOCOL_VERSION,
                helper_version: env!("CARGO_PKG_VERSION").to_string(),
                os_version: self.system.os_version(),
                peer_check: self.peer_check,
                can_capture_window: self.system.can_capture_window(),
                background_raw: self.background_raw(),
            }),
            Method::PermissionsStatus => to_json(self.system.permissions()),
            Method::PermissionsRequest => {
                let params: PermissionsRequestParams = params_of(params)?;
                to_json(self.system.request_permission(params.kind))
            }
            Method::AppsList => to_json(self.apps_list(origin.peer)),
            Method::AppWindows => to_json(self.app_windows(params_of(params)?, origin.peer)?),
            // 以下是受管的调用：参数解析成功之后、方法本身开始之前先过一次让路（`yield_to_user`）。
            // 写动作经 `managed_write`：让路通过才执行，执行完记下写过这个应用、用过这个窗口。
            Method::AppState => {
                let params: AppStateParams = params_of(params)?;
                // 不传窗口号：与 `app_state` 的拒绝判定一致，只按在运行的进程判，不看编号表。
                let arrived =
                    self.yield_to_user(&params.bundle_id, None, Managed::State, origin, tables)?;
                let bundle_id = params.bundle_id.clone();
                let result = self.app_state(params, origin, tables, deadline)?;
                // 只有成功的读状态才算读过、用过（被让路挡回来的、失败的都不算）。
                tables.note_state_read(&origin.conversation, &bundle_id, result.window_id, arrived);
                to_json(result)
            }
            Method::AppFind => {
                let params: AppFindParams = params_of(params)?;
                self.yield_to_user(
                    &params.bundle_id,
                    Some(params.window_id),
                    Managed::Find,
                    origin,
                    tables,
                )?;
                to_json(self.app_find(params, origin.peer, tables)?)
            }
            Method::AppRestoreWindow => {
                let params: AppRestoreWindowParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                self.managed_write(&bundle_id, window_id, origin, tables, |tables, _call| {
                    self.app_restore_window(params, origin.peer, tables, deadline)
                })?;
                // 这个方法没有返回体：回一个空对象，调用方只看有没有 error。
                Ok(Value::Object(Map::new()))
            }
            Method::AppClick => {
                let params: AppClickParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_click(params, tables, call, deadline),
                )?)
            }
            Method::AppPerformAction => {
                let params: AppPerformActionParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_perform_action(params, tables, call, deadline),
                )?)
            }
            Method::AppSetValue => {
                let params: AppSetValueParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_set_value(params, tables, call, deadline),
                )?)
            }
            Method::AppTypeText => {
                let params: AppTypeTextParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_type_text(params, tables, call, deadline),
                )?)
            }
            Method::AppScroll => {
                let params: AppScrollParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_scroll(params, tables, call, deadline),
                )?)
            }
            Method::AppPressKey => {
                let params: AppPressKeyParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_press_key(params, tables, call, deadline),
                )?)
            }
            Method::AppDrag => {
                let params: AppDragParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_drag(params, tables, call, deadline),
                )?)
            }
            Method::AppMenu => {
                let params: AppMenuParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_menu(params, tables, call, deadline),
                )?)
            }
            Method::AppHover => {
                let params: AppHoverParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_hover(params, tables, call, deadline),
                )?)
            }
            Method::AppPaste => {
                let params: AppPasteParams = params_of(params)?;
                let (bundle_id, window_id) = (params.bundle_id.clone(), params.window_id);
                to_json(self.managed_write(
                    &bundle_id,
                    window_id,
                    origin,
                    tables,
                    |tables, call| self.app_paste(params, tables, call, deadline),
                )?)
            }
            // 画中画。`view.stream` 走 `stream_view`（服务端按方法名分流，不经串行锁）；
            // `cursor.show` / `cursor.hide` 显示、隐藏真实屏幕上的光标；`app.focus` 把应用连同窗口切到前台
            // （用户点画中画，不受让路影响）。
            // `app.icon`回应用图标的 PNG，给画中画的卡片用，不过让路。
            // 一次请求、多次回复，走不到这里：服务端读到带 id 的 `view.stream`（不论是连接上的第几行）
            // 就交给 `stream_view`、独占那条连接，不进 `handle_line`；不带 id 的通知在 `handle_line` 开头就丢掉了。
            // 服务端是 `handle_line` 唯一的调用方。万一走到也只回内部错误，不 panic：小程序不捕获
            // panic，这里又拿着串行锁，panic 会带着锁结束这条连接的线程、把锁毒化。
            Method::ViewWatch => Err(RpcError::internal_error(
                "view.watch is handed to watch_window by the server",
            )),
            Method::ViewStream => Err(RpcError::internal_error(
                "view.stream is handed to stream_view by the server",
            )),
            Method::CursorShow => {
                self.cursor_show(params_of(params)?, &origin.conversation, origin.peer)?;
                Ok(Value::Object(Map::new()))
            }
            Method::CursorHide => {
                // `all` 是全部收（关掉光标开关、插件停用）；否则只收发请求的对话的，不带 `caller` 就是匿名对话的那一个。
                let params: CursorHideParams = params_of(params)?;
                self.cursor_hide((!params.all).then_some(&origin.conversation));
                Ok(Value::Object(Map::new()))
            }
            Method::AppFocus => {
                self.app_focus(params_of(params)?, origin.peer, deadline)?;
                Ok(Value::Object(Map::new()))
            }
            Method::AppIcon => to_json(self.app_icon(params_of(params)?)?),
        }
    }

    /// 受管的调用开始前的检查（对齐 Codex），同时成立时按这个先后报：
    /// 1. 先挡「怎么等都做不了」的：拒绝清单（`blocked_app`）、自己的应用（`self_app`）、缺辅助功能
    ///    （`permission_missing`）。这些陪用户等多久都不会变，不该让调用方白等；
    /// 2. 再给用户让路：被操作的应用最近 `user_quiet` 内被用户操作过，立刻回 `user_interacting`，
    ///    带还差多久才满（`retry_after_ms`）。小程序不等：等待放在插件里，串行锁不因为用户在操作而被
    ///    长时间占着，这一轮被中止时等待也随插件一起取消；
    /// 3. 停手之后，被操作应用的进程此刻开着菜单（第 101 层菜单窗口，前台、后台都算），且这个菜单算用户的
    ///    或别的对话的，写动作回 `user_interacting`，`retry_after_ms` 固定为 `MENU_OPEN_RETRY_AFTER`，是别的对话的
    ///    再标 `other_conversation`。用户点开菜单后在里面移动光标不算操作，满了 `user_quiet` 模型的按键、点击就会
    ///    落进菜单；别的对话弹的菜单也一样，落进去就替那个对话选了。读状态与查找不碰应用，照常。菜单算谁的按
    ///    各对话最后一次写这个应用的时刻判（见 `yield_for_app`）：都没写过、或用户最后一次操作它晚于最后一次写它，
    ///    算用户的；否则算最后写它的那个对话弹的，那个对话自己放行。
    ///    不看前台的弹出框与组字（`front_app_busy`）：弹出框可能是模型自己点开的，组字可能是输入法的
    ///    残字，挡了会卡住；
    /// 4. 这个对话读过状态而之后又被用户操作过的应用，查找与写动作回 `user_changed`（编号表、焦点都
    ///    可能已经变了），读状态照常（由调用方记下这次读过）。没读过状态的不判「改过」；按对话记，别的对话读过
    ///    不算它读过；
    /// 5. 这个窗口最近一次是另一个对话用的（读过状态，或写动作通过了让路），查找与写动作回
    ///    `conversation_changed`：编号表已经是那个对话读的，同一个编号可能指着另一个元素；没编号的动作
    ///    （按键、按坐标点、菜单）照的也是那之前的样子。没读过状态的同样挡。应用没在运行也判：编号表还在。
    ///
    /// 依赖编号表的检查（`no_state`、`stale_element`）留给各方法自己做，排在这之后。各方法里原有的拒绝
    /// 判定照旧保留：方法自成一体，这里多查一次只多几次进程号查询。
    ///
    /// 只在调用开始前查这一次，动作执行中不再查。唯一的例外：动作前真的等过全局安静的（短抢前台、
    /// 目标在前台时动真实光标的动作），等完再按应用判一次（第 2～4 步，见 `in_foreground`）。
    /// 调用开始时被挡回来的什么都没做：没读界面树、没写、没恢复窗口。等完重判被挡回的，之前可能已经
    /// 投递过东西（见 `yield_after_wait`）。
    ///
    /// 返回这次检查的时刻，`app.state` 成功后拿它记「最后读状态」。用调用到达的时刻而不用读完的时刻：
    /// 读的过程中用户又动了，那次改动不一定在读到的状态里，按「读过之后改过」算更稳妥。
    fn yield_to_user(
        &self,
        bundle_id: &str,
        window_id: Option<u32>,
        managed: Managed,
        origin: &Origin<'_>,
        tables: &Tables<S::Node>,
    ) -> Result<Instant, RpcError> {
        let now = Instant::now();
        let running_pid = self.system.running_app(bundle_id).map(|app| app.pid);
        // 拒绝判定与各方法同一个口径：应用刚退出、编号表还在时，按表里那个进程判。
        let stored_pid = window_id
            .and_then(|window_id| tables.get(window_id, bundle_id))
            .map(|stored| stored.pid);
        self.check_target(bundle_id, running_pid.or(stored_pid), origin.peer)?;
        if managed.needs_accessibility() && !self.system.accessibility() {
            return Err(permission_missing(PermissionKind::Accessibility));
        }
        // 让路只看在运行的进程：没在运行的应用（`app.state` 会去启动它）此刻没人能操作，
        // 已退出的旧进程上记的操作也与新进程无关。
        if let Some(pid) = running_pid {
            let history = tables.history(&origin.conversation, bundle_id);
            self.yield_for_app(pid, managed, history, now)?;
        }
        if managed != Managed::State
            && let Some(window_id) = window_id
            && tables.used_by_other(&origin.conversation, bundle_id, window_id)
        {
            return Err(business(ErrorCode::ConversationChanged));
        }
        Ok(now)
    }

    /// 按被操作的应用让路：`yield_to_user` 的第 2～4 步（`user_quiet` 内被操作过 → 写动作且开着菜单
    /// → 读过之后改过），规则只写在这一处。调用开始时由 `yield_to_user` 做；动作前真的等过全局安静时，
    /// `in_foreground` 等完再做一次（见那里）。拒绝清单、自己的应用、权限、窗口被谁用过不在这里：等待期间
    /// 不会变（串行锁一直拿着，别的对话的请求进不来）。
    ///
    /// `history` 是这个对话看来这个应用此前的读写记录（`AppHistory`），`now` 是判定的时刻。
    fn yield_for_app(
        &self,
        pid: i32,
        managed: Managed,
        history: AppHistory,
        now: Instant,
    ) -> Result<(), RpcError> {
        let last = self.system.last_app_interaction(pid);
        if let Some(last) = last {
            let quiet_for = now.saturating_duration_since(last);
            if quiet_for < self.limits.user_quiet {
                return Err(user_interacting(self.limits.user_quiet - quiet_for, false));
            }
        }
        // 菜单只挡写动作，且排在「改过」之前：菜单开着时写下去会落进菜单，关了之后才轮到「改过」。
        // 没有操作记录时同样要走到这一步。
        //
        // 只挡用户的与别的对话的菜单。原先的前提是小程序不替模型弹菜单，开着的菜单就是用户开的；但模型
        // 能用执行无障碍动作（`AXShowMenu`）自己弹出右键菜单、留在屏上，接着点菜单项或按 Esc 关它都会被
        // 挡到插件的等待上限。所以按各对话最后一次写这个应用的时刻分：都没写过，或用户最后一次操作它晚于
        // 最后一次写它，菜单算用户的（从没记到用户操作过、也没写过时同样算：菜单可能是应用自己弹的，
        // 或在输入监视起来之前就开着）；否则算最后写它的那个对话弹的：是自己就放行，是别的对话就挡。更早
        // 写过的不算，那之后弹的菜单不会是它的。小程序点开而没关掉的菜单（回过 `menu_presenting`）由此也
        // 不再挡住用来关它的 Esc。
        let users_menu = match history.wrote {
            None => true,
            Some(wrote) => last.is_some_and(|last| last > wrote),
        };
        let others_menu = !users_menu && history.written_by_other;
        if managed == Managed::Write
            && (users_menu || others_menu)
            && self.system.menu_window_open(pid)
        {
            return Err(user_interacting(MENU_OPEN_RETRY_AFTER, others_menu));
        }
        // 「改过」：这个对话读过状态，且用户最后一次操作它晚于它最后一次读状态。没读过状态的不算改过：模型没拿过
        // 界面，谈不上「拿到的已经过时」。读状态本身不判。
        if let Some(last) = last
            && managed != Managed::State
            && history.state_read.is_some_and(|read| last > read)
        {
            return Err(business(ErrorCode::UserChanged));
        }
        Ok(())
    }

    /// 写动作：先让路（`yield_to_user`，按写动作判），通过了才执行 `run`；执行完以开头让路通过的时刻
    /// 记下这个对话写过这个应用、用过这个窗口（`Tables::note_write`，判开着的菜单是谁弹的、窗口被谁用过）。
    ///
    /// 记的不是真正动手的时刻：动作前要等全局安静的，等待与等完重判都在这之后。已知局限：这样
    /// 的调用自己留下了菜单，而等待期间用户操作过目标、又从没读过状态（重判不会因「改过」挡回）时，
    /// 用户那次操作晚于记下的时刻，菜单算用户的，下一个 Esc 会被挡到插件的等待上限（60 秒）。
    ///
    /// 执行完才记，不在通过让路时就记：等完全局安静的重判（`yield_after_wait`）要按这次调用之前的记录
    /// 判——等待期间开的菜单不可能是这次调用弹的。`Act` 在执行开始时取的也就是之前的记录。
    ///
    /// 「这次调用已经向目标投递过东西」的标记（`WriteCall::delivered`）由这里建、借给 `run`，执行完连同结果
    /// 一起交给 `note_write`。执行期间别的对话的善后要知道正在动手的是哪个对话（`Aftercare::begin`）。
    ///
    /// 动手前因调用方离开而放弃的（`WriteCall::abandon`）不记：当作没做。
    fn managed_write<T>(
        &self,
        bundle_id: &str,
        window_id: u32,
        origin: &Origin<'_>,
        tables: &mut Tables<S::Node>,
        run: impl FnOnce(&mut Tables<S::Node>, &WriteCall<'_>) -> Result<T, RpcError>,
    ) -> Result<T, RpcError> {
        self.yield_to_user(bundle_id, Some(window_id), Managed::Write, origin, tables)?;
        let started = Instant::now();
        let call = WriteCall {
            origin,
            delivery_started: Cell::new(started),
            delivered: Cell::new(false),
        };
        let acting = self.aftercare.begin(&origin.conversation, bundle_id);
        let outcome = run(tables, &call);
        drop(acting);
        // 动手前因调用方离开而放弃的一步当作没做：不记写过、用过这个窗口（见 `WriteCall::abandon`）。
        if origin.abandoned.get() {
            return outcome;
        }
        tables.note_write(
            &origin.conversation,
            bundle_id,
            window_id,
            started,
            call.delivered.get(),
            &outcome,
        );
        outcome
    }

    /// 运行中 + 已安装，按包名去重；拒绝清单里的照常列出带原因；「自己」不列。
    fn apps_list(&self, peer: Peer) -> AppsListResult {
        let chain = self.peer_chain(peer);
        let running = self.system.running_apps().into_iter().map(|app| AppEntry {
            bundle_id: app.bundle_id,
            name: app.name,
            running: true,
            pid: Some(app.pid),
            blocked: None,
        });
        let installed = self
            .system
            .installed_apps()
            .into_iter()
            .map(|app| AppEntry {
                bundle_id: app.bundle_id,
                name: app.name,
                running: false,
                pid: None,
                blocked: None,
            });

        // 运行中的排在前面先占位：同一个包名既在运行又已安装时，留下带 pid 的那条。
        let mut seen = HashSet::new();
        let mut apps = Vec::new();
        for mut entry in running.chain(installed) {
            // 先登记再判定：「自己」被跳过时，它已安装的那一条也要跟着跳过。
            if !seen.insert(entry.bundle_id.to_lowercase()) {
                continue;
            }
            match refusal::check_target(&entry.bundle_id, entry.pid, &chain) {
                Err(Refusal::SelfApp) => continue,
                Err(Refusal::Blocked(reason)) => entry.blocked = Some(reason),
                Ok(()) => {}
            }
            apps.push(entry);
        }
        apps.sort_by(|a, b| {
            b.running
                .cmp(&a.running)
                .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
        });
        AppsListResult { apps }
    }

    fn app_windows(
        &self,
        params: AppWindowsParams,
        peer: Peer,
    ) -> Result<AppWindowsResult, RpcError> {
        let running = self.system.running_app(&params.bundle_id);
        self.check_target(&params.bundle_id, running.as_ref().map(|app| app.pid), peer)?;
        let Some(app) = running else {
            // 没在运行：已安装的就是没有窗口，不为列窗口去启动应用（启动只由 `app.state` 发起）；
            // 如实报没在运行，调用方才能让模型去启动它，而不是当成「在运行但没开窗口」。
            // 都没有就是没这个应用。
            if self.is_installed(&params.bundle_id) {
                return Ok(AppWindowsResult {
                    windows: Vec::new(),
                    running: false,
                });
            }
            return Err(business(ErrorCode::AppNotFound));
        };
        let windows = self.system.windows(app.pid).map_err(system_error)?;
        Ok(AppWindowsResult {
            windows,
            running: true,
        })
    }

    // ---------- 画中画：真实屏幕上的光标、切到前台、应用图标 ----------

    /// `cursor.show`：在目标窗口内 (`x`, `y`) 显示或挪动这个对话的光标，并交给跟随线程盯着这个窗口。
    ///
    /// 每个对话最多一个光标，跟着它最近一次带落点的动作走：换了窗口就挪过去，旧窗口上不再有它。同一窗口上别的
    /// 对话的光标收掉（一个窗口只留一个光标，见 `Cursors::show`）。点击脉冲只在这一个光标上播。
    ///
    /// 只画在屏幕上、不碰应用，所以不过让路、不看占用（插件只在自己发出的动作之后调它）。窗口此刻最小化或
    /// 不在当前桌面时先不显示，记下目标，窗口回来后由跟随线程显示出来。
    ///
    /// 光标记在调用方进程名下（`peer`）：收回光标的只有它的 `cursor.hide`，它崩溃或被强退时发不出来，跟随线程看到
    /// 它不在了就收回它名下的光标（见 `follow_cursor`），不让光标一直贴在目标窗口上等到小程序闲置退出。
    fn cursor_show(
        &self,
        params: CursorShowParams,
        conversation: &Conversation,
        peer: Peer,
    ) -> Result<(), RpcError> {
        let window = self
            .system
            .window_state(params.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        let local = Point {
            x: params.x,
            y: params.y,
        };
        let mut state = self.cursor.lock().unwrap_or_else(|e| e.into_inner());
        let (slot, replaced) = state.cursors.show(conversation, params.window_id);
        for old in replaced {
            state.targets.remove(&old);
            self.system.hide_cursor_overlay(old);
        }
        let was_shown = state
            .targets
            .get(&slot)
            .is_some_and(|target| target.shown.is_some());
        // 先记下目标再交给平台层：显示失败时目标照样在，跟随线程按它重试，目标窗口没了就收回。
        let target = state.targets.entry(slot).or_insert(CursorTarget {
            conversation: conversation.clone(),
            window_id: params.window_id,
            local,
            moved_at: Instant::now(),
            owner: peer.pid,
            shown: None,
        });
        target.window_id = params.window_id;
        target.local = local;
        target.moved_at = Instant::now();
        target.owner = peer.pid;
        let shown = if cursor_visible(Some(&window)) {
            let overlay = CursorOverlay {
                at: cursor_screen_point(window.frame, local),
                above: params.window_id,
                opacity: CURSOR_ACTIVE_OPACITY,
                pulse: params.pulse,
            };
            // 脉冲只播这一次：跟随线程之后按同样的位置再交给平台层时不能再播。
            self.system.show_cursor_overlay(slot, overlay).map(|()| {
                Some(CursorOverlay {
                    pulse: false,
                    ..overlay
                })
            })
        } else {
            if was_shown {
                self.system.hide_cursor_overlay(slot);
            }
            Ok(None)
        };
        target.shown = shown.as_ref().ok().copied().flatten();
        if !state.following {
            state.following = true;
            let system = Arc::clone(&self.system);
            let cursor = Arc::clone(&self.cursor);
            let shutdown = Arc::clone(&self.shutdown);
            let limits = self.limits.clone();
            std::thread::spawn(move || follow_cursor(system.as_ref(), &cursor, &limits, &shutdown));
        }
        shown.map(|_| ()).map_err(system_error)
    }

    /// `cursor.hide`：收回光标，不再盯着它们的目标窗口。`only` 给了对话就只收这个对话的（本轮结束、托盘停止、
    /// 它所在的窗口关掉），为 `None` 时全部收（设置里关掉光标、插件停用、小程序退出前的收尾）。
    /// 没显示时什么都不做，可重复调用。
    fn cursor_hide(&self, only: Option<&Conversation>) {
        let mut state = self.cursor.lock().unwrap_or_else(|e| e.into_inner());
        let slots: Vec<CursorSlot> = match only {
            Some(conversation) => state.cursors.hide(conversation).into_iter().collect(),
            None => state.cursors.hide_all(),
        };
        for slot in slots {
            state.targets.remove(&slot);
            // 平台层的收回本身可重复调用；不看 `shown`，平台层与这里的记录对不上时也一定收掉。
            self.system.hide_cursor_overlay(slot);
        }
    }

    /// `app.focus`：把应用连同这个窗口切到前台。用户点画中画的画面时由插件调用，不是模型的工具，
    /// 所以不过让路（是用户自己的动作）。
    ///
    /// 返回成功时三件事都成立：应用在前台、这个窗口是应用的主窗口（在应用的窗口里最前）；做不到回错误码，
    /// 不报成功：
    /// 1. 停掉所有应用正在盯的善后：这次切前台是用户自己的（同用户亲手点那个窗口，善后以 `UserSwitched` 收手），
    ///    不能被上一个动作的善后当成「目标抢了前台」切回去。要排在动窗口之前：恢复、抬窗口
    ///    本身就可能让应用跳上来，善后还在盯的话会在激活之前就把它切回去；
    /// 2. 最小化的先恢复；
    /// 3. 写 `AXMain` 再 `AXRaise`。实机文本编辑在后台时，只做 `AXRaise` 会把窗口排到最前、主窗口却不变，激活后切到前台的是
    ///    原来的主窗口（按键排查时复现过）。写 `AXMain` 是尽力而为，成没成以回读为准；
    /// 4. 激活应用，等它真的到前台（最多 `ACTIVATE_WAIT`），等不到回 `activation_denied`；
    /// 5. 回读主窗口：还不是这个窗口时，应用已在前台，再写一次 `AXMain`、`AXRaise`，等到它成为主窗口（最多 `ACTIVATE_WAIT`），
    ///    仍不是回 `activation_denied`。
    fn app_focus(
        &self,
        params: AppFocusParams,
        peer: Peer,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        let app = self
            .system
            .running_app(&params.bundle_id)
            .ok_or_else(|| business(ErrorCode::AppNotFound))?;
        self.check_target(&params.bundle_id, Some(app.pid), peer)?;
        let window = self
            .system
            .windows(app.pid)
            .map_err(|error| window_state_error(app.pid, params.window_id, error))?
            .into_iter()
            .find(|window| window.window_id == params.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        self.aftercare.stop_all();
        if window.minimized {
            self.system
                .restore_window(app.pid, window.window_id)
                .map_err(system_error)?;
        }
        self.make_main(
            app.pid,
            &params.bundle_id,
            window.window_id,
            deadline,
            "focus",
        )?;
        self.system.activate_app(app.pid).map_err(system_error)?;
        // 激活是异步的，系统也可能不给（协作式激活）：同短抢前台，回读到它真的到了前台才算成功。
        let target = FrontApp {
            pid: app.pid,
            bundle_id: Some(app.bundle_id.clone()),
        };
        let until = (Instant::now() + ACTIVATE_WAIT).min(deadline);
        if !self.wait_until_front(&target, until) {
            log::info!(
                "focus window {}: the app did not become frontmost",
                window.window_id
            );
            return Err(business(ErrorCode::ActivationDenied));
        }
        if self.is_main_window(app.pid, window.window_id) {
            return Ok(());
        }
        // 后台时抬不起来的窗口，应用到了前台之后再抬一次。
        self.make_main(
            app.pid,
            &params.bundle_id,
            window.window_id,
            deadline,
            "focus",
        )?;
        let until = (Instant::now() + ACTIVATE_WAIT).min(deadline);
        loop {
            if self.is_main_window(app.pid, window.window_id) {
                return Ok(());
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                log::info!(
                    "focus window {}: the app came to the front but the window did not become its main window",
                    window.window_id
                );
                return Err(business(ErrorCode::ActivationDenied));
            }
            std::thread::sleep(ACTIVATE_POLL.min(remaining));
        }
    }

    /// 把窗口设成应用的主窗口并排到最前：写 `AXMain`（尽力而为）再 `AXRaise`。成没成由调用方回读主窗口判断。
    /// `what` 进日志与 raise 失败的去重键，同 `raise_window`。
    fn make_main(
        &self,
        pid: i32,
        bundle_id: &str,
        window_id: u32,
        deadline: Instant,
        what: &str,
    ) -> Result<(), RpcError> {
        if let Ok(root) = self.system.window_root(pid, window_id, deadline)
            && let Err(error) = root.set_main()
        {
            log::info!("{what} window {window_id}: cannot set AXMain: {error:?}");
        }
        match self.raise_window(pid, bundle_id, window_id, deadline, what)? {
            RaiseOutcome::Raised => {}
            RaiseOutcome::ActionRejected | RaiseOutcome::RootUnavailable(_) => {
                log::info!("{what} window {window_id}: could not raise it")
            }
        }
        Ok(())
    }

    /// 这个窗口此刻是不是应用的焦点窗口（`AXFocusedWindow`，读不到窗口列表时按不是）。
    ///
    /// 按键落在焦点窗口上。面板窗口（提醒框、独立的打开/存储面板）能成为焦点窗口却成不了主窗口，
    /// 所以按键前看的是它，不是主窗口。
    fn is_focused_window(&self, pid: i32, window_id: u32) -> bool {
        self.system.windows(pid).is_ok_and(|windows| {
            windows
                .iter()
                .any(|window| window.window_id == window_id && window.focused)
        })
    }

    /// 这个窗口此刻是不是应用的主窗口（读不到窗口列表时按不是）。
    fn is_main_window(&self, pid: i32, window_id: u32) -> bool {
        self.system.windows(pid).is_ok_and(|windows| {
            windows
                .iter()
                .any(|window| window.window_id == window_id && window.main)
        })
    }

    /// 应用此刻的主窗口；读不到窗口列表或没有主窗口时为 `None`。
    fn main_window(&self, pid: i32) -> Option<u32> {
        self.system
            .windows(pid)
            .ok()?
            .iter()
            .find(|window| window.main)
            .map(|window| window.window_id)
    }

    /// `app.icon`：应用图标，边长 `APP_ICON_SIZE` 的 PNG（base64）。只给画中画的卡片用：不碰应用，不过让路。
    fn app_icon(&self, params: AppIconParams) -> Result<AppIconResult, RpcError> {
        let png = self
            .system
            .app_icon_png(&params.bundle_id, APP_ICON_SIZE)
            .map_err(system_error)?;
        Ok(AppIconResult {
            png: crate::base64::encode(&png),
        })
    }

    fn app_state(
        &self,
        params: AppStateParams,
        origin: &Origin<'_>,
        tables: &mut Tables<S::Node>,
        deadline: Instant,
    ) -> Result<AppStateResult, RpcError> {
        if params.screenshot.as_ref().and_then(|shot| shot.max_edge) == Some(0) {
            return Err(RpcError::invalid_params(
                "screenshot.max_edge must be positive",
            ));
        }
        let running = self.system.running_app(&params.bundle_id);
        self.check_target(
            &params.bundle_id,
            running.as_ref().map(|app| app.pid),
            origin.peer,
        )?;
        // 缺辅助功能什么都读不了：先报，免得为一个读不了的应用把它启动起来。
        if !self.system.accessibility() {
            return Err(permission_missing(PermissionKind::Accessibility));
        }
        // 要读的窗口正被别的对话占着：读了会换掉那个对话手里的编号表。填了窗口号的现在就知道，不为它启动应用；
        // 没填的要先看主窗口是哪个（见下）。
        if let Some(window_id) = params
            .window_id
            .filter(|window_id| origin.others.contains(window_id))
        {
            return Err(window_busy(Some(window_id)));
        }

        let ReadyApp {
            app,
            windows,
            launch,
            deadline,
        } = self.ready_app(&params.bundle_id, running, &origin.conversation, deadline)?;
        let window = pick_window(&windows, params.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?
            .clone();
        // 没填窗口号、读到的这个正被占着：不自动换到别的窗口，模型不知道自己读的是哪一个。
        if origin.others.contains(&window.window_id) {
            return Err(window_busy(Some(window.window_id)));
        }
        // 取根节点前可能要等应用建树（Chromium 系应用），这段等待也截到本次请求的截止时刻；
        // 等到截止就整个请求超时，不再去遍历。
        let read_started = Instant::now();
        let root = self
            .system
            .window_root(app.pid, window.window_id, deadline)
            .map_err(system_error)?;
        check_deadline(deadline)?;

        let (mut snapshot, timed_out) = self.traverse(&root, deadline)?;
        // 这一次取根加遍历花了多久：等界面稳定时据此估再读一次要多久。
        let read_cost = read_started.elapsed();
        // 是被请求的总时限截停的（剩下的时间比遍历上限还短）：整个请求超时，不当成正常截断。
        if timed_out {
            return Err(business(ErrorCode::Timeout));
        }
        // 上次读之后对这个应用做过动作，就等界面稳定再回报，免得模型读到动作之前的样子。
        // 要截图时给截图留出时间：最后一次遍历不能把总时限用光。
        let capture_reserve = if params.screenshot.is_some() {
            self.limits.settle_capture_reserve
        } else {
            Duration::ZERO
        };
        let history = tables.history(&origin.conversation, &app.bundle_id);
        let settle = acted_since_read(history).then(|| {
            self.wait_until_stable(
                app.pid,
                window.window_id,
                &mut snapshot,
                deadline,
                read_cost,
                capture_reserve,
            )
        });
        // 相对这个对话上一次读这个窗口的变化：读过就附（没变也附，渲染时写明没有变化）。那之后别的对话读过它的，
        // 表已经是那个对话的，当作第一次读：拿别的对话读到的样子比，模型会以为那些变化是它的动作带来的。
        let changes = tables
            .get(window.window_id, &app.bundle_id)
            .filter(|stored| stored.conversation == origin.conversation)
            .map(|stored| {
                snapshot::diff_elements(
                    &stored.last_elements,
                    stored.last_nodes(),
                    &snapshot.table.elements,
                    &snapshot.nodes,
                )
            });

        let (screenshot, screenshot_error) = match &params.screenshot {
            None => (None, None),
            Some(shot) => {
                check_deadline(deadline)?;
                let captured = self.capture(&window, shot, deadline);
                // 截图回来时已过截止：整个请求超时，不把迟到的结果当成功回（10 秒是硬上限）。
                check_deadline(deadline)?;
                captured
            }
        };

        // 到这里请求一定成功了才取走：失败的请求不能把这两项回报用掉。启动的回报只给发起启动的对话，
        // 别的对话先读成也不能把它用掉。
        let (launched_ms, launch_stolen) = launch
            .as_ref()
            .filter(|launch| *launch.conversation() == origin.conversation)
            .map_or((None, None), |launch| launch.take_report());
        // 动作之后的善后与启动监视各记各的，这次都取走。善后的那份更新（动作总在启动之后），优先回报它。
        let focus_stolen = self
            .aftercare
            .take(&origin.conversation, &app.bundle_id)
            .or(launch_stolen);
        let max_elements = params.max_elements.unwrap_or(DEFAULT_MAX_ELEMENTS);
        let table = &snapshot.table;
        let focused = table
            .focused
            .and_then(|index| table.elements.get(index as usize - 1))
            .cloned();
        let result = AppStateResult {
            app: AppInfo {
                bundle_id: app.bundle_id.clone(),
                name: app.name.clone(),
                pid: app.pid,
            },
            window_id: window.window_id,
            launched: launched_ms.is_some(),
            launched_ms,
            focus_stolen,
            total_elements: table.elements.len(),
            elements: table.elements.iter().take(max_elements).cloned().collect(),
            focused,
            selected_text: table.selected_text.clone(),
            truncated: table.truncated,
            hidden_items: table.hidden_items,
            screenshot,
            screenshot_error,
            changes,
            settle,
        };
        // 编号表连同元素引用一起留下：动作要落在这次读到的元素上，而不是按编号重新走一遍树。
        // 完整的元素列表另存一份：动作之后编号表作废（`invalidate`），下次读状态仍要拿它算变化。
        tables.store(StoredTable {
            conversation: origin.conversation.clone(),
            window_id: window.window_id,
            bundle_id: app.bundle_id,
            pid: app.pid,
            last_elements: snapshot.table.elements.clone(),
            invalidated_nodes: Vec::new(),
            snapshot: Some(snapshot),
        });
        Ok(result)
    }

    /// 遍历一次窗口。遍历时长取「遍历自己的上限」与「这次请求剩下的时间」中小的那个；
    /// 第二项为真表示是被请求的总时限截停的（剩下的时间比遍历上限还短），不是正常截断。
    fn traverse(
        &self,
        root: &S::Node,
        deadline: Instant,
    ) -> Result<(Snapshot<S::Node>, bool), RpcError> {
        let budget = deadline.saturating_duration_since(Instant::now());
        let traversal = TraversalLimits {
            max_nodes: self.limits.max_nodes,
            max_duration: budget.min(self.limits.max_traversal),
        };
        let snapshot = snapshot::build_snapshot(root, &traversal).map_err(ax_error)?;
        let timed_out = snapshot.table.truncated == Some(Truncation::TimeLimit)
            && budget < self.limits.max_traversal;
        Ok((snapshot, timed_out))
    }

    /// 等界面稳定（照 Codex）：隔 `settle_poll` 再遍历一次，与上一次一样就算稳定；
    /// 最多等 `settle_wait`，最近一次遍历看到加载迹象时再多等 `settle_loading_wait`。`snapshot` 换成最后一次
    /// 读到的。不睡过请求的截止时刻，也不让这个请求因为等稳定而失败：
    /// - 再读一次要花「间隔 + 一次取根加遍历（按上一次的耗时 `read_cost` 估）+ 截图预留 `capture_reserve`」，
    ///   剩下的时间不够就带着已有的那次返回。只看间隔会让慢的窗口最后一次遍历把总时限用光，截图前整个请求超时；
    /// - 被截断的遍历（节点数或时长到了上限）比不出稳不稳：两次截断的位置不同，节点数就不同，永远判为还在变，
    ///   白等到上限还误报「可能还在加载」。所以一开始就截断时不等，之后哪次截断就停在那次，都不报还在变；
    /// - 重读取不到根、被总时限截停，就带着已有的那次返回；
    /// - 只有最后一次比较确实不同才报还在变：时间不够、一次都没重读就返回时没比过，不报。
    ///
    /// 每次重读都重新取根节点：根节点带着这一次的焦点目标，焦点元素一次遍历里只认一次（`FocusTarget::claim`），
    /// 拿同一个根再遍历，焦点就认不出来了，之后不给元素的打字会找不到目标。
    fn wait_until_stable(
        &self,
        pid: i32,
        window_id: u32,
        snapshot: &mut Snapshot<S::Node>,
        deadline: Instant,
        read_cost: Duration,
        capture_reserve: Duration,
    ) -> Settle {
        let started = Instant::now();
        if snapshot.table.truncated.is_some() {
            return Settle {
                waited_ms: 0,
                still_changing: false,
            };
        }
        let mut cost = read_cost;
        let mut still_changing = false;
        loop {
            let limit = if snapshot.loading {
                self.limits.settle_wait + self.limits.settle_loading_wait
            } else {
                self.limits.settle_wait
            };
            let remaining = deadline.saturating_duration_since(Instant::now());
            let next_round = self.limits.settle_poll + cost + capture_reserve;
            if started.elapsed() >= limit || remaining <= next_round {
                break;
            }
            std::thread::sleep(self.limits.settle_poll);
            let round = Instant::now();
            let Ok(root) = self.system.window_root(pid, window_id, deadline) else {
                break;
            };
            let Ok((next, false)) = self.traverse(&root, deadline) else {
                break;
            };
            cost = round.elapsed();
            if next.table.truncated.is_some() {
                *snapshot = next;
                still_changing = false;
                break;
            }
            let same = snapshot::same_state(&snapshot.table, &next.table);
            *snapshot = next;
            still_changing = !same;
            if same {
                break;
            }
        }
        Settle {
            waited_ms: started.elapsed().as_millis() as u64,
            still_changing,
        }
    }

    /// 找到 `app.state` 要读的应用。没在运行就启动它；窗口还没出来就回 `app_launching`。
    fn ready_app(
        &self,
        bundle_id: &str,
        running: Option<RunningApp>,
        conversation: &Conversation,
        deadline: Instant,
    ) -> Result<ReadyApp, RpcError> {
        let launch = self.current_launch(bundle_id, running.as_ref());
        match (running, launch) {
            (Some(app), Some(launch)) => {
                check_deadline(deadline)?;
                self.launched_app_ready(app, launch, deadline)
            }
            // 不是小程序启动的：没窗口就是取不到，等也没用。
            (Some(app), None) => {
                check_deadline(deadline)?;
                let windows = self.system.windows(app.pid).map_err(system_error)?;
                Ok(ReadyApp {
                    app,
                    windows,
                    launch: None,
                    deadline,
                })
            }
            // 启动已经发出去了，进程还没出现。不再等，也不重复启动。
            (None, Some(launch)) if launch.elapsed() < self.limits.launch_watch => {
                Err(business(ErrorCode::AppLaunching))
            }
            (None, _) => self.begin_launch(bundle_id, conversation),
        }
    }

    /// 这个应用还归小程序管的那次启动。进程换过（退出了、被别人重开了）就不算了。
    fn current_launch(&self, bundle_id: &str, running: Option<&RunningApp>) -> Option<Arc<Launch>> {
        let mut launches = self.launches.lock().unwrap_or_else(|e| e.into_inner());
        let key = bundle_id.to_lowercase();
        let launch = launches.get(&key)?;
        let same_process = match launch.pid() {
            None => true,
            Some(pid) => running.is_some_and(|app| app.pid == pid),
        };
        if same_process {
            return Some(Arc::clone(launch));
        }
        if let Some(stale) = launches.remove(&key) {
            stale.stop();
        }
        None
    }

    /// 发起启动，最多等 `Limits::launch_wait`。之后窗口有没有出来都回，不干等。启动的回报归 `conversation`：
    /// 应用退出后被另一个对话重新启动的，归后一次的发起者，前一次没取走的回报随那次启动丢掉。
    ///
    /// 这段时间拿着串行锁，别的请求要排队，所以只等这么一小段。
    fn begin_launch(
        &self,
        bundle_id: &str,
        conversation: &Conversation,
    ) -> Result<ReadyApp, RpcError> {
        let launch = Launch::new(bundle_id, conversation, &self.limits);
        let wait_until = launch.started() + self.limits.launch_wait;
        // 别的对话的善后不能把正在启动的应用当成第三个应用：启动的途中就会跳上来，先登记再启动。
        self.aftercare.note_launch(&launch);
        // 先盯再启动：要在启动之前记下前台是谁。
        launch_watch::watch(
            &self.system,
            &launch,
            &self.limits,
            &self.shutdown,
            &self.grabbing,
        );
        if let Err(error) = self.system.launch_app(bundle_id, wait_until) {
            launch.stop();
            return Err(system_error(error));
        }
        let replaced = self
            .launches
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(bundle_id.to_lowercase(), Arc::clone(&launch));
        if let Some(replaced) = replaced {
            replaced.stop();
        }

        launch.wait_for_window(wait_until);
        let app = self
            .system
            .running_app(bundle_id)
            .ok_or_else(|| business(ErrorCode::AppLaunching))?;
        // 等待不占请求时限：剩余步骤（读窗口、截图）重新取一个完整的请求时限。
        let deadline = Instant::now() + self.limits.request_timeout;
        self.launched_app_ready(app, launch, deadline)
    }

    /// 小程序启动的应用已经在运行：有窗口就能读。没窗口时，启动不久的回 `app_launching`；
    /// 超过时限或窗口出现过又没了的，交给调用方按窗口取不到报。
    fn launched_app_ready(
        &self,
        app: RunningApp,
        launch: Arc<Launch>,
        deadline: Instant,
    ) -> Result<ReadyApp, RpcError> {
        launch.note_pid(app.pid);
        let still_launching =
            launch.first_window_at().is_none() && launch.elapsed() < self.limits.launch_watch;
        let windows = match self.system.windows(app.pid) {
            Ok(windows) => windows,
            Err(SystemError::PermissionMissing(kind)) => return Err(permission_missing(kind)),
            // 应用还在启动时 AX 可能答不上来或超时，这不代表窗口不会来。
            Err(_) if still_launching => Vec::new(),
            Err(error) => return Err(system_error(error)),
        };
        if !windows.is_empty() {
            launch.note_window(Instant::now());
        } else if still_launching {
            return Err(business(ErrorCode::AppLaunching));
        }
        Ok(ReadyApp {
            app,
            windows,
            launch: Some(launch),
            deadline,
        })
    }

    fn app_find(
        &self,
        params: AppFindParams,
        peer: Peer,
        tables: &Tables<S::Node>,
    ) -> Result<AppFindResult, RpcError> {
        if params.role.is_none() && params.text.is_none() {
            return Err(RpcError::invalid_params("role or text is required"));
        }
        let stored = tables.get(params.window_id, &params.bundle_id);
        // 拒绝判定照常做：编号表可能是另一个调用方读的，换了调用方，「自己」的判定可能不同。
        let pid = self
            .system
            .running_app(&params.bundle_id)
            .map(|app| app.pid)
            .or(stored.map(|stored| stored.pid));
        self.check_target(&params.bundle_id, pid, peer)?;
        // 从没读过状态 → `no_state`（流程错：先 `app.state`）；读过但被动作作废 → `stale_element`
        // （界面变了：也得重读，但要让模型知道它读过）。与动作类方法的 `view()` 同一口径。
        let stored = stored.ok_or_else(|| business(ErrorCode::NoState))?;
        let snapshot = stored
            .snapshot
            .as_ref()
            .ok_or_else(|| business(ErrorCode::StaleElement))?;
        let limit = params.limit.unwrap_or(DEFAULT_FIND_LIMIT);
        Ok(AppFindResult {
            elements: snapshot
                .table
                .find(params.role.as_deref(), params.text.as_deref(), limit),
            // 编号表没读全时说出来：没读到的部分不在搜索范围里，宿主据此提示模型，
            // 免得把「没找到」当成「没有」。
            truncated: snapshot.table.truncated,
            hidden_items: snapshot.table.hidden_items,
        })
    }

    // ---------- 写入动作 ----------

    /// `app.restoreWindow`：取消最小化。不切空间、不抢前台，也不需要先 `app.state`。
    fn app_restore_window(
        &self,
        params: AppRestoreWindowParams,
        peer: Peer,
        tables: &mut Tables<S::Node>,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        let window_id = params.window_id;
        let outcome = self.restore_window(&params, peer, tables, deadline);
        // 成功或超时都作废这张表（与其它动作同一个口径，见 `Tables::after_action`）：
        // 窗口恢复之后布局会重排，编号不再可信；超时则状态不可知，同样不可信。
        // 作废放在这里而不是等 `wait_restored` 成功之后：那里一提前返回就跳过了。
        tables.after_action(window_id, &outcome);
        outcome
    }

    /// 让指定窗口成为应用内的主窗口：对窗口根节点执行一次 `AXRaise`。它不切前台。
    ///
    /// 返回三态（见 `RaiseOutcome`），由调用方决定没 raise 成怎么办：
    /// - 打字退键盘与 `app.pressKey` **不能再往下走**：键盘事件会被交给应用的焦点窗口，
    ///   raise 没成功就意味着文字或按键会落到别的窗口里——明知错投还投，比不做更糟。
    ///   两条路按失败种类分别报：`AXRaise` 被拒是 `action_unsupported`，取根失败按
    ///   `timeout` / `permission_missing` / `window_unavailable` 如实报（见 `raise_before_keyboard`）；
    /// - 原始点击不看返回值，raise 之后回读窗口的 `main`：设成了就后台点，没设成改走短抢前台
    ///   （见 `make_main`）。
    ///
    /// 两种失败都要留痕：`AXRaise` 动作失败，以及取窗口根节点失败——后者同样没有把窗口
    /// 立起来，投递出去照样会错投。`warn` 级别：请求成功但少做了一步，运维该看见，不该告警。
    /// 同一个应用进程的同一个调用方只记第一条，见 `note_raise_failure`。
    ///
    /// **等待要算进本次请求的时限**：取根节点可能要等（Chromium 系应用要等它建树），
    /// 这段等待与后面的动作共用同一个截止时刻。超时是本次请求的定论，不属于「raise 失败」，
    /// 所以照常往上报（`?`），不进返回值。
    ///
    /// **不先查 `NodeInfo.actions` 再执行**：其它动作走 `perform_action` 前要先确认元素
    /// 报了这个动作，这里跳过。一来省一次跨进程往返，二来窗口根节点的动作表在真机上不可靠
    /// （Chromium 系应用建树前的列表通常是空的），照它预检会把本来能成的 raise 挡掉。
    /// 不支持时系统会直接回 -25206，由返回值接住。
    ///
    /// `what` 进日志与去重键：这个动作有好几处调用（打字的键盘路径、按键、原始点击），日志里
    /// 要能分清是哪一个没 raise 成。
    fn raise_window(
        &self,
        pid: i32,
        bundle_id: &str,
        window_id: u32,
        deadline: Instant,
        what: &str,
    ) -> Result<RaiseOutcome, RpcError> {
        let bundle = loggable_bundle(bundle_id);
        let root = match self.system.window_root(pid, window_id, deadline) {
            Ok(root) => root,
            Err(error) => {
                if self.note_raise_failure(pid, what) {
                    log::warn!(
                        "{what} {bundle}: raise window {window_id}: cannot take the window root: {error:?}"
                    );
                }
                // 取根本身也可能慢到过截止（Chromium 系应用在建树）：这时按超时报，
                // 不能当成「没 raise 成」接着做，否则「没时间做」会被报成别的错误。
                check_deadline(deadline)?;
                // 失败种类交回调用方：只有它知道这次动作能不能重试。
                return Ok(RaiseOutcome::RootUnavailable(error));
            }
        };
        check_deadline(deadline)?;
        let mut outcome = RaiseOutcome::Raised;
        if let Err(error) = root.perform_action(RAISE_ACTION) {
            outcome = RaiseOutcome::ActionRejected;
            if self.note_raise_failure(pid, what) {
                log::warn!(
                    "{what} {bundle}: raise window {window_id} failed: {error:?}; continuing without the window-level focus"
                );
            }
        }
        // 动作本身也可能慢（跨进程的一次 AX 调用），同样吃掉本次请求的时间。
        check_deadline(deadline)?;
        Ok(outcome)
    }

    /// 键盘投递之前把不是焦点窗口的目标 raise 起来，并按结果决定要不要继续投。
    ///
    /// 打字退键盘与 `app.pressKey` 共用这一套映射：两条路的归类必须一致，
    /// 分开写迟早会一边改了另一边没改。三种结果里只有 `Raised`、并且回读到目标真成了焦点窗口才能继续投递；
    /// 抬了没成与 `AXRaise` 被拒同样报 `action_unsupported`。
    fn raise_before_keyboard(
        &self,
        pid: i32,
        bundle_id: &str,
        window_id: u32,
        deadline: Instant,
        what: &str,
    ) -> Result<(), RpcError> {
        match self.raise_window(pid, bundle_id, window_id, deadline, what)? {
            // 抬完回读：`AXRaise` 没报错不等于窗口成了焦点窗口。实机上文本编辑在后台时窗口排到了最前、
            // 焦点却没变，按键落进了原来的窗口。没成就不投，模型先点一下这个窗口再试。
            // 看焦点窗口而不是主窗口：面板窗口成不了主窗口，却能成为焦点窗口、收得到按键。
            RaiseOutcome::Raised if self.is_focused_window(pid, window_id) => Ok(()),
            RaiseOutcome::Raised => {
                log::info!(
                    "{what}: window {window_id} was raised but did not become the focused window"
                );
                Err(business(ErrorCode::ActionUnsupported))
            }
            // 应用不支持窗口级 raise：换招也没用，如实报「做不到」。
            RaiseOutcome::ActionRejected => Err(business(ErrorCode::ActionUnsupported)),
            // 取根失败是「这次没拿到」，按失败种类如实报：超时该重试，缺权限要提示。
            // 走 `window_state_error` 而不是直接 `system_error`：取不到窗口根节点与
            // 「读不到这个窗口的状态」是同一件事，未知系统错误归 `window_unavailable`
            // 比 `internal_error` 更能告诉模型「换窗口或重试」，也与同文件的窗口读取一致。
            RaiseOutcome::RootUnavailable(error) => Err(window_state_error(pid, window_id, error)),
        }
    }

    /// 这个应用的某一路 raise 失败要不要记 warn：同一个调用方的第一次要，之后不要。
    ///
    /// 为什么要去重：不支持 `AXRaise` 的应用（不少 Electron 应用如此）每次都会失败，不去重就等于
    /// 把 `server.log` 刷满同一行。只留第一条：失败是稳定属性，多记无新信息。
    ///
    /// 去重键为什么要带调用方：同一个应用进程在几条路上都可能失败。只按 pid 去重时，先走过的
    /// 那条路就把这个 pid 占掉了，之后打字因为 raise 失败而中止时日志里一条原因都没有。
    /// 每个调用方各留自己的第一条，既能定位到是哪条路，也不会刷屏。
    fn note_raise_failure(&self, pid: i32, what: &str) -> bool {
        self.raise_warned
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert((pid, what.to_string()))
    }

    fn restore_window(
        &self,
        params: &AppRestoreWindowParams,
        peer: Peer,
        tables: &Tables<S::Node>,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        // 编号表里有 pid：应用刚退出、表还在时，拒绝判定还按当时那个进程来。
        let stored_pid = tables
            .get(params.window_id, &params.bundle_id)
            .map(|stored| stored.pid);
        let pid = self
            .system
            .running_app(&params.bundle_id)
            .map(|app| app.pid)
            .or(stored_pid);
        self.check_target(&params.bundle_id, pid, peer)?;
        let pid = pid.ok_or_else(|| business(ErrorCode::AppNotFound))?;
        check_deadline(deadline)?;
        match self.system.restore_window(pid, params.window_id) {
            Ok(()) => {}
            // 防御性分支：真实实现只回 `Ok(())` 或 `window_unavailable`（见 macOS 实现），
            // 写完属性一律按成功算；`Other` 只有假系统会用它模拟「写完仍是最小化」。
            // 这里照旧当成「恢复是异步的」，交给下面按截止时刻等。
            Err(SystemError::Other(detail)) => {
                log::info!(
                    "restore window {}: {detail}; waiting for the system",
                    params.window_id
                );
            }
            Err(error) => return Err(system_error(error)),
        }
        self.wait_restored(pid, params.window_id, deadline)
    }

    /// 等系统把窗口恢复完：每 `RESTORE_POLL` 回读一次窗口状态。
    ///
    /// - 不再是「最小化」就是成功；
    /// - 窗口读不到（应用退了、窗口关了）报 `window_unavailable`，窗口是存在过的、只是没了；
    /// - 到本次请求的截止时刻仍是「最小化」报 `timeout`：窗口确实存在，只是系统一直没恢复。
    ///
    /// 不能一直等：串行队列里排着的请求都看着这一次的截止时刻。
    /// 每轮只查这一个窗口（`System::window_minimized`），不枚举全部窗口：恢复慢的时候这里
    /// 要轮询几十上百次，每次枚举全部窗口会把串行队列堵住，其它连接的请求全跟着排队。
    fn wait_restored(&self, pid: i32, window_id: u32, deadline: Instant) -> Result<(), RpcError> {
        loop {
            match self.system.window_minimized(pid, window_id) {
                Ok(Some(false)) => return Ok(()),
                Ok(Some(true)) => {}
                // 窗口读不到：和按窗口列表找不到一样，都不是调用方能重试的系统错误。
                Ok(None) => return Err(business(ErrorCode::WindowUnavailable)),
                Err(error) => return Err(window_state_error(pid, window_id, error)),
            }
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                log::info!("restore window {window_id}: still minimized at the deadline");
                return Err(business(ErrorCode::Timeout));
            }
            std::thread::sleep(RESTORE_POLL.min(remaining));
        }
    }

    // ---------- 后台与自动短抢前台的公共流程 ----------
    //
    // 执行路线只有两条：后台（AX、定向发键、后台原始点击与后台滚轮）与自动短抢前台。
    // - 目标本来就在前台：直接做，不暂扣、不激活，也不要求 `foreground=auto`（用户在不在操作这个应用，
    //   调用开始前已由 `yield_to_user` 判过）；动真实光标的动作（拖拽、悬停、全局滚轮）先等全局安静，
    //   真的等过就再按应用判一次让路（`yield_after_wait`）；
    // - 必须抢前台的那一步：`foreground=auto` 才抢，否则报 `foreground_not_allowed`；
    // - 写动作成功之后：带上之前被抢前台的回报（只报一次），目标在动作前不在前台的话开始善后。

    /// 一个写动作的公共上下文。`tables` 只用来取这个应用此前的读写记录（见 `Act::history`）。
    fn act<'a>(
        &self,
        bundle_id: &'a str,
        window_id: u32,
        foreground: Option<Foreground>,
        tables: &Tables<S::Node>,
        call: &'a WriteCall<'a>,
        deadline: Instant,
    ) -> Act<'a> {
        // 动作开始前的前台：既判断「目标本来就在前台」，也是善后要还的对象（目标可能在动作
        // 还没返回时就跳上来，那时再看前台已经晚了）。
        let user_front = self.system.frontmost_app();
        let front_before = user_front
            .as_ref()
            .and_then(|front| front.bundle_id.as_deref())
            .is_some_and(|front| front.eq_ignore_ascii_case(bundle_id));
        let running_before = self
            .system
            .running_apps()
            .iter()
            .map(|app| app.pid)
            .collect();
        Act {
            bundle_id,
            window_id,
            // 漏传按不许抢：无人值守时不能抢用户的前台，交互轮由插件明确传 `auto`。
            foreground: foreground.unwrap_or(Foreground::Never),
            front_before,
            user_front,
            running_before,
            history: tables.history(&call.origin.conversation, bundle_id),
            call,
            deadline,
        }
    }

    /// 写动作的收尾：编号表按成败作废（见 `Tables::after_action`），成功时做 `after_write`。
    ///
    /// 动手前因调用方离开而放弃的一步当作没做：编号表不动、不起善后（见 `WriteCall::abandon`）。显式挡在这里，
    /// 不靠 `after_action` 恰好不作废这种错误：同一对话之后还要拿原来读到的编号接着操作。
    fn finish_write(
        &self,
        act: &Act<'_>,
        tables: &mut Tables<S::Node>,
        outcome: Result<ActionReport, RpcError>,
    ) -> Result<ActionReport, RpcError> {
        if act.call.origin.abandoned.get() {
            return outcome;
        }
        tables.after_action(act.window_id, &outcome);
        let mut report = outcome?;
        self.after_write(act, &mut report);
        Ok(report)
    }

    /// 写动作成功之后：取走这个对话之前的动作被抢前台的回报（谁先到谁拿，只报一次），再开始这次的善后。
    /// 这次动作执行期间别的对话的善后替它还过的，算下一次的：回报里带的是之前的动作的结果。
    ///
    /// 目标在动作前就在前台时也盯：目标留在前台是用户自己的状态，善后不管它（动作前的前台就是目标），
    /// 但这次动作可能把别的应用带到前台（天气 App 在前台时点了预警，浏览器跳上来），要还给目标。
    fn after_write(&self, act: &Act<'_>, report: &mut ActionReport) {
        let conversation = &act.call.origin.conversation;
        report.focus_stolen = self.aftercare.take(conversation, act.bundle_id);
        self.aftercare.settle_acting();
        let Some(app) = self.system.running_app(act.bundle_id) else {
            return;
        };
        self.aftercare.watch(
            &self.system,
            Acted {
                conversation,
                bundle_id: &app.bundle_id,
                user_front: act.user_front.as_ref(),
                running_before: &act.running_before,
                started: act.call.delivery_started.get(),
            },
            &self.limits,
            &self.shutdown,
            &self.grabbing,
        );
    }

    /// 后台原始投递（带 Cmd 的原始点击、后台滚轮）能不能用：平台支持定向原始投递、系统 15 以上且开关开着。
    fn background_raw(&self) -> bool {
        !self.system.raw_click_uses_real_cursor()
            && background_raw_available(&self.system.os_version(), self.limits.background_raw)
    }

    /// 动作前等用户停下：最近 `USER_ACTIVE_SECONDS` 秒内没有外部键鼠输入（含鼠标移动）；`front_busy`
    /// 为真时还要前台应用关掉了菜单、弹出框、结束了组字，FtAi 也没开着菜单（见下）。看的是全局，不只是被操作的应用。
    ///
    /// 只有两处还在这里等，别的动作不再等全局安静，由调用开始前的
    /// `yield_to_user` 按被操作的应用判：
    /// - 短抢前台之前（`front_busy` 为真）：抢前台会把用户手上的应用换掉；
    /// - 目标已在前台时动真实光标的动作（拖拽、悬停、全局滚轮，`front_busy` 为假）：光标与用户共用，
    ///   用户的手在鼠标上时动它，光标会在用户手下跳。这条不看前台的菜单、弹出框、组字，保持这条路径
    ///   原来的样子（只看键鼠）。
    ///
    /// 短抢前台之前还要等 FtAi 的菜单关上：FtAi 不在前台时，用户也可能开着它的菜单栏托盘菜单（几个对话都在操作时
    /// 去托盘里看、点「停止使用」）。这时一切前台，系统就把托盘菜单关了，用户手上的菜单凭空消失。前台应用的菜单
    /// 已由 `front_app_busy` 看着，这里补上不在前台的 FtAi。只认 FtAi 自己的菜单：别的不在前台的应用开着菜单，
    /// 不是用户手上正在用的，不等它。
    ///
    /// 最多等 `Limits::user_wait`，到了报 `user_active`；本次请求先到截止就报 `timeout`。等的时候调用方离开了、这一步
    /// 还没投递过东西，就不再等，放弃这一步（见 `wait_while_busy`）。
    /// 返回等了多久：一上来就没人在操作为 `None`，回报里就不写 `waited_ms`。返回 `Some` 时调用方
    /// 等完要再按被操作的应用判一次让路（`yield_after_wait`）。
    fn wait_for_user(&self, act: &Act<'_>, front_busy: bool) -> Result<Option<u64>, RpcError> {
        // FtAi 的进程号在等之前取一次：列运行中的应用要遍历系统的整张表，不该每次轮询都列一遍。
        // 等待最长几秒，这期间 FtAi 换了进程的话，只是这一次没等它的菜单。不短抢（`front_busy` 为假）用不上，不取。
        let own_pids: Vec<i32> = if front_busy {
            self.system
                .running_apps()
                .into_iter()
                .filter(|app| is_own_app(&app.bundle_id, cfg!(feature = "dev-peer")))
                .map(|app| app.pid)
                .collect()
        } else {
            Vec::new()
        };
        // 先看键鼠：用户在操作时不必再去读前台应用的 AX、查 FtAi 的菜单（读 AX 是决定 9 的例外，能少读就少读）。
        self.wait_while_busy(act, || {
            self.system.user_input_recent()
                || (front_busy
                    && (self.system.front_app_busy()
                        || own_pids
                            .iter()
                            .any(|&pid| self.system.menu_window_open(pid))))
        })
    }

    /// `busy` 为真就每 `USER_WAIT_POLL` 再看一次，直到它为假。最多等 `Limits::user_wait`，到了报
    /// `user_active`；本次请求（`act.deadline`）先到截止报 `timeout`。一上来就不忙返回 `None`，真的等过返回等了多少毫秒。
    ///
    /// 每一轮还忙时都看一眼调用方：已经离开、这一步还没投递过东西，就不再等，放弃这一步（`WriteCall::abandon`）。
    /// 排在截止与上限之前：调用方已经不收了，再回 `timeout`、`user_active` 也没人看。已经投递过的照旧等完、做完。
    /// 不忙的那一轮不在这里看：等完之后动手前还有一次（`Act::give_up_if_caller_left`）。
    fn wait_while_busy(
        &self,
        act: &Act<'_>,
        busy: impl Fn() -> bool,
    ) -> Result<Option<u64>, RpcError> {
        let deadline = act.deadline;
        let started = Instant::now();
        let give_up = started + self.limits.user_wait;
        let mut waited = false;
        loop {
            if !busy() {
                return Ok(waited.then(|| started.elapsed().as_millis() as u64));
            }
            waited = true;
            if act.call.caller_left_undelivered() {
                return Err(act.call.abandon("while waiting for the user"));
            }
            let now = Instant::now();
            if now >= deadline {
                return Err(business(ErrorCode::Timeout));
            }
            if now >= give_up {
                log::info!(
                    "the user kept working for {:?}; giving up",
                    self.limits.user_wait
                );
                return Err(business(ErrorCode::UserActive));
            }
            std::thread::sleep(USER_WAIT_POLL.min(give_up.min(deadline) - now));
        }
    }

    /// `wait_for_user` 真的等过（`waited_ms` 为 `Some`）时，等完、在这一步动手之前（`prepare`、暂扣、
    /// 激活、动光标之前）再按被操作的应用判一次让路，规则与调用开始时一样（`yield_for_app`）。不满足就
    /// 回错误，这一步不做。
    ///
    /// 回什么错误看这次调用之前做过什么：
    /// - 还没向目标投递过东西：照判定的结果回（`user_interacting` 带剩余毫秒或 1000，或 `user_changed`），
    ///   这时什么都还没投，插件按 `user_interacting` 重发整个调用不会多做一次；
    /// - 已经投递过（`WriteCall::delivered`：后台带 Cmd 点过、或定向发过键，之后才改走短抢）：一律回
    ///   `user_changed`。东西已经投进目标，插件若按 `user_interacting` 重发，点击、打字会再来一遍；
    ///   `user_changed` 插件不重发，模型先重读状态再决定。
    ///
    /// 这是「只在调用开始前查一次」的例外：等待最长可达 `Limits::user_wait`，这期间用户可能点了被
    /// 操作的应用、开了它的菜单，然后停手，开头那次判定已经过时。对齐 Codex：等用户停手之后再判，
    /// 改过就拒绝。没等过的不重判：那时与开头那次判定是同一时刻。
    ///
    /// 只有写动作会走到 `in_foreground`，按写动作判；`pid` 是 `in_foreground` 收到的目标进程。
    /// 菜单算谁的按这次调用之前的写记录判（`act.history`）：等待期间开的菜单不可能是这次调用弹的。它可能是另一个
    /// 对话之前的动作弹得晚了，照样挡。
    fn yield_after_wait(
        &self,
        act: &Act<'_>,
        pid: i32,
        waited_ms: Option<u64>,
    ) -> Result<(), RpcError> {
        if waited_ms.is_none() {
            return Ok(());
        }
        self.yield_for_app(pid, Managed::Write, act.history, Instant::now())
            .map_err(|error| {
                if !act.call.delivered.get() {
                    return error;
                }
                log::info!(
                    "the re-check after waiting failed ({:?}) after something was already delivered; \
                     answering user_changed",
                    error.business_code()
                );
                business(ErrorCode::UserChanged)
            })
    }

    /// 动作前真的等过用户（`waited_ms` 为 `Some`）、等完重判也通过了：从这一刻起才算开始投递，善后的第一眼从这里
    /// 认用户信号（见 `WriteCall::delivery_started`）。没等过的不动，仍是调用开始执行的时刻。
    fn note_delivery_start(&self, act: &Act<'_>, waited_ms: Option<u64>) {
        if waited_ms.is_some() {
            act.call.delivery_started.set(Instant::now());
        }
    }

    /// 现在的前台是不是 `app`：有包名按包名比（不区分大小写），没有就按进程号比。
    fn front_is(&self, app: &FrontApp) -> bool {
        match &app.bundle_id {
            Some(bundle_id) => self
                .system
                .frontmost_bundle()
                .is_some_and(|front| front.eq_ignore_ascii_case(bundle_id)),
            None => self
                .system
                .frontmost_app()
                .is_some_and(|front| front.pid == app.pid),
        }
    }

    /// 等前台变成 `app`，最多等到 `until`。等到返回 `true`。
    ///
    /// 激活请求的返回值不可信（实测无效请求同样回 true），成没成只看回读到的前台。
    fn wait_until_front(&self, app: &FrontApp, until: Instant) -> bool {
        loop {
            if self.front_is(app) {
                return true;
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            std::thread::sleep(ACTIVATE_POLL.min(remaining));
        }
    }

    /// 在目标占着前台时做 `deliver`。
    ///
    /// - 目标本来就在前台：直接做，不暂扣、不激活、不要求 `auto`。键盘、定向点击这类不动光标的动作不再
    ///   等全局安静（用户在不在操作这个应用，调用开始前已由 `yield_to_user` 判过）；动真实光标的
    ///   动作（`landing` 不为空）照旧先等全局安静、只看键鼠（见 `wait_for_user`）；
    /// - 否则依次查前置条件，不满足就不抢：`foreground=auto` → 不在安全输入 → 目标窗口在当前桌面
    ///   → 有输入监控权限 → 用户停下且前台应用没开菜单、弹出框、没在组字；然后短抢（见 `grab`）。
    ///
    /// 两条路径上真的等过用户时，等完、`prepare` 之前再按被操作的应用判一次让路（`yield_after_wait`）。
    ///
    /// 调用方离开了、这一步还没投递过东西就放弃（`WriteCall::abandon`）：等用户的每一轮看一次（`wait_while_busy`），
    /// `prepare` 之后、暂扣或直接投递之前不论等没等过再看一次（`Act::give_up_if_caller_left`）。
    ///
    /// `prepare` 在暂扣之前做（短抢时在等到用户之后；如把目标窗口设成主窗口：要趁应用还在后台时做，
    /// 激活之后系统才不会把别的窗口带上来）。
    ///
    /// `landing` 是真实光标动作（拖拽、悬停、全局滚轮）的落点（屏幕坐标），其余动作为 `None`。
    /// 有落点的动作做完把光标放回原位，失败了也放：光标是用户的；短抢时还要核对落点上最上层的
    /// 窗口（见 `grab`）。
    fn in_foreground<T>(
        &self,
        act: &Act<'_>,
        pid: i32,
        landing: Option<Point>,
        prepare: impl FnOnce() -> Result<(), RpcError>,
        deliver: impl FnOnce() -> Result<T, RpcError>,
    ) -> Result<(T, Foregrounded), RpcError> {
        let deadline = act.deadline;
        let real_cursor = landing.is_some();
        if self.is_frontmost(act.bundle_id) {
            // 光标与用户共用：用户刚动过键鼠（含只晃鼠标，`yield_to_user` 不把移动算作操作）时先等他停下，
            // 免得光标在用户手下跳。只看键鼠，不看前台的菜单、弹出框、组字（`false`）。
            let waited_ms = if real_cursor {
                self.wait_for_user(act, false)?
            } else {
                None
            };
            // 等的时候用户可能操作了目标或开了它的菜单：等过就再按应用判一次，判过才动光标。
            self.yield_after_wait(act, pid, waited_ms)?;
            self.note_delivery_start(act, waited_ms);
            prepare()?;
            act.give_up_if_caller_left()?;
            check_deadline(deadline)?;
            // 目标在前台也要核对落点：真实光标的动作按坐标落下，落点被别的应用的浮动窗口盖住时
            // 事件会投给那个窗口，回报却是做成了。这里报 `element_not_actionable`
            // （目标就在前台、这个位置此刻落不下去）；短抢过程中落点被挡报的仍是
            // `activation_denied`（见 `grab` 的 `bring_window_up`）。
            if let Some(point) = landing
                && !self.landing_on_target(point, act.window_id, pid)
            {
                log::info!(
                    "window {} is not the topmost window at the landing point; not delivering",
                    act.window_id
                );
                return Err(business(ErrorCode::ElementNotActionable));
            }
            let cursor = real_cursor.then(|| self.system.cursor_position()).flatten();
            let outcome = deliver();
            self.put_cursor_back(cursor);
            let value = outcome?;
            return Ok((
                value,
                Foregrounded {
                    held_ms: None,
                    waited_ms,
                },
            ));
        }
        if act.foreground != Foreground::Auto {
            return Err(business(ErrorCode::ForegroundNotAllowed));
        }
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        // 窗口不在当前桌面（或最小化）：激活会把用户带到别的桌面去，不抢。现读一次窗口状态，
        // 不用动作开头那一份：等用户的那几秒里窗口可能被挪走了。
        let window = self
            .system
            .windows(pid)
            .map_err(|error| window_state_error(pid, act.window_id, error))?
            .into_iter()
            .find(|window| window.window_id == act.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        if window.minimized || !window.on_screen {
            return Err(business(ErrorCode::WindowUnavailable));
        }
        // 没有输入监控就暂扣不了：在用户手上抢前台，用户的键会漏到目标里（原型实测约 15%）。
        if !self.system.input_monitoring() {
            return Err(permission_missing(PermissionKind::InputMonitoring));
        }
        // 短抢前台：全局安静之外还要前台没开菜单、弹出框、没在组字（`true`）。
        let waited_ms = self.wait_for_user(act, true)?;
        // 等的时候用户可能操作了目标或开了它的菜单：等过就再按应用判一次，在 `prepare`、暂扣、激活之前。
        self.yield_after_wait(act, pid, waited_ms)?;
        self.note_delivery_start(act, waited_ms);
        prepare()?;
        act.give_up_if_caller_left()?;
        check_deadline(deadline)?;
        let user_front = self.system.frontmost_app();
        let cursor = real_cursor.then(|| self.system.cursor_position()).flatten();
        let target = FrontApp {
            pid,
            bundle_id: Some(act.bundle_id.to_string()),
        };
        // 落点在弹窗里时，最上层该是弹窗，不是它所属的窗口。
        let landing = match landing {
            Some(point) => Some(CursorLanding {
                point,
                raise: act.window_id,
                top: self.receiving_window(pid, act.window_id, None, point, deadline)?,
            }),
            None => None,
        };
        let outcome = self.grab(&target, user_front, landing, deadline, deliver);
        // 光标在放开暂扣之后才放回：放回本身是一次全局的光标移动，与用户的输入同一条流。
        self.put_cursor_back(cursor);
        let (value, held_ms) = outcome?;
        Ok((
            value,
            Foregrounded {
                held_ms: Some(held_ms),
                waited_ms,
            },
        ))
    }

    /// 短抢前台的本体：暂扣 → 激活目标并回读 → 投递 → 还前台、等它落回去 → 按序放回暂扣的输入。
    /// 返回投递的结果与目标占着前台的时长（从发激活到前台还回去）。
    ///
    /// 暂扣的上限由看门狗计（`Hold`）：到点它强制放行、还前台，这里收尾时发现已被强制放行就报
    /// `foreground_timeout`，不再碰前台。激活等不到报 `activation_denied`。
    ///
    /// `landing`（见 [`CursorLanding`]）只有真实光标的动作才给。目标窗口升到最上层比前台切换晚、
    /// 还前台后又要压一会儿（11-04 实测 24～69、33～53 毫秒），所以：激活之后先把目标窗口升上来、
    /// 等落点上最上层就是它再投，等不到不投、报 `activation_denied`；还前台之后等落点上回到抢之前
    /// 的样子再放回暂扣的输入，免得用户的点击落到目标窗口上。键盘、定向点击不看层级，不等。
    fn grab<T>(
        &self,
        target: &FrontApp,
        user_front: Option<FrontApp>,
        landing: Option<CursorLanding>,
        deadline: Instant,
        deliver: impl FnOnce() -> Result<T, RpcError>,
    ) -> Result<(T, u64), RpcError> {
        // 抢之前落点上最上层的窗口：还前台后等它回到最上层。
        let top_before = landing.map(|landing| self.system.topmost_window_at(landing.point));
        self.system.hold_input().map_err(hold_error)?;
        let hold = Hold::start(
            &self.system,
            user_front.clone(),
            self.limits.foreground_hold,
        );
        *self.active_hold.lock().unwrap_or_else(|e| e.into_inner()) = Some(Arc::clone(&hold));
        // 先挂标志再激活：启动监视与善后看到这个标志就不看前台，不会把刚抢到的前台还回去。
        self.grabbing.store(true, Ordering::SeqCst);
        let activated_at = Instant::now();
        let outcome = (|| {
            self.system
                .activate_app(target.pid)
                .map_err(|error| match error {
                    SystemError::AppNotFound => business(ErrorCode::AppNotFound),
                    error => {
                        log::warn!("cannot ask for the foreground: {error:?}");
                        business(ErrorCode::ActivationDenied)
                    }
                })?;
            let until = (activated_at + ACTIVATE_WAIT)
                .min(hold.deadline())
                .min(deadline);
            if !self.wait_until_front(target, until) {
                log::info!("the target did not become frontmost; giving up the grab");
                return Err(business(ErrorCode::ActivationDenied));
            }
            if let Some(landing) = landing {
                self.bring_window_up(target, landing, hold.deadline(), deadline)?;
            }
            let value = deliver()?;
            let settle_until = (Instant::now() + GRAB_DELIVER_SETTLE).min(hold.deadline());
            std::thread::sleep(settle_until.saturating_duration_since(Instant::now()));
            Ok(value)
        })();

        let finished_normally = hold.finish();
        if finished_normally {
            // 还前台之后等窗口落回去再放回暂扣的输入：早放的话，用户的点击会落到目标窗口上（原型实测）。
            // 激活没成功的那条路前台本来就没动，不用还。
            if let Some(front) = &user_front
                && !self.front_is(front)
            {
                match self.system.activate_app(front.pid) {
                    Ok(()) => {
                        if !self.wait_until_front(front, hold.deadline()) {
                            log::info!(
                                "the user's app is not frontmost yet; releasing input anyway"
                            );
                        }
                    }
                    Err(error) => {
                        log::warn!(
                            "cannot give the foreground back to pid {}: {error:?}",
                            front.pid
                        )
                    }
                }
            }
            // 真实光标的动作：还前台之后目标窗口还要在落点上压一会儿，等落点回到抢之前的样子
            // 再放回输入。到暂扣上限还没退就照常放回：动作已经做完，不另报错。
            if let (Some(landing), Some(before)) = (landing, top_before)
                && before != Some(landing.top)
                && !self.wait_for_layer(landing.point, |top| top == before, hold.deadline())
            {
                log::info!(
                    "the target window still covers the landing point; releasing input anyway"
                );
            }
            self.system.release_input();
        }
        self.grabbing.store(false, Ordering::SeqCst);
        *self.active_hold.lock().unwrap_or_else(|e| e.into_inner()) = None;
        if !finished_normally {
            return Err(business(ErrorCode::ForegroundTimeout));
        }
        let held_ms = activated_at.elapsed().as_millis() as u64;
        outcome.map(|value| (value, held_ms))
    }

    /// 短抢激活之后、真实光标动作投递之前：先把目标窗口升上来（`AXRaise`），再等落点上最上层就是
    /// 它。最多等到暂扣上限前 `LAYER_WAIT_MARGIN`，还不是就不投、报 `activation_denied`：落点被
    /// 别的窗口压着时投出去，拖拽整段会归那个窗口，回报却是做成了。
    fn bring_window_up(
        &self,
        target: &FrontApp,
        landing: CursorLanding,
        hold_deadline: Instant,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        let CursorLanding {
            point,
            raise,
            top: window_id,
        } = landing;
        let bundle_id = target.bundle_id.as_deref().unwrap_or_default();
        // raise 失败只说明这一步没帮上忙，层级照样以回读为准；超时照常往上报。
        let _ = self.raise_window(
            target.pid,
            bundle_id,
            raise,
            deadline,
            "foreground real cursor",
        )?;
        let until = hold_deadline
            .checked_sub(LAYER_WAIT_MARGIN)
            .unwrap_or(hold_deadline)
            .min(deadline);
        if self.wait_for_layer(point, |top| top == Some(window_id), until) {
            log::info!(
                "window {window_id} is topmost at the landing point ({:.1}, {:.1}); delivering",
                point.x,
                point.y
            );
            return Ok(());
        }
        let topmost = self.system.topmost_window_at(point);
        log::info!(
            "window {window_id} is not the topmost window at the landing point ({:.1}, {:.1}) \
             (topmost={topmost:?}); not delivering",
            point.x,
            point.y
        );
        Err(business(ErrorCode::ActivationDenied))
    }

    /// 落点上最上层的是不是目标应用的窗口：窗口号对得上，或最上层那个窗口属于目标进程。
    ///
    /// 用「属于目标进程」而不只比窗口号：真实光标事件按坐标落进前台应用，应用里有多个窗口时
    /// 由它自己决定收给哪个（拖拽本来就不认应用内的主窗口）。要挡的只是落点被**别的**
    /// 应用的浮动窗口盖住。最上层的窗口查不到归属时按「不是」：判不了就不投，
    /// 宁可让调用方换条路，也不把动作投到别人的窗口里。
    fn landing_on_target(&self, point: Point, window_id: u32, pid: i32) -> bool {
        let Some(top) = self.system.topmost_window_at(point) else {
            log::info!(
                "landing check at ({:.1}, {:.1}): no window at the point; not delivering",
                point.x,
                point.y
            );
            return false;
        };
        let windows = self.system.windows_at_point(point);
        let on_target = top == window_id
            || windows
                .iter()
                .any(|window| window.window_id == top && window.pid == pid);
        // 诊断：落点核对到底看到了什么（最上层窗口号、完整窗口列表、判定结果）。
        log::info!(
            "landing check at ({:.1}, {:.1}): topmost={top} target_window={window_id} \
             target_pid={pid} windows_at_point={windows:?} => {on_target}",
            point.x,
            point.y
        );
        on_target
    }

    /// 等落点上最上层的窗口满足 `wanted`，最多等到 `until`。等到返回 `true`。
    fn wait_for_layer(
        &self,
        point: Point,
        wanted: impl Fn(Option<u32>) -> bool,
        until: Instant,
    ) -> bool {
        loop {
            if wanted(self.system.topmost_window_at(point)) {
                return true;
            }
            let remaining = until.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return false;
            }
            std::thread::sleep(LAYER_POLL.min(remaining));
        }
    }

    /// 把光标放回动作前的位置。读不到原位就不动；放不回只记日志：动作本身已经做完了。
    fn put_cursor_back(&self, cursor: Option<Point>) {
        let Some(point) = cursor else {
            return;
        };
        if let Err(error) = self.system.move_mouse(point) {
            log::warn!("cannot put the cursor back: {error:?}");
        }
    }

    /// 点击前把目标窗口设成主窗口之后（见 `click_node`），回读它是不是真成了主窗口。
    ///
    /// 后台原始点击之后的键盘会落到应用认的主窗口上（原型实测），所以设不成就不能后台点，
    /// 改走短抢前台。
    fn window_became_main(&self, view: &TableView<'_, S::Node>) -> bool {
        if view.window.main {
            return true;
        }
        let main = self
            .system
            .windows(view.pid)
            .ok()
            .and_then(|windows| {
                windows
                    .into_iter()
                    .find(|window| window.window_id == view.window.window_id)
            })
            .is_some_and(|window| window.main);
        if !main {
            log::info!(
                "raw click: window {} did not become the main window; taking the foreground",
                view.window.window_id
            );
        }
        main
    }

    // ---------- 写入动作 ----------
    //
    // 共同约定：
    // - 需要编号的动作先按 `bundle_id` + `window_id` 找到 `app.state` 存下的编号表，
    //   没有就回 `no_state`；表已作废或编号对不上回 `stale_element`；窗口最小化回 `window_unavailable`；
    // - 编号指向的元素在动作前核对：角色相同、位置误差不超过 2 点，对不上回 `stale_element`；
    // - 动作成功后同一窗口的编号表作废；超时也一样：状态不可知，编号可能已经失效；
    // - AX 动作后等 0.5 秒回读目标元素核对，不一致再等 0.5 秒重读，仍不一致就 `confirmed: false`
    //   （不是错误）；原始点击没法核对，`confirmed` 固定为 `false`；
    // - 各段等待都截到本次请求的截止时刻，过了截止回 `timeout`。

    /// `app.click`：按分层走（见 `click_node`；按坐标点、这一点上拿不到可用元素时见
    /// `click_bare_point`）。`element` 与 `point` 两者都没给或都给回 -32602。
    fn app_click(
        &self,
        params: AppClickParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.click(&params, &act, call.origin.peer, tables);
        self.finish_write(&act, tables, outcome)
    }

    fn click(
        &self,
        params: &AppClickParams,
        act: &Act<'_>,
        peer: Peer,
        tables: &Tables<S::Node>,
    ) -> Result<ActionReport, RpcError> {
        let count = params.count.unwrap_or(1);
        if !(1..=MAX_CLICK_COUNT).contains(&count) {
            return Err(RpcError::invalid_params("count must be 1, 2 or 3"));
        }
        // 右键会弹出上下文菜单，要一直占着前台才能接着选（不做长期接管）；中键没有通用语义。
        match params.button {
            Some(MouseButton::Right) => return Err(business(ErrorCode::MenuPresenting)),
            Some(MouseButton::Middle) => return Err(business(ErrorCode::ActionUnsupported)),
            Some(MouseButton::Left) | None => {}
        }
        let click = Click {
            count,
            via: params.via,
        };
        match (params.element, params.point) {
            (Some(element), None) => {
                let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
                let target = target_of(&view, element)?;
                check_deadline(act.deadline)?;
                self.click_node(
                    &view,
                    target.node,
                    &target.info,
                    None,
                    ActionMethod::AxAction,
                    click,
                    act,
                )
            }
            (None, Some(point)) => {
                let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
                let hit = self.hit_test(&view, point, act.deadline)?;
                check_deadline(act.deadline)?;
                let frame = view.window.frame;
                let screen = Point {
                    x: frame.x + point.x,
                    y: frame.y + point.y,
                };
                match hit {
                    Some((node, info)) => self.click_node(
                        &view,
                        node.node(),
                        &info,
                        Some(screen),
                        ActionMethod::HitTest,
                        click,
                        act,
                    ),
                    None => self.click_bare_point(&view, screen, click, act),
                }
            }
            _ => Err(RpcError::invalid_params(
                "give exactly one of element and point",
            )),
        }
    }

    /// 点一个元素：
    /// - 原生文本框：AX 把插入点（双击选词、三击选段）放到点中的字上，不发鼠标事件；走不通退原始点击；
    /// - 网页文字（上层有 `AXWebArea`，或应用是 Chromium 内核）：直接原始点击；
    /// - 其他：单击先试 AX 主动作，挑不出主动作或 AX 报错退原始点击；双击、三击直接原始点击
    ///   （`AXPress` 是「按一下」，不是双击）。
    ///
    /// `via=raw` 跳过 AX，`via=foreground` 直接短抢前台点。禁用的元素报 `action_unsupported`；
    /// 下拉控件、菜单按钮无论走哪条路都在点前报 `menu_presenting`。
    /// `point` 是屏幕坐标；元素路径不给，落在元素中心。
    ///
    /// 点的窗口不是应用的主窗口时，先用 AX 把它设成主窗口（与真人点一下一样）：之后不给元素打字、
    /// 按键都落在应用认的主窗口上（点了非主窗口再打字，字进不去）。
    #[allow(clippy::too_many_arguments)]
    fn click_node(
        &self,
        view: &TableView<'_, S::Node>,
        node: &S::Node,
        info: &NodeInfo,
        point: Option<Point>,
        ax_method: ActionMethod,
        click: Click,
        act: &Act<'_>,
    ) -> Result<ActionReport, RpcError> {
        if !info.enabled {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        if MENU_PRESENTING_ROLES.contains(&info.role.as_str()) {
            return Err(business(ErrorCode::MenuPresenting));
        }
        let point = match point {
            Some(point) => point,
            None => info
                .frame
                .map(|frame| frame_center(&frame))
                .ok_or_else(|| business(ErrorCode::ElementNotActionable))?,
        };
        // 落点不在窗口里（元素滚出了可视区）：原始点击按坐标落下，会点到别的东西上。
        if !contains_point(&view.window.frame, point) {
            return Err(business(ErrorCode::ElementNotActionable));
        }
        if !view.window.main {
            // 尽力而为：设不成也照样点。后台原始点击那条路会再回读一次，设不成就改走短抢前台。
            let _ = self.raise_window(
                view.pid,
                act.bundle_id,
                view.window.window_id,
                act.deadline,
                "click",
            )?;
        }
        // 画中画的落点：不论下面走 AX 定位、AX 动作还是原始点击，点的都是 `point` 这一点
        // （原始点击按它投递），换成窗口内坐标交给插件算光标。
        let landing = window_local(&view.window.frame, point);
        self.click_node_at(view, node, info, point, ax_method, click, act)
            .map(|report| with_landing(report, landing))
    }

    /// `click_node` 核对完、定下落点之后真正点下去的那一段（三条路见 `click_node`）。
    #[allow(clippy::too_many_arguments)]
    fn click_node_at(
        &self,
        view: &TableView<'_, S::Node>,
        node: &S::Node,
        info: &NodeInfo,
        point: Point,
        ax_method: ActionMethod,
        click: Click,
        act: &Act<'_>,
    ) -> Result<ActionReport, RpcError> {
        let text = self.text_kind(view.pid, node, info);
        // 带 Cmd 点完看「插入点动没动」，只对能读准选区的文本框有意义：Chromium 内核的应用在后台
        // 点击后不更新选区（11-04 实测），插入点没动说明不了没点中，不能拿它当重点的理由。
        let chromium_behind = self.system.is_chromium(view.pid) && !act.front_before;
        let check_caret = match text {
            Some(TextKind::Native) => true,
            Some(TextKind::Web) => !chromium_behind,
            None => false,
        };
        match click.via {
            Some(ClickVia::Foreground) => self.raw_click(
                view,
                Some(node),
                point,
                click.count,
                RawRoute::Foreground,
                act,
            ),
            Some(ClickVia::Raw) => self.raw_click(
                view,
                Some(node),
                point,
                click.count,
                RawRoute::Layered { check_caret },
                act,
            ),
            None => {
                match text {
                    Some(TextKind::Native) => {
                        if let Some(report) =
                            self.click_by_caret(node, info, point, click.count, act.deadline)?
                        {
                            return Ok(report);
                        }
                    }
                    Some(TextKind::Web) => {}
                    None if click.count == 1 => {
                        if let Some(action) = primary_action(info) {
                            match self.press(view, node, info, action, ax_method, act.deadline) {
                                // AX 不认（拒绝、报错且看不出副作用）：退到原始点击。元素过期、缺权限是
                                // 定论，照常报；动作本身超时按已送到处理（见 `answered_late`），不退。
                                Err(error)
                                    if error.business_code()
                                        == Some(ErrorCode::ActionUnsupported) =>
                                {
                                    log::info!("AX action refused; falling back to a raw click");
                                }
                                outcome => return outcome,
                            }
                        }
                    }
                    None => {}
                }
                self.raw_click(
                    view,
                    Some(node),
                    point,
                    click.count,
                    RawRoute::Layered { check_caret },
                    act,
                )
            }
        }
    }

    /// 按坐标点击、这一点上拿不到可用元素时的退回路径：照 Codex「优先模拟物理
    /// 点击」，在这个坐标走原始点击分层（前台直接点 / 后台带 Cmd 定向点 / 短抢前台）。企业微信会议
    /// 卡片上的按钮不在 AX 树上，以前在这里报 `window_unavailable`，模型转去用 shell 自己注入点击。
    ///
    /// 点之前先看两件事，有一件不过就什么都不做（不设主窗口、不投事件）：
    /// - 请求的窗口不在屏上（如在别的桌面空间）：报 `window_unavailable`。原始点击是定向
    ///   投递，投得进去，但窗口不在屏上时点了用户看不见、也核对不了点到了什么；与悬停、拖拽口径一致；
    /// - 这一点上目标应用自己最上面的窗口必须是请求的窗口（规则见 `topmost_own_window`）。被它自己的
    ///   对话框、浮动面板盖住时，点击多半会被应用交给盖在上面的那个窗口，点到的不是模型想点的东西：
    ///   报 `window_covered`，模型据此去列窗口、换到前面那个窗口里操作。别的应用的窗口
    ///   盖住不拦（定向投递带窗口号，后台点击本就是为被挡住的窗口设计的）；这一点上没有目标应用的
    ///   窗口（窗口列表与 AX 读到的位置对不上等）也不拦，交给原始点击各路线已有的判断。
    ///   核对只在这里做一次：短抢前台激活之后才冒出来的本应用浮动面板不再核对（已知局限）。
    ///
    /// 没有元素可看：不读插入点（`check_caret` 为假），回报照原始点击，不另加说明。
    /// `screen` 是屏幕坐标，调用方已确认它在窗口里。
    fn click_bare_point(
        &self,
        view: &TableView<'_, S::Node>,
        screen: Point,
        click: Click,
        act: &Act<'_>,
    ) -> Result<ActionReport, RpcError> {
        let window_id = view.window.window_id;
        if !view.window.on_screen {
            log::info!("point click: window {window_id} is not on screen");
            return Err(business(ErrorCode::WindowUnavailable));
        }
        if self
            .covering_own_window(view, screen, act.deadline)
            .is_some()
        {
            return Err(business(ErrorCode::WindowCovered));
        }
        log::info!("point click: no usable element at the point; clicking it raw");
        // 同 `click_node`：请求的窗口不是主窗口时先尽力设成主窗口，之后的打字、按键才落在
        // 它上面。设不成也照样点：后台那条路会再回读一次，设不成就改走短抢前台。
        if !view.window.main {
            let _ = self.raise_window(view.pid, act.bundle_id, window_id, act.deadline, "click")?;
        }
        let route = match click.via {
            Some(ClickVia::Foreground) => RawRoute::Foreground,
            // `via=raw` 的含义是「跳过 AX、走原始点击分层」，这里本来就没有 AX 可跳。
            Some(ClickVia::Raw) | None => RawRoute::Layered { check_caret: false },
        };
        let landing = window_local(&view.window.frame, screen);
        self.raw_click(view, None, screen, click.count, route, act)
            .map(|report| with_landing(report, landing))
    }

    /// 屏幕坐标 `point` 处的鼠标事件该写哪个窗口号：平时是请求的窗口，落点在它上面挂着的弹窗（sheet）里时
    /// 是弹窗自己的（规则见 [`event_receiver`]）。写着父窗口号投进弹窗的点击会被 AppKit 直接丢掉，回报却是投出去了。
    ///
    /// `node` 是要点的元素，按坐标点、没有元素时不给。元素被弹窗盖住、或弹窗的窗口号对不上时回
    /// `element_not_actionable`，什么都不投：投了不是点到弹窗里的别的东西，就是必定被丢掉。
    fn receiving_window(
        &self,
        pid: i32,
        window_id: u32,
        node: Option<&S::Node>,
        point: Point,
        deadline: Instant,
    ) -> Result<u32, RpcError> {
        let Some(sheet) = self.system.attached_sheet(pid, window_id, deadline) else {
            check_deadline(deadline)?;
            return Ok(window_id);
        };
        check_deadline(deadline)?;
        let in_sheet = node.map(|node| within(node, &sheet.node));
        match event_receiver(Some(&sheet.frame), point, in_sheet) {
            EventReceiver::Window => Ok(window_id),
            EventReceiver::Sheet => sheet
                .window_id
                .ok_or_else(|| business(ErrorCode::ElementNotActionable)),
            EventReceiver::Covered => {
                log::info!("the target in window {window_id} is covered by a sheet; not clicking");
                Err(business(ErrorCode::ElementNotActionable))
            }
        }
    }

    /// 按坐标点击时，屏幕坐标 `screen` 这一点上压着目标应用自己的另一个窗口（对话框、浮动面板），
    /// 就返回那个窗口的窗口号；是请求的窗口、挂在它上面的弹窗（算它自己的一块），或这一点上没有目标应用的
    /// 窗口时为 `None`。规则在 `topmost_own_window`。
    ///
    /// 两处用它，命中拿不到可用元素的退回路径（`click_bare_point`）与命中的元素不在请求窗口里
    /// （`hit_test`），都据此报 `window_covered`。被拦时记下盖住的是什么窗口：半透明、
    /// 不接鼠标的本应用窗口也会误拦（已知局限），排查实机时要看得到。
    fn covering_own_window(
        &self,
        view: &TableView<'_, S::Node>,
        screen: Point,
        deadline: Instant,
    ) -> Option<u32> {
        let window_id = view.window.window_id;
        let top = self
            .system
            .own_window_on_top(view.pid, screen, window_id)
            .filter(|&top| top != window_id)?;
        if self
            .system
            .attached_sheet(view.pid, window_id, deadline)
            .is_some_and(|sheet| sheet.window_id == Some(top))
        {
            return None;
        }
        log::info!(
            "point click: window {top} ({}) of the same app covers the point in window {window_id}",
            self.system.describe_window(top)
        );
        Some(top)
    }

    /// 原生文本框：用 AX 把插入点放到 `point` 处的字上（双击选词、三击选段），设焦点，回读核对。
    /// 全程不发鼠标事件，避开旧版文本框「Cmd 点击后光标不动」。
    ///
    /// 返回 `None` 表示这条路走不通（换算不了、写不进去、回读不对），由调用方退到原始点击。
    fn click_by_caret(
        &self,
        node: &S::Node,
        info: &NodeInfo,
        point: Point,
        count: u32,
        deadline: Instant,
    ) -> Result<Option<ActionReport>, RpcError> {
        let index = match node.char_index_at(point) {
            Ok(index) => index,
            Err(AxError::Timeout) => return Err(business(ErrorCode::Timeout)),
            Err(error) => {
                log::info!("cannot map the point to a character ({error:?}); falling back");
                return Ok(None);
            }
        };
        // 长度按实时内容算：`.state` 建好快照之后界面上的内容可能已经变了，而
        // `char_index_at` 读的是实时布局，两者必须是同一份。
        let live_value = node.info().ok().and_then(|live| live.value);
        let value = live_value
            .as_deref()
            .or(info.value.as_deref())
            .unwrap_or_default();
        let wanted = match count {
            1 => TextRange {
                location: Self::caret_at_point(node, index, value, point).unwrap_or(index),
                length: 0,
            },
            // 词的边界交给系统分词（中文按词典分，不按字符类别切）；分不出就退原始双击，
            // 由应用自己按它的规则选。
            2 => match self.system.word_range(value, index) {
                Some(range) => range,
                None => {
                    log::info!("the system gave no word at the point; falling back");
                    return Ok(None);
                }
            },
            _ => paragraph_range(value, index),
        };
        if let Err(error) = node.set_selection(wanted) {
            log::info!("cannot set the selection ({error:?}); falling back");
            return Ok(None);
        }
        // 设焦点失败不算失败：选区已经写在它上面，回读说了算。
        if let Err(error) = node.set_focused() {
            log::info!("cannot focus the text field: {error:?}");
        }
        nap_until(Instant::now() + CARET_SETTLE, deadline);
        check_deadline(deadline)?;
        match node.selection() {
            Ok(Some(now)) if now == wanted => {
                Ok(Some(action_report(ActionMethod::AxCaret, true, None)))
            }
            readback => {
                log::info!("the selection did not stick ({readback:?}); falling back");
                Ok(None)
            }
        }
    }

    /// 单击原生文本框时，把「点在文字空白处」换算成最近的插入点。
    ///
    /// `AXRangeForPosition` 在行间空白、最后一行下面、文字上方都答 0，直接用会把插入点放到
    /// 文本开头。做法分三种情形：
    /// - 点落在某个字的矩形里（含它左边的字间空隙）：取这个字；
    /// - 点在这一行右侧的空白里：取本行末尾，位置由 `AXRangeForPosition` 给；
    /// - 点在行外（上一行下面，或系统答的是下一行）：在各插入点里二分找「行顶不高于点」的
    ///   最后一个，那就是上一行末尾；点在最后一行下面时自然得到文本末尾。
    ///
    /// 字矩形一律用非零宽范围（`index..index+1`）：真机的零宽 `AXBoundsForRange` 只给 0 高的
    /// 行顶，拿它判断点是否落在行内会让行内点击全部落空、退到二分得到本行末尾。
    ///
    /// 读不到文字范围就返回 `None`：判断不了就照 `char_index_at` 的结果，不报错。
    fn caret_at_point(node: &S::Node, index: usize, value: &str, point: Point) -> Option<usize> {
        let units: Vec<u16> = value.encode_utf16().collect();
        let length = units.len();
        let raw_index = index;
        // `char_index_at` 可能答到文本末尾之后（点在最后一个字上时也常给 length），夹一下再用；
        // 二分里再按 `length` 取字，越界不会让「最后一行下面→末尾」失效。
        let index = raw_index.min(length);
        let char = index.min(length.saturating_sub(1));
        // 诊断：一次调用只打一条汇总，不逐步刷屏。实机所有空白点都返回 0
        // （正是 `char_index_at` 在空白处给的值），最关键的未知量是 `char_rect(char)` 返回的矩形：
        // 若 `AXBoundsForRange(location, 1)` 给的是整段文本块而不是单个字，点会被判成「在字上」，
        // 于是原样返回 index=0。`rect`/`next` 的 Debug 输出含 x/y/width/height 四个数。
        let report = |result: Option<usize>,
                      reason: &str,
                      rect: Option<Rect>,
                      next: Option<Rect>,
                      inside_row: Option<bool>,
                      above0: Option<bool>,
                      above_length: Option<bool>,
                      lo: Option<usize>| {
            log::info!(
                "caret_at_point: point=({:.1}, {:.1}) index={raw_index} index_clamped={index} \
                 length={length} char={char} rect={rect:?} next={next:?} \
                 inside_row={inside_row:?} above0={above0:?} above_length={above_length:?} \
                 lo={lo:?} result={result:?} reason={reason}",
                point.x,
                point.y
            );
            result
        };
        if length == 0 {
            return report(Some(0), "empty", None, None, None, None, None, None);
        }
        let char_rect = |at: usize| {
            let at = at.min(length - 1);
            match node.bounds_for_range(TextRange {
                location: at,
                length: 1,
            }) {
                Ok(rect) => Some(rect),
                Err(error) => {
                    log::info!(
                        "cannot read the bounds of character {at} of {length} ({error:?}); \
                         falling back to the position the system gave"
                    );
                    None
                }
            }
        };
        // 插入点 `at` 所在那一行的顶边。落在行尾的插入点（`at` 处是换行符）取行内最后一个可见
        // 字的行顶：换行符的矩形在真机上可能算到下一行，拿它判会把上一行当成下一行。
        let line_top = |at: usize| {
            let probe = if at < length && units[at] == NEWLINE_UNIT {
                at.saturating_sub(1)
            } else {
                at
            };
            char_rect(probe).map(|rect| rect.y)
        };
        // 先看点是不是落在系统答的那个字上。点在它左边（字间空隙）也算：`AXRangeForPosition`
        // 答的是右边的字，取它。
        let Some(rect) = char_rect(char) else {
            return report(
                None,
                "char-rect-unavailable",
                None,
                None,
                None,
                None,
                None,
                None,
            );
        };
        let inside_row = point.y >= rect.y && point.y <= rect.y + rect.height;
        if inside_row {
            if point.x <= rect.x + rect.width {
                return report(
                    Some(char),
                    "inside-char",
                    Some(rect),
                    None,
                    Some(true),
                    None,
                    None,
                    None,
                );
            }
            // 在本行右侧：先看是不是落在下一个字上或它左边的空隙（系统可能答的是左边那个字）。
            let next = if char + 1 < length {
                char_rect(char + 1)
            } else {
                None
            };
            let on_next = next.is_some_and(|next| {
                point.y >= next.y
                    && point.y <= next.y + next.height
                    && point.x <= next.x + next.width
            });
            if on_next {
                return report(
                    Some(char + 1),
                    "on-next-char",
                    Some(rect),
                    next,
                    Some(true),
                    None,
                    None,
                    None,
                );
            }
            // 本行右侧的空白：本行末尾。文本以换行结尾时，本行的末尾就是文本末尾。
            if char == length - 1 && units[char] == NEWLINE_UNIT {
                return report(
                    Some(length),
                    "right-of-trailing-newline",
                    Some(rect),
                    next,
                    Some(true),
                    None,
                    None,
                    None,
                );
            }
            // 系统在行右侧空白处给的 `index` 不可信（实测 TextEdit 在这里答 0，即文本开头）。
            // 按行算：从当前字往后找本行第一个换行符，插入点落在它前面；本行没有换行就落到文本末尾。
            let line_end = (char..length)
                .find(|&at| units[at] == NEWLINE_UNIT)
                .unwrap_or(length);
            return report(
                Some(line_end),
                "right-of-line",
                Some(rect),
                next,
                Some(true),
                None,
                None,
                None,
            );
        }
        // 点在行外：找最后一个「行顶不高于点」的插入点，那就是上一行末尾。行的纵向顺序与
        // 位置先后一致，可以二分。系统答的是下一行时也走到这里，不直接信它。
        let above = |at: usize| line_top(at).map(|top| top <= point.y);
        let Some(above0) = above(0) else {
            return report(
                None,
                "line-top-unavailable-at-0",
                Some(rect),
                None,
                Some(false),
                None,
                None,
                None,
            );
        };
        if !above0 {
            return report(
                Some(0),
                "above-first-line",
                Some(rect),
                None,
                Some(false),
                Some(false),
                None,
                None,
            );
        }
        let Some(above_length) = above(length) else {
            return report(
                None,
                "line-top-unavailable-at-length",
                Some(rect),
                None,
                Some(false),
                Some(true),
                None,
                None,
            );
        };
        if above_length {
            return report(
                Some(length),
                "below-last-line",
                Some(rect),
                None,
                Some(false),
                Some(true),
                Some(true),
                None,
            );
        }
        let (mut lo, mut hi) = (0usize, length);
        while hi - lo > 1 {
            let mid = lo + (hi - lo) / 2;
            match above(mid) {
                Some(true) => lo = mid,
                Some(false) => hi = mid,
                None => {
                    return report(
                        None,
                        "line-top-unavailable-in-bisect",
                        Some(rect),
                        None,
                        Some(false),
                        Some(true),
                        Some(false),
                        Some(lo),
                    );
                }
            }
        }
        // 文本以换行结尾、点落在结尾空行里：真机在空行里答的是换行前一位，空行的行末插入点
        // 应当是文本末尾；点在空行之上不算。
        if lo + 1 == length && units[length - 1] == NEWLINE_UNIT {
            match line_top(length) {
                Some(top) if top <= point.y => {
                    return report(
                        Some(length),
                        "trailing-empty-line",
                        Some(rect),
                        None,
                        Some(false),
                        Some(true),
                        Some(false),
                        Some(lo),
                    );
                }
                Some(_) => {}
                None => {
                    return report(
                        None,
                        "line-top-unavailable-at-length",
                        Some(rect),
                        None,
                        Some(false),
                        Some(true),
                        Some(false),
                        Some(lo),
                    );
                }
            }
        }
        report(
            Some(lo),
            "above-line",
            Some(rect),
            None,
            Some(false),
            Some(true),
            Some(false),
            Some(lo),
        )
    }

    /// 原始点击（定向投给目标进程；投的那一刻真实光标瞬移在落点上，见 `post_raw_click_at_cursor`）：
    /// - `Foreground`：直接短抢前台，不带 Cmd 点；
    /// - `Layered`：目标在前台就直接点（不带 Cmd）；在后台、后台原始投递能用、目标窗口设得成主窗口
    ///   就带 Cmd 后台点；否则短抢前台点。`check_caret` 为真且只点一下时，带 Cmd 点完看插入点动没动：
    ///   读得到又没动（旧版文本框、部分网页）就短抢前台不带 Cmd 重点。
    ///
    /// `node` 是点中的元素；按坐标点、这一点上没有可用元素时不给（见 `click_bare_point`），
    /// 这时没有插入点可看，`check_caret` 不起作用。
    ///
    /// 事件写的窗口号是真正收这一下的窗口（见 `receiving_window`）；要不要抬成主窗口、短抢前台看的仍是请求的窗口。
    ///
    /// 点完查目标有没有弹出第 101 层菜单，有就定向发 Esc 关掉。关菜单的时机：
    /// - 带 Cmd 那一下之后要短抢重点：先关它弹的菜单再重点。这一刻离那一下只隔看插入点的 100 毫秒，
    ///   菜单基本只会是它弹的；留着的话，短抢等待期间菜单一直在用户屏上，等完重判会被它挡回，
    ///   重点那一下也可能落在菜单上。关不掉报 `menu_presenting`，不再重点；
    /// - 投出去的点击之后失败（如重点投出后暂扣先到了上限）：照样关一次再回原来的错误；
    /// - 重点在投出去之前就失败：不碰菜单，此刻开着的菜单可能是用户等待期间开的。
    fn raw_click(
        &self,
        view: &TableView<'_, S::Node>,
        node: Option<&S::Node>,
        point: Point,
        count: u32,
        route: RawRoute,
        act: &Act<'_>,
    ) -> Result<ActionReport, RpcError> {
        let pid = view.pid;
        let window_id =
            self.receiving_window(pid, view.window.window_id, node, point, act.deadline)?;
        let raw = |command: bool| RawClick {
            pid,
            window_id,
            point,
            count,
            command,
        };
        let mut report = action_report(ActionMethod::RawEvent, false, None);
        // 瞬移光标只在条件允许时做（见 `post_raw_click_at_cursor`），不为它查权限、等用户：分层的路
        // （后台带 Cmd、目标在前台直接点）照旧不等用户；直接短抢（`Foreground`）的等待交给 `in_foreground`。
        let background = match route {
            RawRoute::Foreground => None,
            RawRoute::Layered { check_caret } => {
                let usable = !self.is_frontmost(act.bundle_id)
                    && self.background_raw()
                    && !self.system.raw_click_uses_real_cursor()
                    && self.window_became_main(view);
                usable.then_some(check_caret && count == 1)
            }
        };
        // 投出去、还没收过尾的点击：之后的步骤失败时，它弹的菜单也要关。
        let unsettled = Cell::new(false);
        // Windows 的 `post_raw_click` 走全局 `SendInput`（动真实光标且只打到落点最上层窗口），
        // 需要像拖拽/悬停一样带落点进 `in_foreground`，确保指定 `window_id` 抬到最前并校验未被遮挡，
        // 结束后恢复光标位置；macOS 为定向投递，`landing` 仍保持 `None`。
        let landing = self.system.raw_click_uses_real_cursor().then_some(point);
        let post = |command: bool| -> Result<(), RpcError> {
            self.post_raw_click_at_cursor(raw(command))
                .map_err(post_error)?;
            unsettled.set(true);
            Ok(())
        };
        let clicked = (|| -> Result<(), RpcError> {
            match background {
                Some(check_caret) => {
                    // 点前的插入点连同它所在的元素一起留着：没有元素（按坐标点在空处）就不看。
                    let caret_before = node.filter(|_| check_caret).and_then(|node| {
                        node.selection().ok().flatten().map(|before| (node, before))
                    });
                    post(true)?;
                    // 带 Cmd 这一下已经投进目标：之后改走短抢重点时，等完重判不通过要回 `user_changed`。
                    act.mark_delivered();
                    report.press_carried_command = true;
                    // 这一下带 Cmd 会不会改选区，按点中元素自己的角色判断；没点中元素（点在空处）不会。
                    report.command_may_change_selection =
                        Some(node.is_some_and(|node| may_change_selection(node)));
                    if let Some((node, before)) = caret_before {
                        nap_until(Instant::now() + RAW_CLICK_SETTLE, act.deadline);
                        check_deadline(act.deadline)?;
                        if node.selection().ok().flatten() == Some(before) {
                            log::info!(
                                "the caret did not move after a Cmd press; clicking again in the foreground"
                            );
                            // 先关带 Cmd 那一下弹的菜单再重点（看插入点已经等过，不再另等）。这里关过就算
                            // 收了尾：关不掉时不在失败收尾里重试，之后的菜单只归重点那一下管。
                            unsettled.set(false);
                            self.close_open_menu(pid, &mut report, act.deadline)?;
                            let ((), shown) =
                                self.in_foreground(act, pid, landing, || Ok(()), || post(false))?;
                            shown.apply(&mut report);
                        }
                    }
                }
                None => {
                    let ((), shown) =
                        self.in_foreground(act, pid, landing, || Ok(()), || post(false))?;
                    shown.apply(&mut report);
                }
            }
            Ok(())
        })();
        if let Err(error) = clicked {
            // 失败收尾只关这次投出去的点击弹的菜单；关不掉只记日志，回原来的错误。
            if unsettled.get()
                && let Err(close) = self.close_popup_menu(pid, &mut report, act.deadline)
            {
                log::info!("cannot close the popup menu after a failed click: {close:?}");
            }
            return Err(error);
        }
        self.close_popup_menu(pid, &mut report, act.deadline)?;
        Ok(report)
    }

    /// 原始点击此刻能不能瞬移真实光标：要判断得了用户在不在动鼠标（有输入监控权限）、用户这
    /// `USER_ACTIVE_SECONDS` 秒内没动过鼠标、鼠标键也没按着（按着多半在拖动）。任一条不满足都不瞬移。
    fn cursor_free_to_warp(&self) -> bool {
        if !self.system.input_monitoring() {
            log::info!("no input monitoring permission; clicking without moving the cursor");
            return false;
        }
        if self.system.user_mouse_recent() {
            log::info!("the user is using the mouse; clicking without moving the cursor");
            return false;
        }
        if self.system.mouse_button_down() {
            log::info!("a mouse button is held down; clicking without moving the cursor");
            return false;
        }
        true
    }

    /// 定向投一次原始点击；条件允许时，投的那一刻真实光标在落点上。
    ///
    /// 有的控件（企业微信左侧导航）除了看点击事件的位置，还要求处理那一刻真实光标也在它上面；定向投递本身
    /// 不动光标，就点不动。做法：记下光标位置 → 瞬移到落点（不发事件，压在上面的别的应用看不到移动）→
    /// 投点击 → 再停 `RAW_CURSOR_HOLD` 等应用处理完抬起 → 瞬移回记下的位置。这期间用户动了鼠标也照旧
    /// 放回原位置，不补用户的移动量。
    ///
    /// 只在条件允许时瞬移（见 `cursor_free_to_warp`），否则不动光标、照旧定向点：最坏是这一下在那类控件上
    /// 点不动，但不会为了瞬移报缺权限、拖住点击，或在用户拖动的中途把光标挪走。
    /// 读不到光标位置就放不回去：不瞬移，照旧定向点。瞬移到落点失败也照旧点，光标没动就不放回。
    fn post_raw_click_at_cursor(&self, click: RawClick) -> Result<(), SystemError> {
        let home = if self.cursor_free_to_warp() {
            self.system.cursor_position()
        } else {
            None
        };
        let moved = match home {
            None => {
                log::info!("not moving the cursor for this click");
                false
            }
            Some(_) => match self.system.warp_cursor(click.point) {
                Ok(()) => true,
                Err(error) => {
                    log::warn!("cannot move the cursor to the click point: {error:?}");
                    false
                }
            },
        };
        let posted = self.system.post_raw_click(click);
        if moved && let Some(home) = home {
            if posted.is_ok() {
                std::thread::sleep(RAW_CURSOR_HOLD);
            }
            if let Err(error) = self.system.warp_cursor(home) {
                log::warn!("cannot put the cursor back after the click: {error:?}");
            }
        }
        posted
    }

    /// 原始点击之后：先等 `RAW_CLICK_SETTLE` 让菜单弹出来，再按 `close_open_menu` 关。
    fn close_popup_menu(
        &self,
        pid: i32,
        report: &mut ActionReport,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        nap_until(Instant::now() + RAW_CLICK_SETTLE, deadline);
        self.close_open_menu(pid, report, deadline)
    }

    /// 目标此刻开着第 101 层菜单（如文档标题栏的路径菜单）就定向发 Esc 关掉，回读确认关了才回报
    /// `menu_closed`；关不掉报 `menu_presenting`（菜单留在用户屏幕上）。
    fn close_open_menu(
        &self,
        pid: i32,
        report: &mut ActionReport,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        if !self.system.menu_window_open(pid) {
            return Ok(());
        }
        log::info!("a popup menu opened after the click; sending Escape");
        let sent = if self.system.supports_directed_input() {
            self.system.post_key(pid, KeyName::Escape, &[])
        } else if self
            .system
            .frontmost_app()
            .is_some_and(|front| front.pid == pid)
        {
            // 不支持定向输入的平台（Windows）仅在目标进程确为当前前台时才发全局 Esc，绝不误打到用户前台窗口。
            self.system.post_key_global(KeyName::Escape, &[])
        } else {
            log::info!(
                "target pid={pid} is not frontmost and directed input is unavailable; skipping Escape"
            );
            return Err(business(ErrorCode::MenuPresenting));
        };
        if let Err(error) = sent {
            log::warn!("cannot send Escape to close the popup menu: {error:?}");
            return Err(business(ErrorCode::MenuPresenting));
        }
        let until = (Instant::now() + MENU_CLOSE_WAIT).min(deadline);
        loop {
            if !self.system.menu_window_open(pid) {
                report.menu_closed = true;
                return Ok(());
            }
            if Instant::now() >= until {
                log::info!("the popup menu is still open after Escape");
                return Err(business(ErrorCode::MenuPresenting));
            }
            nap_until(Instant::now() + ACTIVATE_POLL, until);
        }
    }

    /// 这个元素是不是文本框，是哪一种：上层有 `AXWebArea` 或应用是 Chromium 内核的算网页文字，
    /// 其余是原生文本框。不是 `AXTextArea`、`AXTextField` 的返回 `None`。
    fn text_kind(&self, pid: i32, node: &S::Node, info: &NodeInfo) -> Option<TextKind> {
        if !TEXT_ROLES.contains(&info.role.as_str()) {
            return None;
        }
        // 先看应用（一次进程信息查询），是 Chromium 就不必逐层往上读 AX。
        if self.system.is_chromium(pid) || inside_web_area(node) {
            Some(TextKind::Web)
        } else {
            Some(TextKind::Native)
        }
    }

    /// `app.performAction`：`action` 必须是该元素动作列表里的一项，否则 `action_unsupported`。
    ///
    /// 这里**刻意不套** `CLICK_EXCLUDED_ACTIONS`：那份名单约束的是「点一下该做什么」这条
    /// 隐式路径，不能让点击悄悄改名成滚屏或弹菜单；而这个方法由调用方明确点名动作，
    /// 不存在「挑错动作」的问题。两者分开的后果要说清：只有 `AXShowMenu` 能打开菜单的元素
    /// （如访达侧栏的 `AXOutline`）用 `app.click` 点不了，但可以先用 `app.state` 看它的
    /// `actions`，再用这里显式执行。若哪天要求连显式指定也不许执行，那是产品取舍变了，
    /// 不是这份实现的疏忽。
    fn app_perform_action(
        &self,
        params: AppPerformActionParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.perform_action(&params, call.origin.peer, tables, deadline);
        self.finish_write(&act, tables, outcome)
    }

    fn perform_action(
        &self,
        params: &AppPerformActionParams,
        peer: Peer,
        tables: &Tables<S::Node>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
        let target = target_of(&view, params.element)?;
        check_deadline(deadline)?;
        let supported = target.info.enabled
            && target
                .info
                .actions
                .iter()
                .any(|action| action == &params.action);
        if !supported {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        self.press(
            &view,
            target.node,
            &target.info,
            &params.action,
            ActionMethod::AxAction,
            deadline,
        )
    }

    /// `app.setValue`：写 AXValue。元素已有内容且没给 `allow_replace` 时 `would_replace_content`。
    fn app_set_value(
        &self,
        params: AppSetValueParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.set_value(&params, call.origin.peer, tables, deadline);
        self.finish_write(&act, tables, outcome)
    }

    fn set_value(
        &self,
        params: &AppSetValueParams,
        peer: Peer,
        tables: &Tables<S::Node>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        // 与 `type_text` 同一口径：系统处于安全输入状态（如正打着密码）时任何写字都不做，
        // 只查元素自己是不是安全输入框不够——系统级的键盘拦截与具体元素无关。
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
        let target = target_of(&view, params.element)?;
        // 安全输入框上一个字都不写：这是硬拒绝，与按对话授权无关。
        if is_secure(&target.info) {
            return Err(business(ErrorCode::SecureInput));
        }
        // 值不可写（分组、纯文字）就不试了：写了也不会生效，直接按不支持报。
        if !target.info.value_settable {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        if !params.allow_replace && has_content(&target.info) {
            return Err(business(ErrorCode::WouldReplaceContent));
        }
        check_deadline(deadline)?;
        target
            .node
            .set_value(&params.value)
            .map_err(ax_action_error)?;
        let (confirmed, value_after) = self.confirm(
            target.node,
            Confirmation::Value {
                expected: &params.value,
            },
            deadline,
        )?;
        Ok(action_report(ActionMethod::AxValue, confirmed, value_after))
    }

    /// `app.typeText`：三条路，所有应用同一顺序，每条都回读核对：
    /// 1. AX 写入：`AXSelectedText`，写不进去且元素可写时 `AXValue`（`ax_selected_text` / `ax_value`）；
    /// 2. 定向发键：把文字作为键盘事件投给目标进程（`keyboard`），不等全局安静；
    /// 3. 短抢前台全局发键（`keyboard`，带 `foreground_held_ms`）。
    ///
    /// 换到下一条路之前先确认上一条路一个字都没落下（等 `TYPE_RETRY_SETTLE` 再读一次）：落下了
    /// 就按它回报，绝不再发一遍——字只进一遍。元素读不到内容（没有 `AXValue`）时没法核对，
    /// 前两条路试了也分不清字进没进，直接走第 3 条，回报未确认。
    ///
    /// 都要求先有 `app.state` 的编号表：文字要落到哪个元素上由它决定。
    fn app_type_text(
        &self,
        params: AppTypeTextParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.type_text(&params, &act, call.origin.peer, tables);
        self.finish_write(&act, tables, outcome)
    }

    fn type_text(
        &self,
        params: &AppTypeTextParams,
        act: &Act<'_>,
        peer: Peer,
        tables: &Tables<S::Node>,
    ) -> Result<ActionReport, RpcError> {
        let deadline = act.deadline;
        // 系统处于安全输入状态（如正打着密码）时任何键盘写都不做。
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
        // 编号已作废（刚点过一下）又没给编号时，焦点现问应用，不必先重读状态。
        let live_focus = match params.element {
            None if view.snapshot.is_none() => self.focus_in_window(&view, deadline)?,
            _ => None,
        };
        let target = match params.element {
            Some(element) => target_of(&view, element)?,
            // 没给编号就用当前焦点元素：模型不必先自己找一遍输入框。
            // 没有焦点元素时是「这个窗口现在没有能打字的地方」——元素在那儿、但没有可写的目标，
            // 与「支持不了打字」同一类信号，报 `action_unsupported`。不报 `element_not_actionable`：
            // 那个码说的是位置不对、元素此刻落不下这次动作，模型会去换位置或元素，这里该做的是先点一下
            // 输入框把焦点放上去。
            None => match (
                &live_focus,
                view.snapshot.and_then(|snapshot| snapshot.table.focused),
            ) {
                (Some(node), _) => Target {
                    node,
                    info: node.info().map_err(node_error)?,
                },
                (None, Some(index)) => target_of(&view, index)?,
                // 网页读不到 AX：Chromium 内核的应用在后台时应用级焦点与 DOM 焦点都读不到，
                // 定向投递没有对象，只能短抢前台把字作为真实键盘输入送进焦点处。
                // 允不允许抢由 `in_foreground` 判（不许抢报 `foreground_not_allowed`）。
                (None, None) if self.system.is_chromium(view.pid) => {
                    return self.type_text_foreground_without_element(&view, params, act);
                }
                // 非 Chromium 读不到焦点元素：确实没有能打字的地方，照旧报不支持（`refused.rs` 守着）。
                (None, None) => return Err(business(ErrorCode::ActionUnsupported)),
            },
        };
        if is_secure(&target.info) {
            return Err(business(ErrorCode::SecureInput));
        }
        check_deadline(deadline)?;

        // 读不到内容：没法回读，前两条路试了也分不清字进没进，直接短抢前台发一遍，回报未确认。
        if target.info.value.is_none() {
            return self.type_text_in_foreground(&view, &target, params, act, None);
        }
        // Chromium 内核的应用在后台：写 AX 报成功却什么都没写、定向发键不插字（11-04 实测），
        // 前两条路只会白等，直接短抢前台发键。读得到值就照常核对；值一直是空串、不随输入变的
        // （VS Code 的隐藏输入框）核对不上，如实报未确认。在前台的照常走三条路。
        if self.system.is_chromium(view.pid) && !act.front_before {
            return self.type_text_in_foreground(&view, &target, params, act, Some(&target.info));
        }

        // 第 1 条路：AX。
        let (tried, unconfirmed) = match self.type_text_by_ax(&target, params, deadline)? {
            AxTyping::Done(report) if report.confirmed => return Ok(report),
            AxTyping::Done(report) => (report.method, Some(report)),
            AxTyping::Refused(method) => (method, None),
        };
        // 写入报了成功、回读没对上，而值已经动过：不能再换路（会打两遍），如实报未确认。
        if let Some(report) = unconfirmed
            && self.value_moved(target.node, &target.info)
        {
            return Ok(report);
        }
        // 换路之前不再等全局安静：用户在不在操作这个应用，调用开始前已由 `yield_to_user` 判过。
        let switching = Instant::now();
        let latest = self.reread_before_switch(target.node, switching, deadline)?;
        match Self::landing(&target.info, &latest, &params.text) {
            Landing::Took => return Ok(action_report(tried, true, latest.value)),
            Landing::Moved => return Ok(action_report(tried, false, latest.value)),
            Landing::Nothing => {}
        }

        // 第 2 条路：定向发键（仅支持后台定向键盘投递的平台走这条；Windows 直接进入短抢前台全局发键）。
        let latest = if self.system.supports_directed_input() {
            let before = latest;
            if let Some(report) =
                self.type_text_by_post(&view, &target, &before, params, deadline)?
            {
                // 返回 `Some` 就是定向发键已经交给系统：回读没对上也可能迟到落地，第 3 条路短抢前的
                // 等完重判不通过时要回 `user_changed`。
                act.mark_delivered();
                if report.confirmed || self.value_moved(target.node, &before) {
                    return Ok(report);
                }
            }
            let switching = Instant::now();
            let latest = self.reread_before_switch(target.node, switching, deadline)?;
            match Self::landing(&before, &latest, &params.text) {
                Landing::Took => {
                    return Ok(action_report(ActionMethod::Keyboard, true, latest.value));
                }
                Landing::Moved => {
                    return Ok(action_report(ActionMethod::Keyboard, false, latest.value));
                }
                Landing::Nothing => {}
            }
            latest
        } else {
            latest
        };

        // 第 3 条路：短抢前台全局发键（短抢前的全局等待照旧，等过的时长由它写进回报）。
        self.type_text_in_foreground(&view, &target, params, act, Some(&latest))
    }

    /// 应用此刻的焦点元素，只认这个窗口（含挂在它上面的弹窗）里的：焦点在应用的别的窗口上时按没有算，
    /// 不能把字打到模型没指定的窗口里。
    fn focus_in_window(
        &self,
        view: &TableView<'_, S::Node>,
        deadline: Instant,
    ) -> Result<Option<S::Node>, RpcError> {
        let focused = self
            .system
            .focused_element(view.pid, deadline)
            .map_err(system_error)?;
        Ok(focused.filter(|node| node.belongs_to_window(view.window.frame).unwrap_or(false)))
    }

    /// 换路之前再读一次：从 `since` 起凑够 `TYPE_RETRY_SETTLE` 再读，给上一条路迟到落地的时间。
    /// 元素读不到了就是没了，按编号过期报：换路也没有可投递的对象。
    fn reread_before_switch(
        &self,
        node: &S::Node,
        since: Instant,
        deadline: Instant,
    ) -> Result<NodeInfo, RpcError> {
        nap_until(since + TYPE_RETRY_SETTLE, deadline);
        check_deadline(deadline)?;
        node.info().map_err(node_error)
    }

    /// 与换路前的状态 `before` 相比，`after` 说明这次的字落下了没有。
    fn landing(before: &NodeInfo, after: &NodeInfo, text: &str) -> Landing {
        let took = after.value.as_deref().is_some_and(|value| {
            Self::typing_took_effect(
                before.value.as_deref(),
                before.selected_text.as_deref(),
                text,
                value,
            )
        });
        if took {
            Landing::Took
        } else if after.value != before.value {
            Landing::Moved
        } else {
            Landing::Nothing
        }
    }

    /// 此刻的值与 `before` 比动过没有。读不到按动过算：宁可报未确认，也不冒打两遍的险。
    fn value_moved(&self, node: &S::Node, before: &NodeInfo) -> bool {
        node.info().map_or(true, |now| now.value != before.value)
    }

    /// 打字的第 3 条路：短抢前台，把文字作为真实键盘输入全局投递（只进前台应用的焦点元素）。
    ///
    /// 与定向发键同一个前提：目标元素必须是此刻的焦点元素，否则字会进别的输入框；目标窗口不是
    /// 焦点窗口时先 raise（失败就不投，见 `raise_before_keyboard`）。`before` 是投递前读到的状态，
    /// 读不到内容时为 `None`：那时没法核对，回报未确认。
    fn type_text_in_foreground(
        &self,
        view: &TableView<'_, S::Node>,
        target: &Target<'_, S::Node>,
        params: &AppTypeTextParams,
        act: &Act<'_>,
        before: Option<&NodeInfo>,
    ) -> Result<ActionReport, RpcError> {
        self.require_focus(view, target, act.deadline)?;
        let ((), shown) = self.in_foreground(
            act,
            view.pid,
            None,
            || {
                if view.window.focused {
                    return Ok(());
                }
                self.raise_before_keyboard(
                    view.pid,
                    &params.bundle_id,
                    params.window_id,
                    act.deadline,
                    "type text in the foreground",
                )
            },
            || {
                self.system
                    .post_text_global(&params.text)
                    .map_err(post_error)
            },
        )?;
        let (confirmed, value_after) = match before {
            Some(before) if before.value.is_some() => self.confirm(
                target.node,
                Confirmation::Appended {
                    text: &params.text,
                    before: before.value.as_deref(),
                    selected: before.selected_text.as_deref(),
                },
                act.deadline,
            )?,
            _ => (false, None),
        };
        let mut report = action_report(ActionMethod::Keyboard, confirmed, value_after);
        shown.apply(&mut report);
        Ok(report)
    }

    /// 读不到焦点元素的网页打字：直接把文字作为真实键盘输入投进系统输入流，
    /// 只进当前前台应用的焦点元素。没有元素可核对，`confirmed` 一律为 `false`。
    ///
    /// 不调 `require_focus`：这条路的前提就是读不到焦点（Chromium 内核的应用在后台时应用级
    /// 焦点与 DOM 焦点都读不到），再问一次只会把路又堵死。
    fn type_text_foreground_without_element(
        &self,
        view: &TableView<'_, S::Node>,
        params: &AppTypeTextParams,
        act: &Act<'_>,
    ) -> Result<ActionReport, RpcError> {
        // 全局键盘交给前台应用的 key window：目标不是应用的焦点窗口时先 raise，否则字会落到别的窗口。
        let ((), shown) = self.in_foreground(
            act,
            view.pid,
            None,
            || {
                if view.window.focused {
                    return Ok(());
                }
                self.raise_before_keyboard(
                    view.pid,
                    &params.bundle_id,
                    params.window_id,
                    act.deadline,
                    "type text without a focused element",
                )
            },
            || {
                self.system
                    .post_text_global(&params.text)
                    .map_err(post_error)
            },
        )?;
        let mut report = action_report(ActionMethod::Keyboard, false, None);
        shown.apply(&mut report);
        Ok(report)
    }

    /// 键盘事件只会进入**当前焦点元素**：目标元素不是焦点元素时，发键等于把文字打进了
    /// 别的输入框（调用方指定的可能是一个只读说明）。这里必须拒绝，一个字都不投。
    ///
    /// 判据必须是「现在问一次系统焦点在谁身上」，两种更省事的写法都不行：
    /// - `target.info.focused`：真实系统里它由一次遍历共用的 `FocusTarget` 给出，只认
    ///   第一个对上的元素；`app.state` 建表时已经遍历读过一遍，焦点早被占掉，之后
    ///   再读恒为 false——键盘退路会在生产上全程失效；
    /// - 建表时记下的焦点编号（`snapshot.table.focused`）：那是建表那一刻的焦点，
    ///   `view()` 用的是缓存快照，可能几十秒前，用户挪走焦点后照样会错投。
    ///
    /// 查焦点本身失败（超时、缺权限）按系统错误如实报，不吞成「元素不可操作」：
    /// 那是「这次没问成」，与「问到了、焦点不在它身上」是两件事。
    ///
    /// 应用级焦点读不到时（Chromium 内核的应用在后台一律读不到，11-04 实测），改看目标元素
    /// 自己报的 `AXFocused`：那时只有 DOM 焦点所在的元素报它。读得到时以应用级为准。
    fn require_focus(
        &self,
        view: &TableView<'_, S::Node>,
        target: &Target<'_, S::Node>,
        deadline: Instant,
    ) -> Result<(), RpcError> {
        let focused = self
            .system
            .focused_element(view.pid, deadline)
            .map_err(system_error)?;
        let on_target = match focused {
            Some(focused) => focused.is_same(target.node),
            None => target.node.info().map_err(node_error)?.self_focused,
        };
        if !on_target {
            return Err(business(ErrorCode::ElementNotActionable));
        }
        Ok(())
    }

    /// 打字的第 2 条路：定向发键（不要求前台）。不等全局安静（让路在调用开始前判）。
    ///
    /// 返回 `Ok(None)` 表示**投递本身被系统拒收**（进程刚退出、系统不把这个应用当输入目标），
    /// 调用方改走短抢前台；其余失败（超时、目标不是焦点元素、raise 不成）已经是定论，直接向上抛。
    ///
    /// **超时的取舍**：投递一旦交出去就不可中断，文字会按整段送进目标进程的事件队列。
    /// 时限在投递中途用光时，整段可能已经送达，也可能还剩一截在队列里——所以不能中途放弃，
    /// 只能整段投完再看回读；回读那一步的等待会先撞上截止，按超时回报。
    fn type_text_by_post(
        &self,
        view: &TableView<'_, S::Node>,
        target: &Target<'_, S::Node>,
        before: &NodeInfo,
        params: &AppTypeTextParams,
        deadline: Instant,
    ) -> Result<Option<ActionReport>, RpcError> {
        self.require_focus(view, target, deadline)?;
        // 键盘事件会被交给应用的焦点窗口：目标不是焦点窗口时先 raise 它，否则文字会落到
        // 别的窗口里。已经是焦点窗口就不动——能少做就少做。
        if !view.window.focused {
            // raise 没成功就明知会错投：终止，不许「反正投了试试」。失败怎么归类由
            // `raise_before_keyboard` 统一决定（与 `pressKey` 同一套映射）。
            self.raise_before_keyboard(
                view.pid,
                &params.bundle_id,
                params.window_id,
                deadline,
                "type text",
            )?;
        }
        check_deadline(deadline)?;
        if let Err(error) = self.system.post_text(view.pid, &params.text) {
            log::info!("type text: post to pid={} failed: {error:?}", view.pid);
            return Ok(None);
        }
        // 投递成功也要回读核对：事件进了进程队列，不等于进了目标输入框。
        let (confirmed, value_after) = self.confirm(
            target.node,
            Confirmation::Appended {
                text: &params.text,
                before: before.value.as_deref(),
                selected: before.selected_text.as_deref(),
            },
            deadline,
        )?;
        Ok(Some(action_report(
            ActionMethod::Keyboard,
            confirmed,
            value_after,
        )))
    }

    /// 打字的第 1 条路：先 `AXSelectedText`（只替换选中的部分，不碰其他内容），
    /// 失败退到写 `AXValue`（必须有 `allow_replace`）。
    ///
    /// 写了（不论核对过没过）回 `Done`；两条写路径都不被接受回 `Refused`，带最后试过的那条，
    /// 调用方据此换路、并在 AX 迟到落地时按它回报。其余错误（要覆盖已有内容、元素过期、超时、
    /// 缺权限）都是定论，不构成换路的理由——尤其 `would_replace_content`：可写但已有内容又没给
    /// allow_replace 时换路，等于绕开保护把用户的内容换掉。
    fn type_text_by_ax(
        &self,
        target: &Target<'_, S::Node>,
        params: &AppTypeTextParams,
        deadline: Instant,
    ) -> Result<AxTyping, RpcError> {
        // 首选 AXSelectedText：只替换选中的部分，不碰其他内容。
        match target.node.set_selected_text(&params.text) {
            Ok(()) => {
                // 动作前那一次读到的原值与选中文字：核对靠它们区分「追加/替换」与「被覆盖」。
                let (confirmed, value_after) = self.confirm(
                    target.node,
                    Confirmation::Appended {
                        text: &params.text,
                        before: target.info.value.as_deref(),
                        selected: target.info.selected_text.as_deref(),
                    },
                    deadline,
                )?;
                Ok(AxTyping::Done(action_report(
                    ActionMethod::AxSelectedText,
                    confirmed,
                    value_after,
                )))
            }
            // 元素本身没了：这不是「不认这条写路径」，别退到写值。
            Err(AxError::Invalid) => Err(business(ErrorCode::StaleElement)),
            Err(error) => {
                log::info!("AXSelectedText not writable ({error:?}); falling back to AXValue");
                // 退路也是写 AXValue：与 `app.setValue` 同一口径，值不可写就不试（写了不生效）。
                if !target.info.value_settable {
                    return Ok(AxTyping::Refused(ActionMethod::AxSelectedText));
                }
                // 退到写 AXValue 会覆盖整个值，已有内容时必须显式允许。
                if !params.allow_replace && has_content(&target.info) {
                    return Err(business(ErrorCode::WouldReplaceContent));
                }
                match target.node.set_value(&params.text) {
                    Ok(()) => {
                        let (confirmed, value_after) = self.confirm(
                            target.node,
                            Confirmation::Value {
                                expected: &params.text,
                            },
                            deadline,
                        )?;
                        Ok(AxTyping::Done(action_report(
                            ActionMethod::AxValue,
                            confirmed,
                            value_after,
                        )))
                    }
                    // AX 的写入返回码不可靠（见 macOS 实现里的注释：原型实测报错但实际
                    // 已生效）。直接换路会把同一段文字再投一遍，等于重复输入——所以报错后
                    // 先回读一次，由回读结果决定这条路成没成。
                    Err(error) => {
                        // 回读之前要等写入落定：AX 的写入常常是异步生效的，写完立刻读会读到
                        // 旧值，于是「已经写进去了」被判成没写进去、同一段文字再投一遍。
                        // `confirm()` 的核对走的是同一个节奏（`settle`），这里不能省。
                        // 到截止时刻照样报 `timeout`（`settle` 自己处理）。
                        self.settle(deadline)?;
                        let readback = target.node.info().map_err(node_error)?;
                        // 判据要两条同时成立才算这次写成功：
                        // 1. 动作前的值本来就不等于请求文字——说明值的变化只可能来自这次写入；
                        // 2. 回读值就是请求文字。
                        // 只比第 2 条会报假成功：字段原本就是 `hello`、请求写 `hello`、系统
                        // 报错且一个字都没写进去时，回读仍是 `hello`，会被当成写成功，
                        // 实际零写入。`confirmed: true` 的依据就是这一次回读。
                        let value_changed =
                            target.info.value.as_deref() != Some(params.text.as_str());
                        if value_changed && readback.value.as_deref() == Some(params.text.as_str())
                        {
                            return Ok(AxTyping::Done(action_report(
                                ActionMethod::AxValue,
                                true,
                                readback.value,
                            )));
                        }
                        // 回读确认没写进去：换路。回读本身失败时元素已经不在了，
                        // 上面按 `stale_element` 直接报出去——换路也没有可投递的对象。
                        log::info!(
                            "AXValue reported {error:?} and the value did not change; trying the keyboard"
                        );
                        Ok(AxTyping::Refused(ActionMethod::AxValue))
                    }
                }
            }
        }
    }

    /// `app.scroll`：先写对应方向的滚动条（后台也能用）；条走不通走后台滚轮（字段 51、58，
    /// 不带 Cmd，光标不动）；后台滚轮不能用或失败才短抢前台投全局滚轮。
    /// 到边界时什么都没动：方法照常成功，`confirmed: false`。
    fn app_scroll(
        &self,
        params: AppScrollParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.scroll(&params, &act, call.origin.peer, tables);
        self.finish_write(&act, tables, outcome)
    }

    fn scroll(
        &self,
        params: &AppScrollParams,
        act: &Act<'_>,
        peer: Peer,
        tables: &Tables<S::Node>,
    ) -> Result<ActionReport, RpcError> {
        let deadline = act.deadline;
        // 与 click / hover 同一校验顺序：先验互斥的 element / point 与步数，再碰系统与窗口。
        let which = match (params.element, params.point) {
            (Some(element), None) => Which::Element(element),
            (None, Some(point)) => Which::Point(point),
            _ => {
                return Err(RpcError::invalid_params(
                    "give exactly one of element and point",
                ));
            }
        };
        let steps = scroll_steps(params.amount)?;
        let (pid, window, center, receiver) = match which {
            Which::Element(element) => {
                let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
                // 只认调用方指定的元素：窗口里可能有好几个可滚区域（访达的侧边栏与文件列表），
                // 服务层拿不到「用户想滚哪一个」的信息，猜错就会滚到别处还回报成功。
                let target = target_of(&view, element)?;
                check_deadline(deadline)?;
                if !target.info.enabled {
                    return Err(business(ErrorCode::ActionUnsupported));
                }
                // 先写滚动条，条走不通才退滚轮。
                //
                // AX 滚动动作（AXScrollDownByPage 一类）在真机上会「假失败」：返回 -25205
                // （属性不支持），内容却可能动了一点，而且副作用是把这个方向的滚动条值重置成 0。
                // 之后再写条只能从 0 起算，每次都滚到同一个位置：第二次开始内容一动不动，回报
                // 却是核对通过。一条自己都读不准的路不能留在主路径上，也不能当退路。
                if let BarScroll::Written(confirmed, value_after) =
                    scroll_by_bar(target.node, params.direction, steps, deadline)?
                {
                    // 滚动条也是 AXValue：实际走的路就是写值，不是执行 AX 动作。
                    let mut report = action_report(ActionMethod::AxValue, confirmed, value_after);
                    // 画中画的落点：滚动区域露在窗口里那部分的中点（与滚轮的落点同一算法）；元素没有位置时没有落点。
                    report.landing = target
                        .info
                        .frame
                        .and_then(|frame| scroll_point(&view.window.frame, &frame).ok())
                        .map(|center| window_local(&view.window.frame, center));
                    return Ok(report);
                }
                // 条走不通（网页这类没有原生滚动条的区域）：滚轮按坐标命中窗口，所以先过窗口检查——
                // 不在当前桌面上的窗口要在这里挡下，后台滚轮也一样。
                let (pid, window) = self.mouse_window(&params.bundle_id, params.window_id, peer)?;
                // 元素自己不带滚动动作（按钮、标签这类），说明它本来就不是滚动区域：
                // 滚轮按坐标投过去照样会「成功」，改的却是它下面或旁边的别的东西。
                // 这不是「等会儿能行」，按「这个元素现在操作不了」报。
                if !element_can_scroll(&target.info) {
                    return Err(business(ErrorCode::ElementNotActionable));
                }
                // 拿不到元素位置就没有落点，滚轮这条路走不了（同上）。
                let frame = target
                    .info
                    .frame
                    .ok_or_else(|| business(ErrorCode::ElementNotActionable))?;
                // 落点见 `scroll_point`：不能用元素自己的几何中心，长内容元素会把点算到屏幕外。
                let center = scroll_point(&window.frame, &frame)?;
                let receiver = self.receiving_window(
                    pid,
                    window.window_id,
                    Some(target.node),
                    center,
                    deadline,
                )?;
                (pid, window, center, receiver)
            }
            Which::Point(point) => {
                // 坐标滚动：适用于自绘/Canvas/DirectUI 等未在无障碍树暴露可滚元素或 AXScroll 动作的区域。
                // 直接校验窗口与窗口内坐标范围，再把滚轮投到指定点。
                let (pid, window) = self.mouse_window(&params.bundle_id, params.window_id, peer)?;
                let center = screen_point(&window.frame, point)?;
                let receiver =
                    self.receiving_window(pid, window.window_id, None, center, deadline)?;
                (pid, window, center, receiver)
            }
        };
        // 窗口有一部分在屏幕外时，露在窗口里的部分也可能整个在屏幕外：滚轮投过去什么都没滚，
        // 回报却是做成了。这时两种滚轮都不投。
        if !self.on_some_display(center) {
            return Err(business(ErrorCode::ElementNotActionable));
        }
        // 契约：`amount` 是步数，滚轮一步滚 `SCROLL_LINES_PER_STEP` 行；方向 Up / Left 为负。
        // `steps` 上限是 `MAX_SCROLL_STEPS`，转 i32 不会溢出。
        let lines = steps as i32 * SCROLL_LINES_PER_STEP;
        // 画中画的落点：滚轮落下的那一点（窗口内坐标）。
        let landing = window_local(&window.frame, center);
        let (dx, dy) = match params.direction {
            ScrollDirection::Down => (0, lines),
            ScrollDirection::Up => (0, -lines),
            ScrollDirection::Right => (lines, 0),
            ScrollDirection::Left => (-lines, 0),
        };
        // 后台滚轮不管目标在不在前台都先试，不等全局安静（让路在调用开始前判）。
        // 仅在平台支持后台原始投递且无需动真实光标时走这条路，Windows 一律走下方 `in_foreground`。
        if self.background_raw() && !self.system.raw_click_uses_real_cursor() {
            let wheel = RawWheel {
                pid,
                window_id: receiver,
                point: center,
                dx,
                dy,
            };
            match self.system.post_raw_wheel(wheel) {
                // 定向投出去的滚轮没有可回读的东西，又依赖未公开字段：与原始点击同一口径，不报确认。
                Ok(()) => {
                    return Ok(with_landing(
                        action_report(ActionMethod::RawEvent, false, None),
                        landing,
                    ));
                }
                Err(SystemError::Other(detail)) => {
                    log::info!("raw wheel failed ({detail}); scrolling in the foreground");
                }
                Err(error) => return Err(system_error(error)),
            }
        }
        let ((), shown) = self.in_foreground(
            act,
            pid,
            Some(center),
            || Ok(()),
            || {
                // 「先移光标过去」由平台层在 `scroll_wheel` 里做。
                self.system.scroll_wheel(center, dx, dy).map_err(post_error)
            },
        )?;
        // 全局滚轮没有可回读的值：投递成功即算确认（与菜单同口径；按键改报未确认，滚轮没动）。
        let mut report = action_report(ActionMethod::Mouse, true, None);
        shown.apply(&mut report);
        Ok(with_landing(report, landing))
    }

    /// `app.pressKey`：
    /// - 没有修饰键、或只有 shift 的字符键：定向投给目标进程（不要求前台，不等全局安静）；
    ///   定向投递被拒收时改走短抢前台全局投递；
    /// - 组合键：只能全局投递（进程投递读不到修饰键），目标在前台就直接投，
    ///   否则短抢前台。
    ///
    /// 不需要先 `app.state`：参数里没有元素编号，只校验窗口还在。成功即作废该窗口的编号表
    /// （与其它动作同一口径：按键会改界面，旧编号不再可信）。
    fn app_press_key(
        &self,
        params: AppPressKeyParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.press_key(&params, &act, call.origin.peer);
        self.finish_write(&act, tables, outcome)
    }

    fn press_key(
        &self,
        params: &AppPressKeyParams,
        act: &Act<'_>,
        peer: Peer,
    ) -> Result<ActionReport, RpcError> {
        let deadline = act.deadline;
        // 安全输入是系统级的键盘拦截：这时任何应用都收不到键盘事件（场景 7 的按键侧）。
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        let pid = self
            .system
            .running_app(&params.bundle_id)
            .map(|app| app.pid);
        self.check_target(&params.bundle_id, pid, peer)?;
        let pid = pid.ok_or_else(|| business(ErrorCode::AppNotFound))?;

        // 窗口号对不上说明调用方拿的是过期状态：往一个不存在的窗口里按键没有意义。
        // 这里取一次完整的窗口信息（不只是最小化状态）：投递之前还要判断它是不是应用的
        // 焦点窗口，判据与打字那条路同一个来源（`WindowInfo.focused`）。
        let window = self
            .system
            .windows(pid)
            .map_err(|error| window_state_error(pid, params.window_id, error))?
            .into_iter()
            .find(|window| window.window_id == params.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        // 最小化的窗口按键更没意义：结果用户看不到。
        if window.minimized {
            return Err(business(ErrorCode::WindowUnavailable));
        }

        // 键名与修饰键都是调用方给的字符串：名字不分大小写、认几个别名，认不出来的报参数错误并列出
        // 能用的写法，不猜、不退成别的键。
        let key = parse_key(&params.key)?;
        let modifiers = parse_modifiers(&params.modifiers)?;

        // 键盘事件会被交给应用的焦点窗口（实机验收证实：发给别的窗口的 `x` 落到了焦点窗口）；
        // 全局投递则交给前台的 key window，同样是「窗口说了算」。所以目标不是焦点窗口时先 raise
        // 它，与打字那条路一致；已是焦点窗口就不动。没 raise 成功就明知会错投：一个键都不投。
        // 看焦点窗口而不是主窗口：提醒框、独立的打开/存储面板成不了主窗口，却能成为焦点窗口。
        let raise = || {
            if window.focused {
                return Ok(());
            }
            self.raise_before_keyboard(
                pid,
                &params.bundle_id,
                params.window_id,
                deadline,
                "press key",
            )
        };

        // 两条投递通道的取舍（见 `System::post_key` 与 `post_key_global` 的文档）：
        // 没有修饰键，或者只是「shift + 字符」，进程投递就够了——那条通道上字符键只认
        // unicode 串，把「要大写」折算进字符本身即可，不必为此要求前台。
        // 其余组合（cmd / ctrl / alt，以及 shift + 功能键）是真正的快捷键语义，只有全局
        // 投递能表达；而全局投递只送给前台应用。
        // Chromium 内核的应用在后台不把定向投进来的键当输入（只派发 keydown、不插字，11-04 实测），
        // 投了只会回报一个假的「已确认」：这时连无修饰键的按键也短抢前台全局投递。
        let chromium_behind = self.system.is_chromium(pid) && !act.front_before;
        let directed = self.system.supports_directed_input()
            && !chromium_behind
            && matches!(
                (key, modifiers.as_slice()),
                (_, []) | (KeyName::Char(_), [KeyModifier::Shift])
            );
        // 按键没有可回读的值，投出去生没生效没法核对，一律报未确认（照 Claude：「打开」面板上
        // 定向发的 Esc 根本到不了面板，原来照样报已确认）。
        let report = action_report(ActionMethod::Keyboard, false, None);
        if directed {
            // 定向发键不再等全局安静：用户在不在操作这个应用，调用开始前已由 `yield_to_user` 判过。
            raise()?;
            check_deadline(deadline)?;
            // `shift` + 字符：把「要大写」折算进字符本身，修饰键不必再往下传——进程投递那条
            // 通道不看标志位（实测 shift + a 打出的是小写 a）。
            let (directed_key, directed_modifiers) = match (key, modifiers.as_slice()) {
                (KeyName::Char(character), [KeyModifier::Shift]) => (
                    KeyName::Char(character.to_uppercase().next().unwrap_or(character)),
                    Vec::new(),
                ),
                _ => (key, modifiers.clone()),
            };
            // 投完不回读、不补做：回读没变分不清是键被丢了还是应用还没处理完，补做可能让同一个键生效两次
            // （退格删两个字、回车多一个换行），改的是用户的数据。照旧报未确认，由模型重读后决定。
            match self.system.post_key(pid, directed_key, &directed_modifiers) {
                Ok(()) => return Ok(report),
                // 定向投递被拒收：改走短抢前台全局投递。
                Err(SystemError::Other(detail)) => {
                    log::info!("directed key refused ({detail}); pressing it in the foreground");
                }
                Err(error) => return Err(post_error(error)),
            }
        }
        let ((), shown) = self.in_foreground(act, pid, None, raise, || {
            self.system
                .post_key_global(key, &modifiers)
                .map_err(post_error)
        })?;
        // 全局投递的键只交给当时的前台应用，按下去生没生效同样没法回读（实机验收：
        // Cmd+A 照样报了已确认）。
        let mut report = report;
        shown.apply(&mut report);
        Ok(report)
    }

    /// 目标应用是不是当前前台。包名不区分大小写。
    fn is_frontmost(&self, bundle_id: &str) -> bool {
        self.system
            .frontmost_bundle()
            .is_some_and(|front| front.eq_ignore_ascii_case(bundle_id))
    }

    /// `app.drag`：起止都在同一个原生文本框里时用 AX 设选区（`ax_caret`）；其余短抢前台，用真实
    /// 光标按下 → 拖到另一点 → 抬起，做完把光标放回原位。
    ///
    /// 不做 raise：鼠标事件按坐标命中，与「进程内认的主窗口」无关；raise 反而会改
    /// 应用里记的主窗口，是多余的副作用。同样不读编号表：两端都是窗口内坐标。
    fn app_drag(
        &self,
        params: AppDragParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.drag(&params, &act, call.origin.peer);
        self.finish_write(&act, tables, outcome)
    }

    fn drag(
        &self,
        params: &AppDragParams,
        act: &Act<'_>,
        peer: Peer,
    ) -> Result<ActionReport, RpcError> {
        // 目标应用/窗口校验 → 端点是否在窗口内（属于参数校验）→ 同框文字 → 前台。
        let (pid, window) = self.mouse_window(&params.bundle_id, params.window_id, peer)?;
        let from = screen_point(&window.frame, params.from)?;
        let to = screen_point(&window.frame, params.to)?;
        // 诊断（拖到同进程次要窗口没形成选区）：落点坐标换算错没错，先看这一行。
        log::info!(
            "drag window {}: from ({:.1}, {:.1}) to ({:.1}, {:.1}) on screen (window frame {:?})",
            params.window_id,
            from.x,
            from.y,
            to.x,
            to.y,
            window.frame
        );
        // 画中画的落点：拖拽的终点（窗口内坐标）。两条路（AX 写选区、真实光标拖）都落在这里。
        let landing = window_local(&window.frame, to);
        if let Some(report) = self.drag_by_caret(pid, &window, from, to, act.deadline)? {
            return Ok(with_landing(report, landing));
        }
        let ((), shown) = self.in_foreground(
            act,
            pid,
            Some(from),
            || Ok(()),
            || self.system.drag_mouse(from, to).map_err(post_error),
        )?;
        // 拖拽的落点生没生效没法回读（拖进文件夹没有、拖到了哪里也没有），不报确认（实机
        // 验收时拖拽落到了别的窗口上，回报却是已确认）。
        let mut report = action_report(ActionMethod::Mouse, false, None);
        shown.apply(&mut report);
        Ok(with_landing(report, landing))
    }

    /// 起止都落在同一个原生文本框里的拖拽（拖选文字）：两端各换算成字，用 AX 写选区、回读。
    /// 不发鼠标事件、不抢前台。走不通返回 `None`，调用方照常短抢前台拖。
    fn drag_by_caret(
        &self,
        pid: i32,
        window: &WindowInfo,
        from: Point,
        to: Point,
        deadline: Instant,
    ) -> Result<Option<ActionReport>, RpcError> {
        let Some(start) = self.text_field_at(pid, window, from, deadline)? else {
            return Ok(None);
        };
        let Some(end) = self.text_field_at(pid, window, to, deadline)? else {
            return Ok(None);
        };
        if !start.is_same(&end) {
            return Ok(None);
        }
        let (Ok(a), Ok(b)) = (start.char_index_at(from), start.char_index_at(to)) else {
            return Ok(None);
        };
        let wanted = TextRange {
            location: a.min(b),
            length: a.abs_diff(b),
        };
        if let Err(error) = start.set_selection(wanted) {
            log::info!("drag: cannot set the selection ({error:?}); dragging in the foreground");
            return Ok(None);
        }
        if let Err(error) = start.set_focused() {
            log::info!("drag: cannot focus the text field: {error:?}");
        }
        nap_until(Instant::now() + CARET_SETTLE, deadline);
        check_deadline(deadline)?;
        if start.selection().ok().flatten() == Some(wanted) {
            return Ok(Some(action_report(ActionMethod::AxCaret, true, None)));
        }
        log::info!("drag: the selection did not stick; dragging in the foreground");
        Ok(None)
    }

    /// 屏幕坐标 `point` 处是不是这个窗口里的一个原生文本框，是就返回它。
    /// 命中测试本身失败只说明判断不了：交给调用方走真实光标，只有超时照常报。
    fn text_field_at(
        &self,
        pid: i32,
        window: &WindowInfo,
        point: Point,
        deadline: Instant,
    ) -> Result<Option<S::Node>, RpcError> {
        let node = match self.system.element_at_position(pid, point, deadline) {
            Ok(Some(node)) => node,
            Ok(None) => return Ok(None),
            Err(SystemError::Ax(AxError::Timeout)) => return Err(business(ErrorCode::Timeout)),
            Err(_) => return Ok(None),
        };
        if !node.belongs_to_window(window.frame).unwrap_or(false) {
            return Ok(None);
        }
        let Ok(info) = node.info() else {
            return Ok(None);
        };
        Ok((self.text_kind(pid, &node, &info) == Some(TextKind::Native)).then_some(node))
    }

    /// `app.menu`：沿应用菜单栏按路径找到菜单项，对它执行 `AXPress`。
    ///
    /// 菜单栏挂在**应用**上而不是窗口上，所以走 `menu_bar_root` 而不是窗口树；全程不碰焦点。
    /// 同样不需要先 `app.state`，只校验窗口还在。后台应用的菜单项被系统置灰时短抢前台再按。
    ///
    /// 菜单命令作用在应用的主窗口上。同一应用里有窗口正被别的对话占着时（`Origin::others` 不空），先确认主窗口
    /// 就是请求的窗口，不是就抬成主窗口再按，抬不成回 `window_busy`、一项都不按（见 `claim_main`）：按下去会做到
    /// 别的对话的窗口上。没有窗口被占着时不抬也不核对，照原来的。
    fn app_menu(
        &self,
        params: AppMenuParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.open_menu(&params, &act, call.origin.peer);
        self.finish_write(&act, tables, outcome)
    }

    fn open_menu(
        &self,
        params: &AppMenuParams,
        act: &Act<'_>,
        peer: Peer,
    ) -> Result<ActionReport, RpcError> {
        let deadline = act.deadline;
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        let pid = self
            .system
            .running_app(&params.bundle_id)
            .map(|app| app.pid);
        self.check_target(&params.bundle_id, pid, peer)?;
        let pid = pid.ok_or_else(|| business(ErrorCode::AppNotFound))?;

        let minimized = match self.system.window_minimized(pid, params.window_id) {
            Ok(minimized) => minimized,
            Err(error) => return Err(window_state_error(pid, params.window_id, error)),
        };
        let minimized = minimized.ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        if minimized {
            return Err(business(ErrorCode::WindowUnavailable));
        }

        // 按菜单项不再等全局安静：用户在不在操作这个应用，调用开始前已由 `yield_to_user`
        // 判过，被挡回来时连菜单栏都没读。
        check_deadline(deadline)?;
        // 排在读菜单之前：菜单项亮不亮、叫什么，应用多半按主窗口定。
        self.claim_main(act, pid)?;
        let root = self
            .system
            .menu_bar_root(pid, deadline)
            .map_err(menu_system_error)?;

        // 空路径没有要点的那一项。
        if params.path.is_empty() {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        let mut level = root.children().map_err(menu_ax_error)?;
        let mut item = None;
        for (index, title) in params.path.iter().enumerate() {
            check_deadline(deadline)?;
            let found =
                find_titled(level, title).ok_or_else(|| business(ErrorCode::ActionUnsupported))?;
            // 走到路径末尾就是要点的那一项；中间层要往下一层展开。
            if index + 1 == params.path.len() {
                item = Some(found);
                break;
            }
            level = submenu_contents(&found).map_err(menu_ax_error)?;
        }
        let item = item.ok_or_else(|| business(ErrorCode::ActionUnsupported))?;
        // 末节点必须是真正的菜单项。只比标题的话，调用方少写一层时命中的是菜单栏上的
        // `AXMenuBarItem`，对它 `AXPress` 会把整个菜单在屏幕上展开——与「全程不改界面」直接
        // 冲突，报「这个动作现在做不到」，一个动作都不发。
        let info = item.info().map_err(menu_ax_error)?;
        if info.role != MENU_ITEM {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        check_deadline(deadline)?;
        let mut report = action_report(ActionMethod::AxAction, true, None);
        if info.enabled {
            // 不先查动作列表：菜单项在真机上就是 `AXPress`，多读一次属性只多一次跨进程往返；
            // 系统不认这个动作时会直接回错误，由下面的映射接住。
            answered_late(item.perform_action(PRIMARY_ACTION)).map_err(menu_ax_error)?;
            // 菜单项按下去有没有执行功能，只有实机看得到；按下成功即算确认。
            return Ok(report);
        }
        // 禁用的菜单项：最常见的原因是应用不在前台（实机：TextEdit 在后台时「编辑」菜单的粘贴
        // 与全选全是灰的，切到前台立刻变亮）。已经在前台还是灰的，说明这一项此刻确实不可用
        // （比如没选中内容时的「拷贝」），报不支持。
        if self.is_frontmost(&params.bundle_id) {
            return Err(business(ErrorCode::ActionUnsupported));
        }
        // 短抢前台，到了前台再读一次：亮了就按，还是灰的就是真禁用。等用户停下的那几秒里、激活的那一下，
        // 主窗口都可能换了：抢之前再确认一次（抬不成就不抢），按之前再回读一次。
        let ((), shown) = self.in_foreground(
            act,
            pid,
            None,
            || self.claim_main(act, pid),
            || {
                let info = item.info().map_err(menu_ax_error)?;
                if !info.enabled {
                    return Err(business(ErrorCode::ActionUnsupported));
                }
                if !act.call.origin.others.is_empty() && !self.is_main_window(pid, act.window_id) {
                    log::info!(
                        "menu: window {} is no longer the main window; not pressing",
                        act.window_id
                    );
                    // 带上此刻的主窗口：挡住这次按菜单的就是它。
                    return Err(window_busy(self.main_window(pid)));
                }
                answered_late(item.perform_action(PRIMARY_ACTION)).map_err(menu_ax_error)
            },
        )?;
        shown.apply(&mut report);
        Ok(report)
    }

    /// 同一应用里有窗口正被别的对话占着时，按菜单之前让请求的窗口成为主窗口：已经是就什么都不做，不是就抬，
    /// 抬完回读，没成回 `window_busy`。没有窗口被占着时什么都不做。
    ///
    /// 抬用 `make_main`（写 `AXMain` 再 `AXRaise`）：实机文本编辑在后台时只做 `AXRaise`，窗口排到了最前、主窗口却不变。
    /// 怎么没抬成的不分开报：应用不让抬、取不到根节点，对调用方都是「这会儿按不到这个窗口上」。超过请求时限的照常报超时。
    fn claim_main(&self, act: &Act<'_>, pid: i32) -> Result<(), RpcError> {
        if act.call.origin.others.is_empty() || self.is_main_window(pid, act.window_id) {
            return Ok(());
        }
        self.make_main(pid, act.bundle_id, act.window_id, act.deadline, "menu")?;
        if self.is_main_window(pid, act.window_id) {
            return Ok(());
        }
        log::info!(
            "menu: window {} did not become the main window while another conversation is using this app; not pressing",
            act.window_id
        );
        // 带上抬完之后的主窗口：挡住这次按菜单的就是它。
        Err(window_busy(self.main_window(pid)))
    }

    /// `app.paste`：把文字粘贴进目标窗口。
    ///
    /// 顺序固定：留住原剪贴板 → 写入这次的文字 → 全局发一次 Cmd+V → 恢复原剪贴板。
    /// 剪贴板是全局的，恢复必须放在所有返回路径上（投递失败也要恢复），否则用户的
    /// 剪贴板会被这次粘贴的内容盖掉。
    fn app_paste(
        &self,
        params: AppPasteParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.paste(&params, &act, call.origin.peer);
        self.finish_write(&act, tables, outcome)
    }

    fn paste(
        &self,
        params: &AppPasteParams,
        act: &Act<'_>,
        peer: Peer,
    ) -> Result<ActionReport, RpcError> {
        let deadline = act.deadline;
        // 安全输入是系统级的键盘拦截：这时连剪贴板都不动（与 `app.pressKey` 同一判据）。
        if self.system.secure_input_active() {
            return Err(business(ErrorCode::SecureInput));
        }
        let pid = self
            .system
            .running_app(&params.bundle_id)
            .map(|app| app.pid);
        // 固定拒绝（钥匙串、密码管理器、系统设置…）必须排在写剪贴板之前：
        // 被拒绝的调用不该改动用户剪贴板里已有的内容。
        self.check_target(&params.bundle_id, pid, peer)?;
        let pid = pid.ok_or_else(|| business(ErrorCode::AppNotFound))?;

        // 与按键同一条窗口判据：窗口号对不上、已经最小化都没法往里粘。
        let window = self
            .system
            .windows(pid)
            .map_err(|error| window_state_error(pid, params.window_id, error))?
            .into_iter()
            .find(|window| window.window_id == params.window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        if window.minimized {
            return Err(business(ErrorCode::WindowUnavailable));
        }
        check_deadline(deadline)?;

        // 尽力读一次焦点元素：只用于粘贴后的回读核对，读不到就回报未确认。
        // 焦点是安全输入框（密码框）时与打字同一条拒绝。
        let focused = self.system.focused_element(pid, deadline).ok().flatten();
        let before = focused.as_ref().and_then(|node| node.info().ok());
        if before.as_ref().is_some_and(is_secure) {
            return Err(business(ErrorCode::SecureInput));
        }

        // 原来的剪贴板先留住：这次要把用户的内容换成要粘的字，做完一定放回去。
        let snapshot = self.system.clipboard_snapshot();
        if let Err(error) = self.system.set_clipboard_text(&params.text) {
            // 剪贴板没写进去就不能按键：那样粘进去的是用户原来复制的内容。
            log::warn!("paste: cannot write the clipboard: {error:?}");
            return Err(business(ErrorCode::ActionUnsupported));
        }

        // Cmd+V 是快捷键语义，只有全局投递能表达，只送给前台应用；目标窗口不是焦点窗口时先 raise。
        let delivered = self.in_foreground(
            act,
            pid,
            None,
            || {
                if window.focused {
                    return Ok(());
                }
                self.raise_before_keyboard(
                    pid,
                    &params.bundle_id,
                    params.window_id,
                    deadline,
                    "paste",
                )
            },
            || {
                let modifier = self.system.paste_modifier();
                self.system
                    .post_key_global(KeyName::Char('v'), &[modifier])
                    .map_err(post_error)
            },
        );
        let ((), shown) = match delivered {
            Ok(delivered) => delivered,
            Err(error) => {
                // 投递失败也要放回剪贴板；恢复失败只记日志，不盖掉投递本身的错误。
                self.restore_clipboard_after_paste(&snapshot);
                return Err(error);
            }
        };

        // 目标应用是在收到按键之后才去读剪贴板的：恢复要等它读走。`confirm` 自带动作后的
        // 等待，核对完再恢复；核对本身失败（超时）也得先恢复再回错误。
        let confirmed = match (focused.as_ref(), before.as_ref()) {
            (Some(node), Some(info)) if info.value.is_some() => self.confirm(
                node,
                Confirmation::Appended {
                    text: &params.text,
                    before: info.value.as_deref(),
                    selected: info.selected_text.as_deref(),
                },
                deadline,
            ),
            _ => Ok((false, None)),
        };
        self.restore_clipboard_after_paste(&snapshot);
        let (confirmed, value_after) = confirmed?;

        let mut report = action_report(ActionMethod::Keyboard, confirmed, value_after);
        shown.apply(&mut report);
        Ok(report)
    }

    /// 粘贴之后放回原来的剪贴板：失败只记日志。这时动作已经有结果了，
    /// 恢复失败不该盖掉它（用户的剪贴板内容会留在这次粘贴的文字上）。
    fn restore_clipboard_after_paste(&self, snapshot: &ClipboardSnapshot) {
        if let Err(error) = self.system.restore_clipboard(snapshot) {
            log::warn!("paste: cannot restore the clipboard: {error:?}");
        }
    }

    /// `app.hover`：短抢前台，用真实光标移到元素中心或窗口内的指定坐标，停留 `dwell_ms`
    /// 后截图，一个动作内做完，光标放回原位。目标本来就在前台时直接做。
    ///
    /// 不做 raise。坐标路径（`point`）不依赖编号表，也不读快照。
    /// 截图没截成不让动作失败，原因放进 `screenshot_error`。
    fn app_hover(
        &self,
        params: AppHoverParams,
        tables: &mut Tables<S::Node>,
        call: &WriteCall<'_>,
        deadline: Instant,
    ) -> Result<HoverResult, RpcError> {
        let act = self.act(
            &params.bundle_id,
            params.window_id,
            params.foreground,
            tables,
            call,
            deadline,
        );
        let outcome = self.hover(&params, &act, call.origin.peer, tables);
        // 与 `finish_write` 同一个口径：放弃的一步当作没做，编号表不动、不起善后。
        if act.call.origin.abandoned.get() {
            return outcome;
        }
        tables.after_action(act.window_id, &outcome);
        let mut result = outcome?;
        self.after_write(&act, &mut result.report);
        Ok(result)
    }

    fn hover(
        &self,
        params: &AppHoverParams,
        act: &Act<'_>,
        peer: Peer,
        tables: &Tables<S::Node>,
    ) -> Result<HoverResult, RpcError> {
        // 参数校验排在所有系统调用与前台检查之前：两个都给、或者一个都不给、停留超过上限，
        // 报的都是 `-32602`，不该先报 `foreground_not_allowed`。
        let which = match (params.element, params.point) {
            (Some(element), None) => Which::Element(element),
            (None, Some(point)) => Which::Point(point),
            _ => {
                return Err(RpcError::invalid_params(
                    "give exactly one of element and point",
                ));
            }
        };
        let dwell_ms = params.dwell_ms.unwrap_or(DEFAULT_HOVER_DWELL_MS);
        if dwell_ms > MAX_HOVER_DWELL_MS {
            return Err(RpcError::invalid_params(&format!(
                "dwell_ms must be at most {MAX_HOVER_DWELL_MS}"
            )));
        }
        let (pid, window) = self.mouse_window(&params.bundle_id, params.window_id, peer)?;
        let screen = match which {
            // 坐标出界报 `element_not_actionable`，与 `drag` 一样属于参数校验。
            Which::Point(point) => screen_point(&window.frame, point)?,
            Which::Element(element) => {
                // 这一轮不许抢、目标又不在前台：先报这个，再去要编号表。先到的拒绝理由更具体——
                // 调用方先去拿到抢前台的许可，再重读状态，不必为一个注定做不成的悬停重读一遍。
                if act.foreground != Foreground::Auto && !self.is_frontmost(act.bundle_id) {
                    return Err(business(ErrorCode::ForegroundNotAllowed));
                }
                let view = self.view(&params.bundle_id, params.window_id, peer, tables)?;
                let target = target_of(&view, element)?;
                // `NodeInfo.frame` 是 AX 元素此刻的**屏幕坐标**，直接取中心即可。
                // 注意别和编号表里的 `ElementInfo.frame` 混了：那个字段是 `app.state`
                // 换算成窗口内坐标存下来的，两者差一个窗口原点。
                target
                    .info
                    .frame
                    .map(|frame| frame_center(&frame))
                    .ok_or_else(|| business(ErrorCode::ElementNotActionable))?
            }
        };
        check_deadline(act.deadline)?;
        let dwell = Duration::from_millis(dwell_ms);
        let ((screenshot, screenshot_error), shown) = self.in_foreground(
            act,
            pid,
            Some(screen),
            || Ok(()),
            || {
                self.system.move_mouse(screen).map_err(post_error)?;
                // 停在那儿等悬停效果（提示条、高亮）出来再截。边停边看用户动没动鼠标：
                // 动了光标就离开了悬停点，截出来的不是这次悬停的效果，中止、不截图。
                self.dwell_unless_user_moves(dwell, act.deadline)?;
                Ok(self.capture(&window, &ScreenshotParams::default(), act.deadline))
            },
        )?;
        let mut report = action_report(ActionMethod::Mouse, true, None);
        shown.apply(&mut report);
        // 画中画的落点：悬停的那一点（窗口内坐标）。
        report.landing = Some(window_local(&window.frame, screen));
        Ok(HoverResult {
            report,
            screenshot,
            screenshot_error,
        })
    }

    /// 悬停停留 `dwell`：每 `USER_WAIT_POLL` 看一次用户有没有动过鼠标，动了报 `user_active`
    /// （真实光标的动作进行中用户动了鼠标就中止）；到本次请求的截止报 `timeout`。
    ///
    /// 从光标刚移到悬停点算起：只算不是本进程投的移动，自己那一下移动不会被当成用户动了。
    fn dwell_unless_user_moves(&self, dwell: Duration, deadline: Instant) -> Result<(), RpcError> {
        let since = Instant::now();
        let until = (since + dwell).min(deadline);
        loop {
            if self.system.user_moved_mouse_since(since) {
                log::info!("the user moved the mouse while hovering; stopping");
                return Err(business(ErrorCode::UserActive));
            }
            let now = Instant::now();
            if now >= until {
                return check_deadline(deadline);
            }
            std::thread::sleep(USER_WAIT_POLL.min(until - now));
        }
    }

    /// 屏幕坐标的点在不在某块显示器上（左上闭、右下开）。读不到显示器时不挡：判断不了就照旧投。
    fn on_some_display(&self, point: Point) -> bool {
        let displays = self.system.displays();
        displays.is_empty()
            || displays.iter().any(|display| {
                point.x >= display.x
                    && point.y >= display.y
                    && point.x < display.x + display.width
                    && point.y < display.y + display.height
            })
    }

    /// 鼠标类动作共用的目标解析：应用在运行、调用方有权操作、窗口存在且真的显示在屏幕上。
    /// 返回进程号与窗口。
    ///
    /// 不读编号表，也不 raise：这几个动作都按屏幕坐标命中，与「进程内认的主窗口」无关。
    fn mouse_window(
        &self,
        bundle_id: &str,
        window_id: u32,
        peer: Peer,
    ) -> Result<(i32, WindowInfo), RpcError> {
        let pid = self.system.running_app(bundle_id).map(|app| app.pid);
        self.check_target(bundle_id, pid, peer)?;
        let pid = pid.ok_or_else(|| business(ErrorCode::AppNotFound))?;
        let window = self
            .system
            .windows(pid)
            .map_err(|error| window_state_error(pid, window_id, error))?
            .into_iter()
            .find(|window| window.window_id == window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        // 窗口在列表里不等于看得见：最小化、被系统藏起来、或者不在当前「桌面」（Space）上
        // 时它仍然存在，坐标却压在别的窗口底下。鼠标事件按坐标命中窗口，这时投出去的
        // 事件会落到别的应用上，还会回报成功。`on_screen` 就是「此刻真的显示在屏幕上」。
        if window.minimized || !window.on_screen {
            return Err(business(ErrorCode::WindowUnavailable));
        }
        Ok((pid, window))
    }

    // ---------- 动作的公共流程 ----------

    /// 动作要用的编号表与窗口：先做拒绝判定，再要这张表（没读过 → `no_state`），最后确认窗口还在、没最小化。
    ///
    /// 编号已作废不在这里拦，由真正用编号的一步报 `stale_element`（见 [`TableView::numbered`]）：按坐标点、往当前
    /// 焦点打字不用编号，一律要求重读只会让模型空转。读过之后用户或别的对话动过这个窗口的，进来之前已由
    /// `yield_to_user` 挡掉；剩下的只有这个对话自己的动作。
    fn view<'a>(
        &self,
        bundle_id: &str,
        window_id: u32,
        peer: Peer,
        tables: &'a Tables<S::Node>,
    ) -> Result<TableView<'a, S::Node>, RpcError> {
        let stored = tables.get(window_id, bundle_id);
        // 拒绝判定照常做：编号表可能是另一个调用方读的，换了调用方，「自己」的判定可能不同。
        let pid = self
            .system
            .running_app(bundle_id)
            .map(|app| app.pid)
            .or(stored.map(|stored| stored.pid));
        self.check_target(bundle_id, pid, peer)?;
        let stored = stored.ok_or_else(|| business(ErrorCode::NoState))?;
        let snapshot = stored.snapshot.as_ref();
        let pid = pid.unwrap_or(stored.pid);
        let window = self
            .system
            .windows(pid)
            .map_err(system_error)?
            .into_iter()
            .find(|window| window.window_id == window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        // 最小化的窗口读得到树，但点它、往里写都没有意义（也看不见结果）。
        if window.minimized {
            return Err(business(ErrorCode::WindowUnavailable));
        }
        Ok(TableView {
            snapshot,
            window,
            pid,
        })
    }

    /// 按窗口内的坐标做命中测试。协议给的是窗口内的点，命中测试要屏幕坐标：
    /// 这里加上窗口原点。
    ///
    /// 两件事在这里挡住，不许执行任何动作：
    /// - 点不在窗口里（负坐标或超出宽高）：窗口外的位置不属于这个应用的操作范围，
    ///   问系统可能拿到桌面上别的东西，所以连系统都不问，报 `element_not_actionable`；
    /// - 系统返回的元素不在请求的这个窗口里（窗口重叠、浮在窗口上的对话框）：动作会落到
    ///   别的窗口上，比什么都不做更糟。这时再看一次这一点上是不是压着目标应用自己的另一个窗口：
    ///   是就报 `window_covered`，模型据此去列窗口、换到前面那个窗口里操作；不是（判不出元素在哪个
    ///   窗口、几何对不上）照旧报 `element_not_actionable`（只改报的码，两种都不点）。
    ///
    /// 这一点拿不到可用元素（见 `System::element_at_position`）返回 `Ok(None)`，由调用方在坐标上
    /// 原始点击；系统只有超时与缺辅助功能权限两种错误，照常报。
    ///
    /// 系统命中的元素与编号表对不上时改用编号表里的（照 Claude）：实机「打开」面板底部有个隐藏的
    /// 附属窗口，它里面的弹出按钮压在「取消」上，系统命中检测返回它，点「取消」就被当成「会弹菜单的控件」拒绝。
    /// 编号表是读状态时模型看到的那一份；这一点上编号表里最深的元素与系统命中的元素谁也不在谁里面时，按编号表里的
    /// 那个点（核对它还在原处）。命中的是表里元素本身、它里面的（按钮上的字）、或包着它的（表里只读到外层容器），都照旧。
    fn hit_test<'a>(
        &self,
        view: &TableView<'a, S::Node>,
        point: Point,
        deadline: Instant,
    ) -> Result<Option<(HitNode<'a, S::Node>, NodeInfo)>, RpcError> {
        let frame = view.window.frame;
        // 窗口内坐标的范围是闭区间 `[0, width] × [0, height]`：右、下边界上的点仍然算窗口里。
        let inside =
            point.x >= 0.0 && point.y >= 0.0 && point.x <= frame.width && point.y <= frame.height;
        if !inside {
            return Err(business(ErrorCode::ElementNotActionable));
        }
        let screen = Point {
            x: frame.x + point.x,
            y: frame.y + point.y,
        };
        let Some(node) = self
            .system
            .element_at_position(view.pid, screen, deadline)
            .map_err(system_error)?
        else {
            return Ok(None);
        };
        // 归属判据由平台实现给（见 `AxNode::belongs_to_window`）：真实系统问 AX 树里的窗口祖先，
        // 假系统按几何。判不了归属也算「不属于」——不动，让调用方先去 `app.state` 看窗口。
        if !node.belongs_to_window(frame).map_err(node_error)? {
            log::info!(
                "hit test: the hit element is not in window {}",
                view.window.window_id
            );
            if self.covering_own_window(view, screen, deadline).is_some() {
                return Err(business(ErrorCode::WindowCovered));
            }
            return Err(business(ErrorCode::ElementNotActionable));
        }
        let info = node.info().map_err(node_error)?;
        if let Some((table_node, now)) = table_element_over(view, point, &node) {
            log::info!(
                "hit test: the system hit {} is outside the listed element at this point; using the listed {}",
                info.role,
                now.role
            );
            return Ok(Some((HitNode::Table(table_node), now)));
        }
        Ok(Some((HitNode::System(node), info)))
    }

    /// 执行一个 AX 动作，然后按「点击口径」核对：事后还读得到、角色没变就算通过。
    ///
    /// `before` 是这次动作前紧挨着读到的目标元素属性（同一个请求里读的，不是 `app.state`
    /// 的缓存快照）：动作被系统拒绝时靠它比较目标元素自身有没有变。
    fn press(
        &self,
        view: &TableView<'_, S::Node>,
        node: &S::Node,
        before: &NodeInfo,
        action: &str,
        method: ActionMethod,
        deadline: Instant,
    ) -> Result<ActionReport, RpcError> {
        match answered_late(node.perform_action(action)) {
            Ok(()) => {
                let (confirmed, value_after) = self.confirm(
                    node,
                    Confirmation::Readable { role: &before.role },
                    deadline,
                )?;
                Ok(action_report(method, confirmed, value_after))
            }
            // 「属性不支持」：真机上访达侧栏的 `AXOpen` 就这么回，导航却真的发生了。
            // 不能直接报失败：动作可能已经生效，先核对副作用（见 `refusal_side_effect`）。
            Err(AxError::Other(ax_code::ATTRIBUTE_UNSUPPORTED)) => {
                let (made_a_difference, value_after) =
                    self.refusal_side_effect(view, node, before, deadline)?;
                if made_a_difference {
                    log::info!("AX action reported unsupported but had a visible side effect");
                    // 动作其实做成了：照常带一次回读到的值（点击类能读到就带）。
                    return Ok(action_report(method, true, value_after));
                }
                Err(business(ErrorCode::ActionUnsupported))
            }
            // 「动作不支持」：系统明确说这个动作不做，不存在「报错但有副作用」，
            // 不做额外核对（否则状态没变时也会白等半秒，变了又可能误判成成功）。
            Err(AxError::Other(ax_code::ACTION_UNSUPPORTED)) => {
                Err(business(ErrorCode::ActionUnsupported))
            }
            Err(error) => Err(ax_action_error(error)),
        }
    }

    /// 动作报「属性不支持」后核对副作用，返回「做成了没有」与动作后回读到的值。
    ///
    /// 两条判据，任意一条成立就算动作其实做成了：
    /// 1. 这个窗口的标题变了（访达侧栏那样导航实际成功）；
    /// 2. 目标元素自身的状态变了（勾选框被勾上、列表项被选中、分组被展开这类动作不换标题）。
    ///
    /// 先等 `ACTION_SETTLE` 再读（与动作后核对的节奏一致：真机上界面更新有延迟），但不超过本次
    /// 请求的剩余时间。标题或状态读不到都按「没变」处理：宁可报失败，也不能把真失败报成成功。
    /// 只比较动作前紧挨着读到的状态（见 `press` 的 `before`），不用缓存快照——
    /// 缓存里的旧值会被当成「动作改了它」。滚动不走这里（滚动写滚动条，不调动作）。
    fn refusal_side_effect(
        &self,
        view: &TableView<'_, S::Node>,
        node: &S::Node,
        before: &NodeInfo,
        deadline: Instant,
    ) -> Result<(bool, Option<String>), RpcError> {
        self.settle(deadline)?;
        // 读一次就够：状态比较与回读值都用它。读不到（元素没了、应用卡住）不参与比较。
        let after = node.info().ok();
        let value_after = after.as_ref().and_then(|info| info.value.clone());
        if after
            .as_ref()
            .is_some_and(|after| Self::node_state_changed(before, after))
        {
            return Ok((true, value_after));
        }
        let title_changed = self
            .system
            .windows(view.pid)
            .map(|windows| {
                windows
                    .iter()
                    .find(|window| window.window_id == view.window.window_id)
                    .is_some_and(|window| window.title != view.window.title)
            })
            .unwrap_or(false);
        Ok((title_changed, value_after))
    }

    /// 目标元素自身的状态变没变：值、选中、展开。
    ///
    /// 每一项都要动作前后都读得到才比较，读不到就跳过：
    /// - 值：任一侧没有 `AXValue`（应用不报、或读失败被当成没有值）就跳过——读不到不等于变了；
    /// - 展开：两侧都读到 `AXExpanded` 才比；
    /// - 选中：`AXSelected` 读不到时实现按 `false` 报，两侧都是 `false` 就是「没看出变化」，
    ///   同样偏保守（宁可漏报成功，也不把真失败报成成功）。
    ///
    /// 三项都看不出变化时返回 `false`，调用方照旧报失败。
    fn node_state_changed(before: &NodeInfo, after: &NodeInfo) -> bool {
        let value_changed = match (&before.value, &after.value) {
            (Some(before), Some(after)) => before != after,
            _ => false,
        };
        let expanded_changed = match (before.expanded, after.expanded) {
            (Some(before), Some(after)) => before != after,
            _ => false,
        };
        value_changed || before.selected != after.selected || expanded_changed
    }

    /// 动作之后等 0.5 秒再读目标元素；不一致再等 0.5 秒重读一次。
    /// 返回「是否核对通过」与回读到的值（原样，未截断）。
    fn confirm(
        &self,
        node: &S::Node,
        check: Confirmation<'_>,
        deadline: Instant,
    ) -> Result<(bool, Option<String>), RpcError> {
        let mut result = (false, None);
        for _ in 0..2 {
            // 每段等待都截到请求截止：过了截止就按超时回，不再重读。
            self.settle(deadline)?;
            let Ok(info) = node.info() else {
                // 读不到（元素没了、应用卡住）：核对不通过，但动作已经做过，不算错误。
                result = (false, None);
                continue;
            };
            let value = info.value.clone();
            let passed = match check {
                Confirmation::Readable { role } => info.role == role,
                Confirmation::Value { expected } => value.as_deref() == Some(expected),
                Confirmation::Appended {
                    text,
                    before,
                    selected,
                } => value
                    .as_deref()
                    .is_some_and(|after| Self::typing_took_effect(before, selected, text, after)),
            };
            result = (passed, value);
            if passed {
                break;
            }
        }
        Ok(result)
    }

    /// 打字的核对判据，三条都要成立（见 `Confirmation::Appended` 的说明）：
    /// 1. 回读值确实变了（什么都没写进去时回读值原样）；
    /// 2. 原有内容还在：有选中文字时选中段前后的内容原样保留，没选时原值的字符按顺序都还在；
    /// 3. 本次写的文字在回读值里（应用规范化过就按折叠后的形态比）。
    ///
    /// 第 2 条挡住「整块内容被覆盖成新文字」这种假成功；它不要求长度变大，所以
    /// 选中的长文字被换成短文字时照样能确认。
    fn typing_took_effect(
        before: Option<&str>,
        selected: Option<&str>,
        text: &str,
        after: &str,
    ) -> bool {
        // 回读值没变：写入被忽略，或者根本什么都没发生。
        if before == Some(after) {
            return false;
        }
        let Some(before) = before else {
            // 动作前读不到原值：没有「原有内容」可比，只能看这次写的文字在不在。
            return Self::typed_text_present(after, text);
        };
        let preserved = match selected.filter(|selected| !selected.is_empty()) {
            Some(selected) => Self::selection_survived(before, selected, after),
            // 没选中文字：`AXSelectedText` 应当在插入点插入，不该删掉原有字符。
            None => Self::is_subsequence(before, after),
        };
        preserved && Self::typed_text_present(after, text)
    }

    /// 选中段被替换后，选中段前后的原有内容是不是都还在。
    ///
    /// 只拿到选中的文字、拿不到它在值里的位置：同一段文字可能出现多次，所以逐个候选位置
    /// 都试一遍，任一处「前面原样、后面原样」成立就算保留住了。
    /// 一处都找不到时（位置未知），退到「原值的字符按顺序都还在」：宁可报没确认，
    /// 也不把「整块被覆盖」报成成功。
    fn selection_survived(before: &str, selected: &str, after: &str) -> bool {
        let mut found = false;
        for (start, _) in before.char_indices() {
            if !before[start..].starts_with(selected) {
                continue;
            }
            found = true;
            // `start` 与 `start + selected.len()` 都在字符边界上，切不出半个多字节字符。
            let prefix = &before[..start];
            let suffix = &before[start + selected.len()..];
            if after.starts_with(prefix) && after.ends_with(suffix) {
                return true;
            }
        }
        !found && Self::is_subsequence(before, after)
    }

    /// 回读值里有没有这次写的文字。先原样找；找不到再按「大小写与引号形态折叠」找。
    fn typed_text_present(after: &str, text: &str) -> bool {
        // 空的写入没有内容可核对；此时值要是变了也说不清是不是这次写入造成的。
        if text.is_empty() {
            return false;
        }
        after.contains(text) || Self::folded_text(after).contains(&Self::folded_text(text))
    }

    /// `needle` 的字符在 `haystack` 里按顺序都出现（不要求连续）。
    ///
    /// 插入会在某处把原值切成两段，两段都还在，所以按顺序找得到；
    /// 整块覆盖则会丢掉原来的字符，找不全。
    fn is_subsequence(needle: &str, haystack: &str) -> bool {
        let mut haystack = haystack.chars();
        needle
            .chars()
            .all(|wanted| haystack.any(|actual| actual == wanted))
    }

    /// 按应用会做的那几种规范化折叠文字，只用于核对：大小写与引号形态。
    ///
    /// 只折叠这两类（实机上遇到的直引号变弯引号、句首自动大写），不做更宽的比较：
    /// 比得太宽会把「写了别的内容」也判成成功。
    fn folded_text(text: &str) -> String {
        text.chars()
            .map(|c| match c {
                '“' | '”' | '„' | '‟' | '«' | '»' => '"',
                '‘' | '’' | '‚' | '‛' => '\'',
                other => other,
            })
            .flat_map(char::to_lowercase)
            .collect()
    }

    /// 等 `ACTION_SETTLE`，但不睡过本次请求的截止时刻；到点回 `timeout`。
    fn settle(&self, deadline: Instant) -> Result<(), RpcError> {
        let remaining = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(ACTION_SETTLE.min(remaining));
        check_deadline(deadline)
    }

    /// 截一个窗口。截图失败不让整个请求失败：元素照常返回，失败原因放进 `screenshot_error`。
    fn capture(
        &self,
        window: &WindowInfo,
        params: &ScreenshotParams,
        deadline: Instant,
    ) -> (Option<Screenshot>, Option<ErrorData>) {
        // 最小化的窗口截不到（原型里 ScreenCaptureKit 一直等到超时），直接报不可用，不白等。
        if window.minimized {
            return (None, Some(ErrorData::code(ErrorCode::WindowUnavailable)));
        }
        let max_edge = params.max_edge.unwrap_or(DEFAULT_MAX_EDGE);
        match self
            .system
            .capture_window(window.window_id, max_edge, deadline)
        {
            Ok(image) => {
                // 写文件失败与截不到同样处理：元素照常返回，原因放进 `screenshot_error`。
                let path = match self.screenshots.save(window.window_id, &image.jpeg) {
                    Ok(path) => path,
                    Err(e) => {
                        let error = SystemError::Other(format!("cannot save screenshot: {e}"));
                        return (None, Some(screenshot_error(error)));
                    }
                };
                let shot = Screenshot {
                    path,
                    width: image.width,
                    height: image.height,
                    scale: pixels_per_point(image.width, image.height, window),
                };
                (Some(shot), None)
            }
            Err(error) => {
                // 「截图报缺屏幕录制权限、权限查询却仍说已授权」= 运行中被撤销授权：
                // 进程内的权限查询给的是缓存值，截图才是真的。照常回完这次的错误，同时标记待重启，
                // 下次调用由调用方重新拉起（与「运行中才授权」同理）。
                // 两项一致（都没授权）时只是用户没开开关，重启解决不了，不能标记。
                if matches!(
                    &error,
                    SystemError::PermissionMissing(PermissionKind::ScreenRecording)
                ) && self.system.permissions().screen_recording
                {
                    self.system.note_screenshot_permission_missing();
                }
                (None, Some(screenshot_error(error)))
            }
        }
    }

    fn is_installed(&self, bundle_id: &str) -> bool {
        let wanted = bundle_id.to_lowercase();
        self.system
            .installed_apps()
            .iter()
            .any(|app| app.bundle_id.to_lowercase() == wanted)
    }

    fn peer_chain(&self, peer: Peer) -> Vec<i32> {
        refusal::peer_chain(peer.pid, |pid| self.system.parent_pid(pid))
    }

    /// 只给了窗口号的请求（`view.stream`）过固定拒绝：按窗口的属主找到应用，再走 [`Service::check_target`]。
    ///
    /// 默认拒绝：找不到属主（窗口不在了、属主不是带包名的应用）回 `window_unavailable`，不给认不出是谁的窗口取流。
    /// 不这样查的话，拿着密码管理器、系统设置或 FtAi 自己的窗口号就能绕过 `app.state` 那道拒绝看到画面。
    fn check_window_app(&self, window_id: u32, peer: Peer) -> Result<(), RpcError> {
        let app = self
            .system
            .window_app(window_id)
            .ok_or_else(|| business(ErrorCode::WindowUnavailable))?;
        self.check_target(&app.bundle_id, Some(app.pid), peer)
    }

    fn check_target(&self, bundle_id: &str, pid: Option<i32>, peer: Peer) -> Result<(), RpcError> {
        let chain = self.peer_chain(peer);
        refusal::check_target(bundle_id, pid, &chain).map_err(|refusal| {
            RpcError::business(ErrorData {
                code: refusal.error_code(),
                permission: None,
                reason: match refusal {
                    Refusal::SelfApp => None,
                    Refusal::Blocked(reason) => Some(reason),
                },
                retry_after_ms: None,
                other_conversation: false,
                window_id: None,
            })
        })
    }
}

// ---------- 编号表 ----------

struct Tables<N: AxNode> {
    /// 按最近更新排列，最后一个最新。
    stored: Vec<StoredTable<N>>,
    /// 各对话最后一次成功读各应用状态的时刻：判「用户改过」。键是对话与小写的包名。
    ///
    /// 按应用记、不按窗口：用户在 A 窗口里的操作可能改到 B 窗口（关掉、弹出对话框），
    /// 读了 A 之后被改过，对 B 的动作同样要先重读。按对话分开记：别的对话读过，这个对话手里的仍是旧的。
    reads: HashMap<(Conversation, String), Instant>,
    /// 各应用最后一次写动作是什么时候、哪个对话的：判开着的菜单是谁弹的。键是小写的包名。
    writes: HashMap<String, LastWrite>,
    /// 各窗口最近一次是哪个对话用的（读状态成功，或写动作通过了让路），键是小写的包名与窗口号。
    ///
    /// 带上包名：写动作里的窗口号不一定真是这个应用的，写错了应用的请求不能算用过别的应用的窗口。
    ///
    /// 三样都不随编号表的淘汰一起丢：表被挤掉只是缓存没了，「读过」「写过」「用过」这些事还在。键只有各对话用过的
    /// 应用与窗口那么多，不设上限；小程序闲置退出时一起清掉。画中画开着时（`view.watch`、`view.stream` 是长连接）
    /// 小程序不会闲置退出，`reads`、`used` 会一直留着；单条只有几十字节，涨不了多少。
    used: HashMap<(String, u32), Conversation>,
}

/// 一个应用最后一次写动作。
struct LastWrite {
    /// 那次调用开头让路通过的时刻（不是真正动手的时刻，已知局限见 `managed_write`）。
    at: Instant,
    conversation: Conversation,
}

/// 一个对话看来，一个应用此前的读写记录，让路时用（见 `yield_for_app`）。
#[derive(Debug, Clone, Copy, Default)]
struct AppHistory {
    /// 这个对话最后一次成功读状态的时刻：判「用户改过」。
    state_read: Option<Instant>,
    /// 所有对话里最后一次对它执行写动作的时刻：判开着的菜单是用户的，还是哪个对话弹的。
    wrote: Option<Instant>,
    /// 最后写它的是别的对话。
    written_by_other: bool,
}

struct StoredTable<N: AxNode> {
    /// 读这张表的对话。一个窗口只留最近读的那一张，不论是哪个对话读的。
    conversation: Conversation,
    window_id: u32,
    bundle_id: String,
    pid: i32,
    /// 编号表。动作成功或超时后置空：表还在，但编号一律不可用，
    /// 下次动作报 `stale_element` 而不是 `no_state`。
    snapshot: Option<Snapshot<N>>,
    /// 上一次读状态的完整元素列表：下次读这个窗口时拿它算变化。编号表作废时它不动。
    last_elements: Vec<Element>,
    /// 编号表作废时从它那里留下的元素引用（与 `last_elements` 一一对应），算变化时按引用对上元素。
    /// 编号表还在时为空，引用取编号表里的。
    invalidated_nodes: Vec<N>,
}

impl<N: AxNode> StoredTable<N> {
    /// 上一次读状态的元素引用，与 `last_elements` 一一对应。
    fn last_nodes(&self) -> &[N] {
        match &self.snapshot {
            Some(snapshot) => &snapshot.nodes,
            None => &self.invalidated_nodes,
        }
    }
}

impl<N: AxNode> Default for Tables<N> {
    fn default() -> Self {
        Tables {
            stored: Vec::new(),
            reads: HashMap::new(),
            writes: HashMap::new(),
            used: HashMap::new(),
        }
    }
}

impl<N: AxNode> Tables<N> {
    /// 同一个窗口的新表覆盖旧表。
    fn store(&mut self, table: StoredTable<N>) {
        self.stored
            .retain(|stored| stored.window_id != table.window_id);
        if self.stored.len() >= MAX_TABLES {
            self.stored.remove(0);
        }
        self.stored.push(table);
    }

    /// 窗口号是系统内唯一的，但仍核对包名：窗口号对不上应用时当作没读过。
    fn get(&self, window_id: u32, bundle_id: &str) -> Option<&StoredTable<N>> {
        let wanted = bundle_id.to_lowercase();
        self.stored.iter().find(|stored| {
            stored.window_id == window_id && stored.bundle_id.to_lowercase() == wanted
        })
    }

    /// 作废一个窗口的编号表：表留在原处（下次动作用它报 `stale_element`），但内容清空。
    fn invalidate(&mut self, window_id: u32) {
        if let Some(stored) = self
            .stored
            .iter_mut()
            .find(|stored| stored.window_id == window_id)
        {
            // 编号作废，元素引用留着：下次读状态拿它们按引用对上元素、算变化。
            if let Some(snapshot) = stored.snapshot.take() {
                stored.invalidated_nodes = snapshot.nodes;
            }
        }
    }

    /// 记下这个对话在 `at` 成功读过一次这个应用的 `window_id`：它之前的「用户改过」就此清掉，这个窗口算它用过。
    fn note_state_read(
        &mut self,
        conversation: &Conversation,
        bundle_id: &str,
        window_id: u32,
        at: Instant,
    ) {
        let bundle_id = bundle_id.to_lowercase();
        self.reads
            .insert((conversation.clone(), bundle_id.clone()), at);
        self.used
            .insert((bundle_id, window_id), conversation.clone());
    }

    /// 记下这个对话在 `at`（调用开头让路通过的时刻）对这个应用执行过一次写动作、用过这个窗口。
    /// 调用开始时就被挡回的（含 `conversation_changed`）根本走不到这里。
    ///
    /// - 这次调用已经向目标投递过东西（`delivered`）：不论最后回什么码都记。那下后台点击、
    ///   定向发键可能自己弹出了菜单；不记的话目标若从没被写过，这个菜单就被当成用户的，重判被它挡回之后，
    ///   模型发来关它的 Esc 也会被挡到插件的等待上限。记的时刻早于等待期间用户的任何操作，用户在等待中
    ///   碰过目标的话，那次操作仍晚于它，用户开的菜单照样算用户的，不会因此少挡；
    /// - 没投递过：被等完重判挡回的（`user_interacting`、`user_changed`，只有让路会回这两个）什么都还没
    ///   做，不算写过；其余结果成败不论都算，口径是开头通过让路就算写过。
    ///
    /// 「用过这个窗口」与「写过」同一个口径：没做成的也算，别的对话不知道它做到了哪一步。
    fn note_write<T>(
        &mut self,
        conversation: &Conversation,
        bundle_id: &str,
        window_id: u32,
        at: Instant,
        delivered: bool,
        outcome: &Result<T, RpcError>,
    ) {
        let held_back = matches!(
            outcome,
            Err(error) if matches!(
                error.business_code(),
                Some(ErrorCode::UserInteracting | ErrorCode::UserChanged)
            )
        );
        if held_back && !delivered {
            return;
        }
        let bundle_id = bundle_id.to_lowercase();
        self.writes.insert(
            bundle_id.clone(),
            LastWrite {
                at,
                conversation: conversation.clone(),
            },
        );
        self.used
            .insert((bundle_id, window_id), conversation.clone());
    }

    /// 这个对话看来这个应用此前的读写记录，没读写过的全为 `None`（见 `yield_for_app`）。
    fn history(&self, conversation: &Conversation, bundle_id: &str) -> AppHistory {
        let bundle_id = bundle_id.to_lowercase();
        let wrote = self.writes.get(&bundle_id);
        AppHistory {
            wrote: wrote.map(|wrote| wrote.at),
            written_by_other: wrote.is_some_and(|wrote| wrote.conversation != *conversation),
            state_read: self.reads.get(&(conversation.clone(), bundle_id)).copied(),
        }
    }

    /// 这个窗口最近一次是不是别的对话用的。谁都没用过不算。
    fn used_by_other(&self, conversation: &Conversation, bundle_id: &str, window_id: u32) -> bool {
        self.used
            .get(&(bundle_id.to_lowercase(), window_id))
            .is_some_and(|user| user != conversation)
    }

    /// 动作结束后的表处理：成功或超时都作废这个窗口的表。
    /// 其他错误（没读过、过期、硬拒绝）说明界面没被改动，表照常可用，调用方不必重读状态。
    /// 结果类型是泛型：没有返回体的动作（`app.restoreWindow`）也走同一个口径。
    fn after_action<T>(&mut self, window_id: u32, outcome: &Result<T, RpcError>) {
        let timed_out = matches!(
            outcome,
            Err(error) if error.business_code() == Some(ErrorCode::Timeout)
        );
        if outcome.is_ok() || timed_out {
            self.invalidate(window_id);
        }
    }
}

// ---------- 请求解析与回复 ----------

/// 解析出来的请求。`id` 为 `None` 表示通知。
struct ParsedRequest {
    id: Option<Value>,
    method: String,
    params: Option<Value>,
    /// 最外层的 `caller`，原样：形状由 `origin_of` 看。
    caller: Option<Value>,
}

/// 解析一行。失败时给出回复用的 id（拿不到为 `null`）与错误。
fn parse_request(line: &str) -> Result<ParsedRequest, (Value, RpcError)> {
    let value: Value = serde_json::from_str(line)
        .map_err(|e| (Value::Null, RpcError::parse_error(&e.to_string())))?;
    let Value::Object(mut object) = value else {
        // 批量请求（数组）也走这里：调用方一次只发一个请求。
        return Err((
            Value::Null,
            RpcError::invalid_request("expected a JSON object"),
        ));
    };
    let id = match object.remove("id") {
        None => None,
        Some(id @ (Value::Null | Value::Number(_) | Value::String(_))) => Some(id),
        Some(_) => {
            return Err((
                Value::Null,
                RpcError::invalid_request("id must be a string or number"),
            ));
        }
    };
    let reply_id = id.clone().unwrap_or(Value::Null);
    if object.get("jsonrpc").and_then(Value::as_str) != Some(JSONRPC_VERSION) {
        return Err((
            reply_id,
            RpcError::invalid_request("jsonrpc must be \"2.0\""),
        ));
    }
    let Some(Value::String(method)) = object.remove("method") else {
        return Err((
            reply_id,
            RpcError::invalid_request("method must be a string"),
        ));
    };
    Ok(ParsedRequest {
        id,
        method,
        params: object.remove("params"),
        caller: object.remove("caller"),
    })
}

/// 请求是谁发来的。`caller` 没给、为 null 都是匿名对话；形状不对是 -32602。`connected` 是调用方还连着吗，原样带下去。
///
/// 先要求它是对象：反序列化结构体时，按字段顺序排成的数组也会被收下。说明写死，不带 serde 的说明：那里面可能有
/// 对话 id。
fn origin_of<'a>(
    caller: Option<Value>,
    peer: Peer,
    connected: &'a dyn Fn() -> bool,
) -> Result<Origin<'a>, RpcError> {
    let caller = match caller {
        None | Some(Value::Null) => {
            return Ok(Origin {
                peer,
                conversation: Conversation::anonymous(),
                others: Vec::new(),
                connected,
                abandoned: Cell::new(false),
            });
        }
        Some(caller @ Value::Object(_)) => serde_json::from_value::<Caller>(caller).ok(),
        Some(_) => None,
    };
    let Some(caller) = caller else {
        return Err(RpcError::invalid_params(
            "caller must be an object with a string conversation and an optional array of window ids in others",
        ));
    };
    Ok(Origin {
        peer,
        conversation: Conversation::named(&caller.conversation),
        others: caller.others,
        connected,
        abandoned: Cell::new(false),
    })
}

/// 按方法的参数类型解析 `params`；缺了或形状不对都是 -32602。
fn params_of<T: DeserializeOwned>(params: Option<Value>) -> Result<T, RpcError> {
    let params = params.ok_or_else(|| RpcError::invalid_params("missing params"))?;
    serde_json::from_value(params).map_err(|e| RpcError::invalid_params(&e.to_string()))
}

fn to_json<T: Serialize>(result: T) -> Result<Value, RpcError> {
    serde_json::to_value(result).map_err(|e| RpcError::internal_error(&e.to_string()))
}

/// 序列化成一行。`serde_json::to_string` 不输出换行，字符串里的换行会被转义。
/// 成功结果里也要进日志的情况：遍历被截断的原因、截图没截成的错误码。
/// 请求算成功（元素照常返回），不记下来就只能看到一行 `ok`，查不出截图为什么没有、摘要为什么不全。
/// 只取协议里的枚举值（如 `time_limit`、`permission_missing`），不碰任何界面文字。
fn result_notes(result: &Value) -> String {
    let mut notes = String::new();
    if let Some(reason) = result.get("truncated").and_then(Value::as_str) {
        notes.push_str(&format!(" truncated={reason}"));
    }
    let screenshot_error = result
        .get("screenshot_error")
        .and_then(|error| error.get("code"))
        .and_then(Value::as_str);
    if let Some(code) = screenshot_error {
        notes.push_str(&format!(" screenshot_error={code}"));
    }
    notes
}

/// 包名写进日志前：截到 `MAX_LOGGED_BUNDLE_CHARS` 个字符并转义，免得超长或带换行的包名
/// 撑大、打乱日志的行。请求里的包名与系统报的包名（如抢前台的应用）都经它。
pub(crate) fn loggable_bundle(bundle_id: &str) -> String {
    let cut: String = bundle_id.chars().take(MAX_LOGGED_BUNDLE_CHARS).collect();
    cut.escape_debug().to_string()
}

/// 在 `timeout` 内拿到锁；拿不到为 `None`。被 panic 毒化的锁照常算拿到（同 `handle_line`）。
fn lock_within<T>(mutex: &Mutex<T>, timeout: Duration) -> Option<MutexGuard<'_, T>> {
    let deadline = Instant::now() + timeout;
    loop {
        match mutex.try_lock() {
            Ok(guard) => return Some(guard),
            Err(TryLockError::Poisoned(poisoned)) => return Some(poisoned.into_inner()),
            Err(TryLockError::WouldBlock) if Instant::now() < deadline => {
                std::thread::sleep(CLEANUP_LOCK_POLL)
            }
            Err(TryLockError::WouldBlock) => return None,
        }
    }
}

fn encode(response: Response) -> String {
    serde_json::to_string(&response).unwrap_or_else(|e| {
        // 只有结果里出现无法序列化的值才会走到这里（不该发生）；回一个固定的内部错误。
        let mut error = Map::new();
        error.insert("code".into(), cu_protocol::rpc_code::INTERNAL_ERROR.into());
        error.insert("message".into(), format!("Internal error: {e}").into());
        let mut reply = Map::new();
        reply.insert("jsonrpc".into(), JSONRPC_VERSION.into());
        reply.insert("id".into(), response.id);
        reply.insert("error".into(), Value::Object(error));
        Value::Object(reply).to_string()
    })
}

// ---------- 动作：编号、判定与小工具 ----------

/// 一个窗口的编号表，连同动作需要知道的窗口信息。
struct TableView<'a, N: AxNode> {
    /// 上一个动作之后编号作废，就为 `None`：用编号的动作报过期（见 [`TableView::numbered`]），按坐标点、
    /// 往当前焦点打字不靠编号，照常做。
    snapshot: Option<&'a Snapshot<N>>,
    window: WindowInfo,
    pid: i32,
}

impl<'a, N: AxNode> TableView<'a, N> {
    /// 动作要按编号找元素时用：编号已作废报 `stale_element`。
    fn numbered(&self) -> Result<&'a Snapshot<N>, RpcError> {
        self.snapshot
            .ok_or_else(|| business(ErrorCode::StaleElement))
    }
}

/// 短抢前台后真实光标动作的落点（见 `grab`）。
#[derive(Clone, Copy)]
struct CursorLanding {
    /// 屏幕坐标。
    point: Point,
    /// 投之前要抬上来的窗口：请求的那个。
    raise: u32,
    /// 落点上最上层应当是哪个窗口：平时就是 `raise`，落点在它上面挂着的弹窗里时是弹窗。
    top: u32,
}

/// 按坐标点击命中的元素：系统命中检测给的，或者编号表里的（见 `hit_test`）。
enum HitNode<'a, N: AxNode> {
    System(N),
    Table(&'a N),
}

impl<N: AxNode> HitNode<'_, N> {
    fn node(&self) -> &N {
        match self {
            HitNode::System(node) => node,
            HitNode::Table(node) => node,
        }
    }
}

/// 沿父链最多往上找几层（`within`）。**无依据**：只为父链异常（成环、极深）时不一直走下去，正常的 AX 树没这么深。
const MAX_HIT_ANCESTORS: usize = 64;

/// 编号表里窗口内坐标 `point` 处画在最上面的元素：先序遍历里越靠后的越后画，同一棵子树里就是最深的（按钮上的字），
/// 后面的子树压在前面的子树上（底部按钮条压在文件列表露出半截的行上，实机上按「最深」挑会挑中那一行）。
/// 它与系统命中的 `hit` 谁也不在谁里面、并且还在原处（角色没变、位置误差在容差内）时交回它与这次读到的属性，
/// 否则 `None`（照旧用 `hit`）。编号已作废时没有表可对，照旧用 `hit`。
///
/// 弹窗例外：它画在最上面，编号却排在最前（见 `build_snapshot`），所以落点在弹窗里时只在弹窗的元素里找。
fn table_element_over<'a, N: AxNode>(
    view: &TableView<'a, N>,
    point: Point,
    hit: &N,
) -> Option<(&'a N, NodeInfo)> {
    let snapshot = view.snapshot?;
    let table = &snapshot.table;
    let topmost = |range: std::ops::Range<usize>| {
        range.rev().find(|&index| {
            table.elements[index]
                .frame
                .is_some_and(|frame| contains_point(&frame, point))
        })
    };
    let index = snapshot
        .sheets
        .iter()
        .rev()
        .find_map(|sheet| topmost(sheet.clone()))
        .or_else(|| topmost(0..table.elements.len()))?;
    let listed = &snapshot.nodes[index];
    if within(hit, listed) || within(listed, hit) {
        return None;
    }
    let expected = &table.elements[index];
    let now = listed.info().ok()?;
    (now.role == expected.role && position_matches(snapshot.origin, expected, now.frame))
        .then_some((listed, now))
}

/// `node` 是 `ancestor` 本身，或沿 AXParent 往上能走到它。
fn within<N: AxNode>(node: &N, ancestor: &N) -> bool {
    if node.is_same(ancestor) {
        return true;
    }
    let mut current = node.parent();
    for _ in 0..MAX_HIT_ANCESTORS {
        let Some(parent) = current else {
            return false;
        };
        if parent.is_same(ancestor) {
            return true;
        }
        current = parent.parent();
    }
    false
}

/// 动作前的核对结果：编号指向的元素引用，加上这次读到的属性。
/// 后面的检查（是否禁用、值可写、动作列表、安全输入框）都用这一次读到的，不再重复读。
struct Target<'a, N: AxNode> {
    node: &'a N,
    info: NodeInfo,
}

/// 动作后核对通过的标准。
#[derive(Clone, Copy)]
enum Confirmation<'a> {
    /// 点击类：还读得到、角色没变。
    Readable { role: &'a str },
    /// 写值类：回读到的值就是写进去的。
    Value { expected: &'a str },
    /// 打字（写选中文字）：这次写入确实落到了元素上。
    ///
    /// 不能只比「回读值里有本次文本且更长」：`AXSelectedText` 写的是**替换选中的部分**，
    /// 选中的长文字被换成短文字时总长度会变小，动作其实成功了；而应用会规范化输入
    /// （直引号变弯引号、句首自动大写），`contains` 也可能失败。
    ///
    /// 判据见 `typing_took_effect`：原有内容还在 + 本次写的文字在 + 值确实变了。
    Appended {
        text: &'a str,
        /// 动作前回读到的整个值（读不到为 `None`）。
        before: Option<&'a str>,
        /// 动作前读到的选中文字（`AXSelectedText`）。
        selected: Option<&'a str>,
    },
}

/// 一个写动作的公共上下文。
struct Act<'a> {
    bundle_id: &'a str,
    window_id: u32,
    foreground: Foreground,
    /// 动作开始时目标就在前台：这次动作没换过前台，不做善后。
    front_before: bool,
    /// 动作开始时的前台应用（读不到为 `None`）：善后要还的对象。
    user_front: Option<FrontApp>,
    /// 动作开始时在运行的普通应用：之后多出来的算这次动作带起来的，善后为它延长（见 `foreground`）。
    /// 要在动作之前记：被操作的应用可能等被打开的应用启动完才返回（实测 AXPress 卡 1.5 秒）。
    running_before: HashSet<i32>,
    /// 这个对话看来，被操作的应用此前的读写记录。动作前真的等过全局安静时，`in_foreground` 等完要再按应用判
    /// 一次让路，判菜单与「改过」要用它（`in_foreground` 拿不到编号表）。动作开始时取一次就够：读状态
    /// 时刻只有 `app.state` 会改，写过的时刻由 `managed_write` 在这次动作结束后才记，调用又是串行的（别的对话的
    /// 请求也排在后面），所以这里一定是这次调用之前的记录——重判要的就是它。
    history: AppHistory,
    /// 这次写动作：谁发来的、向目标投递过东西没有。归 `managed_write` 所有、借给这里：方法返回之后它要按投递过没有
    /// 决定记不记「写过」，那时 `Act` 已经不在了。
    call: &'a WriteCall<'a>,
    deadline: Instant,
}

impl Act<'_> {
    /// 记下这次调用已经向目标投递过东西：后台带 Cmd 的原始点击投出去了，或定向发键已交给系统
    /// （哪怕回读没对上、可能迟到落地）。之后在短抢前台的等待里等完重判不通过，就不能回
    /// `user_interacting` 让插件重发整个调用，那样已投过的点击、打字会再来一遍（见 `yield_after_wait`）。
    /// 无障碍写选区（幂等，重发不会多一次）、投递本身报错什么都没投出去的不算。
    fn mark_delivered(&self) {
        self.call.delivered.set(true);
    }

    /// 动手前最后一刻（`in_foreground` 的 `prepare` 之后、暂扣输入或直接投递之前）看一眼调用方：已经离开、这一步
    /// 还没投递过东西，就放弃（`WriteCall::abandon`）。
    ///
    /// 不论等没等过都看：等待循环只在还忙的那几轮看，最后一轮回「不忙」的同时调用方离开它看不到；没等过时，准备工作
    /// （提起目标窗口这类 AX 调用，单次最长 1 秒）同样要花时间。排在截止检查之前：调用方已经不收了，回 `timeout`
    /// 也没人看，还会作废编号表。
    fn give_up_if_caller_left(&self) -> Result<(), RpcError> {
        if self.call.caller_left_undelivered() {
            return Err(self.call.abandon("before delivering"));
        }
        Ok(())
    }
}

/// 受管调用的三类：让路时的处理不同。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Managed {
    /// `app.state`：停手之后照常读，不判「改过」；读成了由调用方记下读过的时刻。
    State,
    /// `app.find`：停手之后判「改过」。
    Find,
    /// 写动作：停手之后先看被操作的应用开没开着用户的或别的对话的菜单（这个对话自己弹的不算），再判「改过」。
    Write,
}

impl Managed {
    /// 开始前要不要先有辅助功能。读状态与写动作没有它什么都做不了；查找只查小程序自己存的编号表，
    /// 不碰应用，照旧不要求。
    fn needs_accessibility(self) -> bool {
        self != Managed::Find
    }
}

/// 短抢前台（或目标本来就在前台时直接做）之后要写进回报的两项。
struct Foregrounded {
    /// 抢过前台才有：目标占着前台的时长。
    held_ms: Option<u64>,
    /// 动作前真的等过用户停下才有：短抢前台之前，或目标已在前台时动真实光标的动作之前
    /// （见 `wait_for_user`）。
    waited_ms: Option<u64>,
}

impl Foregrounded {
    /// 并进回报：回报里已有的时长与这次的累加。
    fn apply(self, report: &mut ActionReport) {
        add_ms(&mut report.foreground_held_ms, self.held_ms);
        add_ms(&mut report.waited_ms, self.waited_ms);
    }
}

/// 把一段时长加到回报字段上；两边都没有就还是没有。
fn add_ms(total: &mut Option<u64>, more: Option<u64>) {
    if let Some(more) = more {
        *total = Some(total.unwrap_or(0) + more);
    }
}

/// `app.click` 的连点次数与指定的路。
#[derive(Clone, Copy)]
struct Click {
    count: u32,
    via: Option<ClickVia>,
}

/// 原始点击走哪条路（见 `Service::raw_click`）。
#[derive(Clone, Copy)]
enum RawRoute {
    /// 直接短抢前台点（`via=foreground`）。
    Foreground,
    /// 前台直接点 → 后台带 Cmd 点 → 短抢前台点；`check_caret` 为真时点完看插入点。
    Layered { check_caret: bool },
}

/// 文本框的种类（见 `Service::text_kind`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextKind {
    /// 原生文本框：AX 定位插入点可靠（原型实测：TextKit 1、TextKit 2、TextEdit 都是 3/3）。
    Native,
    /// 网页里的输入框（或 Chromium 内核应用的文本框）：AX 换算不了，走原始点击。
    Web,
}

/// 打字第 1 条路（AX）的结果。
enum AxTyping {
    /// 写了：核对过没过看回报的 `confirmed`。
    Done(ActionReport),
    /// 两条写路径都不被接受，带最后试过的那条。
    Refused(ActionMethod),
}

/// 换路前再读一次看到的情况。
enum Landing {
    /// 这次的字已经落下了。
    Took,
    /// 值动过但核对不上：不能再发一遍，如实报未确认。
    Moved,
    /// 一个字都没落下：可以换下一条路。
    Nothing,
}

/// 暂扣开不起来时的错误：缺输入监控照实报，其余按系统错误。
fn hold_error(error: SystemError) -> RpcError {
    match error {
        SystemError::PermissionMissing(kind) => permission_missing(kind),
        error => system_error(error),
    }
}

/// 睡到 `until`，但不睡过 `deadline`。
fn nap_until(until: Instant, deadline: Instant) {
    let until = until.min(deadline);
    std::thread::sleep(until.saturating_duration_since(Instant::now()));
}

/// 矩形的中心点。
fn frame_center(frame: &Rect) -> Point {
    Point {
        x: frame.x + frame.width / 2.0,
        y: frame.y + frame.height / 2.0,
    }
}

/// 点在不在矩形里（闭区间，与 `screen_point` 同一判据）。窗口用屏幕坐标，编号表里的元素用窗口内坐标。
fn contains_point(window: &Rect, point: Point) -> bool {
    point.x >= window.x
        && point.y >= window.y
        && point.x <= window.x + window.width
        && point.y <= window.y + window.height
}

/// 元素上层有没有 `AXWebArea`：网页里的文字。往上最多看 `MAX_TEXT_ANCESTORS` 层，到窗口为止。
/// 读不到父节点或属性就停：判断不了按「不是网页」算，走原生文本框那条路（它失败了照样会退原始点击）。
fn inside_web_area<N: AxNode>(node: &N) -> bool {
    let mut current = node.parent();
    for _ in 0..MAX_TEXT_ANCESTORS {
        let Some(parent) = current else {
            return false;
        };
        match parent.info() {
            Ok(info) if info.role == WEB_AREA_ROLE => return true,
            Ok(info) if info.role == "AXWindow" => return false,
            Ok(_) => {}
            Err(_) => return false,
        }
        current = parent.parent();
    }
    false
}

/// 文字按 UTF-16 码元切开，每个字带它的起点：AX 的字符位置用的就是 UTF-16 码元。
fn utf16_chars(text: &str) -> Vec<(usize, char)> {
    let mut offset = 0;
    text.chars()
        .map(|character| {
            let start = offset;
            offset += character.len_utf16();
            (start, character)
        })
        .collect()
}

/// `index`（UTF-16 码元）落在第几个字上；落在末尾之后算最后一个字。没有字为 `None`。
fn char_at(chars: &[(usize, char)], index: usize) -> Option<usize> {
    if chars.is_empty() {
        return None;
    }
    let position = chars
        .iter()
        .rposition(|(start, _)| *start <= index)
        .unwrap_or(0);
    Some(position)
}

/// 三击选中的那一段：`index` 所在的行（段落），连同结尾的换行，与系统三击一致。
fn paragraph_range(text: &str, index: usize) -> TextRange {
    let chars = utf16_chars(text);
    let Some(at) = char_at(&chars, index) else {
        return TextRange {
            location: 0,
            length: 0,
        };
    };
    let is_break = |character: char| character == '\n';
    // 点在换行符本身上，算它前面那一段（换行符属于它结尾的那一段）。
    let mut first = at;
    while first > 0 && !is_break(chars[first - 1].1) {
        first -= 1;
    }
    let mut last = at;
    while !is_break(chars[last].1) && last + 1 < chars.len() {
        last += 1;
    }
    let start = chars[first].0;
    let end = chars[last].0 + chars[last].1.len_utf16();
    TextRange {
        location: start,
        length: end - start,
    }
}

/// `app.hover` 走哪条路：元素编号，还是窗口内的坐标。
enum Which {
    Element(u32),
    Point(Point),
}

/// 窗口内坐标 → 屏幕坐标。
///
/// 范围是闭区间 `[0, width] × [0, height]`（与 `hit_test` 同一判据）：右、下边界上的点仍然算
/// 窗口里。出界报 `element_not_actionable`——窗口外的位置不属于这个应用的操作范围。
fn screen_point(window: &Rect, point: Point) -> Result<Point, RpcError> {
    let inside =
        point.x >= 0.0 && point.y >= 0.0 && point.x <= window.width && point.y <= window.height;
    if !inside {
        return Err(business(ErrorCode::ElementNotActionable));
    }
    Ok(Point {
        x: window.x + point.x,
        y: window.y + point.y,
    })
}

/// 合成滚轮的落点：元素露在窗口里的那部分的中点。
///
/// 元素的 frame 与窗口 frame 都是屏幕坐标，先按窗口四条边裁剪再取中点。
///
/// 不能直接用元素自己的几何中心：网页的 `AXWebArea` 这类元素的 frame 是整个文档而不是可视区
/// （实测高 7320 点、起点还在窗口上方 1206 点），中心会算到屏幕外。滚轮按坐标投递，落到屏幕外
/// 就等于什么都没滚，却照样回报成功（实机复验时实测到）。
///
/// 完全没有露在窗口里的元素算操作不了：没有可见部分就没有落点，硬投只会落到压在那儿的
/// 别的应用上。
fn scroll_point(window: &Rect, frame: &Rect) -> Result<Point, RpcError> {
    let left = frame.x.max(window.x);
    let top = frame.y.max(window.y);
    let right = (frame.x + frame.width).min(window.x + window.width);
    let bottom = (frame.y + frame.height).min(window.y + window.height);
    // 边挨着不算有面积，与 `frames_intersect` 同一口径。
    if right <= left || bottom <= top {
        return Err(business(ErrorCode::ElementNotActionable));
    }
    Ok(Point {
        x: (left + right) / 2.0,
        y: (top + bottom) / 2.0,
    })
}

/// 这个元素自己有没有「能滚」的线索：滚动类 AX 动作（`AXScrollUpByPage`、
/// `AXScrollToVisible` 等都以 `AXScroll` 开头）。
///
/// 合成滚轮是按坐标投递的，落到别的元素上照样回报成功，改的却是别的区域。动作列表取自
/// 上一次快照，可能落后于界面，但判错只会退化成报错，不会滚错地方。
fn element_can_scroll(info: &NodeInfo) -> bool {
    info.actions
        .iter()
        .any(|action| action.starts_with("AXScroll"))
}

/// 按编号取元素并核对它还是不是 `app.state` 当时那个（角色相同 + 位置误差不超过 2 点，
/// 不看标题）。
fn target_of<'a, N: AxNode>(
    view: &'a TableView<'a, N>,
    element: u32,
) -> Result<Target<'a, N>, RpcError> {
    let snapshot = view.numbered()?;
    // 编号从 1 起；越界说明调用方给的编号不在这张表里。
    let index = element
        .checked_sub(1)
        .map(|index| index as usize)
        .filter(|index| *index < snapshot.nodes.len())
        .ok_or_else(|| business(ErrorCode::StaleElement))?;
    let expected = snapshot
        .table
        .elements
        .get(index)
        .ok_or_else(|| business(ErrorCode::StaleElement))?;
    let node = &snapshot.nodes[index];
    let info = node.info().map_err(node_error)?;
    if info.role != expected.role || !position_matches(snapshot.origin, expected, info.frame) {
        return Err(business(ErrorCode::StaleElement));
    }
    Ok(Target { node, info })
}

/// 位置核对：把表里的窗口内坐标加上当时的窗口原点，换回屏幕坐标再与现在的位置比。
/// 任一侧读不到位置就不比位置（只比角色）：位置未知不该让所有动作都过期。
fn position_matches(origin: Option<(f64, f64)>, expected: &Element, now: Option<Rect>) -> bool {
    let (Some(origin), Some(expected), Some(now)) = (origin, expected.frame, now) else {
        return true;
    };
    (now.x - expected.x - origin.0).abs() <= ACTION_FRAME_TOLERANCE
        && (now.y - expected.y - origin.1).abs() <= ACTION_FRAME_TOLERANCE
}

/// 不能拿来当「点一下」的动作：滚动类、弹菜单类，以及几个「会做别的事」的动作。
///
/// 分页与逐行滚动都是「滚」，不是「点」：分页的四个人在真机上还会假失败（`AXScrollUpByPage`
/// 返回 -25205）并把滚动条值重置成 0；逐行的那四个访达没报过，但语义相同，一并拦住。
/// `AXShowMenu` 是「弹出菜单」（访达侧栏的 `AXOutline` 只报这一个动作），明确不做弹菜单。
///
/// 后补的几个：
/// - `RAISE_ACTION`（`AXRaise`）会做两件「点一下」不该做的事：把最小化窗口恢复到屏幕上，
///   并把应用内部记的主窗口（`AXMain`）改成它。实测它**不切前台**（跨应用执行也一样），
///   但按编号点的前提是「完全不碰焦点」，改主窗口就已经破了，恢复最小化窗口更是把屏幕动了。
///   窗口根节点不进编号表，所以只有挂在窗口子树里的抽屉、附属面板才带得到它，
///   概率低但破的是自己的前提；
/// - `AXScrollToVisible` 只把元素滚进视野，与已堵的滚动类同一性质：点了却滚了，还报成功；
/// - `AXConfirm` 语义是「确认这个值」（回车 / 提交）。访达里它排在 `AXOpen`、`AXShowMenu`
///   之后选不中，但某个应用把它排到第一位，点一下输入框就变成提交表单；
/// - `AXShowDefaultUI` / `AXShowAlternateUI` 只切换鼠标移上去时的那套备用界面，不选中也不打开。原生列表的每一行
///   （`AXRow`）都只报这两个：实测执行后回成功、行没被选中，拿它当点击就是「报已确认、什么都没发生」。
///
/// 没有排除 `AXIncrement` / `AXDecrement`：滑块与步进器的动作列表常常只有这两个，而步进器上
/// 「增量」恰好就是「点一下箭头」的正确语义，一律堵会把步进器弄成点不了。按角色分别处理
/// 属新的取舍，等真机上真遇到再定。
///
/// **局限**：这是列举式的黑名单，将来发现别的动作在某个应用上有害，必须补进来，
/// 否则它会因为排在前面而被选中（见 `primary_action`）。
const CLICK_EXCLUDED_ACTIONS: [&str; 14] = [
    "AXScrollUpByPage",
    "AXScrollDownByPage",
    "AXScrollLeftByPage",
    "AXScrollRightByPage",
    "AXScrollUpByLine",
    "AXScrollDownByLine",
    "AXScrollLeftByLine",
    "AXScrollRightByLine",
    "AXShowMenu",
    RAISE_ACTION,
    "AXScrollToVisible",
    "AXConfirm",
    "AXShowDefaultUI",
    "AXShowAlternateUI",
];

/// 这个动作能不能拿来当「点一下」的主动作。
fn is_click_action(action: &str) -> bool {
    !CLICK_EXCLUDED_ACTIONS.contains(&action)
}

/// 元素的主动作：优先 `AXPress`；没有它时退回动作列表里第一个不是滚动、也不是弹菜单的动作。
///
/// 为什么不能只认 `AXPress`（真机依据，写清免得以后被当成随手定的）：访达窗口里 100 个元素
/// 只有 9 个动作列表带 `AXPress`，全是工具栏的 `AXButton` 与 `AXDisclosureTriangle`；侧栏的 `AXCell`
/// 只报 `AXOpen`，执行它就能切换目录。文件列表的 `AXRow` 只报悬停用的两个动作（见 `CLICK_EXCLUDED_ACTIONS`），
/// 挑不出主动作，走原始点击。
///
/// 为什么用黑名单而不是「只认若干动作」的白名单：白名单要把所有算点击的
/// 动作名穷举完，而各应用报的动作名并不统一（`AXPress`、`AXOpen`……），
/// 漏一个就是一类元素点不了；黑名单只要拦住已知有害的那几个。**局限**：黑名单是列举式的，
/// 将来发现别的动作在某个应用上有害（点了出错或做了别的事），必须补进 `CLICK_EXCLUDED_ACTIONS`，
/// 否则它会因为排在前面而被选中。
///
/// 滚动必须排除：`AXScrollArea` 的动作列表以 `AXScrollUpByPage` 打头，这个动作在真机上会
/// 假失败（返回 -25205）并把滚动条的值重置成 0，之后再按条滚就滚不动。模型说「点一下这个列表」，
/// 结果滚了页，还可能把滚动位置弄坏。滚动区里全是滚动动作，于是这里返回 `None`，
/// 调用方照旧报 `action_unsupported`。要滚动应当用 `app.scroll`，要执行别的动作应当用
/// `app.performAction` 明确指定。
///
/// 弹菜单同样排除：访达侧栏的 `AXOutline` 只报 `AXShowMenu`，选了它就会在侧栏上弹出一个
/// 菜单（明确不做弹菜单）。这类元素点不了，符合「点一下」的语义边界。
fn primary_action(info: &NodeInfo) -> Option<&str> {
    if info.actions.iter().any(|action| action == PRIMARY_ACTION) {
        return Some(PRIMARY_ACTION);
    }
    info.actions
        .iter()
        .map(String::as_str)
        .find(|action| is_click_action(action))
}

/// 滚几步：`amount` 是步数（每步为可滚范围的 1/10），默认 1 步；四舍五入到整步、至少一步。
/// 超过 `MAX_SCROLL_STEPS` 报参数错误，不静默截断：截断之后回报里看不出「只滚了一半」，
/// 模型会以为已经滚到自己说的位置。取整与上限无依据。
fn scroll_steps(amount: Option<f64>) -> Result<usize, RpcError> {
    let steps = amount.unwrap_or(1.0);
    if !steps.is_finite() || steps <= 0.0 {
        return Err(RpcError::invalid_params("amount must be positive"));
    }
    let steps = (steps.round() as usize).max(1);
    if steps > MAX_SCROLL_STEPS {
        // 带上限值：模型据此改小再试，不必猜服务器为什么拒绝。
        return Err(RpcError::invalid_params(&format!(
            "amount must be at most {MAX_SCROLL_STEPS}"
        )));
    }
    Ok(steps)
}

/// 写这个方向滚动条的结果。
///
/// 「走不通」要与其它错误分开：滚动条写不了不代表这个动作做不成（用合成滚轮能做到），
/// 由 `scroll` 决定是报 `needs_foreground` 还是退滚轮。以前这里直接抛 `needs_foreground`，
/// 退路就被堵死了。
enum BarScroll {
    /// 写了条（或已经到头没写）：位置变了没有、回读到的值。
    Written(bool, Option<String>),
    /// 这个元素没有可写的滚动条：找不到、位置读不出、或写不进去。
    Unavailable,
}

/// 写这个方向滚动条的数值位置。
///
/// 返回「位置真的变了没有」与回读到的值；找不到对应方向的滚动条、读不出当前位置、
/// 写不进去，都回 `Unavailable`，交给调用方决定下一步。
fn scroll_by_bar<N: AxNode>(
    node: &N,
    direction: ScrollDirection,
    steps: usize,
    deadline: Instant,
) -> Result<BarScroll, RpcError> {
    check_deadline(deadline)?;
    let Some((bar, before, before_text)) = find_scroll_bar(node, direction) else {
        return Ok(BarScroll::Unavailable);
    };
    let delta = SCROLL_STEP_POSITION * steps as f64;
    let target = match direction {
        ScrollDirection::Down | ScrollDirection::Right => (before + delta).clamp(0.0, 1.0),
        ScrollDirection::Up | ScrollDirection::Left => (before - delta).clamp(0.0, 1.0),
    };
    // 差一个浮点误差也算到边界（见 `SCROLL_POSITION_EPSILON`）：不然「还差 1e-16 到一个」
    // 会被当成还能滚，写进去之后值变了、报成功，内容却没动。
    if (target - before).abs() <= SCROLL_POSITION_EPSILON {
        // 已经到头：再写同一个位置没有意义，按「没变化」回（与「到边界不是错误」一致）。
        // 这里回的是动作前刚读到的当前值：没有写，也就没有「动作后的值」。
        return Ok(BarScroll::Written(false, Some(before_text)));
    }
    if let Err(error) = bar.set_scroll_position(target) {
        log::info!("scroll bar position is not writable: {error:?}");
        return Ok(BarScroll::Unavailable);
    }
    // 写完必须等一等再读。立刻读回拿到的是刚写进去的数值，系统随后才把实际位置同步回来：
    // 真机上访达会先把 AXValue 改成写入值，内容却一动不动，于是每一次空动作都被报成滚成功。
    let remaining = deadline.saturating_duration_since(Instant::now());
    std::thread::sleep(ACTION_SETTLE.min(remaining));
    check_deadline(deadline)?;
    // 读不到就返回 `None`：`value_after` 是「动作后回读到的值」，拿动作前的旧值顶上，
    // 模型会把它当成新值。
    let after = bar.info().ok().and_then(|info| info.value);
    // 按数字比「动了没有」：值是浮点数，同一个位置读回来的写法可能不同（`1` 与 `1.0`）。
    // 回读值也要按同一个范围校验：NaN 与任何数都不相等，不拦住就会恒报「动了」；
    // 不在 [0, 1] 里的值说明它根本不是滚动位置，不能据此说滚动生效。
    let moved = after
        .as_deref()
        .and_then(scroll_position)
        .is_some_and(|after| after != before);
    Ok(BarScroll::Written(moved, after))
}

/// 在元素的直接子节点里找这个方向的滚动条，返回（滚动条、当前位置、位置原文）。
///
/// 只看直接子节点：AX 的滚动区域把滚动条作为自己的子元素。位置读不成数字、不是有限值、
/// 或不在 `0.0`～`1.0` 里，都当这根条不存在，接着找下一根（见 `scroll_position`）：
/// 没有可信的起点就不知道该往哪儿写。
fn find_scroll_bar<N: AxNode>(node: &N, direction: ScrollDirection) -> Option<(N, f64, String)> {
    let axis = match direction {
        ScrollDirection::Up | ScrollDirection::Down => BarAxis::Vertical,
        ScrollDirection::Left | ScrollDirection::Right => BarAxis::Horizontal,
    };
    for child in node.children().ok()? {
        let Ok(info) = child.info() else {
            continue;
        };
        if !is_scroll_bar(&info, axis) {
            continue;
        }
        let Some(raw) = info.value else { continue };
        let Some(position) = scroll_position(&raw) else {
            continue;
        };
        return Some((child, position, raw));
    }
    None
}

/// 把滚动条回读到的位置解析成可用的 `0.0`～`1.0` 比例值。
///
/// 两条都必须满足：
/// - **有限**：`"NaN".parse::<f64>()` 会成功，而 NaN 与任何数都不相等，
///   拿它比较「动了没有」会恒为真；`inf` 同样没法当位置用。
/// - **在 `[0.0, 1.0]` 里**：有的应用把滚动条的 AXValue 报成文档单位（如 5000），
///   拿它加减一步再夹到 1.0，一次就跳到底，还会核对通过。这样的条只能当「不存在」。
fn scroll_position(raw: &str) -> Option<f64> {
    let position = raw.trim().parse::<f64>().ok()?;
    (position.is_finite() && (0.0..=1.0).contains(&position)).then_some(position)
}

/// 滚动条的两根轴。竖直条管上下、水平条管左右。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum BarAxis {
    Vertical,
    Horizontal,
}

/// 这个子节点是不是要找的那个方向的滚动条。
///
/// 先看角色与子角色：明确的 `AXVerticalScrollBar` / `AXHorizontalScrollBar`（报在子角色上或直接
/// 报在角色上都算）一律采信，**不看几何**——有子角色的应用行为一个字节都不变。
///
/// 再退回几何：访达把滚动条报成 `role = "AXScrollBar"`、`subrole = null`，光看角色分不出方向，
/// 只能按形状判（`h > w` 竖直、`w > h` 水平）。宽高相等或读不到 `frame` 时几何给不出方向，
/// 按「这根不是可用的滚动条」跳过——猜错方向会写到另一根轴上，比找不到更糟。
fn is_scroll_bar(info: &NodeInfo, axis: BarAxis) -> bool {
    let named = match axis {
        BarAxis::Vertical => VERTICAL_SCROLL_BAR,
        BarAxis::Horizontal => HORIZONTAL_SCROLL_BAR,
    };
    if info.subrole.as_deref() == Some(named) || info.role == named {
        return true;
    }
    if info.role != SCROLL_BAR {
        return false;
    }
    let Some(frame) = info.frame else {
        return false;
    };
    match axis {
        BarAxis::Vertical => frame.height > frame.width,
        BarAxis::Horizontal => frame.width > frame.height,
    }
}

/// 安全输入框：角色或子角色是 `AXSecureTextField`（硬拒绝，不像已有内容那样给了允许就能覆盖）。
fn is_secure(info: &NodeInfo) -> bool {
    info.role == SECURE_TEXT_FIELD || info.subrole.as_deref() == Some(SECURE_TEXT_FIELD)
}

/// 元素已有内容（覆盖它要显式允许）。
fn has_content(info: &NodeInfo) -> bool {
    info.value.as_deref().is_some_and(|value| !value.is_empty())
}

/// 认不出的键名时说明里列出的写法。模型给 `Enter`、`F5` 被拒后只看到一个错误码，
/// 只能乱猜；列出来它才知道该怎么改。清单要与 `parse_key` 认的名字一致。
const KEY_NAMES_HINT: &str = "use one printable ASCII character or one of return, tab, escape, \
     delete, space, left, right, up, down (enter, esc and backspace also work)";

/// 认不出的修饰键时说明里列出的写法，同 `KEY_NAMES_HINT`，清单要与 `parse_modifiers` 一致。
const MODIFIERS_HINT: &str = "use cmd, shift, alt or ctrl (command, option and control also work)";

/// `app.pressKey` 认的键名：清单里的名字，或者单个可打印 ASCII 字符。
///
/// 只收可打印 ASCII：别的字符（中文、emoji、组合字符）没法用一个键位发出去，
/// 猜一个键位发出去比报错更糟。空格是唯一例外——它是可打印字符，却不在
/// `is_ascii_graphic` 里，文档又写了「单个可打印 ASCII 字符」，所以单收一个 `" "`
/// 按 `space` 键发，省得模型自己猜出要改写 `"space"`。
///
/// 名字不分大小写，并认 `enter`→`return`、`esc`→`escape`、`backspace`→`delete` 三个别名
/// （模型常照别的工具的写法给 `Enter`）。单个字符除外：小写 `a` 是字符键、`A` 是
/// shift+a，这两个在 `Char` 里用大小写区分。认不出的报参数错误，说明里带上它与能用的写法，
/// 仍然不猜、不退成别的键（以前一律报不支持）。别名清单无外部依据。
fn parse_key(key: &str) -> Result<KeyName, RpcError> {
    let mut chars = key.chars();
    if let (Some(character), None) = (chars.next(), chars.next()) {
        return match character {
            // 单个空格字符与 `"space"` 是同一次按键（`is_ascii_graphic` 不含空格）。
            ' ' => Ok(KeyName::Space),
            character if character.is_ascii_graphic() => Ok(KeyName::Char(character)),
            _ => Err(unknown_key(key)),
        };
    }
    // 只按 ASCII 归一：键名都是 ASCII，按 Unicode 归一会把别的字符（如开尔文符号）折成字母。
    let named = match key.to_ascii_lowercase().as_str() {
        "return" | "enter" => KeyName::Return,
        "tab" => KeyName::Tab,
        "escape" | "esc" => KeyName::Escape,
        // macOS 的 Delete 键就是退格键。
        "delete" | "backspace" => KeyName::Delete,
        "space" => KeyName::Space,
        "left" => KeyName::Left,
        "right" => KeyName::Right,
        "up" => KeyName::Up,
        "down" => KeyName::Down,
        _ => return Err(unknown_key(key)),
    };
    Ok(named)
}

/// 认不出的键名：参数错误，说明里带上它与能用的写法。
fn unknown_key(key: &str) -> RpcError {
    RpcError::invalid_params(&format!("unknown key {}: {KEY_NAMES_HINT}", echo(key)))
}

/// 认不出的键名、修饰键在说明里的回显：先按协议的 `truncate_value` 截断，再加引号转义。
/// 值是模型给的：不截断，几 KB 的串会原样回进上下文；不转义，换行能伪造出新的一行。
fn echo(value: &str) -> String {
    format!("{:?}", truncate_value(value))
}

/// 修饰键：认 `cmd` / `shift` / `alt` / `ctrl`，不分大小写，另认 `command`→`cmd`、`option`→`alt`、
/// `control`→`ctrl` 三个别名（无外部依据），顺序按调用方给的保留。认不出的报参数错误，
/// 说明里带上第一个认不出的与能用的写法。
fn parse_modifiers(modifiers: &[String]) -> Result<Vec<KeyModifier>, RpcError> {
    modifiers
        .iter()
        .map(|modifier| match modifier.to_ascii_lowercase().as_str() {
            "cmd" | "command" => Ok(KeyModifier::Cmd),
            "shift" => Ok(KeyModifier::Shift),
            "alt" | "option" => Ok(KeyModifier::Alt),
            "ctrl" | "control" => Ok(KeyModifier::Ctrl),
            _ => Err(RpcError::invalid_params(&format!(
                "unknown modifier {}: {MODIFIERS_HINT}",
                echo(modifier)
            ))),
        })
        .collect()
}

/// 在菜单的一层节点里按标题找一个。
///
/// 读不到标题的节点（元素失效、应用忙）当作不匹配：认不出它是不是路径上的那一项，
/// 就不能按它。整层的读取本身失败由调用方按 AX 错误处理。
fn find_titled<N: AxNode>(nodes: Vec<N>, title: &str) -> Option<N> {
    nodes.into_iter().find(|node| {
        node.info()
            .ok()
            .and_then(|info| info.title)
            .is_some_and(|node_title| node_title == title)
    })
}

/// 菜单项的下一层可查找的节点。
///
/// 真实层级是「菜单栏项 → `AXMenu`（没有标题）→ 菜单项」，路径里不写那层 `AXMenu`：
/// 往下展开时穿透它。子菜单（菜单项再挂一层）同样是这个形状，所以递归地往下走一层就够。
fn submenu_contents<N: AxNode>(node: &N) -> Result<Vec<N>, AxError> {
    let children = node.children()?;
    let menu = children.iter().find(|child| {
        child
            .info()
            .ok()
            .is_some_and(|info| info.role == MENU_CONTAINER)
    });
    match menu {
        Some(menu) => menu.children(),
        None => Ok(children),
    }
}

/// `view.stream` 写一行结果；写不出去（客户端断开）返回 false。
fn send_line(sink: &mut dyn ViewSink, id: &Value, line: ViewStreamLine) -> bool {
    match serde_json::to_value(line) {
        Ok(result) => sink.send(&encode(Response::success(id.clone(), result))),
        // 帧、配置都是协议里的简单结构，序列化不会失败；万一失败当作这一路走不下去。
        Err(error) => {
            log::warn!("view.stream: cannot encode a line: {error}");
            false
        }
    }
}

/// `view.stream` 写一行错误（之后结束这一路）。
fn send_failure(sink: &mut dyn ViewSink, id: &Value, error: RpcError) {
    let _ = sink.send(&encode(Response::failure(id.clone(), error)));
}

/// 真实屏幕上光标的跟随线程：有光标时每 `Limits::cursor_follow_poll` 把全部光标过一遍，各自看自己的目标窗口，
/// 把光标窗口摆成该有的样子（`follow_one`）。几个对话的光标共用这一个线程，各管各的：
///
/// - 发 `cursor.show` 的进程不在了（FtAi 崩溃、被强退，发不出 `cursor.hide`）：收回它名下的光标；
/// - 目标窗口关掉：收回这一个，不再盯它（之后这个对话的 `cursor.show` 重新建）；
/// - 最小化、不在当前桌面：先藏起；回来后按原来的落点再显示。全部光标都藏着时没有位置与层级要跟，放慢到
///   `Limits::cursor_hidden_poll` 只等它们回来；
/// - 窗口被挪动、被抬到光标前面（用户点了它、短抢前台）：重新放到目标的上一层，不等下一次动作；
/// - 静止满 `cursor_idle_fade` 降透明度，各按各的最近一次动作算，下一次这个对话的 `cursor.show` 恢复。
///
/// 每个光标每一轮只查它的目标窗口（`window_state`）与紧贴目标前面的那一个（`window_above`），不枚举屏幕上的全部
/// 窗口：线程拿着光标锁查，`cursor.show` / `cursor.hide` 最多等它一轮查询。只在样子真的要变时才交给平台层：平台层每改
/// 一次都会动光标窗口，没变化时什么都不做。一个光标都没有了（`cursor.hide` 之后、都被收回）或服务要退出时线程结束。
fn follow_cursor<S: System>(
    system: &S,
    cursor: &Mutex<CursorState>,
    limits: &Limits,
    shutdown: &AtomicBool,
) {
    // 平台层显示失败只记第一次：每 `poll` 一次，不去重会刷满日志。
    let mut warned = false;
    let mut poll = limits.cursor_follow_poll;
    loop {
        std::thread::sleep(poll);
        let mut state = cursor.lock().unwrap_or_else(|e| e.into_inner());
        if shutdown.load(Ordering::SeqCst) {
            state.following = false;
            return;
        }
        let slots: Vec<CursorSlot> = state.targets.keys().copied().collect();
        let mut any_on_screen = false;
        for slot in slots {
            any_on_screen |= follow_one(system, &mut state, slot, limits, &mut warned);
        }
        if state.cursors.is_empty() {
            state.following = false;
            return;
        }
        // 有一个光标在屏幕上就按跟随的间隔查；全都藏着才放慢。只有一个光标时与它自己的快慢一样。
        poll = if any_on_screen {
            limits.cursor_follow_poll
        } else {
            limits.cursor_hidden_poll
        };
    }
}

/// 跟随线程照看 `slot` 号光标一轮。返回它的目标窗口此刻在不在屏幕上（要跟它的位置与层级）；藏着、已收回为假。
fn follow_one<S: System>(
    system: &S,
    state: &mut CursorState,
    slot: CursorSlot,
    limits: &Limits,
    warned: &mut bool,
) -> bool {
    let Some(target) = state.targets.get(&slot) else {
        return false;
    };
    let window = system
        .process_alive(target.owner)
        .then(|| system.window_state(target.window_id))
        .flatten();
    let Some(window) = window else {
        // 调用方没了，或目标窗口关了：这个光标没人会再收回，也没有窗口可贴，只收回这一个，别的对话的照旧。
        let conversation = target.conversation.clone();
        state.cursors.hide(&conversation);
        state.targets.remove(&slot);
        system.hide_cursor_overlay(slot);
        return false;
    };
    let Some(target) = state.targets.get_mut(&slot) else {
        return false;
    };
    if !cursor_visible(Some(&window)) {
        if target.shown.take().is_some() {
            system.hide_cursor_overlay(slot);
        }
        return false;
    }
    let wanted = CursorOverlay {
        at: cursor_screen_point(window.frame, target.local),
        above: target.window_id,
        opacity: cursor_opacity(target.moved_at.elapsed(), limits.cursor_idle_fade),
        pulse: false,
    };
    // 紧贴的样子只有一种：光标窗口正排在目标前面一个。目标被别的窗口盖住时光标跟着被盖住，正是想要的，不用动；
    // 目标被抬到光标前面、平台层没有这个光标窗口（刚被藏过）时要重新摆。
    //
    // 平台层只列出全部光标窗口、不说哪个是几号，所以这里认「紧贴在目标前面的是一个光标窗口」：一个窗口只留一个
    // 光标，贴在目标前面的光标窗口就是这一个。别的光标被挤得一时错位、正好排到这里时会多认一轮，那个光标这一轮
    // 自己会摆回去，下一轮这里就看得出来。
    let attached = || {
        system
            .window_above(target.window_id)
            .is_some_and(|above| system.cursor_windows().contains(&above))
    };
    if target.shown == Some(wanted) && attached() {
        return true;
    }
    match system.show_cursor_overlay(slot, wanted) {
        Ok(()) => target.shown = Some(wanted),
        Err(error) => {
            if !*warned {
                log::warn!(
                    "cursor overlay could not follow window {}: {error:?}",
                    target.window_id
                );
                *warned = true;
            }
            target.shown = None;
        }
    }
    true
}

/// 屏幕坐标换成窗口内坐标（相对窗口左上角，单位点）：动作回报的落点按它给。
fn window_local(window: &Rect, screen: Point) -> Point {
    Point {
        x: screen.x - window.x,
        y: screen.y - window.y,
    }
}

/// 给动作回报补上落点。落点只给插件算光标，`render_action` 不输出它（模型看到的回报不变）。
fn with_landing(mut report: ActionReport, landing: Point) -> ActionReport {
    report.landing = Some(landing);
    report
}

/// 组装动作回报：值来自对方应用，按 `MAX_VALUE_CHARS` 截断（与 `app.state` 一致）。
/// 带 Cmd 点击可能改选区的角色：文本类（文本框、文本区、组合框，以及文字，
/// 列表行里点到的常是一段文字）与列表类（列表、表格、大纲、行、单元格、分栏浏览器）。只看点中元素自己的角色，
/// 节点接口取不到上级。
const SELECTION_ROLES: [&str; 10] = [
    "AXTextField",
    "AXTextArea",
    "AXComboBox",
    "AXStaticText",
    "AXList",
    "AXTable",
    "AXOutline",
    "AXRow",
    "AXCell",
    "AXBrowser",
];

/// 带 Cmd 点这个元素可能改选区。读不到它的信息时当作可能：说不清时宁可多提醒一句。
fn may_change_selection<N: AxNode>(node: &N) -> bool {
    node.info()
        .map_or(true, |info| SELECTION_ROLES.contains(&info.role.as_str()))
}

fn action_report(
    method: ActionMethod,
    confirmed: bool,
    value_after: Option<String>,
) -> ActionReport {
    ActionReport {
        method,
        confirmed,
        value_after: value_after.map(|value| truncate_value(&value)),
        // 后台投递、短抢前台相关的几项由调用方按动作实际走的路由补上，缺省就是「没发生」。
        press_carried_command: false,
        command_may_change_selection: None,
        foreground_held_ms: None,
        waited_ms: None,
        menu_closed: false,
        focus_stolen: None,
        // 画中画的落点：点击、悬停、拖拽、滚动由各自的方法按实际落下的位置补上，其余动作没有。
        landing: None,
    }
}

/// 读目标元素失败：失效的元素（含读不出属性的）一律按编号过期报，让模型重读状态。
fn node_error(error: AxError) -> RpcError {
    match error {
        AxError::Timeout => business(ErrorCode::Timeout),
        AxError::NotTrusted => permission_missing(PermissionKind::Accessibility),
        AxError::Invalid | AxError::Other(_) => business(ErrorCode::StaleElement),
    }
}

/// 执行 AX 动作回超时（`kAXErrorCannotComplete`）：动作消息已经送到应用，应用还在处理它，按做了处理。
/// AX 动作是同步的，应用把动作做完才回：最小化按钮要等最小化动画做完（实测
/// 自建窗口约 560 毫秒，企业微信超过了 1 秒上限），弹模态对话框的按钮、菜单项要等对话框关掉。超时时
/// 窗口照样最小化、对话框照样弹出，报 `timeout` 会让模型以为没做成、再做一遍。应用真卡死时消息排在它的
/// 队列里，缓过来照样会做；之后的回读核对读不到就是「没确认」，不算错误。
fn answered_late(outcome: Result<(), AxError>) -> Result<(), AxError> {
    match outcome {
        Err(AxError::Timeout) => {
            log::info!(
                "the app did not answer the AX action in time; it was delivered and is still being handled"
            );
            Ok(())
        }
        other => other,
    }
}

/// 执行动作失败。系统拒绝做这个动作时按「不支持」报（对模型是可操作的信息：换条路走）；
/// 元素失效与超时照常分开报。归类无依据。现在唯一的调用方 `press`
/// 先经 `answered_late` 把超时当成做了，超时那一支到不了；留着是给以后不经它的调用方。
fn ax_action_error(error: AxError) -> RpcError {
    match error {
        AxError::Timeout => business(ErrorCode::Timeout),
        AxError::NotTrusted => permission_missing(PermissionKind::Accessibility),
        AxError::Invalid => business(ErrorCode::StaleElement),
        AxError::Other(code) => {
            log::info!("AX action failed: {code}");
            business(ErrorCode::ActionUnsupported)
        }
    }
}

/// 菜单栏相关 AX 调用失败。
///
/// 与 `ax_action_error` 的差别在「元素失效」：菜单这里没有编号表，报 `stale_element`
/// （要求重新读状态）会把模型引到重读编号上。取不到菜单栏、菜单树读到一半没了，
/// 对调用方都是「这条菜单路径现在走不通」，与「路径不存在」一样归到 `action_unsupported`。
/// 超时与缺权限照常分开报——这两类调用方该区别对待。归类无依据。
fn menu_ax_error(error: AxError) -> RpcError {
    match error {
        AxError::Timeout => business(ErrorCode::Timeout),
        AxError::NotTrusted => permission_missing(PermissionKind::Accessibility),
        AxError::Invalid | AxError::Other(_) => business(ErrorCode::ActionUnsupported),
    }
}

/// 取菜单栏失败（`menu_bar_root`）。
///
/// 应用没有菜单栏、在这期间退出，都归到 `action_unsupported`：与「路径不存在」同一类信号。
/// 缺权限与超时照常分开报。归类无依据（只定了「路径不存在」怎么报）。
fn menu_system_error(error: SystemError) -> RpcError {
    match error {
        SystemError::Ax(error) => menu_ax_error(error),
        SystemError::PermissionMissing(kind) => permission_missing(kind),
        SystemError::AppNotFound => business(ErrorCode::AppNotFound),
        SystemError::WindowUnavailable => business(ErrorCode::ActionUnsupported),
        SystemError::Other(detail) => {
            log::warn!("menu bar unavailable: {detail}");
            business(ErrorCode::ActionUnsupported)
        }
        // 真实光标的动作进行中用户动了鼠标：平台层已经中止（先 Esc 再松开），如实报用户在操作。
        SystemError::UserInterrupted => business(ErrorCode::UserActive),
    }
}

// ---------- 选窗口、错误映射与小工具 ----------

/// 这个对话上次读状态之后有对话对这个应用做过写动作（哪个对话都算：界面是同一个）。从没读过时，只要写过就算。
fn acted_since_read(history: AppHistory) -> bool {
    match (history.wrote, history.state_read) {
        (Some(wrote), Some(read)) => wrote > read,
        (Some(_), None) => true,
        _ => false,
    }
}

/// 指定了窗口号就只认它；没指定取主窗口，没有主窗口时依次退到焦点窗口、没最小化的窗口、第一个。
fn pick_window(windows: &[WindowInfo], wanted: Option<u32>) -> Option<&WindowInfo> {
    if let Some(window_id) = wanted {
        return windows.iter().find(|window| window.window_id == window_id);
    }
    windows
        .iter()
        .find(|window| window.main)
        .or_else(|| windows.iter().find(|window| window.focused))
        .or_else(|| windows.iter().find(|window| !window.minimized))
        .or_else(|| windows.first())
}

fn check_deadline(deadline: Instant) -> Result<(), RpcError> {
    if Instant::now() >= deadline {
        Err(business(ErrorCode::Timeout))
    } else {
        Ok(())
    }
}

/// 用户正在操作被操作的应用，还差 `remaining` 才满 `user_quiet`；或被它开着的菜单挡住，过 `remaining` 再问。
/// `other_conversation`：挡住的是别的对话弹的菜单。
///
/// 向上取整到毫秒、至少 1：差零点几毫秒也报 1，免得调用方睡 0 毫秒、马上又被挡回来。
fn user_interacting(remaining: Duration, other_conversation: bool) -> RpcError {
    let retry_after_ms = remaining.as_micros().div_ceil(1000).max(1);
    RpcError::business(ErrorData {
        retry_after_ms: Some(u64::try_from(retry_after_ms).unwrap_or(u64::MAX)),
        other_conversation,
        ..ErrorData::code(ErrorCode::UserInteracting)
    })
}

fn business(code: ErrorCode) -> RpcError {
    RpcError::business(ErrorData::code(code))
}

/// 窗口正被别的对话占着。`window_id` 是挡住这次请求的那个窗口，宿主据它告诉模型是哪个窗口；不知道是哪个时不带。
fn window_busy(window_id: Option<u32>) -> RpcError {
    RpcError::business(ErrorData {
        window_id,
        ..ErrorData::code(ErrorCode::WindowBusy)
    })
}

fn permission_missing(kind: PermissionKind) -> RpcError {
    RpcError::business(ErrorData {
        code: ErrorCode::PermissionMissing,
        permission: Some(kind),
        reason: None,
        retry_after_ms: None,
        other_conversation: false,
        window_id: None,
    })
}

/// 按键投递失败（只有 `app.pressKey` 走它）。
///
/// 打字那条路的投递失败**不走这里**：`type_text_by_post` 自己记一条 `info!` 之后返回
/// `Ok(None)`，由 `type_text` 收尾报不支持。那边要知道「AX 已经说过做不到」这个前提，
/// 才决定收尾报什么码，这里的映射只看得到投递本身的结果。
///
/// 投递被拒收就是「这个动作现在做不到」，报 `action_unsupported`，模型可以换招；
/// 报 `internal_error` 会让它以为是可以重试的内部故障。权限、超时、应用不在这些
/// 有明确含义的失败照常分开报。
fn post_error(error: SystemError) -> RpcError {
    match error {
        SystemError::Other(detail) => {
            log::warn!("keyboard post failed: {detail}");
            business(ErrorCode::ActionUnsupported)
        }
        error => system_error(error),
    }
}

fn system_error(error: SystemError) -> RpcError {
    match error {
        SystemError::AppNotFound => business(ErrorCode::AppNotFound),
        SystemError::WindowUnavailable => business(ErrorCode::WindowUnavailable),
        SystemError::PermissionMissing(kind) => permission_missing(kind),
        SystemError::Ax(error) => ax_error(error),
        SystemError::Other(detail) => {
            // 说明只进日志：它来自系统调用，不含界面文字，但对调用方没有可分支的意义。
            log::warn!("system call failed: {detail}");
            RpcError::internal_error("system call failed")
        }
        // 真实光标的动作进行中用户动了鼠标：平台层已经中止（先 Esc 再松开），如实报用户在操作。
        SystemError::UserInterrupted => business(ErrorCode::UserActive),
    }
}

/// 回读窗口状态失败时的映射：读不到（应用在这期间退出、窗口匹配不上）按 `window_unavailable`
/// 报——对调用方来说与「窗口不存在」是同一件事，都不是能重试的系统错误。
fn window_state_error(pid: i32, window_id: u32, error: SystemError) -> RpcError {
    match error {
        SystemError::Other(detail) => {
            log::warn!("cannot read window {window_id} of pid {pid}: {detail}");
            business(ErrorCode::WindowUnavailable)
        }
        error => system_error(error),
    }
}

/// 窗口节点读不到时的错误。AX 的返回码不可靠（原型实测），失效与其他失败都按窗口不可用处理。
fn ax_error(error: AxError) -> RpcError {
    match error {
        AxError::NotTrusted => permission_missing(PermissionKind::Accessibility),
        AxError::Timeout => business(ErrorCode::Timeout),
        AxError::Invalid | AxError::Other(_) => business(ErrorCode::WindowUnavailable),
    }
}

/// 截图失败的原因。截不到的各种情况（应用退了、窗口没了、系统没给出图像）都归到窗口不可用。
fn screenshot_error(error: SystemError) -> ErrorData {
    match error {
        SystemError::PermissionMissing(kind) => ErrorData {
            code: ErrorCode::PermissionMissing,
            permission: Some(kind),
            reason: None,
            retry_after_ms: None,
            other_conversation: false,
            window_id: None,
        },
        SystemError::Ax(AxError::Timeout) => ErrorData::code(ErrorCode::Timeout),
        SystemError::Other(detail) => {
            log::warn!("capture failed: {detail}");
            ErrorData::code(ErrorCode::WindowUnavailable)
        }
        _ => ErrorData::code(ErrorCode::WindowUnavailable),
    }
}

/// 截图像素 / 窗口内的点。按宽算；窗口宽度取不到（为 0）时退到按高算。
fn pixels_per_point(width: u32, height: u32, window: &WindowInfo) -> f64 {
    if window.frame.width > 0.0 {
        f64::from(width) / window.frame.width
    } else if window.frame.height > 0.0 {
        f64::from(height) / window.frame.height
    } else {
        1.0
    }
}

#[cfg(test)]
mod tests {
    use super::loggable_bundle;

    #[test]
    fn 日志里的包名截到_128_个字符并转义() {
        let long = format!("{}\ninjected", "a".repeat(200));
        let logged = loggable_bundle(&long);
        assert_eq!(logged, "a".repeat(128));
        assert_eq!(loggable_bundle("com.x\ny"), "com.x\\ny");
    }
}
