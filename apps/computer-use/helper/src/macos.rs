//! macOS 上的真实系统实现：AX、ScreenCaptureKit、NSWorkspace、进程信息。
//! 只有它调系统；纯逻辑都在与平台无关的模块里，用假系统单测。
//!
//! 这一层单测覆盖不到（要真实的权限与真实的应用），由实机验收覆盖。
//!
//! 线程：请求在连接线程上处理，不在主线程。主线程要一直跑 CFRunLoop（见 `run_main_loop_until`）：
//! NSWorkspace 的运行中应用列表、前台应用只在主线程的 run loop 转起来时才更新（Apple 文档），
//! 主线程不转，后台启动的应用就永远「没在运行」。

use crate::config::Limits;
use crate::focus_guard::{FrontApp, PointerOwner, SwitchSignals};
use crate::prompted::{
    self, PROMPTED_ACCESSIBILITY, PROMPTED_INPUT_MONITORING, PROMPTED_SCREEN_RECORDING, PromptFlags,
};
use crate::system::ax_code;
use crate::system::{
    AttachedSheet, AxError, AxNode, CapturedImage, ClipboardItem, ClipboardSnapshot,
    DRAG_STEP_INTERVAL, DRAG_STEPS, InputKind, InstalledApp, KeyModifier, KeyName,
    MENU_WINDOW_LAYER, NodeInfo, RawClick, RawWheel, RunningApp, SHEET_ROLE, System, SystemError,
    TextRange, USER_ACTIVE_SECONDS, WindowAtPoint, classify_hit, innermost_sheet, input_target,
    on_menu_bar, pointer_owner, visible_subset, without_cursor_windows,
};
use core_foundation::array::{CFArray, CFArrayRef};
use core_foundation::attributed_string::CFAttributedString;
use core_foundation::base::{Boolean, CFHash, CFType, CFTypeID, CFTypeRef, TCFType};
use core_foundation::boolean::CFBoolean;
use core_foundation::data::CFData;
use core_foundation::date::CFAbsoluteTimeGetCurrent;
use core_foundation::dictionary::{CFDictionary, CFDictionaryRef};
use core_foundation::number::CFNumber;
use core_foundation::runloop::{
    CFRunLoop, CFRunLoopSource, CFRunLoopSourceRef, CFRunLoopTimer, CFRunLoopTimerRef,
    kCFRunLoopDefaultMode,
};
use core_foundation::string::{CFString, CFStringRef};
use cu_protocol::{
    PermissionKind, PermissionsRequestResult, PermissionsStatus, Point, Rect, WindowInfo,
};
use objc2::rc::{Retained, autoreleasepool};
use objc2::runtime::ProtocolObject;
use objc2::{AllocAnyThread, MainThreadMarker};
use objc2_app_kit::{
    NSApplication, NSApplicationActivationOptions, NSApplicationActivationPolicy, NSPasteboard,
    NSPasteboardItem, NSPasteboardTypeString, NSRunningApplication, NSWorkspace,
};
use objc2_core_graphics::CGImage;
use objc2_foundation::{
    NSArray, NSBundle, NSData, NSError, NSFileManager, NSString, NSURL, NSUserDefaults,
};
use objc2_screen_capture_kit::{
    SCContentFilter, SCScreenshotManager, SCShareableContent, SCStreamConfiguration, SCWindow,
};
use std::cell::RefCell;
use std::collections::{HashMap, VecDeque};
use std::ffi::c_void;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicPtr, Ordering};
use std::sync::{Arc, Mutex, mpsc};
use std::thread;
use std::time::{Duration, Instant};

// ---------- 时长与阈值（标了「无依据」的走查按实测调） ----------

/// 给 Chromium 系应用打开 AX 开关后，等它把网页内容的 AX 树建出来。取原型实测可用的 1.5 秒。
const CHROMIUM_TREE_WAIT: Duration = Duration::from_millis(1_500);
/// 上面几处轮询的间隔。
const POLL: Duration = Duration::from_millis(100);
/// ScreenCaptureKit 列窗口、截一张图各自最多等多久。原型实测截图 137～196 毫秒。无依据。
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(3);
/// JPEG 质量（ImageIO 的 0～1）。
const JPEG_QUALITY: f64 = 0.8;
/// AX 窗口与 CGWindowList 窗口按位置尺寸匹配时允许的误差（点）。无依据。
const FRAME_TOLERANCE: f64 = 1.0;
/// f64 能精确表示的最大整数（2^53）。超过它的整数转成浮点会掉精度。
const TWO_POW_53: f64 = 9_007_199_254_740_992.0;
/// 命中测试后沿祖先链最多往上找几层有动作的元素。无依据（界面层级一般不到十层）。
const MAX_ANCESTORS: usize = 32;
/// 命中测试后沿祖先链最多往上找几层窗口。无依据（从控件到窗口一般不到十层）。
const MAX_WINDOW_ANCESTORS: usize = 32;
/// 窗口这一层的 AX 角色。
const WINDOW_ROLE: &str = "AXWindow";
/// `kCGWindowListOptionIncludingWindow`（`CGWindow.h`）：只取 `relative_to` 指定的那个窗口。
/// 等窗口恢复时每 50 毫秒查一次，用它可以不枚举全系统的窗口。
const CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW: u32 = 1 << 3;
/// 普通窗口的层级（`kCGNormalWindowLevel`）。层级比它低的是桌面一类（访达的桌面窗口），不是操作对象。
const NORMAL_WINDOW_LAYER: i64 = 0;
/// 本进程读到没有屏幕录制时，至少隔多久才再另起子进程查一次最新状态。无依据。
const SCREEN_PROBE_INTERVAL: Duration = Duration::from_secs(2);
/// 查屏幕录制的子进程最多等多久，超时按没授权处理。无依据。
const SCREEN_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// 等子进程退出的轮询间隔（子进程通常几十毫秒就退出）。无依据。
const SCREEN_PROBE_POLL: Duration = Duration::from_millis(10);

// 合成键盘事件的常量（`CGEvent.h` / `CGEventSource.h` / `CGEventTypes.h`）。

/// 一次 `CGEventKeyboardSetUnicodeString` 最多带多少个 UTF-16 单元。
///
/// 上限是 Apple 文档对这类事件的约定（20 个 `UniChar`），代码里拿不到这个宏，只能照抄。
/// **无依据**，实机走查要验证长文本是否整段落进输入框；不够就调小、够了可以试着调大。
const MAX_UNITS_PER_EVENT: usize = 20;
/// 系统事件监听的参数（`CGEventTap.h` / `CGEventTypes.h`），值写死是因为它们只能从 C 常量取。
///
/// **为什么不用空闲计时器判断「用户是否正在操作」**：实机实测，本进程投递的按键同样会刷新
/// `CGEventSourceSecondsSinceLastEventType` 的返回值（停在 12 秒的计数在投一次键后变成 0.01），
/// 换哪个事件源都一样。后果是每投一次键就把自己判成「用户正在操作」，连续动作（「打完字按
/// 回车」）互相挡死，而这道门的本意只是避开真人。改成监听系统事件流、按事件的来源进程号
/// 区分：`CGEventPostToPid` 投的事件根本不进这条流，`CGEventPost` 投的会进但来源是本进程，
/// 两者都不会污染判断。
const CG_EVENT_TAP_SESSION: u32 = 1;
const CG_EVENT_TAP_HEAD: u32 = 0;
const CG_EVENT_TAP_LISTEN_ONLY: u32 = 1;
/// 算作「用户正在操作」的事件类型（`CGEventType`）：鼠标的按下/抬起/移动/拖拽/滚轮，加上
/// 键盘的按下/抬起。
///
/// 键鼠都算：只用鼠标点、不打字也说明用户在用电脑，这与原先空闲计时器覆盖的范围一致。
/// 不区分左右键与其他键——任何一种都算。移动（含拖拽）也算：手在鼠标上划过就够。
const USER_INPUT_EVENT_TYPES: [u32; 13] = [
    1,  // kCGEventLeftMouseDown
    2,  // kCGEventLeftMouseUp
    3,  // kCGEventRightMouseDown
    4,  // kCGEventRightMouseUp
    5,  // kCGEventMouseMoved
    6,  // kCGEventLeftMouseDragged
    7,  // kCGEventRightMouseDragged
    10, // kCGEventKeyDown
    11, // kCGEventKeyUp
    22, // kCGEventScrollWheel
    25, // kCGEventOtherMouseDown
    26, // kCGEventOtherMouseUp
    27, // kCGEventOtherMouseDragged
];
/// `kCGEventSourceUnixProcessID`：事件来源进程号，与 `kCGKeyboardEventKeycode` 同在
/// `CGEventField` 枚举里。
const CG_EVENT_SOURCE_UNIX_PROCESS_ID: u32 = 41;
/// `kCGHIDEventTap`：全局投递的位置，事件进系统输入流，与真人按键走同一条路。
const CG_HID_EVENT_TAP: u32 = 0;
/// 合成鼠标事件用到的 `CGEventType`（`CGEventTypes.h`）。值写死与会话监听那份同一个理由：
/// 它们只能从 C 头文件里取。
const CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
const CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
const CG_EVENT_MOUSE_MOVED: u32 = 5;
const CG_EVENT_LEFT_MOUSE_DRAGGED: u32 = 6;
/// `kCGMouseButtonLeft`：主键（左键）。
const CG_MOUSE_BUTTON_LEFT: u32 = 0;
/// `kCGScrollEventUnitLine`：滚轮按「行」计。与 `SCROLL_LINES_PER_STEP` 同一套单位，
/// 滚 N 行就真的滚 N 行，而不是按像素折算。
const CG_SCROLL_EVENT_UNIT_LINE: u32 = 1;
/// 投完 `MouseMoved` 之后等光标真的到位，最多等这么久。超时就不等了，按旧行为直接投滚轮。
///
/// `CGEventPost` 是异步的，理论上存在「滚轮先于光标到位被处理」的竞态。**没有实测证据**：
/// 做过对照，把这层等待去掉后单次复验照样滚对（当时真正让滚轮失效的是落点算到
/// 屏幕外，见 `service.rs` 的 `scroll_point`）。保留它是拿一两次 2 毫秒的轮询换掉一个
/// 不确定的竞态；光标通常已经不动，第一轮就返回。
const SCROLL_CURSOR_SETTLE_TIMEOUT: Duration = Duration::from_millis(100);
/// 上面那段等待里多久读一次光标位置。2 毫秒≈半个显示帧，再密就是空转。
const SCROLL_CURSOR_POLL: Duration = Duration::from_millis(2);
/// 判定「光标到位」的容差（点）。坐标会经过系统取整，与窗口匹配用同一个量级。
const SCROLL_CURSOR_EPSILON: f64 = 1.0;
/// `CGEventFlags` 里四个修饰键的位（`CGEventTypes.h`）。值写死是因为它们只能从 C 常量取。
const CG_FLAG_SHIFT: u64 = 0x0002_0000;
const CG_FLAG_CTRL: u64 = 0x0004_0000;
const CG_FLAG_ALT: u64 = 0x0008_0000;
const CG_FLAG_CMD: u64 = 0x0010_0000;

// ---------- 后台原始投递、暂扣与几处判断的常量 ----------

/// `kCGMouseEventClickState`：点击计数（双击的第二下为 2）。公开字段。
const CG_FIELD_CLICK_STATE: u32 = 1;
/// 未公开的事件字段 51：窗口号。原型实测后台点击与后台滚轮都要它（与字段 58 一起，缺一不可）。
const CG_FIELD_WINDOW_NUMBER: u32 = 51;
/// 未公开的事件字段 58：手势编号（含义是推断，只知道缺它不行）。
const CG_FIELD_GESTURE: u32 = 58;
/// 原始点击前先投一个定向的移动事件，等它被处理再按下。取原型实测用的间隔（15 毫秒）。
const RAW_MOVE_SETTLE: Duration = Duration::from_millis(15);
/// 原始点击按下到抬起之间隔多久。取原型实测用的值（28 毫秒）。
const RAW_PRESS_DURATION: Duration = Duration::from_millis(28);
/// 连点时两下之间隔多久。取原型实测双击用的间隔（50 毫秒）。
const RAW_CLICK_GAP: Duration = Duration::from_millis(50);
/// `kCGWindowListOptionOnScreenOnly`：只列此刻在屏幕上的窗口。
const CG_WINDOW_LIST_ON_SCREEN_ONLY: u32 = 1;
/// `kCGWindowListOptionOnScreenAboveWindow`：只列此刻在屏幕上、排在 `relative_to` 前面的窗口（从前往后）。
const CG_WINDOW_LIST_ON_SCREEN_ABOVE_WINDOW: u32 = 1 << 1;
/// `kCGWindowListExcludeDesktopElements`：不列桌面一类。
const CG_WINDOW_LIST_EXCLUDE_DESKTOP: u32 = 1 << 4;
/// 系统拼音候选窗所在的窗口层：实测候选窗在前台应用自己的第 20 层。第三方输入法没测。
const INPUT_CANDIDATE_LAYER: i64 = 20;
/// 找弹出框（`AXPopover`）时从焦点窗口往下看几层。取原型判断弹出框时读的深度（2 层）。
const POPOVER_SEARCH_DEPTH: usize = 2;
/// 程序坞的包名。对程序坞做 AX 命中测试时按它找程序坞进程。
const DOCK_BUNDLE_ID: &str = "com.apple.dock";
/// 程序坞里一个图标（应用、文件夹、堆栈）的 AX 角色。
const DOCK_ITEM_ROLE: &str = "AXDockItem";
/// 输入的判定线程（左键按下判「光标下面是谁」、各输入判到进程头上）多久看一次有没有新的输入。
/// **无依据**：用轮询而不另起通道，几次空转的代价远小于给事件回调加一条通信路径。让路按秒计，
/// 晚这十来毫秒记下不影响判定（记的是回调里的时刻）。
const INPUT_RESOLVE_POLL: Duration = Duration::from_millis(10);
/// 算作「用户动了鼠标」的事件类型：移动，以及按着左键、右键、其他键时的拖动
/// （`kCGEventMouseMoved`、`LeftMouseDragged`、`RightMouseDragged`、`OtherMouseDragged`）。
const POINTER_MOVE_EVENT_TYPES: [u32; 4] = [5, 6, 7, 27];
/// 按键的按下与抬起（`kCGEventKeyDown`、`KeyUp`）：让路时算在前台应用头上。只按修饰键不在其中
/// （它是 `kCGEventFlagsChanged`），归「其他」，不算。
const KEY_EVENT_TYPES: [u32; 2] = [10, 11];
/// 鼠标按下：左、右、其他键（`kCGEventLeftMouseDown`、`RightMouseDown`、`OtherMouseDown`）。
const MOUSE_DOWN_EVENT_TYPES: [u32; 3] = [1, 3, 25];
/// `kCGEventScrollWheel`。
const CG_EVENT_SCROLL_WHEEL: u32 = 22;
/// 回调记下、还没判到进程头上的输入最多积压几条。判定线程一时跟不上（窗口枚举、程序坞的 AX 命中都要
/// 跨进程）时丢最早的：让路只看「最后一次被操作」，同一个进程上新的比旧的有用；跨进程时丢掉的可能是
/// 某个应用唯一的记录，所以丢了要打 warn（见 `InputActivity::queue_input`）。**无依据**。
const MAX_PENDING_INPUTS: usize = 64;
/// 连续滚动时同一点「光标下面是谁」的判定沿用多久（见 `ScrollMemo`）。**无依据**：只要比判定线程的
/// 一批（10 毫秒）长得多、比用户停手才算停的 5 秒短得多。
const SCROLL_JUDGE_REUSE: Duration = Duration::from_millis(200);
/// `kCGEventFlagsChanged`：修饰键状态变了。用来认「松开 Cmd」（Cmd-Tab 以它收尾）。
const CG_EVENT_FLAGS_CHANGED: u32 = 12;
/// 事件监听被系统停掉时送进回调的两种通知（`kCGEventTapDisabledByTimeout` / `ByUserInput`）。
const CG_EVENT_TAP_DISABLED_BY_TIMEOUT: u32 = 0xFFFF_FFFE;
const CG_EVENT_TAP_DISABLED_BY_USER_INPUT: u32 = 0xFFFF_FFFF;
/// `kCGEventTapOptionDefault`：主动式监听，回调返回空就把事件扣下。
const CG_EVENT_TAP_DEFAULT: u32 = 0;
/// 暂扣的事件：键盘按下、抬起、修饰键变化，以及三种鼠标键的按下、抬起。不扣移动、拖拽与滚轮
/// （只扣键盘与鼠标按下）。抬起一并扣：只扣按下的话，放回时按下会排在抬起之后。
const HOLD_EVENT_TYPES: [u32; 9] = [1, 2, 3, 4, 10, 11, 12, 25, 26];
/// 第一次暂扣时等监听线程建好监听最多多久。**无依据**（原型实测建好只要几毫秒）。
const HOLD_TAP_START_WAIT: Duration = Duration::from_secs(1);
/// 放回暂扣的输入最多放几轮：放的时候新来的键照样扣下、下一轮再放，免得插到旧键前面。
/// 取原型实测的做法（8 轮、每轮隔 2 毫秒，285 键无错位、无丢失）。
const REPLAY_ROUNDS: usize = 8;
const REPLAY_ROUND_GAP: Duration = Duration::from_millis(2);
/// `AXValueType` 里的 `kAXValueCFRangeType`。
const AX_VALUE_CF_RANGE: u32 = 4;
/// `AXValueType` 里的 `kAXValueCGRectType`（`AXBoundsForRange` 的结果）。
const AX_VALUE_CG_RECT: u32 = 3;
/// 判断落点上最上层的窗口时只看比这一层低的窗口（`kCGDockWindowLevel`）。程序坞进程在第 20 层
/// 常驻一个铺满整屏、不接鼠标的窗口（11-04 窗口列表实测），算进来的话哪一点的最上层都是它。
/// 代价：程序坞本身、菜单栏压在落点上时看不出来。
const TOPMOST_HIT_MAX_LAYER: i64 = 20;
/// 各显示器最多取几块（`CGGetActiveDisplayList` 的缓冲区）。**无依据**，远多于常见的接法。
const MAX_DISPLAYS: usize = 16;
/// `kCFStringTokenizerUnitWordBoundary`：按词的边界切（词、空白、标点各成一段），与双击选词同一单位。
const CF_TOKENIZER_UNIT_WORD_BOUNDARY: usize = 4;

/// 内部子进程模式的参数：只查一次屏幕录制授权就退出（见 `run_screen_probe`）。
pub const SCREEN_PROBE_ARG: &str = "--probe-screen-recording";

/// 「隐私与安全性」里三项授权的设置页。
const ACCESSIBILITY_SETTINGS: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const SCREEN_RECORDING_SETTINGS: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
const INPUT_MONITORING_SETTINGS: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent";

// ---------- 系统 C 接口 ----------

type AXUIElementRef = CFTypeRef;

/// 事件监听的 C 回调签名（`CGEventTapCallBack`）。原样返回事件，只听不拦。
type CGEventTapCallBack =
    unsafe extern "C" fn(*mut c_void, u32, CFTypeRef, *mut c_void) -> CFTypeRef;

/// `AXValueType`（`AXValue.h`）。
const AX_VALUE_CG_POINT: u32 = 1;
const AX_VALUE_CG_SIZE: u32 = 2;
const AX_VALUE_AX_ERROR: u32 = 5;

// 画中画（`macos_view`）也用这三个结构给 AppKit、Core Animation 传几何参数，它们的 objc2 编码在那边实现。
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CGPoint {
    pub(crate) x: f64,
    pub(crate) y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CGSize {
    pub(crate) width: f64,
    pub(crate) height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(crate) struct CGRect {
    pub(crate) origin: CGPoint,
    pub(crate) size: CGSize,
}

/// `CFRange`：AX 的文字范围（`AXSelectedTextRange`、`AXRangeForPosition`）按它存，单位 UTF-16 码元。
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct CFRange {
    location: isize,
    length: isize,
}

/// `mach_timebase_info_data_t`：mach 绝对时间与纳秒之间的换算比例。
#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
struct MachTimebaseInfo {
    numer: u32,
    denom: u32,
}

// mach 的时钟接口在 libSystem 里。`CGEventTimestamp` 的单位是 mach absolute time（不是微秒、
// 也不是纳秒），换算比例由 `mach_timebase_info` 给出：Apple Silicon 上是 125/3（约 41.67ns
// 一格），Intel 上是 1/1（一格就是 1ns）。
#[link(name = "System")]
unsafe extern "C" {
    fn mach_absolute_time() -> u64;
    fn mach_timebase_info(info: *mut MachTimebaseInfo) -> i32;
}

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    static kAXTrustedCheckOptionPrompt: CFStringRef;
    fn AXIsProcessTrusted() -> Boolean;
    fn AXIsProcessTrustedWithOptions(options: CFDictionaryRef) -> Boolean;
    fn AXUIElementGetTypeID() -> CFTypeID;
    fn AXUIElementCreateSystemWide() -> AXUIElementRef;
    fn AXUIElementCreateApplication(pid: libc::pid_t) -> AXUIElementRef;
    fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> i32;
    fn AXUIElementCopyMultipleAttributeValues(
        element: AXUIElementRef,
        attributes: CFArrayRef,
        options: u32,
        values: *mut CFArrayRef,
    ) -> i32;
    fn AXUIElementCopyActionNames(element: AXUIElementRef, names: *mut CFArrayRef) -> i32;
    fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef) -> i32;
    fn AXUIElementCopyElementAtPosition(
        application: AXUIElementRef,
        x: f32,
        y: f32,
        element: *mut AXUIElementRef,
    ) -> i32;
    fn AXUIElementGetPid(element: AXUIElementRef, pid: *mut libc::pid_t) -> i32;
    fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> i32;
    fn AXUIElementSetMessagingTimeout(element: AXUIElementRef, seconds: f32) -> i32;
    fn AXUIElementIsAttributeSettable(
        element: AXUIElementRef,
        attribute: CFStringRef,
        settable: *mut Boolean,
    ) -> i32;
    fn AXValueGetTypeID() -> CFTypeID;
    fn AXValueGetType(value: CFTypeRef) -> u32;
    fn AXValueGetValue(value: CFTypeRef, value_type: u32, out: *mut c_void) -> Boolean;
    fn AXValueCreate(value_type: u32, value: *const c_void) -> CFTypeRef;
    fn AXUIElementCopyParameterizedAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        parameter: CFTypeRef,
        result: *mut CFTypeRef,
    ) -> i32;
}

#[link(name = "CoreGraphics", kind = "framework")]
unsafe extern "C" {
    static kCGWindowNumber: CFStringRef;
    static kCGWindowOwnerPID: CFStringRef;
    static kCGWindowOwnerName: CFStringRef;
    static kCGWindowBounds: CFStringRef;
    static kCGWindowName: CFStringRef;
    static kCGWindowIsOnscreen: CFStringRef;
    static kCGWindowLayer: CFStringRef;
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGRequestScreenCaptureAccess() -> bool;
    fn CGMainDisplayID() -> u32;
    fn CGWindowListCopyWindowInfo(option: u32, relative_to: u32) -> CFArrayRef;
    fn CGWindowListCreate(option: u32, relative_to: u32) -> CFArrayRef;
    fn CGWindowListCreateDescriptionFromArray(windows: CFArrayRef) -> CFArrayRef;
    fn CGRectMakeWithDictionaryRepresentation(dict: CFDictionaryRef, rect: *mut CGRect) -> bool;
    fn CGImageGetWidth(image: CFTypeRef) -> usize;
    fn CGImageGetHeight(image: CFTypeRef) -> usize;
    // 合成键盘事件（`CGEvent.h` / `CGEventSource.h`）。只投递、不建立事件源：
    // `CGEventPostToPid` 不要求本进程是前台，也不要求辅助功能之外的其他授权。
    fn CGEventCreateKeyboardEvent(source: CFTypeRef, virtual_key: u16, key_down: bool)
    -> CFTypeRef;
    fn CGEventKeyboardSetUnicodeString(event: CFTypeRef, length: usize, string: *const u16);
    fn CGEventSetFlags(event: CFTypeRef, flags: u64);
    fn CGEventPostToPid(pid: libc::pid_t, event: CFTypeRef);
    fn CGEventPost(tap: u32, event: CFTypeRef);
    fn CGEventGetIntegerValueField(event: CFTypeRef, field: u32) -> i64;
    // 合成鼠标与滚轮事件。鼠标事件要位置，滚轮事件不要——它的落点是「处理它时的光标位置」，
    // 所以调滚轮之前必须先投一个 MouseMoved 把光标挪过去。
    //
    // 滚轮用 `CGEventCreateScrollWheelEvent2` 而不是可变参数的原版：Rust 里声明不了
    // 「前面几个固定参数 + 若干 int32」这种签名，这个版本 macOS 10.13 起就有，效果一样。
    fn CGEventCreateMouseEvent(
        source: CFTypeRef,
        mouse_type: u32,
        position: CGPoint,
        mouse_button: u32,
    ) -> CFTypeRef;
    fn CGEventCreateScrollWheelEvent2(
        source: CFTypeRef,
        units: u32,
        wheel_count: u32,
        wheel1: i32,
        wheel2: i32,
        wheel3: i32,
    ) -> CFTypeRef;
    fn CGEventSetTimestamp(event: CFTypeRef, timestamp: u64);
    /// 读光标位置：`CGEventCreate(NULL)` 返回的是一条「当前鼠标位置」事件，位置从它身上取。
    /// 滚轮落点就是此刻的光标位置，所以投滚轮之前要能确认光标到了没有。
    fn CGEventCreate(source: CFTypeRef) -> CFTypeRef;
    fn CGEventGetLocation(event: CFTypeRef) -> CGPoint;
    // 光标瞬移：只挪光标，不发事件。返回 `CGError`，0 是成功。
    fn CGWarpMouseCursorPosition(point: CGPoint) -> i32;
    fn CGAssociateMouseAndMouseCursorPosition(connected: u32) -> i32;
    /// 某个鼠标键此刻是不是按着。`state_id` 取汇总了真实输入与合成事件的会话状态（0），读状态不需要输入监控。
    fn CGEventSourceButtonState(state_id: i32, button: u32) -> bool;
    /// 「输入监控」授权（与辅助功能是两项）。监听键盘事件需要它。
    fn CGPreflightListenEventAccess() -> bool;
    /// 申请「输入监控」授权：第一次调用时系统弹框，之后不再弹，只返回当前状态。
    fn CGRequestListenEventAccess() -> bool;
    fn CGEventTapCreate(
        tap: u32,
        place: u32,
        options: u32,
        events_of_interest: u64,
        callback: CGEventTapCallBack,
        user_info: *mut c_void,
    ) -> CFTypeRef;
    fn CGEventTapEnable(tap: CFTypeRef, enable: bool);
    // 原始投递要写事件字段（含未公开的 51、58）与位置，暂扣要复制事件、读修饰键。
    fn CGEventSetIntegerValueField(event: CFTypeRef, field: u32, value: i64);
    fn CGEventSetLocation(event: CFTypeRef, location: CGPoint);
    fn CGEventGetFlags(event: CFTypeRef) -> u64;
    fn CGEventCreateCopy(event: CFTypeRef) -> CFTypeRef;
    static kCGWindowAlpha: CFStringRef;
    fn CGGetActiveDisplayList(max: u32, displays: *mut u32, count: *mut u32) -> i32;
    fn CGDisplayBounds(display: u32) -> CGRect;
}

#[link(name = "ImageIO", kind = "framework")]
unsafe extern "C" {
    static kCGImageDestinationLossyCompressionQuality: CFStringRef;
    fn CGImageDestinationCreateWithData(
        data: CFTypeRef,
        image_type: CFStringRef,
        count: usize,
        options: CFDictionaryRef,
    ) -> CFTypeRef;
    fn CGImageDestinationAddImage(destination: CFTypeRef, image: CFTypeRef, props: CFDictionaryRef);
    fn CGImageDestinationFinalize(destination: CFTypeRef) -> bool;
}

// core-foundation 0.10 没有包装这两个函数。
#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C" {
    fn CFAttributedStringGetString(string: CFTypeRef) -> CFStringRef;
    fn CFDataCreateMutable(allocator: *const c_void, capacity: isize) -> CFTypeRef;
    // 事件监听要挂到一条 run loop 上才会持续回调；监听的线程整条生命周期都在 `CFRunLoopRun` 里。
    fn CFMachPortCreateRunLoopSource(
        allocator: *const c_void,
        port: CFTypeRef,
        order: isize,
    ) -> CFTypeRef;
    fn CFRunLoopGetCurrent() -> CFTypeRef;
    fn CFRunLoopAddSource(rl: CFTypeRef, source: CFTypeRef, mode: CFStringRef);
    fn CFRunLoopRun();
    static kCFRunLoopCommonModes: CFStringRef;
    // 系统分词（双击选词用）：按语言规则切词，中文按词典分，与文本系统双击选词同一套 ICU 规则。
    fn CFStringTokenizerCreate(
        alloc: *const c_void,
        string: CFStringRef,
        range: CFRange,
        options: usize,
        locale: CFTypeRef,
    ) -> CFTypeRef;
    fn CFStringTokenizerGoToTokenAtIndex(tokenizer: CFTypeRef, index: isize) -> usize;
    fn CFStringTokenizerGetCurrentTokenRange(tokenizer: CFTypeRef) -> CFRange;
    fn CFLocaleCopyCurrent() -> CFTypeRef;
}

// 系统级的安全输入状态（Carbon 的 HIToolbox，随系统常驻）。
#[link(name = "Carbon", kind = "framework")]
unsafe extern "C" {
    fn IsSecureEventInputEnabled() -> Boolean;
}

fn ax_trusted() -> bool {
    // SAFETY: 无参数的查询。
    unsafe { AXIsProcessTrusted() != 0 }
}

// ---------- 等待的截止 ----------

/// 一段等待的截止时刻：这段自身的上限与所属时限（请求时限或启动时限）的截止时刻中早的那个。
/// 所属时限是硬上限，任何一段等待都不能越过它。
fn wait_until(own_limit: Duration, deadline: Instant) -> Instant {
    (Instant::now() + own_limit).min(deadline)
}

/// 轮询之间小睡一下，但不睡过 `until`。
fn nap_until(until: Instant) {
    thread::sleep(POLL.min(until.saturating_duration_since(Instant::now())));
}

// ---------- 主线程 run loop ----------

/// 在主线程跑 CFRunLoop，直到 `done()` 为真。只由 `main` 调用。
///
/// 为什么要跑：见模块文档。按 0.25 秒一段地跑，每段之间看一次 `done()`；服务线程结束时再调
/// `wake_main_loop` 立即打断当前这一段。挂一个永远不触发的定时器，保证 run loop 里至少有一个
/// 来源，否则 `CFRunLoopRunInMode` 会立刻返回、变成空转。
pub fn run_main_loop_until(done: impl Fn() -> bool) {
    extern "C" fn never(_timer: CFRunLoopTimerRef, _info: *mut c_void) {}
    // SAFETY: 取当前时刻，无副作用。
    let far_future = unsafe { CFAbsoluteTimeGetCurrent() } + 10.0 * 365.0 * 24.0 * 3600.0;
    let keep_alive = CFRunLoopTimer::new(far_future, 0.0, 0, 0, never, std::ptr::null_mut());
    let run_loop = CFRunLoop::get_current();
    // SAFETY: kCFRunLoopDefaultMode 是框架里的全局常量。
    unsafe { run_loop.add_timer(&keep_alive, kCFRunLoopDefaultMode) };
    while !done() {
        // SAFETY: 同上。
        CFRunLoop::run_in_mode(
            unsafe { kCFRunLoopDefaultMode },
            Duration::from_millis(250),
            false,
        );
    }
}

/// 打断主线程正在跑的那一段 run loop（服务结束时由服务线程调用）。
pub fn wake_main_loop() {
    CFRunLoop::get_main().stop();
}

// ---------- MacSystem ----------

/// 用户输入的监护：只记「来源不是本进程」的输入。
///
/// 监听线程整条生命周期都在 `CFRunLoopRun` 里，`activity` 由它与判定线程（`resolve_inputs`）写、
/// 由请求线程与善后线程读。拿不到「输入监控」授权时监听线程直接退出，`recent` 恒为 false、切应用的
/// 信号恒为空、哪个进程都没被操作过——宁可少挡，也不能让所有合成动作在缺授权的机器上全废：这道门的
/// 作用是「别打扰用户」，不是安全边界。
struct UserInputMonitor {
    activity: Arc<Mutex<InputActivity>>,
}

/// 输入监视记下的东西。
#[derive(Default)]
struct InputActivity {
    /// 最近一次外部键鼠输入的时刻（`user_input_recent` 的判据）。
    last_external: Option<Instant>,
    /// 最近一次外部的光标移动（移动或拖着键移动）：真实光标的动作进行中用户动了鼠标就中止。
    last_pointer_move: Option<Instant>,
    /// 最近一次外部的鼠标输入（移动、拖动、按下抬起、滚轮，不含键盘）：原始点击瞬移光标前只等鼠标停手
    /// （`user_mouse_recent`）。
    last_mouse: Option<Instant>,
    /// 「用户自己切应用」的两种信号：左键按下与光标下是谁、松开 Cmd 的时刻。
    signals: SwitchSignals,
    /// 回调刚记下、还没判定的左键按下：时刻与屏幕坐标。判定要枚举窗口、对程序坞做 AX 命中
    /// 测试，都放进事件回调会拖慢整条输入流（所以放在回调外的线程里做，见 `resolve_inputs`）。
    pending_left_down: Option<(Instant, CGPoint)>,
    /// 上一次看到的修饰键状态里 Cmd 是否按着：由按着变成没按着就是一次松开。
    cmd_down: bool,
    /// 回调记下、还没判到进程头上的按键、鼠标按下与滚动，按先后排，由 `resolve_inputs` 取走。
    /// 同上：判「光标下面是谁」「是不是在菜单栏上」要枚举窗口、做跨进程的 AX 命中，不许进回调。
    pending_inputs: VecDeque<PendingInput>,
    /// 队列满了丢掉的输入有几条，判定线程取队列时一并取走、汇总打一条 warn。回调里只计数不打日志：
    /// 写日志不算快，进回调会拖慢整条输入流。
    dropped_inputs: usize,
    /// 每个进程最后一次被用户操作的时刻（`last_app_interaction` 的判据），按 `system::input_target`
    /// 的规则判。键只有用户操作过的进程那么多，不清理。
    app_interactions: HashMap<i32, Instant>,
}

/// 回调记下、还没判到进程头上的一次用户输入。
#[derive(Debug, Clone, Copy)]
struct PendingInput {
    /// 回调里记下的时刻：判定晚几毫秒，记的仍是用户真正按下的那一刻。
    at: Instant,
    kind: InputKind,
    /// 光标位置（屏幕坐标）。按键不看它（记成原点）。
    point: CGPoint,
}

impl InputActivity {
    /// 排进一条待判的输入。与队尾那条同类、又落在同一处（同为按键，或同一点上的鼠标按下、滚动）时
    /// 只刷新时刻：连续滚动、连按一个键时不必一条条判，让路只关心「最后一次」。
    ///
    /// 满了丢最早的一条并计数。丢掉的可能是某个应用唯一的记录（跨进程时「新的比旧的有用」不成立），
    /// 所以要留下痕迹，由判定线程汇总成日志。
    fn queue_input(&mut self, input: PendingInput) {
        if let Some(last) = self.pending_inputs.back_mut()
            && last.kind == input.kind
            && (input.kind == InputKind::Key || same_point(last.point, input.point))
        {
            last.at = input.at;
            return;
        }
        if self.pending_inputs.len() >= MAX_PENDING_INPUTS {
            self.pending_inputs.pop_front();
            self.dropped_inputs += 1;
        }
        self.pending_inputs.push_back(input);
    }

    /// 进程 `pid` 在 `at` 被用户操作过。判定线程按批处理，时刻不一定递增：只留最晚的。
    fn note_interaction(&mut self, pid: i32, at: Instant) {
        let last = self.app_interactions.entry(pid).or_insert(at);
        if at > *last {
            *last = at;
        }
    }
}

/// 两个点是不是同一点。坐标来自同一个系统事件流，光标没动时逐位相同，按位比即可。
fn same_point(a: CGPoint, b: CGPoint) -> bool {
    a.x.to_bits() == b.x.to_bits() && a.y.to_bits() == b.y.to_bits()
}

impl UserInputMonitor {
    fn start() -> UserInputMonitor {
        let activity = Arc::new(Mutex::new(InputActivity::default()));
        let shared = Arc::clone(&activity);
        // 线程起不来就当没有监护，判据退化成「用户从不操作」，行为回到「不挡」。
        let spawned = thread::Builder::new()
            .name("user-input-monitor".to_string())
            .spawn(move || monitor_user_input(shared));
        if spawned.is_err() {
            log::warn!("cannot start the user input monitor; user activity will not be detected");
        }
        // 输入的判定单独一条线程：窗口枚举与程序坞的 AX 命中都不许进事件回调。
        let resolved = Arc::clone(&activity);
        let resolver = thread::Builder::new()
            .name("input-resolver".to_string())
            .spawn(move || resolve_inputs(resolved));
        if resolver.is_err() {
            log::warn!(
                "cannot start the input resolver; a click on the dock will not count as a switch, \
                 and the user working in the target app will not be detected"
            );
        }
        UserInputMonitor { activity }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, InputActivity> {
        self.activity.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 最近 `USER_ACTIVE_SECONDS` 秒内有没有外部输入。
    fn recent(&self) -> bool {
        self.lock()
            .last_external
            .is_some_and(|at| at.elapsed().as_secs_f64() < USER_ACTIVE_SECONDS)
    }

    /// 最近 `USER_ACTIVE_SECONDS` 秒内有没有外部的鼠标输入（不看键盘）。
    fn mouse_recent(&self) -> bool {
        self.lock()
            .last_mouse
            .is_some_and(|at| at.elapsed().as_secs_f64() < USER_ACTIVE_SECONDS)
    }

    fn switch_signals(&self) -> SwitchSignals {
        self.lock().signals
    }

    /// 从 `since` 起用户有没有动过鼠标（含 `since` 那一刻）。
    fn pointer_moved_since(&self, since: Instant) -> bool {
        self.lock().last_pointer_move.is_some_and(|at| at >= since)
    }

    /// 进程 `pid` 最后一次被用户操作的时刻（见 `InputActivity::app_interactions`）。
    fn last_app_interaction(&self, pid: i32) -> Option<Instant> {
        self.lock().app_interactions.get(&pid).copied()
    }
}

/// 本进程 pid，供监听回调比对。回调是 C 函数指针，拿不到 `self`，只能借全局。
static SELF_PID: AtomicI32 = AtomicI32::new(0);
/// 输入监视那个监听：被系统停掉（回调超时一类）时回调里要把它重新打开。
static MONITOR_TAP: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

/// 监听线程：建一个只听不拦的事件监听，把「不是本进程投的」键鼠事件记下来。
fn monitor_user_input(activity: Arc<Mutex<InputActivity>>) {
    // SAFETY: 无参数的权限查询，不弹框。
    if !unsafe { CGPreflightListenEventAccess() } {
        log::warn!("input monitoring permission missing; user activity will not be detected");
        return;
    }
    SELF_PID.store(std::process::id() as i32, Ordering::Relaxed);
    // 回调要读这块状态，用 `userInfo` 传进去。线程活多久它就活多久，不再回收。
    let state = Arc::into_raw(activity) as *mut c_void;
    // 修饰键变化只为认「松开 Cmd」才订，不算用户操作（见回调）。
    let events = USER_INPUT_EVENT_TYPES
        .iter()
        .chain(std::iter::once(&CG_EVENT_FLAGS_CHANGED))
        .fold(0u64, |mask, event_type| mask | (1u64 << event_type));
    // SAFETY: 参数都是常量与有效指针，回调签名与 `CGEventTapCallBack` 一致。
    let tap = unsafe {
        CGEventTapCreate(
            CG_EVENT_TAP_SESSION,
            CG_EVENT_TAP_HEAD,
            CG_EVENT_TAP_LISTEN_ONLY,
            events,
            on_user_input_event,
            state,
        )
    };
    if tap.is_null() {
        log::warn!("cannot create the input event tap; user activity will not be detected");
        return;
    }
    MONITOR_TAP.store(tap as *mut c_void, Ordering::SeqCst);
    // SAFETY: tap 非空；本线程就是这条 run loop 的持有者，source 挂上后它在 `CFRunLoopRun` 里持续回调。
    unsafe {
        let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
        if source.is_null() {
            log::warn!("cannot create the run loop source for the input event tap");
            return;
        }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
        CGEventTapEnable(tap, true);
        CFRunLoopRun();
    }
}

/// 事件类型对应的输入种类（`system::input_target` 按它判这次输入算在谁头上）。只按修饰键是
/// `kCGEventFlagsChanged`，与移动、拖动、抬起一起归「其他」。
fn input_kind(event_type: u32) -> InputKind {
    if KEY_EVENT_TYPES.contains(&event_type) {
        InputKind::Key
    } else if MOUSE_DOWN_EVENT_TYPES.contains(&event_type) {
        InputKind::MouseDown
    } else if event_type == CG_EVENT_SCROLL_WHEEL {
        InputKind::Scroll
    } else {
        InputKind::Other
    }
}

/// 监听回调：来源不是本进程的键鼠事件才算用户操作。原样返回事件，不改它。
///
/// 左键按下、以及要判到进程头上的按键、鼠标按下与滚动，只记下时刻、种类与坐标，**不在这里查归属**：
/// 枚举窗口要几毫秒、对程序坞的 AX 命中还要跨进程，放进事件 tap 会拖慢整条输入流，甚至被系统停掉；
/// 按键的前台进程也一并放到回调外查。判定放到回调外的 `resolve_inputs`，时刻用这里记下的那个
/// （善后看的是「目标跳上来之前」那一秒，让路看的是用户最后一次操作的那一刻）。
unsafe extern "C" fn on_user_input_event(
    _proxy: *mut c_void,
    event_type: u32,
    event: CFTypeRef,
    user_info: *mut c_void,
) -> CFTypeRef {
    if event_type == CG_EVENT_TAP_DISABLED_BY_TIMEOUT
        || event_type == CG_EVENT_TAP_DISABLED_BY_USER_INPUT
    {
        let tap = MONITOR_TAP.load(Ordering::SeqCst);
        if !tap.is_null() {
            // SAFETY: 监听在线程存活期间一直有效。
            unsafe { CGEventTapEnable(tap, true) };
        }
        return event;
    }
    let activity_event = USER_INPUT_EVENT_TYPES.contains(&event_type);
    // tap 只订阅了这些类型，这里再筛一次是为了不依赖「订阅列表与判断列表一致」这个隐含约定。
    if !activity_event && event_type != CG_EVENT_FLAGS_CHANGED {
        return event;
    }
    // SAFETY: 事件由系统传入，在本回调内一直有效。
    let source =
        unsafe { CGEventGetIntegerValueField(event, CG_EVENT_SOURCE_UNIX_PROCESS_ID) } as i32;
    if source == SELF_PID.load(Ordering::Relaxed) {
        return event;
    }
    let now = Instant::now();
    let kind = input_kind(event_type);
    // 鼠标按下与滚动要知道落在哪；按键与光标无关（`system::input_target`），不读。
    let location = matches!(kind, InputKind::MouseDown | InputKind::Scroll)
        // SAFETY: 事件有效。
        .then(|| unsafe { CGEventGetLocation(event) });
    // SAFETY: 事件有效。
    let flags = unsafe { CGEventGetFlags(event) };
    // SAFETY: `user_info` 就是 `monitor_user_input` 传进来的那个指针，线程还在跑。
    let state = unsafe { &*(user_info as *const Mutex<InputActivity>) };
    let mut activity = state.lock().unwrap_or_else(|e| e.into_inner());
    if activity_event {
        activity.last_external = Some(now);
        // 键盘之外的都是鼠标：移动、拖动、按下抬起、滚轮。
        if !KEY_EVENT_TYPES.contains(&event_type) {
            activity.last_mouse = Some(now);
        }
    }
    if POINTER_MOVE_EVENT_TYPES.contains(&event_type) {
        activity.last_pointer_move = Some(now);
    }
    if event_type == CG_EVENT_LEFT_MOUSE_DOWN
        && let Some(point) = location
    {
        // 覆盖只留最近一次：用户连点时以最后按下的一点为准。
        activity.pending_left_down = Some((now, point));
    }
    // 移动、拖动中的移动、抬起与修饰键变化不算在任何应用头上（`input_target` 对「其他」一律给 `None`），
    // 不排进队列：移动一秒能有上百个，排进去只会把判定线程淹掉。
    if kind != InputKind::Other {
        activity.queue_input(PendingInput {
            at: now,
            kind,
            point: location.unwrap_or_default(),
        });
    }
    if event_type == CG_EVENT_FLAGS_CHANGED {
        let cmd_down = flags & CG_FLAG_CMD != 0;
        if activity.cmd_down && !cmd_down {
            activity.signals.cmd_up = Some(now);
        }
        activity.cmd_down = cmd_down;
    }
    event
}

/// 输入的判定线程，在事件回调之外判回调记下的输入，两件事：
/// - 左键按下判成「光标下面是谁」，回填 `switch_signals.left_down`（善后认「用户自己切了应用」）；
/// - 按键、鼠标按下与滚动判到进程头上，记下它最后一次被用户操作的时刻（受管调用的让路）。
///
/// 判定只用与平台无关的 `system::pointer_owner` 与 `system::input_target`，以及本模块提供的原始事实
/// （窗口列表、程序坞的 AX 命中、前台进程），保证实机与假系统走的是同一条规则。时刻一律用回调里记下的。
fn resolve_inputs(activity: Arc<Mutex<InputActivity>>) {
    let mut scroll_memo: Option<ScrollMemo> = None;
    loop {
        let (left_down, inputs, dropped) = {
            let mut lock = activity.lock().unwrap_or_else(|e| e.into_inner());
            (
                lock.pending_left_down.take(),
                std::mem::take(&mut lock.pending_inputs),
                std::mem::take(&mut lock.dropped_inputs),
            )
        };
        // 回调只计数，这里一批汇总成一条：判定一时跟不上（多半卡在一次程序坞的 AX 命中上）时，
        // 这期间被丢的输入可能是某个应用唯一的记录，让路会少挡一次。
        if dropped > 0 {
            log::warn!(
                "the input resolver fell behind; dropped {dropped} pending inputs \
                 (queue holds {MAX_PENDING_INPUTS})"
            );
        }
        if left_down.is_none() && inputs.is_empty() {
            thread::sleep(INPUT_RESOLVE_POLL);
            continue;
        }
        // 这一批共用一份窗口列表，同一点只判一次：左键按下同时也是一次鼠标按下，连续滚动多半在同一点。
        let mut points = PointJudge::default();
        let left_down = left_down.map(|(at, point)| (at, points.judge_logged(point)));
        let touched = attribute_inputs(&inputs, &mut points, &mut scroll_memo);

        let mut lock = activity.lock().unwrap_or_else(|e| e.into_inner());
        // 判定期间又按了一次：留给下一轮，别把新那次盖掉。
        if let Some((at, owner)) = left_down
            && lock.pending_left_down.is_none()
        {
            lock.signals.left_down = Some((at, owner));
        }
        for (pid, at) in touched {
            lock.note_interaction(pid, at);
        }
    }
}

/// 把一批输入按 `system::input_target` 判到进程头上，返回 (进程号, 时刻)。
///
/// 前台进程这一批只查一次：判第一条输入时就查，与输入种类无关，之后整批沿用（按键算在它头上，菜单栏上
/// 的鼠标按下、滚动也是；其余输入用不到它，多查这一次只是一次同步调用）。用同步的 `GetFrontProcess`
/// （见 `MacSystem::frontmost_app_now`），比回调晚几毫秒查，期间前台换了（按 Cmd-Tab）的那几下会算到
/// 新前台头上，不影响「用户在不在操作」的判断。
///
/// 连续滚动时同一点的判定沿用 `SCROLL_JUDGE_REUSE`（见 `ScrollMemo`），鼠标按下每次都现判。
fn attribute_inputs(
    inputs: &VecDeque<PendingInput>,
    points: &mut PointJudge,
    scroll_memo: &mut Option<ScrollMemo>,
) -> Vec<(i32, Instant)> {
    let mut front: Option<Option<i32>> = None;
    let mut touched = Vec::new();
    for input in inputs {
        let (pointer, on_menu_bar) = match input.kind {
            // 按键与光标无关（规则在 `input_target` 里），不为它枚举窗口。
            InputKind::Key | InputKind::Other => (PointerOwner::Unknown, false),
            InputKind::MouseDown => {
                let facts = points.judge(input.point);
                (facts.owner, facts.on_menu_bar)
            }
            InputKind::Scroll => match scroll_memo {
                Some(memo)
                    if same_point(memo.point, input.point)
                        && memo.judged_at.elapsed() < SCROLL_JUDGE_REUSE =>
                {
                    (memo.owner, memo.on_menu_bar)
                }
                _ => {
                    let facts = points.judge(input.point);
                    *scroll_memo = Some(ScrollMemo {
                        point: input.point,
                        judged_at: Instant::now(),
                        owner: facts.owner,
                        on_menu_bar: facts.on_menu_bar,
                    });
                    (facts.owner, facts.on_menu_bar)
                }
            },
        };
        let front_pid = *front.get_or_insert_with(front_pid_now);
        if let Some(pid) = input_target(input.kind, front_pid, pointer, on_menu_bar) {
            touched.push((pid, input.at));
        }
    }
    touched
}

/// 最近一次滚动落点的判定，跨批沿用。
///
/// 触控板滚动一秒有上百个事件，判定线程每 10 毫秒一批，每批都枚举一次窗口、问一次程序坞，就是一秒上百次
/// 打到窗口服务器，用户滚动时可能拖慢界面。光标停在一处滚的这一小会儿，它下面是谁基本不变。
#[derive(Debug, Clone, Copy)]
struct ScrollMemo {
    point: CGPoint,
    judged_at: Instant,
    owner: PointerOwner,
    on_menu_bar: bool,
}

/// 此刻的前台进程号：同步的 `GetFrontProcess`，查不到退回 NSWorkspace。只要进程号，不认包名。
fn front_pid_now() -> Option<i32> {
    carbon_front_pid().or_else(|| {
        autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .map(|app| app.processIdentifier())
        })
    })
}

/// 一点上判出的原始事实与结论。
#[derive(Debug, Clone)]
struct PointFacts {
    /// 含住这一点的窗口与属主名，从前往后。属主名只给诊断日志用。
    windows: Vec<(WindowAtPoint, String)>,
    on_dock_icon: bool,
    on_menu_bar: bool,
    owner: PointerOwner,
}

/// 一批输入里对光标位置的判定：窗口列表用到才取、只取一次，同一点只判一次。
#[derive(Default)]
struct PointJudge {
    screen: Option<Vec<ScreenWindow>>,
    judged: Vec<(CGPoint, PointFacts)>,
}

impl PointJudge {
    fn judge(&mut self, point: CGPoint) -> &PointFacts {
        if let Some(index) = self
            .judged
            .iter()
            .position(|(seen, _)| same_point(*seen, point))
        {
            return &self.judged[index].1;
        }
        let at = Point {
            x: point.x,
            y: point.y,
        };
        let screen = self.screen.get_or_insert_with(on_screen_windows);
        let windows = windows_at_point_in(screen, at);
        let plain: Vec<WindowAtPoint> = windows.iter().map(|(window, _)| *window).collect();
        let on_dock_icon = dock_icon_at(at);
        // 已知局限：第 20 层及以上的窗口（展开的菜单、通知横幅、控制中心与状态栏面板、Spotlight、
        // 输入法候选框，以及程序坞图标之间的空白：不在图标上时，程序坞第 20 层的窗口同样被跳过）上的
        // 点击、滚动，按下面的应用窗口判——`pointer_owner` 跳过这些层，`on_menu_bar` 只认第 24 层的
        // 菜单栏。可能判给下面那个应用，也可能判不出；打开菜单的那一下点击通常已经算在前台应用头上。
        let facts = PointFacts {
            on_menu_bar: on_menu_bar(&plain),
            owner: pointer_owner(&plain, on_dock_icon),
            on_dock_icon,
            windows,
        };
        self.judged.push((point, facts));
        &self.judged[self.judged.len() - 1].1
    }

    /// 左键按下的判定，另记一行诊断日志，返回光标下面是谁。
    fn judge_logged(&mut self, point: CGPoint) -> PointerOwner {
        let started = Instant::now();
        let facts = self.judge(point);
        // 诊断「用户点击仍被还原」：判定看到了哪些窗口、程序坞命中结果、最终判给谁、什么时候判的。
        // 与善后第一次 look 的日志对照，能分开「判定本身错」与「善后抢在回填之前看」两种可能。
        log::info!(
            "left down at ({:.1}, {:.1}) judged at {started:?} in {:?}: windows=[{}] \
             dock_icon={} menu_bar={} owner={:?}",
            point.x,
            point.y,
            started.elapsed(),
            facts
                .windows
                .iter()
                .map(|(window, name)| format!(
                    "wid={} layer={} pid={} owner={name}",
                    window.window_id, window.layer, window.pid
                ))
                .collect::<Vec<_>>()
                .join(", "),
            facts.on_dock_icon,
            facts.on_menu_bar,
            facts.owner
        );
        facts.owner
    }
}

/// 屏幕坐标 `point` 处所有看得见的窗口，从前往后（`CGWindowListCopyWindowInfo` 的顺序就是
/// 从前到后）。不过滤层号：跳过程序坞那个第 20 层铺屏窗口是 `system::pointer_owner` 的事。
/// 不透明度为 0 的窗口不接收点击，不算。
fn windows_at_point(point: Point) -> Vec<WindowAtPoint> {
    let windows = windows_at_point_in(&on_screen_windows(), point)
        .into_iter()
        .map(|(window, _)| window)
        .collect();
    // `on_screen_windows` 已经去掉了全部光标窗口；这里照共用规则再过一次，判断的入口只认这一条规则。
    without_cursor_windows(windows, &crate::macos_view::cursor_window_numbers())
}

/// 同 `windows_at_point`，从给定的窗口列表里挑，另带上每个窗口的属主名（只给诊断日志用，看判定
/// 本身对不对）。输入判定一批共用一份列表，免得每一点都枚举一次窗口。
fn windows_at_point_in(screen: &[ScreenWindow], point: Point) -> Vec<(WindowAtPoint, String)> {
    screen
        .iter()
        .filter(|window| {
            window.alpha > 0.0
                && point.x >= window.bounds.x
                && point.y >= window.bounds.y
                && point.x < window.bounds.x + window.bounds.width
                && point.y < window.bounds.y + window.bounds.height
        })
        .map(|window| {
            (
                WindowAtPoint {
                    window_id: window.id,
                    pid: window.pid,
                    layer: window.layer,
                },
                window.owner.clone(),
            )
        })
        .collect()
}

/// 对程序坞做 AX 命中测试：命中的元素（或它的祖先）是程序坞图标才算点在图标上。
///
/// 不能只看「这一点的窗口属于程序坞」：程序坞在第 20 层那个铺满屏幕的窗口含住整块屏幕，
/// 那样任何一点都会算成点了程序坞。读不到（没有辅助功能权限、位置处没有元素）一律按「不是」。
fn dock_icon_at(point: Point) -> bool {
    let Some(pid) = dock_pid() else {
        return false;
    };
    let application = AxElement::application(pid);
    let mut hit: AXUIElementRef = std::ptr::null();
    // SAFETY: 应用元素有效；出参指向本地变量。
    let code = unsafe {
        AXUIElementCopyElementAtPosition(
            application.raw(),
            point.x as f32,
            point.y as f32,
            &mut hit,
        )
    };
    if code != ax_code::SUCCESS || hit.is_null() {
        return false;
    }
    // SAFETY: 上面按创建规则拿到了非空元素。
    let mut current = AxElement(unsafe { CFType::wrap_under_create_rule(hit) });
    // 命中的可能是图标里的图形或文字，往上找图标那一层。
    for _ in 0..=MAX_ANCESTORS {
        let role = current
            .attribute("AXRole")
            .ok()
            .and_then(|value| cf_string(&value));
        if role.as_deref() == Some(DOCK_ITEM_ROLE) {
            return true;
        }
        let Some(parent) = current
            .attribute("AXParent")
            .ok()
            .and_then(|value| AxElement::from_value(&value))
        else {
            break;
        };
        current = parent;
    }
    false
}

/// 程序坞进程号。程序坞不是普通应用，`running_apps` 按 Regular 过滤会把它滤掉，这里按包名
/// 在全部运行中的应用里找。
fn dock_pid() -> Option<i32> {
    autoreleasepool(|_| {
        NSWorkspace::sharedWorkspace()
            .runningApplications()
            .iter()
            .find(|app| {
                app.bundleIdentifier()
                    .is_some_and(|id| id.to_string() == DOCK_BUNDLE_ID)
            })
            .map(|app| app.processIdentifier())
    })
}

/// 暂扣用户的键鼠：一个主动式事件监听，暂扣期间把「不是本进程投的」键盘与鼠标按下扣下来，
/// 放行时按原来的顺序重新投回系统输入流（原型实测过这个做法：285 键无错位、无丢失）。
///
/// 监听第一次暂扣时才建（要输入监控权限），之后一直留着、只在暂扣期间打开：不暂扣时它不经手
/// 用户的任何输入。进程被杀时监听随之消失，键鼠立刻恢复（扣着没放的那几下会丢，实机验收项）。
struct InputHold {
    buffer: Arc<HoldBuffer>,
    /// 监听线程是否已建好监听。建失败下次暂扣时再试。
    started: Mutex<bool>,
}

struct HoldBuffer {
    inner: Mutex<HoldInner>,
}

#[derive(Default)]
struct HoldInner {
    holding: bool,
    events: Vec<HeldEvent>,
}

/// 扣下的一个事件的副本。CF 对象的引用计数是原子的，跨线程转交没有问题。
struct HeldEvent(CFType);

// SAFETY: 见上：只在线程间转交所有权，同一时刻只有一个线程碰它。
unsafe impl Send for HeldEvent {}

/// 暂扣那个监听：打开、关上，以及被系统停掉时重新打开都要用它。
static HOLD_TAP: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());

impl InputHold {
    fn new() -> InputHold {
        InputHold {
            buffer: Arc::new(HoldBuffer {
                inner: Mutex::new(HoldInner::default()),
            }),
            started: Mutex::new(false),
        }
    }

    fn hold(&self) -> Result<(), SystemError> {
        // SAFETY: 无参数的权限查询，不弹框。
        if !unsafe { CGPreflightListenEventAccess() } {
            return Err(SystemError::PermissionMissing(
                PermissionKind::InputMonitoring,
            ));
        }
        self.ensure_tap()?;
        self.buffer.lock().holding = true;
        let tap = HOLD_TAP.load(Ordering::SeqCst);
        // SAFETY: 监听建好后一直有效。
        unsafe { CGEventTapEnable(tap, true) };
        Ok(())
    }

    /// 放行：先按序放回扣下的输入（放的时候新来的照样扣、下一轮再放），放完才停止暂扣、关上监听。
    fn release(&self) {
        if !self.buffer.lock().holding {
            return;
        }
        let self_pid = i64::from(std::process::id());
        let replay = |events: Vec<HeldEvent>| {
            for HeldEvent(event) in events {
                // 改成本进程投的：监听按来源放行，放回去的不会再被扣下，也不会被当成用户操作。
                // SAFETY: 事件是我们持有的副本。
                unsafe {
                    CGEventSetIntegerValueField(
                        event.as_CFTypeRef(),
                        CG_EVENT_SOURCE_UNIX_PROCESS_ID,
                        self_pid,
                    );
                    CGEventPost(CG_HID_EVENT_TAP, event.as_CFTypeRef());
                }
            }
        };
        for _ in 0..REPLAY_ROUNDS {
            let batch = std::mem::take(&mut self.buffer.lock().events);
            if batch.is_empty() {
                break;
            }
            replay(batch);
            thread::sleep(REPLAY_ROUND_GAP);
        }
        let rest = {
            let mut inner = self.buffer.lock();
            inner.holding = false;
            std::mem::take(&mut inner.events)
        };
        replay(rest);
        let tap = HOLD_TAP.load(Ordering::SeqCst);
        if !tap.is_null() {
            // SAFETY: 监听建好后一直有效。
            unsafe { CGEventTapEnable(tap, false) };
        }
    }

    /// 建好暂扣用的监听（只建一次）。监听要挂在一条一直转着的 run loop 上，所以单起一个线程。
    fn ensure_tap(&self) -> Result<(), SystemError> {
        let mut started = self.started.lock().unwrap_or_else(|e| e.into_inner());
        if *started {
            return Ok(());
        }
        let (ready, created) = mpsc::channel();
        let buffer = Arc::clone(&self.buffer);
        thread::Builder::new()
            .name("input-hold".to_string())
            .spawn(move || run_hold_tap(buffer, ready))
            .map_err(|e| SystemError::Other(format!("cannot start the input hold thread: {e}")))?;
        match created.recv_timeout(HOLD_TAP_START_WAIT) {
            Ok(true) => {
                *started = true;
                Ok(())
            }
            _ => Err(SystemError::Other(
                "cannot create the input hold event tap".to_string(),
            )),
        }
    }
}

impl HoldBuffer {
    fn lock(&self) -> std::sync::MutexGuard<'_, HoldInner> {
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// 暂扣监听的线程：建好监听（先关着），告诉调用方建没建成，然后一直跑 run loop。
fn run_hold_tap(buffer: Arc<HoldBuffer>, ready: mpsc::Sender<bool>) {
    let events = HOLD_EVENT_TYPES
        .iter()
        .fold(0u64, |mask, event_type| mask | (1u64 << event_type));
    let state = Arc::into_raw(buffer) as *mut c_void;
    // SAFETY: 参数都是常量与有效指针，回调签名与 `CGEventTapCallBack` 一致。
    let tap = unsafe {
        CGEventTapCreate(
            CG_EVENT_TAP_SESSION,
            CG_EVENT_TAP_HEAD,
            CG_EVENT_TAP_DEFAULT,
            events,
            on_hold_event,
            state,
        )
    };
    if tap.is_null() {
        let _ = ready.send(false);
        return;
    }
    // SAFETY: tap 非空；本线程持有这条 run loop。先关着，暂扣时才打开。
    unsafe {
        let source = CFMachPortCreateRunLoopSource(std::ptr::null(), tap, 0);
        if source.is_null() {
            let _ = ready.send(false);
            return;
        }
        CFRunLoopAddSource(CFRunLoopGetCurrent(), source, kCFRunLoopCommonModes);
        CGEventTapEnable(tap, false);
    }
    HOLD_TAP.store(tap as *mut c_void, Ordering::SeqCst);
    let _ = ready.send(true);
    // SAFETY: 本线程的 run loop。
    unsafe { CFRunLoopRun() };
}

/// 暂扣回调：暂扣期间把不是本进程投的事件复制一份存起来，返回空把原事件扣下。
unsafe extern "C" fn on_hold_event(
    _proxy: *mut c_void,
    event_type: u32,
    event: CFTypeRef,
    user_info: *mut c_void,
) -> CFTypeRef {
    // SAFETY: `user_info` 就是 `run_hold_tap` 传进来的那个指针，线程还在跑。
    let buffer = unsafe { &*(user_info as *const HoldBuffer) };
    if event_type == CG_EVENT_TAP_DISABLED_BY_TIMEOUT
        || event_type == CG_EVENT_TAP_DISABLED_BY_USER_INPUT
    {
        // 系统嫌回调慢把监听停了：还在暂扣就重新打开，否则保持关着。
        let tap = HOLD_TAP.load(Ordering::SeqCst);
        if buffer.lock().holding && !tap.is_null() {
            // SAFETY: 监听一直有效。
            unsafe { CGEventTapEnable(tap, true) };
        }
        return event;
    }
    let mut inner = buffer.lock();
    if !inner.holding {
        return event;
    }
    // SAFETY: 事件由系统传入，在本回调内一直有效。
    let source = unsafe { CGEventGetIntegerValueField(event, CG_EVENT_SOURCE_UNIX_PROCESS_ID) };
    if source == i64::from(std::process::id()) {
        // 本进程投的（动作本身、放回去的）放行：只扣用户的。
        return event;
    }
    // SAFETY: 事件有效；复制按创建规则交给包装。
    let copy = unsafe { CGEventCreateCopy(event) };
    if copy.is_null() {
        // 复制不了就不扣：宁可让这一下漏过去，也不能把用户的输入吞掉。
        return event;
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    inner
        .events
        .push(HeldEvent(unsafe { CFType::wrap_under_create_rule(copy) }));
    std::ptr::null()
}

pub struct MacSystem {
    /// 本进程启动时有没有屏幕录制权限。运行中才授权的，要重启才能可靠地截图。
    screen_at_start: bool,
    /// 发现屏幕录制是运行中才授权的：服务端回完当前请求就退出（见 `System::needs_restart`）。
    /// 只有屏幕录制会设它。
    restart_pending: AtomicBool,
    /// 上一次另起子进程查屏幕录制的时刻，用来限频（见 `screen_recording`）。
    last_screen_probe: Mutex<Option<Instant>>,
    /// 读过的进程：值为 true 表示为它打开过 `AXEnhancedUserInterface`，退出时要关回去。
    prepared: Mutex<HashMap<i32, bool>>,
    /// 用户输入监护：判断「要不要给正在操作的用户让路」的唯一来源，也记「用户自己切应用」的信号。
    user_input: UserInputMonitor,
    /// 短抢前台时暂扣用户的键鼠。
    input_hold: InputHold,
    /// `frontmost_app_now` 最近认出包名的前台进程：前台没换就不再按进程号查包名。
    /// 查不到包名的不记，下次再查：记下「没有」的话，一时没查到包名的目标就一直认不出来了。
    front_bundle: Mutex<Option<(i32, String)>>,
    /// 截图文件放在哪个目录（`config::screenshot_dir_for`）。
    screenshot_dir: PathBuf,
}

impl MacSystem {
    /// `limits.ax_call_timeout` 设到每个 AX 元素上。要在主线程调用（见下面的注释）。
    pub fn new(limits: &Limits, screenshot_dir: PathBuf) -> MacSystem {
        // ScreenCaptureKit 要求进程先与窗口服务器建立连接，否则断言失败（`CGS_REQUIRE_INIT`，
        // 原型踩过）：初始化应用对象并取一次主显示器。只能在主线程做。
        match MainThreadMarker::new() {
            Some(mtm) => {
                let _ = NSApplication::sharedApplication(mtm);
                // SAFETY: 无参数的查询。
                let _ = unsafe { CGMainDisplayID() };
            }
            None => log::warn!("MacSystem created off the main thread; screenshots may fail"),
        }
        // 设在「系统全局」元素上的超时对本进程所有没单独设过的 AX 元素生效（`AXUIElement.h`），
        // 这样遍历中拿到的每个子元素都带着这个上限，不用逐个设。
        // SAFETY: 创建规则拿到的元素由包装负责释放；设超时只改本进程内的设置。
        unsafe {
            let system_wide = CFType::wrap_under_create_rule(AXUIElementCreateSystemWide());
            AXUIElementSetMessagingTimeout(
                system_wide.as_CFTypeRef(),
                limits.ax_call_timeout.as_secs_f32(),
            );
        }
        MacSystem {
            // SAFETY: 无参数的查询，不会弹框。
            screen_at_start: unsafe { CGPreflightScreenCaptureAccess() },
            restart_pending: AtomicBool::new(false),
            last_screen_probe: Mutex::new(None),
            prepared: Mutex::new(HashMap::new()),
            user_input: UserInputMonitor::start(),
            input_hold: InputHold::new(),
            front_bundle: Mutex::new(None),
            screenshot_dir,
        }
    }

    /// 屏幕录制的当前状态；顺带发现「运行中才授权」的情况。
    ///
    /// 系统对运行中才拿到屏幕录制授权的进程，要求重启后才保证能截图（系统设置会提示「退出并重新打开」）。
    /// 小程序不让调用方操心：发现这种情况就标记待重启，服务端回完当前请求就退出，调用方下次调用时
    /// 照常把它拉起来，新进程启动时就带着授权。
    ///
    /// 发现的办法：实测本进程里的查询给的是旧值，用户打开开关之后本进程一直读到「没授权」。
    /// 所以本进程读到「没授权」时，另起一个子进程（本程序带 `SCREEN_PROBE_ARG`）查一次最新状态：
    /// 子进程是新进程，没有旧值；它由本进程拉起，系统按本应用记授权，查的就是本应用的状态。
    /// - 本进程读到「已授权」时不查，正常请求不受影响；
    /// - 至少隔 `SCREEN_PROBE_INTERVAL` 才查一次，查一次最多等 `SCREEN_PROBE_TIMEOUT`；
    /// - 子进程查到已授权，就当已授权回报（授权是真的，重启后就能用），并标记待重启。
    ///
    /// `deadline`：截图路径上传本次请求的截止时刻，子进程查询也不越过它；到了截止就不查。
    /// 查权限的请求传 `None`，只受 `SCREEN_PROBE_TIMEOUT` 限制。
    fn screen_recording(&self, deadline: Option<Instant>) -> bool {
        if self.restart_pending.load(Ordering::SeqCst) {
            return true;
        }
        // SAFETY: 无参数的查询，不会弹框。
        if unsafe { CGPreflightScreenCaptureAccess() } {
            // 本进程自己读到了新授权（有的系统版本可能这样）：同样要重启才保证能截图。
            if !self.screen_at_start {
                self.mark_restart("screen recording granted while running (seen in process)");
            }
            return true;
        }
        let probe_until = match deadline {
            Some(deadline) => wait_until(SCREEN_PROBE_TIMEOUT, deadline),
            None => Instant::now() + SCREEN_PROBE_TIMEOUT,
        };
        // 先看时间够不够，再占限频的名额：没时间查的这一次不算查过。
        if Instant::now() >= probe_until || !self.screen_probe_due() {
            return false;
        }
        if !probe_screen_recording_in_child(probe_until) {
            return false;
        }
        self.mark_restart("screen recording granted while running (seen by probe)");
        true
    }

    /// 到没到再查一次的时候；到了就记下这次的时刻。
    fn screen_probe_due(&self) -> bool {
        let mut last = self
            .last_screen_probe
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let due = last.is_none_or(|at| at.elapsed() >= SCREEN_PROBE_INTERVAL);
        if due {
            *last = Some(Instant::now());
        }
        due
    }

    fn mark_restart(&self, reason: &str) {
        if !self.restart_pending.swap(true, Ordering::SeqCst) {
            log::info!("{reason}; restart required");
        }
    }

    /// 第一次读某个进程前：Chromium 系应用（Electron、CEF、Chrome 一类）只有在声明了辅助技术时
    /// 才建网页内容的 AX 树。同时打开 `AXManualAccessibility` 与 `AXEnhancedUserInterface`：
    /// 原型实测只开前者网页内容不出现。
    ///
    /// 开开关后等它建树，最多等到 `deadline`（本次请求的截止时刻）。被截短的这一次照样记成
    /// 已准备：开关已经开了，树在后台接着建，下一次读时不必再等。
    fn prepare_app(&self, pid: i32, deadline: Instant) {
        if self.lock_prepared().contains_key(&pid) {
            return;
        }
        let chromium =
            autoreleasepool(|_| bundle_path_of(pid)).is_some_and(|path| is_chromium_based(&path));
        if chromium {
            let app = AxElement::application(pid);
            let manual = app.set_bool("AXManualAccessibility", true);
            let enhanced = app.set_bool("AXEnhancedUserInterface", true);
            log::info!("chromium-based app pid={pid}: manual={manual} enhanced={enhanced}");
            thread::sleep(
                wait_until(CHROMIUM_TREE_WAIT, deadline).saturating_duration_since(Instant::now()),
            );
        }
        self.lock_prepared().insert(pid, chromium);
    }

    fn lock_prepared(&self) -> std::sync::MutexGuard<'_, HashMap<i32, bool>> {
        self.prepared.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 应用的窗口，每个都配上 `CGWindowID`。匹配不上或撞车的窗口不在结果里。
    fn matched_windows(&self, pid: i32) -> Result<Vec<(WindowInfo, AxElement)>, SystemError> {
        if !ax_trusted() {
            return Err(SystemError::PermissionMissing(
                PermissionKind::Accessibility,
            ));
        }
        let ax = ax_windows(pid)?;
        let cg = cg_windows(pid, None);
        let total = ax.len();
        // 诊断 Chrome「窗口列不出来」：把两侧的原始属性和匹配结果打在同一行里。原来只有一句
        // 未匹配计数，看不出是位置、尺寸还是标题差，也看不出 CG 一侧有没有对应的窗口。
        let ax_detail = ax
            .iter()
            .map(|window| {
                format!(
                    "title={:?} frame={:?} main={} focused={} minimized={}",
                    window.title, window.frame, window.main, window.focused, window.minimized
                )
            })
            .collect::<Vec<_>>()
            .join(" | ");
        let cg_detail = cg
            .iter()
            .map(|window| {
                format!(
                    "id={} bounds={:?} name={:?} layer={} on_screen={}",
                    window.id, window.bounds, window.name, window.layer, window.on_screen
                )
            })
            .collect::<Vec<_>>()
            .join(" | ");
        let matched = match_windows(ax, &cg);
        let kept_detail = matched
            .kept
            .iter()
            .map(|(info, _)| {
                format!(
                    "wid={} title={:?} frame={:?}",
                    info.window_id, info.title, info.frame
                )
            })
            .collect::<Vec<_>>()
            .join(" | ");
        log::info!(
            "pid={pid}: window match: ax=[{ax_detail}] cg=[{cg_detail}] \
             => kept=[{kept_detail}] unmatched={}",
            matched.unmatched
        );
        if matched.unmatched > 0 {
            log::warn!(
                "pid={pid}: {} of {total} windows could not be matched to a window id",
                matched.unmatched
            );
        }
        Ok(matched.kept)
    }

    /// 申请权限：这一项第一次申请时让系统弹框，之后打开系统设置的对应页。
    /// 「第一次」记在本应用自己的偏好里（按包名区分正式版与开发版），重启后仍算数；
    /// 正式版搬到安装包外后，屏幕录制这一项会被清一次（见 `prompted` 模块）。
    fn request(&self, kind: PermissionKind) -> PermissionsRequestResult {
        let granted_now = || match kind {
            PermissionKind::Accessibility => ax_trusted(),
            PermissionKind::ScreenRecording => self.screen_recording(None),
            // SAFETY: 无参数的查询，不弹框。
            PermissionKind::InputMonitoring => unsafe { CGPreflightListenEventAccess() },
        };
        if granted_now() {
            return PermissionsRequestResult {
                prompted: false,
                opened_settings: false,
                granted: true,
            };
        }
        let (key, settings) = match kind {
            PermissionKind::Accessibility => (PROMPTED_ACCESSIBILITY, ACCESSIBILITY_SETTINGS),
            PermissionKind::ScreenRecording => {
                (PROMPTED_SCREEN_RECORDING, SCREEN_RECORDING_SETTINGS)
            }
            PermissionKind::InputMonitoring => {
                (PROMPTED_INPUT_MONITORING, INPUT_MONITORING_SETTINGS)
            }
        };
        let defaults = NSUserDefaults::standardUserDefaults();
        let key = NSString::from_str(key);
        let first_time = !defaults.boolForKey(&key);
        let mut prompted = false;
        let mut opened_settings = false;
        if first_time {
            defaults.setBool_forKey(true, &key);
            match kind {
                PermissionKind::Accessibility => {
                    let options = CFDictionary::from_CFType_pairs(&[(
                        // SAFETY: 框架里的全局常量。
                        unsafe { CFString::wrap_under_get_rule(kAXTrustedCheckOptionPrompt) },
                        CFBoolean::true_value().as_CFType(),
                    )]);
                    // SAFETY: options 是本函数持有的字典。系统弹框是异步的，这里立即返回。
                    unsafe { AXIsProcessTrustedWithOptions(options.as_concrete_TypeRef()) };
                }
                PermissionKind::ScreenRecording => {
                    // SAFETY: 无参数；第一次调用时系统弹框，立即返回当前状态。
                    unsafe { CGRequestScreenCaptureAccess() };
                }
                PermissionKind::InputMonitoring => {
                    // SAFETY: 无参数；第一次调用时系统弹框，立即返回当前状态。
                    unsafe { CGRequestListenEventAccess() };
                }
            }
            prompted = true;
        } else {
            opened_settings = NSURL::URLWithString(&NSString::from_str(settings))
                .is_some_and(|url| NSWorkspace::sharedWorkspace().openURL(&url));
        }
        // 申请之后进程不马上退出（闲置时长内一直在）：原型里进程一退出，系统设置的列表里就没有它了。
        PermissionsRequestResult {
            prompted,
            opened_settings,
            granted: granted_now(),
        }
    }

    /// `open -g -a <应用路径>` 发起后台启动，不等应用就绪（见 `run_open`）。
    ///
    /// 用应用路径而不是包名（`-b`）：原型里 `open -g -b` 对日历、备忘录超时过，`-a <路径>` 可行。
    fn launch(&self, bundle_id: &str, deadline: Instant) -> Result<(), SystemError> {
        let url = NSWorkspace::sharedWorkspace()
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id))
            .ok_or(SystemError::AppNotFound)?;
        let path = url
            .path()
            .map(|path| path.to_string())
            .ok_or(SystemError::AppNotFound)?;
        run_open(&path, deadline)
    }

    /// 列窗口、截图两段等待都取自身上限与到 `deadline` 的剩余时间中小的。
    fn capture(
        &self,
        window_id: u32,
        max_edge: u32,
        deadline: Instant,
    ) -> Result<CapturedImage, SystemError> {
        if !self.screen_recording(Some(deadline)) {
            return Err(SystemError::PermissionMissing(
                PermissionKind::ScreenRecording,
            ));
        }
        let content = shareable_content(wait_until(CAPTURE_TIMEOUT, deadline))?;
        // SAFETY: content 是系统交回的有效对象；windows 返回它持有的窗口数组。
        let windows = unsafe { content.windows() };
        let window: Retained<SCWindow> = windows
            .iter()
            // SAFETY: 读窗口号，无副作用。
            .find(|window| unsafe { window.windowID() } == window_id)
            .ok_or(SystemError::WindowUnavailable)?;

        // SAFETY: 用一个有效的 SCWindow 建只含这个窗口的过滤器；下面只读它的属性、设配置。
        let (filter, config, width, height) = unsafe {
            let filter = SCContentFilter::initWithDesktopIndependentWindow(
                SCContentFilter::alloc(),
                &window,
            );
            let scale = f64::from(filter.pointPixelScale());
            // 尺寸取窗口本身（不含阴影），与 AX 的窗口尺寸一致，缩放比例才对得上。
            let frame = window.frame();
            let (width, height) = scaled_size(
                frame.size.width * scale,
                frame.size.height * scale,
                max_edge,
            );
            let config = SCStreamConfiguration::new();
            config.setWidth(width);
            config.setHeight(height);
            config.setShowsCursor(false);
            config.setIgnoreShadowsSingleWindow(true);
            (filter, config, width, height)
        };
        let image = capture_image(&filter, &config, wait_until(CAPTURE_TIMEOUT, deadline))?;
        let jpeg = encode_jpeg(&image)?;
        // SAFETY: image 是有效的 CGImage。
        let (actual_width, actual_height) = unsafe {
            (
                CGImageGetWidth(image.as_CFTypeRef()),
                CGImageGetHeight(image.as_CFTypeRef()),
            )
        };
        log::info!(
            "captured window: requested {width}x{height}, got {actual_width}x{actual_height}"
        );
        Ok(CapturedImage {
            jpeg,
            width: actual_width as u32,
            height: actual_height as u32,
        })
    }
}

impl System for MacSystem {
    type Node = MacNode;

    fn os_version(&self) -> String {
        sysctl_string("kern.osproductversion").unwrap_or_default()
    }

    fn can_capture_window(&self) -> bool {
        // SCScreenshotManager 自 macOS 14 起才有。
        let version = self.os_version();
        let major = version
            .split('.')
            .next()
            .and_then(|major| major.parse::<u32>().ok());
        major.is_some_and(|major| major >= 14)
    }

    fn permissions(&self) -> PermissionsStatus {
        PermissionsStatus {
            accessibility: ax_trusted(),
            screen_recording: self.screen_recording(None),
            // SAFETY: 无参数的权限查询，不弹框。
            input_monitoring: unsafe { CGPreflightListenEventAccess() },
        }
    }

    fn accessibility(&self) -> bool {
        ax_trusted()
    }

    fn request_permission(&self, kind: PermissionKind) -> PermissionsRequestResult {
        autoreleasepool(|_| self.request(kind))
    }

    fn running_apps(&self) -> Vec<RunningApp> {
        autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .runningApplications()
                .iter()
                // 只列程序坞里有图标的普通应用（Regular）。辅助类（Accessory：菜单栏小工具、
                // 各类 Helper、WebKit 子进程等）与后台进程（Prohibited）不进列表，
                // 实测列出来一半以上是这类没有界面的进程。
                .filter(|app| app.activationPolicy() == NSApplicationActivationPolicy::Regular)
                .filter_map(|app| running_entry(&app))
                .collect()
        })
    }

    /// 不按激活策略过滤（见 `System::running_app`）。
    fn running_app(&self, bundle_id: &str) -> Option<RunningApp> {
        let wanted = bundle_id.to_lowercase();
        autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .runningApplications()
                .iter()
                .filter_map(|app| running_entry(&app))
                .find(|app| app.bundle_id.to_lowercase() == wanted)
        })
    }

    fn installed_apps(&self) -> Vec<InstalledApp> {
        let mut roots = vec![
            PathBuf::from("/Applications"),
            PathBuf::from("/System/Applications"),
        ];
        if let Some(home) = std::env::var_os("HOME") {
            roots.push(PathBuf::from(home).join("Applications"));
        }
        let mut paths = Vec::new();
        for root in &roots {
            // 往下一层：/Applications/Utilities 这类子目录里的也算。
            collect_app_bundles(root, 1, &mut paths);
        }
        autoreleasepool(|_| {
            let files = NSFileManager::defaultManager();
            paths
                .into_iter()
                .filter_map(|path| {
                    let ns_path = NSString::from_str(path.to_str()?);
                    let bundle_id = NSBundle::bundleWithPath(&ns_path)?
                        .bundleIdentifier()?
                        .to_string();
                    // 访达里看到的名称：按用户的系统语言本地化。
                    let display = files.displayNameAtPath(&ns_path).to_string();
                    let name = display.strip_suffix(".app").unwrap_or(&display).to_string();
                    Some(InstalledApp {
                        bundle_id,
                        name,
                        path,
                    })
                })
                .collect()
        })
    }

    fn parent_pid(&self, pid: i32) -> Option<i32> {
        // SAFETY: proc_bsdinfo 是纯数据结构，全零是合法的初始值。
        let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
        let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
        // SAFETY: 缓冲区与长度一致，内核最多写入这么多。
        let written = unsafe {
            libc::proc_pidinfo(
                pid,
                libc::PROC_PIDTBSDINFO,
                0,
                std::ptr::addr_of_mut!(info).cast(),
                size,
            )
        };
        (written == size).then_some(info.pbi_ppid as i32)
    }

    fn launch_app(&self, bundle_id: &str, deadline: Instant) -> Result<(), SystemError> {
        autoreleasepool(|_| self.launch(bundle_id, deadline))
    }

    /// 列窗口前准备工作的等待上限：与 `window_root` 那条路共用 `CHROMIUM_TREE_WAIT`。
    fn windows_prepare_wait(&self) -> Duration {
        CHROMIUM_TREE_WAIT
    }

    /// 列窗口前给 Chromium 系应用做准备。与 `window_root` 用同一份 `prepared` 缓存：
    /// 已经准备过的应用直接返回，第二次列窗口不会再等一次；非 Chromium 应用只查一次 bundle 就返回。
    ///
    /// 这条路原来没有准备，`windows(pid)` 对 Chrome 永远拿到空 AX 树，`window_root` 也就永远
    /// 没有机会去开开关，成了死循环。
    fn prepare_app_for_windows(&self, pid: i32, deadline: Instant) {
        self.prepare_app(pid, deadline);
    }

    fn windows_raw(&self, pid: i32) -> Result<Vec<WindowInfo>, SystemError> {
        Ok(self
            .matched_windows(pid)?
            .into_iter()
            .map(|(info, _)| info)
            .collect())
    }

    /// 只查这一个窗口的最小化状态：等窗口恢复时每 `RESTORE_POLL` 查一次。
    ///
    /// 不能每轮调 `windows()`：那条路要 `CGWindowListCopyWindowInfo(0, 0)` 枚举全系统的窗口，
    /// 恢复慢的时候几十上百次压在同一条串行队列上，别的连接的请求全排队。
    /// 这里 CG 一侧限定窗口号只查它自己；AX 一侧读的是这个应用自己的窗口列表（不跨系统），
    /// 与 `windows()` 同一套匹配规则，配上之后报的就是该窗口的 `AXMinimized`。
    ///
    /// **最小化的窗口查不到**：窗口最小化之后，`kCGWindowListOptionIncludingWindow` 拿不到它
    /// （实机验收看到回来的信息与它对不上，在 macOS 15.3.1 上看到一条都不回），
    /// 匹配结果为空。这里如实返回 `None`，
    /// 由 trait 的默认实现退回全量——那条策略与平台无关，放在默认实现里才测得到。
    ///
    /// 顺序是「先 CG 单查、为空就直接返回」：AX 读才是贵的（每个窗口 5 个属性），
    /// 最小化期间退回 `windows()` 会自己做一次 AX 全量读，这里再读一次就是白读两遍。
    fn window_minimized_single(
        &self,
        pid: i32,
        window_id: u32,
    ) -> Result<Option<bool>, SystemError> {
        if !ax_trusted() {
            return Err(SystemError::PermissionMissing(
                PermissionKind::Accessibility,
            ));
        }
        let single = cg_windows(pid, Some(window_id));
        if single.is_empty() {
            return Ok(None);
        }
        // 单窗口这条路同样按窗口号过滤：`IncludingWindow` 只取一个窗口的说法已被实机推翻，
        // 拿到的不一定就是目标窗口，取第一个会把别的窗口的最小化状态当成它的。
        let matched = match_windows(ax_windows(pid)?, &single);
        Ok(matched
            .kept
            .into_iter()
            .find(|(info, _)| info.window_id == window_id)
            .map(|(info, _)| info.minimized))
    }

    /// 返回前的等待（Chromium 系应用开开关后等建树）不超过 `deadline`；单次 AX 调用（每次最多 1 秒）
    /// 不截，用户已接受这条尾巴。
    fn window_root(
        &self,
        pid: i32,
        window_id: u32,
        deadline: Instant,
    ) -> Result<MacNode, SystemError> {
        self.prepare_app(pid, deadline);
        let element = self
            .matched_windows(pid)?
            .into_iter()
            .find(|(info, _)| info.window_id == window_id)
            .map(|(_, element)| element)
            .ok_or(SystemError::WindowUnavailable)?;
        // 开始遍历前问一次应用的键盘焦点落在哪个元素上，整次遍历按它比对。
        Ok(MacNode::new(element, focus_target(pid)))
    }

    fn attached_sheet(
        &self,
        pid: i32,
        window_id: u32,
        deadline: Instant,
    ) -> Option<AttachedSheet<MacNode>> {
        let root = self.window_root(pid, window_id, deadline).ok()?;
        let (node, frame) = innermost_sheet(&root)?;
        let sheet_id = sheet_window_id(&frame, window_id, &cg_windows(pid, None));
        if sheet_id.is_none() {
            log::warn!(
                "pid={pid}: the sheet on window {window_id} at {frame:?} could not be matched to a window id"
            );
        }
        Some(AttachedSheet {
            node,
            frame,
            window_id: sheet_id,
        })
    }

    fn capture_window(
        &self,
        window_id: u32,
        max_edge: u32,
        deadline: Instant,
    ) -> Result<CapturedImage, SystemError> {
        autoreleasepool(|_| self.capture(window_id, max_edge, deadline))
    }

    fn screenshot_dir(&self) -> PathBuf {
        self.screenshot_dir.clone()
    }

    /// 取消最小化只写 `AXMinimized` 这一个属性：切空间、抢前台、挪位置都不做，
    /// 窗口回到原来那块屏幕上原来的位置。
    ///
    /// 写完回读一次：AX 的写入返回码不可靠（原型实测报错但实际已生效），照报错判失败会
    /// 把做成的动作报成错误；反过来只看返回码也可能把没做成报成成功。
    fn restore_window(&self, pid: i32, window_id: u32) -> Result<(), SystemError> {
        let element = self
            .matched_windows(pid)?
            .into_iter()
            .find(|(info, _)| info.window_id == window_id)
            .map(|(_, element)| element)
            .ok_or(SystemError::WindowUnavailable)?;
        // 只写一次属性：反复写 AXMinimized 在真实系统上可能有副作用。
        // 窗口真正恢复是异步的，写完立刻回读读到的仍然是「最小化」，所以这里不判定成败；
        // 等系统恢复、等不到时怎么报，由服务层按本次请求的截止时刻决定。
        // 写失败也只记日志：AX 返回码不可靠（原型实测），窗口到底恢复没有由服务层的回读说了算。
        let code = element.set_bool("AXMinimized", false);
        log::info!("restore window {window_id} pid={pid}: set={code}");
        Ok(())
    }

    /// 请求把应用带到前台。只发一次请求，成败由服务层回读 `frontmost_bundle` 判定。
    ///
    /// 返回值不可信：实测里系统对无效请求同样回 `true`（后台进程没跑 run loop 时也是如此），
    /// 所以这里连返回值都不看，只记日志。真正生效的条件是「本进程已经在跑 run loop」——
    /// 由 `main` 保证，本方法可能在服务线程调用，不要求主线程。这条是探针对照实验得出的：
    /// run loop 没起来时十条公开路径全部失败，起来之后同样的调用全部成功。
    ///
    /// 选项给 `0`（两个选项都不开）：`NSApplicationActivateIgnoringOtherApps` 在 macOS 14 起
    /// 已被协作式激活取代，实测开与不开没有差别；`NSApplicationActivateAllWindows` 会把目标
    /// 应用的每个窗口都拿到前台，与「按窗口操作」的约定相反。**这个取舍是实测定的，无正式依据**，
    /// 升级系统后要重测。
    fn activate_app(&self, pid: i32) -> Result<(), SystemError> {
        autoreleasepool(|_| {
            // 走到这里说明调用方刚核对过这个 pid 正在运行：查不到只能是这一瞬间退出了。
            // 按进程号直接取，不遍历运行中的应用列表：冷启动的目标跳上来、要把前台还回去的那一刻，
            // 遍历要 0.3～19 毫秒，直接取只要几十微秒（11-16 实机）。请求晚发多久，目标就在前台多停多久。
            let Some(app) = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)
                .filter(|app| !app.isTerminated())
            else {
                return Err(SystemError::AppNotFound);
            };
            let allowed = app.activateWithOptions(NSApplicationActivationOptions(0));
            log::info!("activate pid={pid}: request allowed={allowed}");
            Ok(())
        })
    }

    fn frontmost_bundle(&self) -> Option<String> {
        autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .frontmostApplication()
                .and_then(|app| app.bundleIdentifier())
                .map(|id| id.to_string())
        })
    }

    /// 后台监视线程自己没有 run loop，但这不影响读到的值：NSWorkspace 的前台靠**主线程**的
    /// run loop 更新（见模块文档），调用线程转不转无所谓。`frontmost_bundle` 一直这样用，
    /// 实机验收在同样没有 run loop 的连接线程上，激活后 41–70 毫秒就读到了新前台。
    fn frontmost_app(&self) -> Option<FrontApp> {
        autoreleasepool(|_| {
            let app = NSWorkspace::sharedWorkspace().frontmostApplication()?;
            Some(FrontApp {
                pid: app.processIdentifier(),
                bundle_id: app.bundleIdentifier().map(|id| id.to_string()),
            })
        })
    }

    /// 同步问系统前台进程（Carbon 的 `GetFrontProcess`），包名按进程号查。
    ///
    /// 为什么不用 NSWorkspace：它的前台靠主线程的 run loop 收通知更新（见 `frontmost_app`），冷启动的
    /// 应用跳上来之后要过一阵才读得到。11-16 实机对照（Cherry Studio 冷启动）：同一进程里每 1 毫秒调一次
    /// `GetFrontProcess`，看到的不晚于激活通知（通知晚 0～7 毫秒，另一个空闲的进程收到通知晚了 49 毫秒）；
    /// 小程序原来的做法约 230 毫秒才发现。`GetFrontProcess` 是公开接口，10.9 起标为弃用、15.3.1 上照常可用；运行时按名字查找，
    /// 查不到（以后的系统删掉了）或调用失败就退回 `frontmost_app`，小程序照样能起来。
    ///
    /// 认包名：先按进程号问 `NSRunningApplication`。冷启动的进程会在 LaunchServices 登记好之前就
    /// 成为前台（11-16 实机：`GetFrontProcess` 报出新进程时它还查不到，约 25 毫秒后才查得到），这时按
    /// 可执行文件所在的 `.app` 读包名。还是认不出就退回 `frontmost_app`：认不出的进程不能当成「别的
    /// 应用」交给守卫——它多半就是刚启动的目标，守卫会把它记成该还给的应用，之后把前台「还」给目标
    /// 自己，一直还到次数用完（11-16 实机复现过两次）。已登记、确实没有包名的程序照常报出来，
    /// 不记进缓存，每次都重查（这类程序在前台时每毫秒多花几十微秒，换来一时没查到包名的目标不会一直
    /// 认不出来）。
    fn frontmost_app_now(&self) -> Option<FrontApp> {
        let Some(pid) = carbon_front_pid() else {
            return self.frontmost_app();
        };
        let mut cache = self.front_bundle.lock().unwrap_or_else(|e| e.into_inner());
        if let Some((cached, bundle_id)) = cache.as_ref()
            && *cached == pid
        {
            return Some(FrontApp {
                pid,
                bundle_id: Some(bundle_id.clone()),
            });
        }
        let (registered, bundle_id) = autoreleasepool(|_| {
            let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid);
            let bundle_id = app
                .as_ref()
                .and_then(|app| app.bundleIdentifier())
                .map(|id| id.to_string());
            (app.is_some(), bundle_id)
        });
        let bundle_id = bundle_id.or_else(|| bundle_id_of_process(pid));
        match bundle_id {
            Some(bundle_id) => {
                *cache = Some((pid, bundle_id.clone()));
                Some(FrontApp {
                    pid,
                    bundle_id: Some(bundle_id),
                })
            }
            None if registered => Some(FrontApp {
                pid,
                bundle_id: None,
            }),
            None => self.frontmost_app(),
        }
    }

    /// 命中测试：在 `point` 处问一次元素，再沿 `AXParent` 往上找最近的有 AX 动作的节点。
    ///
    /// 为什么要往上找：命中的常常是按钮里的文字或图标，它们自己没有动作，动作在按钮上。
    /// 一路到顶都没有动作时返回命中的元素本身，由服务层按点击分层处理
    /// （「这里有个东西，但它没有 AX 动作」与「这里什么都没有」是两件事）。
    ///
    /// 返回码与元素属主按 [`classify_hit`] 归类：只有超时、缺辅助功能权限是错误；`kAXErrorNoValue`
    /// （企业微信会议卡片上的按钮）、无效元素、别的进程的元素、其他意外返回码一律 `Ok(None)`，
    /// 由服务层在坐标上原始点击（照 Codex，优先模拟物理点击）。
    ///
    /// 往上找是逐层跨进程调用，所以每一层前都看一次截止时刻：过了截止回 `timeout`，
    /// 不把时间耗在一条很深的祖先链上。
    fn element_at_position(
        &self,
        pid: i32,
        point: Point,
        deadline: Instant,
    ) -> Result<Option<MacNode>, SystemError> {
        if Instant::now() >= deadline {
            return Err(SystemError::Ax(AxError::Timeout));
        }
        let application = AxElement::application(pid);
        let mut hit: AXUIElementRef = std::ptr::null();
        // SAFETY: 应用元素有效；出参指向本地变量。
        let code = unsafe {
            AXUIElementCopyElementAtPosition(
                application.raw(),
                point.x as f32,
                point.y as f32,
                &mut hit,
            )
        };
        // 只在返回成功时按创建规则接管出参：失败时系统不保证出参指向有效的元素，
        // 接管一个无效指针会在释放时出错。失败而出参非空只记日志，不碰它。
        let hit = if code == ax_code::SUCCESS && !hit.is_null() {
            // SAFETY: 返回成功时非空的出参是按创建规则交给我们的元素。
            Some(AxElement(unsafe { CFType::wrap_under_create_rule(hit) }))
        } else {
            if !hit.is_null() {
                log::warn!(
                    "hit test at {point:?} pid={pid}: code {code} but the element out-param is set; ignoring it"
                );
            }
            None
        };
        let hit_pid = hit.as_ref().and_then(element_pid);
        match classify_hit(code, hit_pid, pid) {
            Ok(true) => {}
            Ok(false) => {
                // 只进日志：哪种「拿不到」都同样退到原始点击，排查实机时要知道是哪一种。
                log::info!(
                    "hit test at {point:?} pid={pid}: no usable element (code {code}, hit pid {hit_pid:?})"
                );
                return Ok(None);
            }
            Err(error) => return Err(SystemError::Ax(error)),
        }
        let Some(hit) = hit else {
            // `classify_hit` 只在拿到了属于目标进程的元素时回 `Ok(true)`，走不到这里。
            return Ok(None);
        };

        let mut current = hit.clone();
        for _ in 0..=MAX_ANCESTORS {
            if Instant::now() >= deadline {
                return Err(SystemError::Ax(AxError::Timeout));
            }
            if !current.actions().is_empty() {
                return Ok(Some(MacNode::new(current, focus_target(pid))));
            }
            let parent = current
                .attribute("AXParent")
                .ok()
                .and_then(|value| AxElement::from_value(&value));
            match parent {
                Some(parent) => current = parent,
                None => break,
            }
        }
        Ok(Some(MacNode::new(hit, focus_target(pid))))
    }

    /// 安全输入（`IsSecureEventInputEnabled`）打开时系统不把键盘事件投给任何应用，
    /// 写下去等于打进水漂：这是系统全局状态，与前台是谁无关。
    fn secure_input_active(&self) -> bool {
        // SAFETY: 无参数的查询，无副作用。
        unsafe { IsSecureEventInputEnabled() != 0 }
    }

    fn needs_restart(&self) -> bool {
        self.restart_pending.load(Ordering::SeqCst)
    }

    /// 截图说缺屏幕录制权限、权限查询却说已授权：这是运行中被撤销授权（查询给的是缓存值）。
    /// 标记待重启，服务端回完当前请求就退出，下次调用由调用方重新拉起。
    fn note_screenshot_permission_missing(&self) {
        self.mark_restart("screen recording revoked while running");
    }

    /// 把为读取打开的 `AXEnhancedUserInterface` 关回去：部分应用开着它窗口动画会受影响。
    /// `AXManualAccessibility` 不关：它只让应用保留 AX 树，对用户无可见影响。
    fn cleanup(&self) {
        let pids: Vec<i32> = self
            .lock_prepared()
            .iter()
            .filter(|(_, enhanced)| **enhanced)
            .map(|(pid, _)| *pid)
            .collect();
        for pid in pids {
            // SAFETY: 信号 0 只检查进程是否存在，不发送任何信号。
            if unsafe { libc::kill(pid, 0) } != 0 {
                continue;
            }
            let result = AxElement::application(pid).set_bool("AXEnhancedUserInterface", false);
            log::info!("restored AXEnhancedUserInterface pid={pid}: {result}");
        }
    }

    /// 把一段文字作为键盘输入投递给 `pid`。
    ///
    /// 做法是与真实键盘一样的关键事件：每个 UTF-16 片段发一对 keyDown / keyUp，把文字挂在
    /// `CGEventKeyboardSetUnicodeString` 上，再 `CGEventPostToPid` 直接塞进目标进程的事件队列。
    /// 虚拟键位用 0（`kVK_ANSI_A` 的位置不用），字符只从 unicode 串来——这样中文、带变音符号的
    /// 文字都能原样送达，不受本机键盘布局影响。
    ///
    /// 返回 `Err` 表示**事件没能交给系统**（进程已经不在了、系统拒收），由服务层退到写 AX。
    fn post_text(&self, pid: i32, text: &str) -> Result<(), SystemError> {
        for_each_unicode_chunk(text, |units| post_unicode_chunk(pid, units))
    }

    /// 投递一次按键到**指定进程**（`CGEventPostToPid`），不要求它在前台。
    ///
    /// 事件内容由 `directed_key_event` 算：键位码、标志位，外加挂在事件上的一个字符。字符键
    /// 挂字符本身；命名键（回车、Tab、空格、退格、Esc、方向键）也挂字符，取真实键盘按这个键时
    /// 应用收到的那个。
    ///
    /// 为什么命名键也要挂字符：实测不挂时，别的应用开着菜单、或前台有输入框且当前是中文输入法时，
    /// 文本编辑里方向键、退格、回车全部不生效，这里却照样投递成功；推断是目标应用要在自己的
    /// 文本输入（输入法）那一层按键位翻译成字符，这一层把键丢了。挂上与真实键盘
    /// 相同的字符后，这些状态下都能生效；对菜单的拥有者（定向 Esc 关菜单、方向键移高亮）
    /// 也照样生效。
    ///
    /// 这条通道上修饰键标志位不起作用（实机实测，快捷键匹配不上），所以：
    /// - 大写靠挂上的字符本身，不靠 SHIFT 标志；
    /// - `shift` 修饰键在服务层已被折算进字符本身（见 `post_key` 的调用方），
    ///   这里收到的 modifiers 不该再含 `shift` 之外的键。
    ///
    /// 需要真正的按键语义（菜单快捷键、组合键）时走 `post_key_global`。
    fn post_key(
        &self,
        pid: i32,
        key: KeyName,
        modifiers: &[KeyModifier],
    ) -> Result<(), SystemError> {
        post_key_event(pid, directed_key_event(key, modifiers))
    }

    /// 把一次按键投进系统输入流，效果与真人按键一致。
    ///
    /// 不挂 unicode 串：这样系统按「键位 + 修饰键」自己算字符与快捷键。反过来，挂上 unicode
    /// 串会让字符按字面插入、修饰键失效（实测 `shift+a` 出的是小写 `a`）。
    ///
    /// 只送给当前前台应用——这是全局投递的性质，不是这里的取舍；要求前台由服务层保证。
    fn post_key_global(&self, key: KeyName, modifiers: &[KeyModifier]) -> Result<(), SystemError> {
        let virtual_key = match key {
            KeyName::Char(character) => us_key_code(character).map(|(code, _)| code).unwrap_or(0),
            other => named_key_code(other),
        };
        // 修饰键要**作为独立事件**按下与抬起，不能只在字符事件上挂 flags。
        //
        // 挂 flags 的字符事件同样会把系统的修饰键状态置成「按下」，而这些键的 keyUp 我们从没
        // 发过，系统就一直停在「cmd 按着」——此后用户的每次点击都变成 Cmd+点击（实机踩过，
        // `CGEventSourceFlagsState` 读数里 cmd 恒为 1，真实按一下 Cmd 才复位）。
        //
        // 顺序与真人一致：修饰键按下 → 键按下 → 键抬起 → 修饰键抬起（反序）。每个事件的
        // flags 是「此刻按着的修饰键集合」，所以抬起时逐个把对应的位去掉。
        let mut plan: Vec<(u16, u64, bool)> = Vec::with_capacity(modifiers.len() * 2 + 2);
        let mut pressed = 0u64;
        for modifier in modifiers {
            pressed |= cg_flag(*modifier);
            plan.push((modifier_key_code(*modifier), pressed, true));
        }
        plan.push((virtual_key, pressed, true));
        plan.push((virtual_key, pressed, false));
        for modifier in modifiers.iter().rev() {
            pressed &= !cg_flag(*modifier);
            plan.push((modifier_key_code(*modifier), pressed, false));
        }
        // 先把事件全部建好再投：建的过程中出错时一个都还没投出去，不会留下按着的修饰键。
        let mut events = Vec::with_capacity(plan.len());
        for (virtual_key, flags, key_down) in plan {
            events.push(keyboard_event(virtual_key, flags, key_down)?);
        }
        for event in events {
            // SAFETY: 事件有效；投递是异步的，事件随后由系统消费、由包装释放。
            unsafe { CGEventPost(CG_HID_EVENT_TAP, event.as_CFTypeRef()) };
        }
        Ok(())
    }

    /// 最近 `USER_ACTIVE_SECONDS` 秒内有没有外部输入（见 `UserInputMonitor`）。
    fn user_input_recent(&self) -> bool {
        self.user_input.recent()
    }

    /// 最近 `USER_ACTIVE_SECONDS` 秒内有没有外部的鼠标输入（见 `UserInputMonitor`）。
    fn user_mouse_recent(&self) -> bool {
        self.user_input.mouse_recent()
    }

    /// 左、右、中三个键任一按着就算（`kCGEventSourceStateCombinedSessionState` = 0，键号 0、1、2）。
    fn mouse_button_down(&self) -> bool {
        // SAFETY: 只读系统汇总的按键状态，参数都是合法常量。
        (0..3).any(|button| unsafe { CGEventSourceButtonState(0, button) })
    }

    /// 进程最后一次被用户操作的时刻（见 `UserInputMonitor`）。缺输入监控时恒为 `None`：
    /// 与 `user_input_recent` 同一个取舍，宁可少让路，也不让所有调用在缺授权的机器上一直被挡。
    fn last_app_interaction(&self, pid: i32) -> Option<Instant> {
        self.user_input.last_app_interaction(pid)
    }

    /// 应用当前的键盘焦点元素（`AXFocusedUIElement`），每次现问一次应用。
    ///
    /// 与遍历时读到的 `NodeInfo.focused` 是两件事：那一份由 `FocusTarget` 在这一轮遍历里
    /// **只认第一个**对上的元素，`app.state` 建表之后同一个节点再问必然是 false；
    /// 这里问的是「此刻焦点在谁身上」，才是键盘事件会落到哪里的判据。
    ///
    /// 三种失败分开报，不合并成「没有焦点元素」：超时（对方应用没响应）、缺权限都该让
    /// 调用方如实看到，混进「没有焦点」会让键盘退路被误报成 `element_not_actionable`。
    fn focused_element(&self, pid: i32, deadline: Instant) -> Result<Option<MacNode>, SystemError> {
        if !ax_trusted() {
            return Err(SystemError::PermissionMissing(
                PermissionKind::Accessibility,
            ));
        }
        if Instant::now() >= deadline {
            return Err(SystemError::Ax(AxError::Timeout));
        }
        let value = match AxElement::application(pid).attribute("AXFocusedUIElement") {
            Ok(value) => value,
            // 「这个属性没有值」与「应用没有这个属性」都是「问到了，答案是没有焦点」，
            // 不是失败（没有可编辑元素的窗口、刚起来的应用）。
            Err(code) if code == ax_code::NO_VALUE || code == ax_code::ATTRIBUTE_UNSUPPORTED => {
                return Ok(None);
            }
            // 其余（对方应用没响应、元素失效、没有权限）是这次查询本身失败。
            Err(code) => return Err(SystemError::Ax(ax_error(code))),
        };
        let Some(element) = AxElement::from_value(&value) else {
            // 值不是 AX 元素（个别应用在无焦点时报空值）：当作没有焦点元素。
            return Ok(None);
        };
        // 这个节点本身就是焦点元素，给它一份「焦点就是它自己」的 `FocusTarget` 就够了，
        // 不必再问一次应用（那会多一次跨进程往返）。
        let focus = Arc::new(FocusTarget::new(Some(element.clone())));
        Ok(Some(MacNode::new(element, focus)))
    }

    /// 应用的菜单栏根节点。
    ///
    /// 菜单栏挂在应用元素上（`AXMenuBar` 属性），不在任何窗口树里，所以不能用 `window_root`。
    /// 这里不调 `prepare_app`：菜单栏是原生菜单，不依赖 Chromium 系应用为网页内容建的那棵树。
    fn menu_bar_root(&self, pid: i32, deadline: Instant) -> Result<MacNode, SystemError> {
        if !ax_trusted() {
            return Err(SystemError::PermissionMissing(
                PermissionKind::Accessibility,
            ));
        }
        if Instant::now() >= deadline {
            return Err(SystemError::Ax(AxError::Timeout));
        }
        let value = AxElement::application(pid)
            .attribute("AXMenuBar")
            .map_err(|code| SystemError::Ax(ax_error(code)))?;
        let element = AxElement::from_value(&value).ok_or_else(|| {
            SystemError::Other("AXMenuBar of the app is not an AX element".to_string())
        })?;
        Ok(MacNode::new(element, focus_target(pid)))
    }

    /// 把系统光标移到屏幕坐标。一个 `kCGEventMouseMoved` 就够，不需要按下任何键。
    ///
    /// 全局投递而不是 `CGEventPostToPid`：原型已经证实，往进程投鼠标事件带不带窗口字段
    /// 都不生效；鼠标事件按坐标命中，只能走 HID。
    fn move_mouse(&self, point: Point) -> Result<(), SystemError> {
        let event = mouse_event(CG_EVENT_MOUSE_MOVED, point, 0)?;
        post_event(&event);
        Ok(())
    }

    /// 光标瞬移（`CGWarpMouseCursorPosition`）：不发事件，系统事件流里看不到，输入监视不会把它算成
    /// 用户在动鼠标，压在落点上的别的应用也收不到移动。
    ///
    /// 瞬移之后系统会把本机鼠标的移动压住一小段（资料说约 0.25 秒，**未实机验证**），用户这时推鼠标会
    /// 觉得卡一下；紧接着把鼠标与光标重新关联上（`CGAssociateMouseAndMouseCursorPosition`）据说能立刻解除。
    /// 关联失败只记日志，不影响这次瞬移。
    fn warp_cursor(&self, point: Point) -> Result<(), SystemError> {
        // SAFETY: 按值传坐标的系统调用，没有指针。
        let error = unsafe {
            CGWarpMouseCursorPosition(CGPoint {
                x: point.x,
                y: point.y,
            })
        };
        if error != 0 {
            return Err(SystemError::Other(format!(
                "CGWarpMouseCursorPosition failed: {error}"
            )));
        }
        // SAFETY: 无指针参数。
        let associated = unsafe { CGAssociateMouseAndMouseCursorPosition(1) };
        if associated != 0 {
            log::info!("CGAssociateMouseAndMouseCursorPosition failed after a warp: {associated}");
        }
        Ok(())
    }

    /// 左键拖拽：按下 → 10 次拖拽移动 → 抬起，全部先建好再投。
    ///
    /// 每条事件的时间戳是「基准 + 计划里的偏移」，同时真的按 `DRAG_STEP_INTERVAL` 睡一下：
    /// 只给时间戳不睡，12 条事件会在同一毫秒里挤进目标应用，被当成一次瞬移；只睡不给时间戳，
    /// 应用看到的时间线又与实际不符。两样都要。
    fn drag_mouse(&self, from: Point, to: Point) -> Result<(), SystemError> {
        let plan = drag_event_plan(from, to);
        // 诊断（拖到同进程次要窗口没形成选区）：把计划里的每一条事件打出来，核对有没有按下、
        // 移动的点是否线性、抬起是否落在 `to`、时间偏移是否 16 毫秒一档。
        log::info!(
            "drag plan from ({:.1}, {:.1}) to ({:.1}, {:.1}): {} events: [{}]",
            from.x,
            from.y,
            to.x,
            to.y,
            plan.len(),
            plan.iter()
                .enumerate()
                .map(|(index, (point, pressed, offset_us))| {
                    let kind = if *pressed {
                        "down"
                    } else if index + 1 == plan.len() {
                        "up"
                    } else {
                        "move"
                    };
                    format!("{kind}({:.1}, {:.1})@{offset_us}us", point.x, point.y)
                })
                .collect::<Vec<_>>()
                .join(", ")
        );
        // 基准在**建事件之前**取一次：这样整串事件共用同一条时间轴，与真实输入一致。
        // SAFETY: 无参数查询。
        let base = unsafe { mach_absolute_time() };
        let mut events = Vec::with_capacity(plan.len());
        for (index, (point, pressed, offset_us)) in plan.iter().enumerate() {
            let kind = if *pressed {
                CG_EVENT_LEFT_MOUSE_DOWN
            } else if index + 1 == plan.len() {
                // 计划保证末条是抬起（见 `drag_event_plan`），这里再按位置认一次，
                // 「按下」只看计划给的标记，不靠位置猜。
                CG_EVENT_LEFT_MOUSE_UP
            } else {
                CG_EVENT_LEFT_MOUSE_DRAGGED
            };
            events.push(mouse_event(kind, *point, base + mach_ticks(*offset_us))?);
        }
        // 建的过程出错时一条都还没投，按住状态不存在，直接返回即可。
        let up = events
            .pop()
            .ok_or_else(|| SystemError::Other("the drag plan is empty".to_string()))?;
        // 按下之后无论怎么提前退出（包括 panic），都要把抬起补上：残留「按住左键」比这次
        // 拖拽失败本身更糟。现在投递本身不会失败（`CGEventPost` 没有返回值），这个兜底是给
        // 「以后往投递循环里加可能失败的步骤」留的。用户中途动了鼠标时改在当前位置抬起，
        // 这时把它解除（`armed = false`）。
        struct ReleaseOnDrop<'a> {
            up: &'a CFType,
            armed: bool,
        }
        impl Drop for ReleaseOnDrop<'_> {
            fn drop(&mut self) {
                if self.armed {
                    post_event(self.up);
                }
            }
        }
        let mut release = ReleaseOnDrop {
            up: &up,
            armed: true,
        };
        let started = Instant::now();
        let mut last_point = from;
        for (index, (event, (point, _, _))) in events.iter().zip(&plan).enumerate() {
            // 按下之后每一步前看一眼：用户动了鼠标，落点就跟着真实光标走了（原型实测：用户动鼠标那次，
            // 后台拖访达 1/2 真的移动了文件）。中止：先发 Esc 取消拖放，再在当前位置松开左键。
            // Esc 能不能真的取消拖放还没实测，放进手动验收。
            if index > 0 && self.user_input.pointer_moved_since(started) {
                release.armed = false;
                log::info!("the user moved the mouse during a drag; cancelling it");
                let escape = self.post_key_global(KeyName::Escape, &[]);
                let released = mouse_event(CG_EVENT_LEFT_MOUSE_UP, last_point, 0);
                match released {
                    Ok(event) => post_event(&event),
                    // 建不出当前位置的抬起就退回原定的那一个：总之不能留着按住的左键。
                    Err(_) => post_event(&up),
                }
                if let Err(error) = escape {
                    log::warn!("cannot send Escape to cancel the drag: {error:?}");
                }
                return Err(SystemError::UserInterrupted);
            }
            post_event(event);
            last_point = *point;
            std::thread::sleep(DRAG_STEP_INTERVAL);
        }
        // 兜底在这里触发：正常路径也是靠它投出抬起，不存在「忘了投」的分支。
        Ok(())
    }

    /// 滚 `dx` 列、`dy` 行（契约：正值向下 / 向右）。
    ///
    /// 滚轮事件没有坐标字段，它的落点就是「处理这一条事件时的光标位置」，所以先投一个
    /// `MouseMoved` 把光标挪过去——这是必须的一步，不是优化。
    fn scroll_wheel(&self, point: Point, dx: i32, dy: i32) -> Result<(), SystemError> {
        self.move_mouse(point)?;
        // 滚轮事件没有坐标字段，落点就是处理它时的光标位置，而 `CGEventPost` 是异步的。
        // 等光标到位是防御这个竞态，**没有实测证据说它必要**（见下面常量的说明）。
        wait_cursor_at(point);
        // 符号：`CGEvent` 的纵向 delta 与 AppKit 的 `NSEvent.deltaY` 是同一个字段，
        // 正值是「向上滚」（NSEvent.h：deltaY 的 1 表示 swipe up）；横向同理，正值是向左。
        // 契约要的是「正值向下 / 向右」，所以两个轴都取反（实测确认过）。
        // 参数顺序是 wheel1 纵向、wheel2 横向，与契约的 `(dx, dy)` 相反。
        // SAFETY: null 事件源表示默认源；返回创建规则的对象。
        let event = unsafe {
            CGEventCreateScrollWheelEvent2(
                std::ptr::null(),
                CG_SCROLL_EVENT_UNIT_LINE,
                2,
                -dy,
                -dx,
                0,
            )
        };
        if event.is_null() {
            return Err(SystemError::Other(
                "cannot create a scroll wheel event".to_string(),
            ));
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let event = unsafe { CFType::wrap_under_create_rule(event) };
        post_event(&event);
        Ok(())
    }

    // ---------- 后台原始投递与自动短抢前台 ----------

    /// 只查输入监控这一项：短抢前台前每次都查，不能为它去查屏幕录制（可能另起子进程）。
    fn input_monitoring(&self) -> bool {
        // SAFETY: 无参数的权限查询，不弹框。
        unsafe { CGPreflightListenEventAccess() }
    }

    /// 与读 AX 前开开关的判断（`prepare_app`）同一个依据：包里有 Chromium 内核的框架。
    fn is_chromium(&self, pid: i32) -> bool {
        if let Some(chromium) = self.lock_prepared().get(&pid) {
            return *chromium;
        }
        autoreleasepool(|_| bundle_path_of(pid)).is_some_and(|path| is_chromium_based(&path))
    }

    /// 原始点击：先投一个定向的移动事件，再按次数投按下、抬起，全部经 `CGEventPostToPid`
    /// 定向给目标进程，这一步本身不动系统光标（投之前服务层会把光标瞬移到落点）。每个事件都写字段 51（窗口号）、58（手势编号，同一次点击
    /// 共用一个）与点击计数。只有按下带 Cmd，抬起不带。
    ///
    /// 事件全部先建好再投：建到一半出错时一个都还没投，不会留下没抬起的按下。
    fn post_raw_click(&self, click: RawClick) -> Result<(), SystemError> {
        let gesture = gesture_number();
        let moved = raw_mouse_event(
            CG_EVENT_MOUSE_MOVED,
            click.point,
            0,
            click.window_id,
            gesture,
        )?;
        let mut presses = Vec::with_capacity(click.count as usize);
        for state in 1..=click.count {
            let down = raw_mouse_event(
                CG_EVENT_LEFT_MOUSE_DOWN,
                click.point,
                state,
                click.window_id,
                gesture,
            )?;
            if click.command {
                // SAFETY: 事件有效；只改本对象上的标志位。
                unsafe { CGEventSetFlags(down.as_CFTypeRef(), CG_FLAG_CMD) };
            }
            let up = raw_mouse_event(
                CG_EVENT_LEFT_MOUSE_UP,
                click.point,
                state,
                click.window_id,
                gesture,
            )?;
            presses.push((down, up));
        }
        post_to_pid(click.pid, &moved);
        thread::sleep(RAW_MOVE_SETTLE);
        let last = presses.len();
        for (index, (down, up)) in presses.iter().enumerate() {
            post_to_pid(click.pid, down);
            thread::sleep(RAW_PRESS_DURATION);
            post_to_pid(click.pid, up);
            if index + 1 < last {
                thread::sleep(RAW_CLICK_GAP);
            }
        }
        Ok(())
    }

    /// 后台滚轮：先投一个定向的移动事件，再投写了位置与字段 51、58 的滚轮事件，不带 Cmd，
    /// 定向给目标进程，光标不动（只写 51 不生效，51 + 58 才生效）。
    fn post_raw_wheel(&self, wheel: RawWheel) -> Result<(), SystemError> {
        let gesture = gesture_number();
        let moved = raw_mouse_event(
            CG_EVENT_MOUSE_MOVED,
            wheel.point,
            0,
            wheel.window_id,
            gesture,
        )?;
        // 符号与参数顺序同 `scroll_wheel`：契约是「正值向下 / 向右」，CGEvent 的正值是向上 / 向左。
        // SAFETY: null 事件源表示默认源；返回创建规则的对象。
        let raw = unsafe {
            CGEventCreateScrollWheelEvent2(
                std::ptr::null(),
                CG_SCROLL_EVENT_UNIT_LINE,
                2,
                -wheel.dy,
                -wheel.dx,
                0,
            )
        };
        if raw.is_null() {
            return Err(SystemError::Other(
                "cannot create a scroll wheel event".to_string(),
            ));
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let event = unsafe { CFType::wrap_under_create_rule(raw) };
        // SAFETY: 事件有效；只改本对象上的位置与字段。
        unsafe {
            CGEventSetLocation(
                event.as_CFTypeRef(),
                CGPoint {
                    x: wheel.point.x,
                    y: wheel.point.y,
                },
            );
            CGEventSetIntegerValueField(
                event.as_CFTypeRef(),
                CG_FIELD_WINDOW_NUMBER,
                i64::from(wheel.window_id),
            );
            CGEventSetIntegerValueField(event.as_CFTypeRef(), CG_FIELD_GESTURE, gesture);
        }
        place_in_window(&event, wheel.window_id, wheel.point);
        post_to_pid(wheel.pid, &moved);
        thread::sleep(RAW_MOVE_SETTLE);
        post_to_pid(wheel.pid, &event);
        Ok(())
    }

    /// 全局投递一段文字：与 `post_text` 同样按片挂 unicode 串，只是投进系统输入流
    /// （`kCGHIDEventTap`），由前台应用接收。短抢前台时目标就在前台。
    fn post_text_global(&self, text: &str) -> Result<(), SystemError> {
        for_each_unicode_chunk(text, |units| post_unicode_chunk_global(units))
    }

    /// 读剪贴板的纯文本。没有文本（只有图片、文件）或读不到时为 `None`。
    fn clipboard_text(&self) -> Option<String> {
        autoreleasepool(|_| {
            NSPasteboard::generalPasteboard()
                .stringForType(unsafe { NSPasteboardTypeString })
                .map(|text| text.to_string())
        })
    }

    /// 用纯文本替换剪贴板的全部内容。
    fn set_clipboard_text(&self, text: &str) -> Result<(), SystemError> {
        autoreleasepool(|_| {
            let pasteboard = NSPasteboard::generalPasteboard();
            pasteboard.clearContents();
            let text = NSString::from_str(text);
            if pasteboard.setString_forType(&text, unsafe { NSPasteboardTypeString }) {
                Ok(())
            } else {
                Err(SystemError::Other(
                    "cannot write the pasteboard".to_string(),
                ))
            }
        })
    }

    /// 完整快照：所有 item、每个 item 的所有类型各取一份原始数据。
    ///
    /// 某项数据取不到（提供方没给、惰性数据）就跳过那一项，其余照常留住；一个都留不住时
    /// 按空快照算——恢复时清空，与「本来就空」是同一个结果。
    fn clipboard_snapshot(&self) -> ClipboardSnapshot {
        autoreleasepool(|_| {
            let pasteboard = NSPasteboard::generalPasteboard();
            let Some(items) = pasteboard.pasteboardItems() else {
                return ClipboardSnapshot::Empty;
            };
            let mut snapshot = Vec::new();
            for item in items.iter() {
                let mut types = Vec::new();
                for data_type in item.types().iter() {
                    if let Some(data) = item.dataForType(&data_type) {
                        types.push((data_type.to_string(), data.to_vec()));
                    }
                }
                if !types.is_empty() {
                    snapshot.push(ClipboardItem { types });
                }
            }
            if snapshot.is_empty() {
                ClipboardSnapshot::Empty
            } else {
                ClipboardSnapshot::Items(snapshot)
            }
        })
    }

    /// 把剪贴板恢复成快照里的样子（替换全部内容）。
    fn restore_clipboard(&self, snapshot: &ClipboardSnapshot) -> Result<(), SystemError> {
        autoreleasepool(|_| {
            let pasteboard = NSPasteboard::generalPasteboard();
            // 先清空：空快照也要真的清掉粘贴时写进去的文字。
            pasteboard.clearContents();
            match snapshot {
                ClipboardSnapshot::Empty => Ok(()),
                // macOS 覆写了快照，正常走不到 `Text`；留着是为了不依赖「快照是谁给的」。
                ClipboardSnapshot::Text(text) => {
                    let text = NSString::from_str(text);
                    if pasteboard.setString_forType(&text, unsafe { NSPasteboardTypeString }) {
                        Ok(())
                    } else {
                        Err(SystemError::Other(
                            "cannot restore the pasteboard".to_string(),
                        ))
                    }
                }
                ClipboardSnapshot::Items(items) => {
                    let mut objects = Vec::with_capacity(items.len());
                    for item in items {
                        let pasteboard_item = NSPasteboardItem::new();
                        for (data_type, bytes) in &item.types {
                            let data = NSData::with_bytes(bytes);
                            let data_type = NSString::from_str(data_type);
                            pasteboard_item.setData_forType(&data, &data_type);
                        }
                        objects.push(ProtocolObject::from_retained(pasteboard_item));
                    }
                    if pasteboard.writeObjects(&NSArray::from_retained_slice(&objects)) {
                        Ok(())
                    } else {
                        Err(SystemError::Other(
                            "cannot restore the pasteboard".to_string(),
                        ))
                    }
                }
            }
        })
    }

    fn hold_input(&self) -> Result<(), SystemError> {
        self.input_hold.hold()
    }

    fn release_input(&self) {
        self.input_hold.release();
    }

    fn cursor_position(&self) -> Option<Point> {
        cursor_position()
    }

    fn menu_window_open(&self, pid: i32) -> bool {
        on_screen_windows()
            .iter()
            .any(|window| window.pid == pid && window.layer == MENU_WINDOW_LAYER)
    }

    /// 前台应用开着菜单、正在组字或开着弹出框。
    ///
    /// 读的是用户自己的前台应用（决定 9 的例外）：只看窗口层级、焦点元素的
    /// `AXTextInputMarkedRange` 有没有长度、焦点窗口里有没有 `AXPopover`，不读内容、不回传、不写日志。
    fn front_app_busy(&self) -> bool {
        let Some(front) = self.frontmost_app() else {
            return false;
        };
        let layered = on_screen_windows().iter().any(|window| {
            window.pid == front.pid
                && (window.layer == MENU_WINDOW_LAYER || window.layer == INPUT_CANDIDATE_LAYER)
        });
        if layered {
            return true;
        }
        let composing = focused_attribute(front.pid, "AXFocusedUIElement")
            .and_then(|focused| focused.attribute("AXTextInputMarkedRange").ok())
            .and_then(|value| ax_value::<CFRange>(&value, AX_VALUE_CF_RANGE))
            .is_some_and(|range| range.length > 0);
        if composing {
            return true;
        }
        focused_attribute(front.pid, "AXFocusedWindow")
            .is_some_and(|window| has_popover(&window, POPOVER_SEARCH_DEPTH))
    }

    fn switch_signals(&self) -> SwitchSignals {
        self.user_input.switch_signals()
    }

    /// 窗口列表从上往下第一个含这一点、看得见（不透明度不为 0）、层级低于程序坞那层的窗口。
    fn topmost_window_at(&self, point: Point) -> Option<u32> {
        on_screen_windows()
            .into_iter()
            .find(|window| {
                window.layer < TOPMOST_HIT_MAX_LAYER
                    && window.alpha > 0.0
                    && point.x >= window.bounds.x
                    && point.y >= window.bounds.y
                    && point.x < window.bounds.x + window.bounds.width
                    && point.y < window.bounds.y + window.bounds.height
            })
            .map(|window| window.id)
    }

    /// 含住这一点的全部窗口，从前往后，带层号。判定规则在 `System::pointer_owner_at` 的
    /// 默认实现里，这里只给原始事实。
    fn windows_at_point(&self, point: Point) -> Vec<WindowAtPoint> {
        windows_at_point(point)
    }

    /// 诊断用：按窗口号在屏幕上的窗口列表（`CGWindowListCopyWindowInfo`）里找这个窗口，记层号、
    /// 尺寸、透明度与属主名。不按点找：被拦下时盖住的那个窗口的窗口号已知。
    fn describe_window(&self, window_id: u32) -> String {
        on_screen_windows()
            .into_iter()
            .find(|window| window.id == window_id)
            .map_or_else(
                || "not on screen".to_string(),
                |window| {
                    format!(
                        "layer={} size={:.0}x{:.0} alpha={:.2} owner={:?}",
                        window.layer,
                        window.bounds.width,
                        window.bounds.height,
                        window.alpha,
                        window.owner
                    )
                },
            )
    }

    /// 这一点的程序坞 AX 命中结果。调用方是输入监听的判定线程，不在事件回调里。
    fn dock_icon_at(&self, point: Point) -> bool {
        dock_icon_at(point)
    }

    /// 系统分词（`CFStringTokenizer`，按词的边界、当前语言区域）给出 `index` 所在的那一段。
    /// 点在文本末尾之后时取最后一段（系统双击行尾也选最后一个词）。
    fn word_range(&self, text: &str, index: usize) -> Option<TextRange> {
        let string = CFString::new(text);
        let length = text.encode_utf16().count();
        if length == 0 {
            return None;
        }
        // SAFETY: 取当前语言区域，创建规则交给包装。
        let locale = unsafe { CFLocaleCopyCurrent() };
        let locale = (!locale.is_null()).then(|| unsafe { CFType::wrap_under_create_rule(locale) });
        // SAFETY: 字符串有效、范围在长度以内；返回创建规则的对象。
        let tokenizer = unsafe {
            CFStringTokenizerCreate(
                std::ptr::null(),
                string.as_concrete_TypeRef(),
                CFRange {
                    location: 0,
                    length: length as isize,
                },
                CF_TOKENIZER_UNIT_WORD_BOUNDARY,
                locale
                    .as_ref()
                    .map_or(std::ptr::null(), |locale| locale.as_CFTypeRef()),
            )
        };
        if tokenizer.is_null() {
            return None;
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let tokenizer = unsafe { CFType::wrap_under_create_rule(tokenizer) };
        let at = index.min(length - 1) as isize;
        // SAFETY: 分词器有效，下标在范围内。返回值为 0（`kCFStringTokenizerTokenNone`）表示这里没有词。
        let kind = unsafe { CFStringTokenizerGoToTokenAtIndex(tokenizer.as_CFTypeRef(), at) };
        if kind == 0 {
            return None;
        }
        // SAFETY: 分词器有效，刚定位到一个词。
        let range = unsafe { CFStringTokenizerGetCurrentTokenRange(tokenizer.as_CFTypeRef()) };
        Some(TextRange {
            location: usize::try_from(range.location).ok()?,
            length: usize::try_from(range.length)
                .ok()
                .filter(|length| *length > 0)?,
        })
    }

    /// 在用的各显示器（`CGGetActiveDisplayList`）的全局范围，单位点。
    fn displays(&self) -> Vec<Rect> {
        let mut ids = [0u32; MAX_DISPLAYS];
        let mut count = 0u32;
        // SAFETY: 缓冲区与容量一致，系统最多写这么多个。
        let code =
            unsafe { CGGetActiveDisplayList(MAX_DISPLAYS as u32, ids.as_mut_ptr(), &mut count) };
        if code != 0 {
            return Vec::new();
        }
        ids[..(count as usize).min(MAX_DISPLAYS)]
            .iter()
            .map(|id| {
                // SAFETY: 显示器号来自系统。
                let bounds = unsafe { CGDisplayBounds(*id) };
                Rect {
                    x: bounds.origin.x,
                    y: bounds.origin.y,
                    width: bounds.size.width,
                    height: bounds.size.height,
                }
            })
            .collect()
    }

    /// 输入监视记下的外部光标移动（移动与拖着键移动）。本进程投的移动按来源进程号排除。
    /// 没有输入监控权限时监视没开起来，恒为 false。
    fn user_moved_mouse_since(&self, since: Instant) -> bool {
        self.user_input.pointer_moved_since(since)
    }

    // ---------- 画中画：按窗口取流、真实屏幕上的光标、应用图标（实现在 `macos_view`） ----------

    /// 先核对屏幕录制权限（与截图同一个判法，运行中撤销也认得出），再交给 `macos_view` 起流。
    fn start_view_capture(
        &self,
        window_id: u32,
        max_edge: u32,
        fps: u32,
    ) -> Result<Box<dyn crate::system::ViewCapture>, SystemError> {
        if !self.screen_recording(None) {
            return Err(SystemError::PermissionMissing(
                PermissionKind::ScreenRecording,
            ));
        }
        crate::macos_view::start_capture(window_id, max_edge, fps)
    }

    /// 找这个窗口的 AX 元素挂「窗口销毁」通知；缺辅助功能权限、配不上（同一位置的多个标签页窗口一类）、
    /// 挂不上时只靠定时查窗口列表，不报错。
    fn watch_window(&self, pid: i32, window_id: u32) -> Box<dyn crate::system::WindowWatch> {
        let element = self.matched_windows(pid).ok().and_then(|windows| {
            windows
                .into_iter()
                .find(|(info, _)| info.window_id == window_id)
                .map(|(_, element)| element)
        });
        let observer = element.and_then(|element| WindowObserver::attach(pid, element));
        if observer.is_none() {
            log::info!(
                "view.watch window {window_id}: no destroyed notification; checking the window list only"
            );
        }
        Box::new(MacWindowWatch {
            window_id,
            observer,
            last_check: None,
        })
    }

    fn show_cursor_overlay(
        &self,
        slot: crate::cursor::CursorSlot,
        overlay: crate::system::CursorOverlay,
    ) -> Result<(), SystemError> {
        crate::macos_view::show_overlay(slot, overlay)
    }

    fn hide_cursor_overlay(&self, slot: crate::cursor::CursorSlot) {
        crate::macos_view::hide_overlay(slot);
    }

    fn cursor_windows(&self) -> Vec<u32> {
        crate::macos_view::cursor_window_numbers()
    }

    /// 只按窗口号查 CG 的这一个窗口（`cg_window_facts`），不碰 AX。CG 分不出最小化与在别的桌面（两种都是不在屏上），
    /// `minimized` 一律给 false，`on_screen` 照实给：光标显示与否两种情况一样处理（`cursor_visible`）。
    fn window_state(&self, window_id: u32) -> Option<WindowInfo> {
        let facts = crate::macos::cg_window_facts(window_id)?;
        Some(WindowInfo {
            window_id,
            title: facts.name,
            main: false,
            focused: false,
            minimized: false,
            on_screen: facts.on_screen,
            frame: facts.bounds,
        })
    }

    /// `CGWindowListCreate` 只列排在它前面的在屏窗口的窗口号（不建每个窗口的信息字典），取最后一个，
    /// 就是紧贴在它前面的那个。目标在最前时列表为空。
    fn window_above(&self, window_id: u32) -> Option<u32> {
        // SAFETY: 参数是常量与窗口号；返回值按创建规则交给包装。
        let list = unsafe { CGWindowListCreate(CG_WINDOW_LIST_ON_SCREEN_ABOVE_WINDOW, window_id) };
        if list.is_null() {
            return None;
        }
        // SAFETY: 上面拿到了非空数组；元素是直接存进指针位的窗口号（`CGWindowID`），不是 CF 对象。
        let list: CFArray<u32> = unsafe { CFArray::wrap_under_create_rule(list) };
        list.iter().map(|id| *id).filter(|id| *id != 0).last()
    }

    /// 按窗口的属主进程号找在运行的应用（与 `running_app` 一样不按激活策略过滤）。
    fn window_app(&self, window_id: u32) -> Option<RunningApp> {
        let owner = cg_window_facts(window_id)?.owner;
        autoreleasepool(|_| {
            NSWorkspace::sharedWorkspace()
                .runningApplications()
                .iter()
                .filter_map(|app| running_entry(&app))
                .find(|app| app.pid == owner)
        })
    }

    /// `kill(pid, 0)` 只查不发：进程不在了报 `ESRCH`。别的错误（`EPERM` 等）说明进程还在。
    fn process_alive(&self, pid: i32) -> bool {
        if pid <= 0 {
            return false;
        }
        // SAFETY: 信号 0 不送达任何信号，只查这个进程号。
        let sent = unsafe { libc::kill(pid, 0) };
        sent == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }

    /// 包名不分大小写：先找在运行的应用的应用包，再找已安装的应用；都没有回 `AppNotFound`。
    fn app_icon_png(&self, bundle_id: &str, size: u32) -> Result<Vec<u8>, SystemError> {
        let running = self
            .running_apps()
            .into_iter()
            .find(|app| app.bundle_id.eq_ignore_ascii_case(bundle_id))
            .and_then(|app| bundle_path_of(app.pid));
        let path = match running {
            Some(path) => path,
            None => self
                .installed_apps()
                .into_iter()
                .find(|app| app.bundle_id.eq_ignore_ascii_case(bundle_id))
                .map(|app| app.path)
                .ok_or(SystemError::AppNotFound)?,
        };
        crate::macos_view::icon_png(&path, size)
    }
}

// ---------- 合成鼠标事件 ----------

/// 一次拖拽要投递的事件计划：`(屏幕坐标, 是否按下, 相对起始的时间偏移微秒)`。
///
/// 与投递本身分开：计划是纯计算，可以在没有 CGEvent 的环境里单测。
///
/// 共 `DRAG_STEPS + 2` 条：首条按下（偏移 0）、中间 `DRAG_STEPS` 次移动、末条抬起
/// （偏移 `(DRAG_STEPS + 1) × 16ms`）。坐标按「第几条 / 总间隔数」在起止之间线性插值，
/// 首尾直接取 `from` / `to`，不经过浮点运算，免得被舍入挪开半个像素。
pub fn drag_event_plan(from: Point, to: Point) -> Vec<(Point, bool, u64)> {
    // 间隔数 = 总条数 - 1。按下与抬起也算一步，所以是 DRAG_STEPS + 1。
    let intervals = DRAG_STEPS + 1;
    let step_us = DRAG_STEP_INTERVAL.as_micros() as u64;
    let mut plan = Vec::with_capacity(intervals + 1);
    for index in 0..=intervals {
        let point = match index {
            0 => from,
            index if index == intervals => to,
            index => {
                // 插值比例用 f64 算：起点终点都是点（f64）坐标，不需要取整。
                let ratio = index as f64 / intervals as f64;
                Point {
                    x: from.x + (to.x - from.x) * ratio,
                    y: from.y + (to.y - from.y) * ratio,
                }
            }
        };
        plan.push((point, index == 0, index as u64 * step_us));
    }
    plan
}

/// 建一个鼠标事件并在创建后设上时间戳。`timestamp` 是 mach absolute time，0 表示「由系统定」。
fn mouse_event(kind: u32, point: Point, timestamp: u64) -> Result<CFType, SystemError> {
    let position = CGPoint {
        x: point.x,
        y: point.y,
    };
    // SAFETY: null 事件源表示用默认的事件源；返回创建规则的对象。
    let event =
        unsafe { CGEventCreateMouseEvent(std::ptr::null(), kind, position, CG_MOUSE_BUTTON_LEFT) };
    if event.is_null() {
        return Err(SystemError::Other(
            "cannot create a mouse event".to_string(),
        ));
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    let event = unsafe { CFType::wrap_under_create_rule(event) };
    if timestamp != 0 {
        // SAFETY: 事件有效；只改本对象上的时间戳。
        unsafe { CGEventSetTimestamp(event.as_CFTypeRef(), timestamp) };
    }
    Ok(event)
}

/// 把事件投进系统输入流。`CGEventPost` 没有返回值，投递是异步的，事件随后由系统消费、
/// 由包装释放。
fn post_event(event: &CFType) {
    // SAFETY: 事件有效。
    unsafe { CGEventPost(CG_HID_EVENT_TAP, event.as_CFTypeRef()) };
}

/// 读系统光标此刻所在的屏幕坐标；读不到返回 `None`。
fn cursor_position() -> Option<Point> {
    // SAFETY: null 表示「当前鼠标位置事件」；返回创建规则的对象。
    let raw = unsafe { CGEventCreate(std::ptr::null()) };
    if raw.is_null() {
        return None;
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    let event = unsafe { CFType::wrap_under_create_rule(raw) };
    // SAFETY: 事件有效。
    let location = unsafe { CGEventGetLocation(event.as_CFTypeRef()) };
    Some(Point {
        x: location.x,
        y: location.y,
    })
}

/// 等光标真的到 `point` 再返回；超时或读不到位置就照常返回，让调用方接着投。
///
/// 滚轮事件没有坐标字段，落点就是「处理它时的光标位置」，而 `CGEventPost` 是异步的，
/// 所以「先移动再投滚轮」之间理论上存在竞态。**这一层是防御性的，没有实测证据说它必要**：
/// 去掉它做对照，单次复验照样滚对。当时真正让滚轮失效的是落点算到了屏幕外。
///
/// 读不到或超时**不报错**：光标位置读不出来是系统状态问题，与「这次滚动能不能做」无关；
/// 判成失败会让一次本来可能成功的滚动直接作废。最坏情况是退化成不等。
///
/// 等待期间用户如果开始操作，光标会被挪走，这里等不到就超时投出去——那种情况下
/// `check_mouse_action` 的用户活动检查本来就是放行之后的竞态，属于无法消除的窗口。
fn wait_cursor_at(point: Point) {
    let deadline = Instant::now() + SCROLL_CURSOR_SETTLE_TIMEOUT;
    loop {
        if let Some(at) = cursor_position()
            && (at.x - point.x).abs() <= SCROLL_CURSOR_EPSILON
            && (at.y - point.y).abs() <= SCROLL_CURSOR_EPSILON
        {
            return;
        }
        if Instant::now() >= deadline {
            return;
        }
        thread::sleep(SCROLL_CURSOR_POLL);
    }
}

/// 微秒换算成 mach 绝对时间的刻度数。
///
/// 换算公式：`nanos = ticks × numer / denom`，所以 `ticks = micros × 1000 × denom / numer`。
/// 用 `u128` 中间量：Apple Silicon 上是 `micros × 3 / 125` 再乘 1000，先除后乘会掉好几格。
/// 取不到比例（理论上不会）时按「一格 1 纳秒」处理——Intel Mac 上本来就是 1/1。
fn mach_ticks(micros: u64) -> u64 {
    let mut info = MachTimebaseInfo::default();
    // SAFETY: 输出指针指向本栈上的结构体。
    let status = unsafe { mach_timebase_info(&mut info) };
    if status != 0 || info.numer == 0 || info.denom == 0 {
        return micros * 1_000;
    }
    (u128::from(micros) * 1_000 * u128::from(info.denom) / u128::from(info.numer)) as u64
}

/// 建一个原始投递用的鼠标事件：位置、点击计数，加上未公开的字段 51（窗口号）、58（手势编号）。
/// 修饰键清零：按下要不要带 Cmd 由调用方单独设，抬起一律不带。
fn raw_mouse_event(
    kind: u32,
    point: Point,
    click_state: u32,
    window_id: u32,
    gesture: i64,
) -> Result<CFType, SystemError> {
    let event = mouse_event(kind, point, 0)?;
    // SAFETY: 事件有效；只改本对象上的字段与标志位。
    unsafe {
        CGEventSetFlags(event.as_CFTypeRef(), 0);
        CGEventSetIntegerValueField(
            event.as_CFTypeRef(),
            CG_FIELD_CLICK_STATE,
            i64::from(click_state),
        );
        CGEventSetIntegerValueField(
            event.as_CFTypeRef(),
            CG_FIELD_WINDOW_NUMBER,
            i64::from(window_id),
        );
        CGEventSetIntegerValueField(event.as_CFTypeRef(), CG_FIELD_GESTURE, gesture);
    }
    place_in_window(&event, window_id, point);
    Ok(event)
}

/// `void CGEventSetWindowLocation(CGEventRef, CGPoint)`，未公开。
type SetWindowLocationFn = unsafe extern "C" fn(CFTypeRef, CGPoint);

/// 给写了窗口号的鼠标事件补上它在那个窗口里的位置（左上角为原点），`point` 是屏幕坐标。
///
/// macOS 27 实测：只写窗口号不写它，应用读到的窗口内坐标恒为左上角，后台点击、滚轮不论落点在哪都打在窗口左上角。
/// macOS 15 实测不写也准，原样不动。没有对应的事件字段，只能用未公开的函数，照 `carbon_front_pid` 按名字查找：
/// 查不到、或读不到窗口位置时照旧投。
fn place_in_window(event: &CFType, window_id: u32, point: Point) {
    static SET_LOCATION: std::sync::OnceLock<Option<SetWindowLocationFn>> =
        std::sync::OnceLock::new();
    let set_location = *SET_LOCATION.get_or_init(|| {
        let version = sysctl_string("kern.osproductversion").unwrap_or_default();
        if !needs_window_location(&version) {
            return None;
        }
        // SAFETY: 按名字在已加载的映像里查全局符号，查不到返回空指针。
        let symbol =
            unsafe { libc::dlsym(libc::RTLD_DEFAULT, c"CGEventSetWindowLocation".as_ptr()) };
        if symbol.is_null() {
            log::warn!("CGEventSetWindowLocation is unavailable; background clicks may miss");
            return None;
        }
        // SAFETY: 符号就是这个 C 函数：收事件与按值传的坐标，没有返回值。
        Some(unsafe { std::mem::transmute::<*mut c_void, SetWindowLocationFn>(symbol) })
    });
    let Some(set_location) = set_location else {
        return;
    };
    let Some(window) = cg_window_facts(window_id) else {
        log::info!("no bounds for window {window_id}; the click location in it is left unset");
        return;
    };
    let location = CGPoint {
        x: point.x - window.bounds.x,
        y: point.y - window.bounds.y,
    };
    // SAFETY: 事件有效；只改本对象上的窗口内坐标。
    unsafe { set_location(event.as_CFTypeRef(), location) };
}

/// 这个系统上写了窗口号的鼠标事件要不要另写窗口内坐标：主版本在 15 之后，或认不出版本。
fn needs_window_location(os_version: &str) -> bool {
    let major = os_version
        .split('.')
        .next()
        .and_then(|major| major.parse::<u32>().ok());
    major.is_none_or(|major| major > 15)
}

/// 一次原始点击或滚轮用的手势编号（字段 58）。同一次投递共用一个，每次换一个新的：
/// 取 mach 时钟的低位，与原型每次取 `clock()` 的做法一样。字段的含义是推断，只知道缺它不行。
fn gesture_number() -> i64 {
    // SAFETY: 无参数查询。
    let now = unsafe { mach_absolute_time() };
    (now % 1_000_000) as i64 + 1
}

/// 把事件定向投给进程，不经过坐标命中，也不移动系统光标。
fn post_to_pid(pid: i32, event: &CFType) {
    // SAFETY: 事件有效；投递是异步的，事件随后由系统消费、由包装释放。
    unsafe { CGEventPostToPid(pid, event.as_CFTypeRef()) };
}

/// 此刻在屏幕上的一个窗口（`CGWindowList`），从最上面往下排。
struct ScreenWindow {
    pid: i32,
    /// `CGWindowID`；读不到为 0（不会与真实窗口号相同）。
    id: u32,
    layer: i64,
    bounds: Rect,
    /// 不透明度：0 是看不见的窗口（透明的覆盖层），不挡点击的落点判断。
    alpha: f64,
    /// 属主应用的显示名（`kCGWindowOwnerName`）。只给诊断日志用，不参与判定。
    owner: String,
}

/// 此刻在屏幕上的窗口，从最上面往下排（`CGWindowListCopyWindowInfo` 给的就是这个顺序）。
///
/// 不含画中画真实屏幕上的光标窗口（几个对话各有一个，全部去掉）：它们是小程序自己的窗口，各自紧贴在目标窗口
/// 上一层，常常正好停在下一次要点的位置上。落点上有哪些窗口、最上面是谁、用户的输入落在谁头上，这些判断都从
/// 这份列表出发，在这里去掉它们就一处都不漏（与 `system::without_cursor_windows` 同一条规则，那里是给按窗口号
/// 列表用的）。
fn on_screen_windows() -> Vec<ScreenWindow> {
    let cursors = crate::macos_view::cursor_window_numbers();
    // SAFETY: 参数都是常量；返回值按创建规则交给包装。
    let list = unsafe {
        CGWindowListCopyWindowInfo(
            CG_WINDOW_LIST_ON_SCREEN_ONLY | CG_WINDOW_LIST_EXCLUDE_DESKTOP,
            0,
        )
    };
    if list.is_null() {
        return Vec::new();
    }
    // SAFETY: 上面拿到了非空数组，元素都是字典。
    let list: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_create_rule(list) };
    // SAFETY: 框架里的全局 CFString 常量。
    let key = |name: CFStringRef| unsafe { CFString::wrap_under_get_rule(name) };
    let (owner_key, bounds_key, layer_key, number_key, alpha_key, owner_name_key) = unsafe {
        (
            key(kCGWindowOwnerPID),
            key(kCGWindowBounds),
            key(kCGWindowLayer),
            key(kCGWindowNumber),
            key(kCGWindowAlpha),
            key(kCGWindowOwnerName),
        )
    };
    list.iter()
        .filter_map(|info| {
            let number = |key: &CFString| {
                info.find(key)
                    .and_then(|value| value.downcast::<CFNumber>())
                    .and_then(|number| number.to_i64())
            };
            let pid = i32::try_from(number(&owner_key)?).ok()?;
            let bounds = info.find(&bounds_key)?;
            let mut rect = CGRect::default();
            // SAFETY: 窗口信息里的 bounds 是 CGRect 的字典表示；出参指向本地变量。
            let ok = unsafe {
                bounds.type_of() == CFDictionary::<CFType, CFType>::type_id()
                    && CGRectMakeWithDictionaryRepresentation(
                        bounds.as_CFTypeRef() as CFDictionaryRef,
                        &mut rect,
                    )
            };
            if !ok {
                return None;
            }
            Some(ScreenWindow {
                pid,
                id: number(&number_key)
                    .and_then(|id| u32::try_from(id).ok())
                    .unwrap_or(0),
                alpha: info
                    .find(&alpha_key)
                    .and_then(|value| value.downcast::<CFNumber>())
                    .and_then(|number| number.to_f64())
                    .unwrap_or(1.0),
                layer: number(&layer_key).unwrap_or(NORMAL_WINDOW_LAYER),
                bounds: Rect {
                    x: rect.origin.x,
                    y: rect.origin.y,
                    width: rect.size.width,
                    height: rect.size.height,
                },
                owner: info
                    .find(&owner_name_key)
                    .and_then(|value| cf_string(&value))
                    .unwrap_or_default(),
            })
        })
        .filter(|window| !cursors.contains(&window.id))
        .collect()
}

/// 元素往下 `depth` 层里有没有 `AXPopover`（只读角色，不读内容）。
fn has_popover(element: &AxElement, depth: usize) -> bool {
    if depth == 0 {
        return false;
    }
    let Ok(children) = element.attribute("AXChildren") else {
        return false;
    };
    elements_of(&children).iter().any(|child| {
        let popover = child
            .attribute("AXRole")
            .ok()
            .and_then(|value| cf_string(&value))
            .is_some_and(|role| role == "AXPopover");
        popover || has_popover(child, depth - 1)
    })
}

// ---------- 合成键盘事件 ----------

/// 修饰键对应的 `CGEventFlags` 位。
fn cg_flag(modifier: KeyModifier) -> u64 {
    match modifier {
        KeyModifier::Cmd => CG_FLAG_CMD,
        KeyModifier::Shift => CG_FLAG_SHIFT,
        KeyModifier::Alt => CG_FLAG_ALT,
        KeyModifier::Ctrl => CG_FLAG_CTRL,
    }
}

/// 清单里的功能键对应的虚拟键位（`HIToolbox/Events.h` 的 `kVK_*`）。
fn named_key_code(key: KeyName) -> u16 {
    match key {
        // `KeyName::Char` 不会走到这里；真到了就是没有可用的键位，用 0（A 键位置）。
        KeyName::Char(_) => 0,
        KeyName::Return => 0x24,
        KeyName::Tab => 0x30,
        KeyName::Space => 0x31,
        KeyName::Delete => 0x33,
        KeyName::Escape => 0x35,
        KeyName::Left => 0x7B,
        KeyName::Right => 0x7C,
        KeyName::Down => 0x7D,
        KeyName::Up => 0x7E,
    }
}

/// 修饰键**左键**的键位（`Events.h` 的 `kVK_Command` 等）。全局投递时要按这几个键，
/// 系统才会把修饰键状态真的按下与抬起。
fn modifier_key_code(modifier: KeyModifier) -> u16 {
    match modifier {
        KeyModifier::Cmd => 0x37,
        KeyModifier::Shift => 0x38,
        KeyModifier::Alt => 0x3A,
        KeyModifier::Ctrl => 0x3B,
    }
}

/// 可打印 ASCII 在美式键盘上的键位，以及是否需要按住 shift。
///
/// 为什么不直接用 `CGEventKeyboardSetUnicodeString` 发字符键：组合键靠虚拟键位匹配
/// （`cmd+s` 的 `s` 是键位 0x01），只挂 unicode 串时应用收不到快捷键。
/// 布局按美式键盘（ANSI）算：本机若是别的布局，字符键打出来的可能不是请求的那个字符，
/// 这是「不碰系统输入法、按物理键位发」的代价，**实机走查要按实际布局复核**。
fn us_key_code(character: char) -> Option<(u16, bool)> {
    // 字母：大小写共用同一个键位，大写要补 shift。
    let letter = match character.to_ascii_lowercase() {
        'a' => 0x00,
        's' => 0x01,
        'd' => 0x02,
        'f' => 0x03,
        'h' => 0x04,
        'g' => 0x05,
        'z' => 0x06,
        'x' => 0x07,
        'c' => 0x08,
        'v' => 0x09,
        'b' => 0x0B,
        'q' => 0x0C,
        'w' => 0x0D,
        'e' => 0x0E,
        'r' => 0x0F,
        'y' => 0x10,
        't' => 0x11,
        'o' => 0x1F,
        'u' => 0x20,
        'i' => 0x22,
        'p' => 0x23,
        'l' => 0x25,
        'j' => 0x26,
        'k' => 0x28,
        'n' => 0x2D,
        'm' => 0x2E,
        _ => return us_symbol_key_code(character),
    };
    Some((letter, character.is_ascii_uppercase()))
}

/// 数字与标点：同一个键位上排着两个字符时，上排那个要按住 shift。
fn us_symbol_key_code(character: char) -> Option<(u16, bool)> {
    Some(match character {
        ' ' => (0x31, false),
        '1' => (0x12, false),
        '!' => (0x12, true),
        '2' => (0x13, false),
        '@' => (0x13, true),
        '3' => (0x14, false),
        '#' => (0x14, true),
        '4' => (0x15, false),
        '$' => (0x15, true),
        '5' => (0x17, false),
        '%' => (0x17, true),
        '6' => (0x16, false),
        '^' => (0x16, true),
        '7' => (0x1A, false),
        '&' => (0x1A, true),
        '8' => (0x1C, false),
        '*' => (0x1C, true),
        '9' => (0x19, false),
        '(' => (0x19, true),
        '0' => (0x1D, false),
        ')' => (0x1D, true),
        '-' => (0x1B, false),
        '_' => (0x1B, true),
        '=' => (0x18, false),
        '+' => (0x18, true),
        '[' => (0x21, false),
        '{' => (0x21, true),
        ']' => (0x1E, false),
        '}' => (0x1E, true),
        '\\' => (0x2A, false),
        '|' => (0x2A, true),
        ';' => (0x29, false),
        ':' => (0x29, true),
        '\'' => (0x27, false),
        '"' => (0x27, true),
        ',' => (0x2B, false),
        '<' => (0x2B, true),
        '.' => (0x2F, false),
        '>' => (0x2F, true),
        '/' => (0x2C, false),
        '?' => (0x2C, true),
        '`' => (0x32, false),
        '~' => (0x32, true),
        _ => return None,
    })
}

/// 把文字按 `MAX_UNITS_PER_EVENT` 切成 UTF-16 片，逐片交给 `post`。
/// 按字符边界切块，不切断代理对（否则半个 emoji 会被当成一个孤立的替换字符送出去）。
fn for_each_unicode_chunk(
    text: &str,
    mut post: impl FnMut(&[u16]) -> Result<(), SystemError>,
) -> Result<(), SystemError> {
    let mut chunk: Vec<u16> = Vec::new();
    for character in text.chars() {
        let mut units = [0u16; 2];
        let encoded = character.encode_utf16(&mut units);
        if chunk.len() + encoded.len() > MAX_UNITS_PER_EVENT {
            post(&chunk)?;
            chunk.clear();
        }
        chunk.extend_from_slice(encoded);
    }
    if !chunk.is_empty() {
        post(&chunk)?;
    }
    Ok(())
}

/// 全局投递一段 UTF-16 文字：一对 keyDown / keyUp 进系统输入流，由前台应用接收。
fn post_unicode_chunk_global(units: &[u16]) -> Result<(), SystemError> {
    for key_down in [true, false] {
        let event = keyboard_event(0, 0, key_down)?;
        // SAFETY: 事件有效；`units` 在本次调用期间一直有效。
        unsafe {
            CGEventKeyboardSetUnicodeString(event.as_CFTypeRef(), units.len(), units.as_ptr());
        }
        post_event(&event);
    }
    Ok(())
}

/// 投递一段 UTF-16 文字：一对 keyDown / keyUp，文字挂在 unicode 串上。
fn post_unicode_chunk(pid: i32, units: &[u16]) -> Result<(), SystemError> {
    for key_down in [true, false] {
        let event = keyboard_event(0, 0, key_down)?;
        // SAFETY: 事件有效；`units` 在本次调用期间一直有效。
        unsafe {
            CGEventKeyboardSetUnicodeString(event.as_CFTypeRef(), units.len(), units.as_ptr());
        }
        // SAFETY: 两个参数都有效。投递是异步的，事件随后由系统消费、由包装释放。
        unsafe { CGEventPostToPid(pid, event.as_CFTypeRef()) };
    }
    Ok(())
}

/// 定向投递一次按键要建的事件。
///
/// 键位码与字符照真实键盘按同一个键时目标应用收到的事件来填；标志位只放修饰键（字符键大写
/// 补 shift），不照真实键盘（例如不含真实方向键带的数字小键盘位与 Fn 位）。字符尤其要对：
/// 命名键不挂字符时，别的应用开着菜单、或前台有输入框且是中文输入法时实测会被丢掉
/// （详见 `MacSystem::post_key`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirectedKeyEvent {
    /// 键位码（`kVK_*`）。字符键按美式键盘查，查不到的（如中文）用 0；命名键用它的标准键位。
    pub virtual_key: u16,
    /// 事件的标志位（`CGEventFlags`）：修饰键各自的位；字符键在美式键盘上要按住 shift 时
    /// 再补上 shift 位。
    pub flags: u64,
    /// 挂在事件上的字符（`CGEventKeyboardSetUnicodeString`）。字符键是字符本身（含中文等
    /// 非 ASCII）；命名键是真实键盘按下时应用收到的字符，见 `named_key_text`。
    pub text: char,
}

/// 按键名与修饰键算出定向投递要建的事件（纯计算，可单测）。
pub fn directed_key_event(key: KeyName, modifiers: &[KeyModifier]) -> DirectedKeyEvent {
    let mut flags = 0u64;
    for modifier in modifiers {
        flags |= cg_flag(*modifier);
    }
    let (virtual_key, text) = match key {
        KeyName::Char(character) => {
            let (virtual_key, shifted) = us_key_code(character).unwrap_or((0, false));
            if shifted {
                // 大写字符在美式键盘上是 shift + 同一个键位。标志位对定向投递不起作用，
                // 补上只是让 shift 位与真实键盘一致；大写真正靠的是挂上的字符本身。
                flags |= CG_FLAG_SHIFT;
            }
            (virtual_key, character)
        }
        named => (named_key_code(named), named_key_text(named)),
    };
    DirectedKeyEvent {
        virtual_key,
        flags,
        text,
    }
}

/// 命名键在真实键盘上按下时，应用收到的事件里带的字符（`NSEvent.characters`）。
///
/// 这些值不是自定的：回车、Tab、空格、退格、Esc 是对应的控制字符（退格键是 DEL，U+007F）；
/// 方向键是 AppKit 的功能键码位 `NSUpArrowFunctionKey`、`NSDownArrowFunctionKey`、
/// `NSLeftArrowFunctionKey`、`NSRightArrowFunctionKey`（U+F700～U+F703）。
fn named_key_text(key: KeyName) -> char {
    match key {
        // `KeyName::Char` 不会走到这里；真到了就挂字符本身。
        KeyName::Char(character) => character,
        KeyName::Return => '\u{000D}',
        KeyName::Tab => '\u{0009}',
        KeyName::Space => '\u{0020}',
        KeyName::Delete => '\u{007F}',
        KeyName::Escape => '\u{001B}',
        KeyName::Up => '\u{F700}',
        KeyName::Down => '\u{F701}',
        KeyName::Left => '\u{F702}',
        KeyName::Right => '\u{F703}',
    }
}

/// 定向投递一次按键：按下与抬起各建一个事件，都带 `key` 的键位码、标志位与字符
/// （每个键都挂字符，原因见 `DirectedKeyEvent`），用 `CGEventPostToPid` 投给 `pid`。
fn post_key_event(pid: i32, key: DirectedKeyEvent) -> Result<(), SystemError> {
    let mut buffer = [0u16; 2];
    let units = key.text.encode_utf16(&mut buffer);
    for key_down in [true, false] {
        let event = keyboard_event(key.virtual_key, key.flags, key_down)?;
        // SAFETY: 事件有效；`units` 在本次调用期间一直有效。
        unsafe {
            CGEventKeyboardSetUnicodeString(event.as_CFTypeRef(), units.len(), units.as_ptr())
        };
        // SAFETY: 两个参数都有效，投递语义同上。
        unsafe { CGEventPostToPid(pid, event.as_CFTypeRef()) };
    }
    Ok(())
}

/// 建一个关键事件；`flags` 在创建后单独设（创建函数只收键位与按下/抬起）。
fn keyboard_event(virtual_key: u16, flags: u64, key_down: bool) -> Result<CFType, SystemError> {
    // SAFETY: `null` 事件源表示用默认的事件源；返回创建规则的对象。
    let event = unsafe { CGEventCreateKeyboardEvent(std::ptr::null(), virtual_key, key_down) };
    if event.is_null() {
        return Err(SystemError::Other(
            "cannot create a keyboard event".to_string(),
        ));
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    let event = unsafe { CFType::wrap_under_create_rule(event) };
    // SAFETY: 事件有效；只改本对象上的标志位。
    unsafe { CGEventSetFlags(event.as_CFTypeRef(), flags) };
    Ok(event)
}

// ---------- AX 元素与节点 ----------

/// 一个 AXUIElement 的引用（由 CFType 管引用计数）。
///
/// `Send`/`Sync`：编号表要把元素引用跨连接线程保留下来（动作落在 `app.state` 当时读到的元素上），
/// 需要它。CF 对象的引用计数是原子的；AX 调用本身由服务层的串行锁保证同一时刻只有一个请求在问
/// 同一个应用，不会有两个线程同时用同一个元素。
#[derive(Clone)]
struct AxElement(CFType);

// 相等与哈希按 CFEqual / CFHash：两个引用指向同一个界面元素就相等。挑看得见的子元素时用集合判断
// （`visible_subset`），表格的行可能成千上万，不能逐个比较。
impl PartialEq for AxElement {
    fn eq(&self, other: &AxElement) -> bool {
        self.0 == other.0
    }
}

impl Eq for AxElement {}

impl std::hash::Hash for AxElement {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        // SAFETY: 元素有效，CFHash 只读。
        unsafe { CFHash(self.0.as_CFTypeRef()) }.hash(state);
    }
}

// SAFETY: 见上：只做引用计数的复制与串行的 AX 调用，没有并发访问同一元素的情况。
unsafe impl Send for AxElement {}
unsafe impl Sync for AxElement {}

impl AxElement {
    fn application(pid: i32) -> AxElement {
        // SAFETY: 按进程号建应用元素（不跨进程），创建规则交给包装释放。
        AxElement(unsafe { CFType::wrap_under_create_rule(AXUIElementCreateApplication(pid)) })
    }

    /// CF 值是 AXUIElement 才包成元素。
    fn from_value(value: &CFType) -> Option<AxElement> {
        // SAFETY: 读类型号，无副作用。
        (value.type_of() == unsafe { AXUIElementGetTypeID() }).then(|| AxElement(value.clone()))
    }

    fn raw(&self) -> AXUIElementRef {
        self.0.as_CFTypeRef()
    }

    fn attribute(&self, name: &str) -> Result<CFType, i32> {
        let name = CFString::new(name);
        let mut value: CFTypeRef = std::ptr::null();
        // SAFETY: 元素与属性名都是有效对象；成功时按创建规则拿到值。
        let code = unsafe {
            AXUIElementCopyAttributeValue(self.raw(), name.as_concrete_TypeRef(), &mut value)
        };
        if code != ax_code::SUCCESS {
            return Err(code);
        }
        if value.is_null() {
            return Err(ax_code::NO_VALUE);
        }
        // SAFETY: 上面按创建规则拿到了非空值。
        Ok(unsafe { CFType::wrap_under_create_rule(value) })
    }

    /// 一次跨进程调用读多个属性（`AXUIElementCopyMultipleAttributeValues`），比逐个读快得多：
    /// 遍历一个窗口要读几千个节点，每个属性一次往返会把时间耗在进程间通信上。
    /// 每一项是这个属性的值或它自己的 AX 错误码（如不支持、没有值）；整次调用失败返回 AX 错误码。
    /// 对方不支持批量读时退回逐个读。
    fn attributes(&self, names: &[&str]) -> Result<Vec<Result<CFType, i32>>, i32> {
        let keys: Vec<CFString> = names.iter().map(|name| CFString::new(name)).collect();
        let keys = CFArray::from_CFTypes(&keys);
        let mut values: CFArrayRef = std::ptr::null();
        // SAFETY: 元素与属性名数组都是有效对象；options 为 0 表示某个属性出错时照常读其余的，
        // 出错的那一项放一个 AXError 类型的 AXValue。
        let code = unsafe {
            AXUIElementCopyMultipleAttributeValues(
                self.raw(),
                keys.as_concrete_TypeRef(),
                0,
                &mut values,
            )
        };
        if code == ax_code::SUCCESS && !values.is_null() {
            // SAFETY: 上面按创建规则拿到了非空数组。
            let values: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(values) };
            if values.len() as usize == names.len() {
                return Ok(values
                    .iter()
                    .map(|value| match ax_error_code(&value) {
                        Some(code) => Err(code),
                        None => Ok(value.clone()),
                    })
                    .collect());
            }
        }
        if is_fatal(code) {
            return Err(code);
        }
        names
            .iter()
            .map(|name| match self.attribute(name) {
                Err(code) if is_fatal(code) => Err(code),
                entry => Ok(entry),
            })
            .collect()
    }

    /// 属性能不能设置（`AXUIElementIsAttributeSettable`）。调用失败按不能设置处理。
    fn is_settable(&self, name: &str) -> bool {
        let name = CFString::new(name);
        let mut settable: Boolean = 0;
        // SAFETY: 元素与属性名都是有效对象；出参指向本地变量。
        let code = unsafe {
            AXUIElementIsAttributeSettable(self.raw(), name.as_concrete_TypeRef(), &mut settable)
        };
        code == ax_code::SUCCESS && settable != 0
    }

    fn actions(&self) -> Vec<String> {
        let mut names: CFArrayRef = std::ptr::null();
        // SAFETY: 元素有效；成功时按创建规则拿到数组。
        let code = unsafe { AXUIElementCopyActionNames(self.raw(), &mut names) };
        if code != ax_code::SUCCESS || names.is_null() {
            return Vec::new();
        }
        // SAFETY: 上面按创建规则拿到了非空数组。
        let names: CFArray<CFType> = unsafe { CFArray::wrap_under_create_rule(names) };
        names.iter().filter_map(|name| cf_string(&name)).collect()
    }

    /// 执行一个 AX 动作（`AXPress`、`AXScrollDownByPage` 一类）。动作在不在列表里由服务层判断，
    /// 这里只管真的去做。
    fn perform_action(&self, action: &str) -> Result<(), AxError> {
        let action = CFString::new(action);
        // SAFETY: 元素与动作名都是有效对象。
        let code = unsafe { AXUIElementPerformAction(self.raw(), action.as_concrete_TypeRef()) };
        ax_result(code)
    }

    /// 给一个字符串属性赋值（`AXValue`、`AXSelectedText`）。
    ///
    /// AX 只认字符串给文字属性：不转成 CFString 系统会回「类型不对」，界面上什么都不发生。
    fn set_text(&self, name: &str, text: &str) -> Result<(), AxError> {
        let name = CFString::new(name);
        let value = CFString::new(text);
        // SAFETY: 元素、属性名与值都是有效对象。
        let code = unsafe {
            AXUIElementSetAttributeValue(
                self.raw(),
                name.as_concrete_TypeRef(),
                value.as_CFTypeRef(),
            )
        };
        ax_result(code)
    }

    /// 设一个布尔属性，返回 AX 错误码（只用于日志：AX 的返回码不可靠，原型实测）。
    fn set_bool(&self, name: &str, value: bool) -> i32 {
        let name = CFString::new(name);
        let value = if value {
            CFBoolean::true_value()
        } else {
            CFBoolean::false_value()
        };
        // SAFETY: 元素、属性名与值都是有效对象。
        unsafe {
            AXUIElementSetAttributeValue(
                self.raw(),
                name.as_concrete_TypeRef(),
                value.as_CFTypeRef(),
            )
        }
    }

    /// 给一个数值属性赋值（滚动条的 `AXValue`）。
    ///
    /// 必须写成 CFNumber：滚动条的位置是数字，写成字符串时真机回「类型不对」（-25201），
    /// 界面上什么都不发生，而且从返回码里看不出是类型写错了。
    fn set_number(&self, name: &str, value: f64) -> Result<(), AxError> {
        let name = CFString::new(name);
        let value = CFNumber::from(value);
        // SAFETY: 元素、属性名与值都是有效对象。
        let code = unsafe {
            AXUIElementSetAttributeValue(
                self.raw(),
                name.as_concrete_TypeRef(),
                value.as_CFTypeRef(),
            )
        };
        ax_result(code)
    }
}

/// 这几种错误说明整个元素读不了，不必再逐个属性重试。
fn is_fatal(code: i32) -> bool {
    matches!(
        code,
        ax_code::CANNOT_COMPLETE | ax_code::INVALID_UI_ELEMENT | ax_code::API_DISABLED
    )
}

fn ax_error(code: i32) -> AxError {
    match code {
        ax_code::CANNOT_COMPLETE => AxError::Timeout,
        ax_code::INVALID_UI_ELEMENT => AxError::Invalid,
        ax_code::API_DISABLED => AxError::NotTrusted,
        other => AxError::Other(other),
    }
}

/// AX 调用的返回码转结果：成功为 `Ok`，其余按错误码归类。
fn ax_result(code: i32) -> Result<(), AxError> {
    if code == ax_code::SUCCESS {
        Ok(())
    } else {
        Err(ax_error(code))
    }
}

/// 节点上一次批量读的属性，顺序与 `NodeAttr` 一致。
///
/// 节点自己的 `AXFocused` 只当兜底（`NodeInfo.self_focused`）：实测访达侧栏的几十个单元格都报
/// 自己有焦点，「有焦点」以应用的 `AXFocusedUIElement` 为准（见 `FocusTarget`）；应用级焦点读不到
/// 时（Chromium 内核的应用在后台）才看它，那时只有 DOM 焦点所在的元素报它（11-04 实测）。
/// 同一次批量读里多读一项，不多一次跨进程往返。
///
/// 后三项是容器报的「看得见的那部分」（见 `system::visible_subset`）：列表报
/// `AXVisibleChildren`，表格、大纲报 `AXRows` 与 `AXVisibleRows`；不支持的元素在批量读里只是这一项报错，不多一次往返。
const NODE_ATTRIBUTES: [&str; 16] = [
    "AXRole",
    "AXSubrole",
    "AXTitle",
    "AXValue",
    "AXDescription",
    "AXEnabled",
    "AXSelected",
    "AXPosition",
    "AXSize",
    "AXSelectedText",
    "AXExpanded",
    "AXChildren",
    "AXFocused",
    "AXVisibleChildren",
    "AXRows",
    "AXVisibleRows",
];

#[derive(Clone, Copy)]
enum NodeAttr {
    Role,
    Subrole,
    Title,
    Value,
    Description,
    Enabled,
    Selected,
    Position,
    Size,
    SelectedText,
    Expanded,
    Children,
    Focused,
    VisibleChildren,
    Rows,
    VisibleRows,
}

/// 应用的某个焦点属性（`AXFocusedUIElement`、`AXFocusedWindow`）指向的元素；取不到为 `None`。
fn focused_attribute(pid: i32, name: &str) -> Option<AxElement> {
    let value = AxElement::application(pid).attribute(name).ok()?;
    AxElement::from_value(&value)
}

/// 这个元素是不是弹窗（sheet）。只读一个属性：读状态时窗口的每个直接子元素都要问一次。
fn is_sheet(element: &AxElement) -> bool {
    element
        .attribute("AXRole")
        .ok()
        .and_then(|value| cf_string(&value))
        .is_some_and(|role| role == SHEET_ROLE)
}

/// 弹窗（sheet）所属的窗口：沿 `AXParent` 走出弹窗（可能叠了几层）。不是弹窗、或读不到上层时原样返回。
fn sheet_owner(window: AxElement) -> AxElement {
    let mut current = window.clone();
    for _ in 0..MAX_WINDOW_ANCESTORS {
        if !is_sheet(&current) {
            return current;
        }
        let parent = current
            .attribute("AXParent")
            .ok()
            .and_then(|value| AxElement::from_value(&value));
        match parent {
            Some(parent) => current = parent,
            None => break,
        }
    }
    window
}

/// 只含一个元素的读取（如命中测试得到的节点）用的焦点目标：照样问一次应用的焦点，
/// 这样它的 `info().focused` 才不会一律报 false。
fn focus_target(pid: i32) -> Arc<FocusTarget> {
    Arc::new(FocusTarget::new(focused_attribute(
        pid,
        "AXFocusedUIElement",
    )))
}

/// 元素属于哪个进程；取不到为 `None`。
fn element_pid(element: &AxElement) -> Option<i32> {
    let mut pid: libc::pid_t = 0;
    // SAFETY: 元素有效；出参指向本地变量。
    let code = unsafe { AXUIElementGetPid(element.raw(), &mut pid) };
    (code == ax_code::SUCCESS).then_some(pid as i32)
}

/// 一次读取里「键盘焦点在哪个元素上」：读取开始前问一次应用，之后每个元素按 CFEqual 与它比对。
/// 只认第一个对上的元素（同一个元素在树里出现两次时，后一次不算）。
///
/// 用原子量而不是 `Cell`：节点要能跨线程存进编号表（见 `AxNode: Send`）。
struct FocusTarget {
    element: Option<AxElement>,
    claimed: AtomicBool,
}

impl FocusTarget {
    fn new(element: Option<AxElement>) -> FocusTarget {
        FocusTarget {
            element,
            claimed: AtomicBool::new(false),
        }
    }

    /// `candidate` 是不是焦点元素；是的话占住，之后再对上的都不算。
    fn claim(&self, candidate: &AxElement) -> bool {
        let Some(focused) = &self.element else {
            return false;
        };
        // CFType 的相等比较就是 CFEqual：两个 AXUIElement 指向同一个界面元素时相等。
        if focused.0 != candidate.0 {
            return false;
        }
        // 换进来的时候它还不是「已占」，这一次才算第一个。
        !self.claimed.swap(true, Ordering::SeqCst)
    }
}

/// 一个 AXUIElement。
pub struct MacNode {
    element: AxElement,
    /// `info` 批量读属性时顺带读到的子元素；`children` 直接用，省一次跨进程调用。
    children: RefCell<Option<Vec<AxElement>>>,
    /// 同一次批量读算出的「读状态要遍历的子元素」，`visible_children` 直接用。
    visible: RefCell<Option<Vec<AxElement>>>,
    /// 算「读状态要遍历的子元素」时略过的个数（滚出可视区的行），`hidden_children` 直接用。
    hidden: std::cell::Cell<usize>,
    /// 整次遍历共用的焦点目标。
    focus: Arc<FocusTarget>,
}

impl MacNode {
    fn new(element: AxElement, focus: Arc<FocusTarget>) -> MacNode {
        MacNode {
            element,
            children: RefCell::new(None),
            visible: RefCell::new(None),
            hidden: std::cell::Cell::new(0),
            focus,
        }
    }

    /// AXValue 可不可写（如文本框）。
    ///
    /// 批量读属性只给值、不给「能不能设置」，公开接口里也没有批量问的办法，所以要单独再问一次，
    /// 每问一次是一次跨进程调用。为了不给每个节点都多一次往返，只在批量读的结果说明这个元素
    /// 有 AXValue 属性时才问：值读到了，或者只是「现在没有值」（空的输入框可能这样报）；
    /// 元素压根不支持 AXValue（多数分组、按钮）就没有可写的值，不问。
    ///
    /// 单独问失败（对方超时、元素失效、返回码不可靠）按不可写处理，不让整个节点失败：
    /// 这个标记只决定元素带不带 `editable`、要不要因此保留，节点的其他属性已经读到了，
    /// 为它丢掉整个节点（及子树）得不偿失；最坏的结果是少标一个 `editable`。
    fn value_settable(&self, value_entry: &Result<CFType, i32>) -> bool {
        let has_value_attribute = match value_entry {
            Ok(_) => true,
            Err(code) => *code == ax_code::NO_VALUE,
        };
        has_value_attribute && self.element.is_settable("AXValue")
    }
}

impl AxNode for MacNode {
    fn is_sheet(&self) -> bool {
        is_sheet(&self.element)
    }

    fn info(&self) -> Result<NodeInfo, AxError> {
        let values = self
            .element
            .attributes(&NODE_ATTRIBUTES)
            .map_err(ax_error)?;
        let get = |attr: NodeAttr| values[attr as usize].as_ref().ok();
        let text = |attr: NodeAttr| {
            get(attr)
                .and_then(cf_string)
                .filter(|text| !text.is_empty())
        };
        let flag = |attr: NodeAttr| get(attr).and_then(cf_bool);

        let children = get(NodeAttr::Children).map(elements_of).unwrap_or_default();
        // 不支持的属性读出来是错误（`get` 给 None）；读出来不是数组的也当没报。
        let list = |attr: NodeAttr| get(attr).filter(|value| is_array(value)).map(elements_of);
        let visible = visible_subset(
            children.clone(),
            list(NodeAttr::VisibleChildren),
            list(NodeAttr::Rows),
            list(NodeAttr::VisibleRows),
        );
        // 略过的就是滚出可视区的行：读状态据此告诉模型还有几行没读
        self.hidden
            .set(children.len().saturating_sub(visible.len()));
        *self.visible.borrow_mut() = Some(visible);
        *self.children.borrow_mut() = Some(children);
        let frame = match (
            get(NodeAttr::Position).and_then(ax_point),
            get(NodeAttr::Size).and_then(ax_size),
        ) {
            (Some(origin), Some(size)) => Some(Rect {
                x: origin.x,
                y: origin.y,
                width: size.width,
                height: size.height,
            }),
            _ => None,
        };
        Ok(NodeInfo {
            // 没有角色的元素按 AX 的「未知角色」报。
            role: text(NodeAttr::Role).unwrap_or_else(|| "AXUnknown".to_string()),
            subrole: text(NodeAttr::Subrole),
            title: text(NodeAttr::Title),
            // 空串照实给 `Some("")`：「读得到、现在是空的」与「没有 AXValue」是两回事——
            // 打字时后者没法回读核对，要直接短抢前台，前者照常走 AX。
            // 编号表与渲染自己会滤掉空串（见 `snapshot`），这里不必替它滤。
            value: get(NodeAttr::Value).and_then(cf_text),
            description: text(NodeAttr::Description),
            // 没有 AXEnabled 的元素（如静态文字）不算禁用。
            enabled: flag(NodeAttr::Enabled).unwrap_or(true),
            focused: self.focus.claim(&self.element),
            selected: flag(NodeAttr::Selected).unwrap_or(false),
            actions: self.element.actions(),
            value_settable: self.value_settable(&values[NodeAttr::Value as usize]),
            frame,
            selected_text: text(NodeAttr::SelectedText),
            // 只有可展开的元素报这个属性；读不到就是 None（不是「没展开」）。
            expanded: flag(NodeAttr::Expanded),
            self_focused: flag(NodeAttr::Focused).unwrap_or(false),
        })
    }

    /// 没先读 `info` 时现读这四项（与 `info` 里同一条规则）。
    fn visible_children(&self) -> Result<Vec<Self>, AxError> {
        let elements = match self.visible.borrow_mut().take() {
            Some(elements) => elements,
            None => {
                let values = self
                    .element
                    .attributes(&["AXChildren", "AXVisibleChildren", "AXRows", "AXVisibleRows"])
                    .map_err(ax_error)?;
                let list = |index: usize| {
                    values[index]
                        .as_ref()
                        .ok()
                        .filter(|value| is_array(value))
                        .map(elements_of)
                };
                let children = list(0).unwrap_or_default();
                let total = children.len();
                let visible = visible_subset(children, list(1), list(2), list(3));
                self.hidden.set(total.saturating_sub(visible.len()));
                visible
            }
        };
        Ok(elements
            .into_iter()
            .map(|element| MacNode::new(element, Arc::clone(&self.focus)))
            .collect())
    }

    fn hidden_children(&self) -> usize {
        self.hidden.get()
    }

    fn children(&self) -> Result<Vec<Self>, AxError> {
        let elements = match self.children.borrow_mut().take() {
            Some(elements) => elements,
            None => match self.element.attribute("AXChildren") {
                Ok(value) => elements_of(&value),
                Err(code) if is_fatal(code) => return Err(ax_error(code)),
                Err(_) => Vec::new(),
            },
        };
        Ok(elements
            .into_iter()
            .map(|element| MacNode::new(element, Arc::clone(&self.focus)))
            .collect())
    }

    /// 是不是同一个界面元素。
    ///
    /// CFType 的相等比较就是 CFEqual：两个 AXUIElement 指向同一个界面元素时相等，
    /// 与 `FocusTarget::claim` 认焦点用的是同一个判据，别改成别的语义（比角色、比位置都不对）。
    fn is_same(&self, other: &MacNode) -> bool {
        self.element.0 == other.element.0
    }

    /// CFHash：与 `is_same`（CFEqual）一致，同一个元素一定相等。
    fn identity_hash(&self) -> Option<u64> {
        // SAFETY: 元素有效，CFHash 只读。
        Some(unsafe { CFHash(self.element.0.as_CFTypeRef()) } as u64)
    }

    fn perform_action(&self, action: &str) -> Result<(), AxError> {
        self.element.perform_action(action)
    }

    fn set_value(&self, value: &str) -> Result<(), AxError> {
        self.element.set_text("AXValue", value)
    }

    fn set_selected_text(&self, text: &str) -> Result<(), AxError> {
        self.element.set_text("AXSelectedText", text)
    }

    /// 写滚动条的位置：0.0～1.0 的浮点数，按 CFNumber 写（写成字符串真机不生效）。
    fn set_scroll_position(&self, position: f64) -> Result<(), AxError> {
        self.element.set_number("AXValue", position)
    }

    /// 命中测试后的窗口归属：沿 AX 树找到这个元素所在的窗口，比它的位置尺寸与请求窗口是否一致。
    ///
    /// 为什么不用命中的元素自己的 frame：两个窗口重叠时（浮在窗口上的对话框、浮动面板），
    /// 命中处的元素与下面那个窗口的几何也相交，光看 frame 分不出它属于哪个窗口；
    /// AX 树里的窗口祖先才是「这个元素在哪个窗口里」的答案。
    ///
    /// 局限：
    /// - 走不到窗口（读不到 `AXTopLevelUIElement` 与 `AXParent`、链断在远程视图里、超过
    ///   `MAX_WINDOW_ANCESTORS` 层）时按「不属于」处理：宁可不动，也不把动作落到别的窗口上；
    /// - 比的是几何（`FRAME_TOLERANCE` 内相等）：位置尺寸完全重合的两个窗口分不开；
    ///   窗口在命中与比对之间被挪走超过这个容差时，会被误判成「不属于」。
    fn belongs_to_window(&self, window_frame: Rect) -> Result<bool, AxError> {
        Ok(window_frame_of(&self.element).is_some_and(|frame| same_frame(&frame, &window_frame)))
    }

    // ---------- 文字定位与网页判断 ----------

    fn parent(&self) -> Option<MacNode> {
        let value = self.element.attribute("AXParent").ok()?;
        let element = AxElement::from_value(&value)?;
        Some(MacNode::new(element, Arc::clone(&self.focus)))
    }

    /// `AXRangeForPosition`：屏幕坐标处那个字的范围，取起点（原型实测过的做法）。
    fn char_index_at(&self, point: Point) -> Result<usize, AxError> {
        let position = CGPoint {
            x: point.x,
            y: point.y,
        };
        // SAFETY: 按值拷进一个新的 AXValue，创建规则交给包装。
        let parameter =
            unsafe { AXValueCreate(AX_VALUE_CG_POINT, std::ptr::addr_of!(position).cast()) };
        if parameter.is_null() {
            return Err(AxError::Other(ax_code::CANNOT_COMPLETE));
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let parameter = unsafe { CFType::wrap_under_create_rule(parameter) };
        let name = CFString::new("AXRangeForPosition");
        let mut result: CFTypeRef = std::ptr::null();
        // SAFETY: 元素、属性名、参数都有效；成功时按创建规则拿到值。
        let code = unsafe {
            AXUIElementCopyParameterizedAttributeValue(
                self.element.raw(),
                name.as_concrete_TypeRef(),
                parameter.as_CFTypeRef(),
                &mut result,
            )
        };
        ax_result(code)?;
        if result.is_null() {
            return Err(AxError::Other(ax_code::NO_VALUE));
        }
        // SAFETY: 上面按创建规则拿到了非空值。
        let result = unsafe { CFType::wrap_under_create_rule(result) };
        let range = ax_value::<CFRange>(&result, AX_VALUE_CF_RANGE)
            .ok_or(AxError::Other(ax_code::NO_VALUE))?;
        usize::try_from(range.location).map_err(|_| AxError::Other(ax_code::NO_VALUE))
    }

    fn selection(&self) -> Result<Option<TextRange>, AxError> {
        let value = match self.element.attribute("AXSelectedTextRange") {
            Ok(value) => value,
            Err(ax_code::NO_VALUE) => return Ok(None),
            Err(code) => return Err(ax_error(code)),
        };
        Ok(
            ax_value::<CFRange>(&value, AX_VALUE_CF_RANGE).and_then(|range| {
                Some(TextRange {
                    location: usize::try_from(range.location).ok()?,
                    length: usize::try_from(range.length).ok()?,
                })
            }),
        )
    }

    fn set_selection(&self, range: TextRange) -> Result<(), AxError> {
        let range = CFRange {
            location: isize::try_from(range.location).map_err(|_| AxError::Other(-25201))?,
            length: isize::try_from(range.length).map_err(|_| AxError::Other(-25201))?,
        };
        // SAFETY: 按值拷进一个新的 AXValue，创建规则交给包装。
        let value = unsafe { AXValueCreate(AX_VALUE_CF_RANGE, std::ptr::addr_of!(range).cast()) };
        if value.is_null() {
            return Err(AxError::Other(ax_code::CANNOT_COMPLETE));
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let value = unsafe { CFType::wrap_under_create_rule(value) };
        let name = CFString::new("AXSelectedTextRange");
        // SAFETY: 元素、属性名与值都是有效对象。
        let code = unsafe {
            AXUIElementSetAttributeValue(
                self.element.raw(),
                name.as_concrete_TypeRef(),
                value.as_CFTypeRef(),
            )
        };
        ax_result(code)
    }

    fn set_focused(&self) -> Result<(), AxError> {
        ax_result(self.element.set_bool("AXFocused", true))
    }

    fn set_main(&self) -> Result<(), AxError> {
        ax_result(self.element.set_bool("AXMain", true))
    }

    /// `AXBoundsForRange`：一段文字在屏幕上的矩形。
    fn bounds_for_range(&self, range: TextRange) -> Result<Rect, AxError> {
        let range = CFRange {
            location: isize::try_from(range.location).map_err(|_| AxError::Other(-25201))?,
            length: isize::try_from(range.length).map_err(|_| AxError::Other(-25201))?,
        };
        // SAFETY: 按值拷进一个新的 AXValue，创建规则交给包装。
        let parameter =
            unsafe { AXValueCreate(AX_VALUE_CF_RANGE, std::ptr::addr_of!(range).cast()) };
        if parameter.is_null() {
            return Err(AxError::Other(ax_code::CANNOT_COMPLETE));
        }
        // SAFETY: 上面按创建规则拿到了非空对象。
        let parameter = unsafe { CFType::wrap_under_create_rule(parameter) };
        let name = CFString::new("AXBoundsForRange");
        let mut result: CFTypeRef = std::ptr::null();
        // SAFETY: 元素、属性名、参数都有效；成功时按创建规则拿到值。
        let code = unsafe {
            AXUIElementCopyParameterizedAttributeValue(
                self.element.raw(),
                name.as_concrete_TypeRef(),
                parameter.as_CFTypeRef(),
                &mut result,
            )
        };
        ax_result(code)?;
        if result.is_null() {
            return Err(AxError::Other(ax_code::NO_VALUE));
        }
        // SAFETY: 上面按创建规则拿到了非空值。
        let result = unsafe { CFType::wrap_under_create_rule(result) };
        let rect = ax_value::<CGRect>(&result, AX_VALUE_CG_RECT)
            .ok_or(AxError::Other(ax_code::NO_VALUE))?;
        Ok(Rect {
            x: rect.origin.x,
            y: rect.origin.y,
            width: rect.size.width,
            height: rect.size.height,
        })
    }
}

/// 元素所在窗口的屏幕位置尺寸。
///
/// 先问 `AXTopLevelUIElement`：多数应用一次调用就给出所在窗口，不必逐层往上走。
/// 读不到再沿 `AXParent` 往上找 `AXWindow`（菜单栏一类的顶层元素不是窗口，不采信）。
fn window_frame_of(element: &AxElement) -> Option<Rect> {
    let role_of = |candidate: &AxElement| {
        candidate
            .attribute("AXRole")
            .ok()
            .and_then(|value| cf_string(&value))
    };
    let frame_of = |candidate: &AxElement| -> Option<Rect> {
        let origin = ax_point(&candidate.attribute("AXPosition").ok()?)?;
        let size = ax_size(&candidate.attribute("AXSize").ok()?)?;
        Some(Rect {
            x: origin.x,
            y: origin.y,
            width: size.width,
            height: size.height,
        })
    };
    let top = element
        .attribute("AXTopLevelUIElement")
        .ok()
        .and_then(|value| AxElement::from_value(&value));
    if let Some(top) = top.filter(|top| role_of(top).as_deref() == Some(WINDOW_ROLE)) {
        return frame_of(&top);
    }
    let mut current = element.clone();
    for _ in 0..MAX_WINDOW_ANCESTORS {
        if role_of(&current).as_deref() == Some(WINDOW_ROLE) {
            return frame_of(&current);
        }
        current = current
            .attribute("AXParent")
            .ok()
            .and_then(|value| AxElement::from_value(&value))?;
    }
    None
}

// ---------- CF 值的转换 ----------

fn is_array(value: &CFType) -> bool {
    value.type_of() == CFArray::<CFType>::type_id()
}

fn elements_of(value: &CFType) -> Vec<AxElement> {
    if !is_array(value) {
        return Vec::new();
    }
    // SAFETY: 上面确认了是 CFArray；get 规则会自己 retain。
    let array: CFArray<CFType> =
        unsafe { CFArray::wrap_under_get_rule(value.as_CFTypeRef() as CFArrayRef) };
    array
        .iter()
        .filter_map(|item| AxElement::from_value(&item))
        .collect()
}

fn cf_string(value: &CFType) -> Option<String> {
    if let Some(string) = value.downcast::<CFString>() {
        return Some(string.to_string());
    }
    if value.type_of() == CFAttributedString::type_id() {
        // SAFETY: 上面确认了是 CFAttributedString；返回的字符串归它所有，get 规则 retain 一份。
        let string = unsafe { CFAttributedStringGetString(value.as_CFTypeRef()) };
        if !string.is_null() {
            return Some(unsafe { CFString::wrap_under_get_rule(string) }.to_string());
        }
    }
    None
}

/// AXValue 转成文字：字符串原样，数字、勾选状态也转成文字。
fn cf_text(value: &CFType) -> Option<String> {
    if let Some(text) = cf_string(value) {
        return Some(text);
    }
    if let Some(number) = value.downcast::<CFNumber>() {
        // 先取浮点再决定写法。不能先取整数：`CFNumberGetValue` 按整数类型读会把小数截断，
        // 滚动条的位置是 0.0～1.0 的小数，截断之后读到的位置永远是 0，滚动条的退路就没法算。
        // 能无损当整数写的（501、1.0）照旧写成整数，其余写成小数（0.2 仍是 0.2）。
        // 取不到 f64 的 CFNumber 不存在（能取到 f64 的分支已覆盖全部数字类型），直接按「不是数字」跳过。
        let float = number.to_f64()?;
        // 2^53 之内的整数能被 f64 精确表示，转回整数不会掉精度。
        let exact_integer = float.fract() == 0.0 && float.abs() <= TWO_POW_53;
        return Some(if exact_integer {
            (float as i64).to_string()
        } else {
            float.to_string()
        });
    }
    value
        .downcast::<CFBoolean>()
        .map(|flag| bool::from(flag).to_string())
}

fn cf_bool(value: &CFType) -> Option<bool> {
    if let Some(flag) = value.downcast::<CFBoolean>() {
        return Some(flag.into());
    }
    value
        .downcast::<CFNumber>()
        .and_then(|number| number.to_i64())
        .map(|number| number != 0)
}

fn ax_value<T: Default>(value: &CFType, value_type: u32) -> Option<T> {
    // SAFETY: 先确认是 AXValue 且类型对得上，再把值拷进对应的 C 结构。
    unsafe {
        if value.type_of() != AXValueGetTypeID()
            || AXValueGetType(value.as_CFTypeRef()) != value_type
        {
            return None;
        }
        let mut out = T::default();
        let ok = AXValueGetValue(
            value.as_CFTypeRef(),
            value_type,
            std::ptr::addr_of_mut!(out).cast(),
        );
        (ok != 0).then_some(out)
    }
}

fn ax_point(value: &CFType) -> Option<CGPoint> {
    ax_value(value, AX_VALUE_CG_POINT)
}

fn ax_size(value: &CFType) -> Option<CGSize> {
    ax_value(value, AX_VALUE_CG_SIZE)
}

/// 批量读属性时，读不出的那一项是一个 AXError 类型的 AXValue，里面是这一项的错误码。
fn ax_error_code(value: &CFType) -> Option<i32> {
    // SAFETY: 先确认是 AXError 类型的 AXValue，再把错误码拷进本地变量。
    unsafe {
        if value.type_of() != AXValueGetTypeID()
            || AXValueGetType(value.as_CFTypeRef()) != AX_VALUE_AX_ERROR
        {
            return None;
        }
        let mut code: i32 = 0;
        let ok = AXValueGetValue(
            value.as_CFTypeRef(),
            AX_VALUE_AX_ERROR,
            std::ptr::addr_of_mut!(code).cast(),
        );
        // 读不出错误码也当作这一项读失败。
        Some(if ok != 0 {
            code
        } else {
            ax_code::ATTRIBUTE_UNSUPPORTED
        })
    }
}

// ---------- 窗口：AX 与 CGWindowList 的匹配 ----------

/// AX 一侧读到的一个窗口。
struct AxWindow<E> {
    element: E,
    title: Option<String>,
    frame: Option<Rect>,
    minimized: bool,
    main: bool,
    focused: bool,
}

/// CGWindowList 一侧的一个窗口。
struct CgWindow {
    id: u32,
    bounds: Rect,
    /// 窗口标题：没有屏幕录制权限时系统不给。
    name: Option<String>,
    on_screen: bool,
    /// 窗口层级（`kCGWindowLayer`）：普通窗口为 0，浮动面板、弹框更高，桌面一类为负。
    layer: i64,
}

fn ax_windows(pid: i32) -> Result<Vec<AxWindow<AxElement>>, SystemError> {
    let app = AxElement::application(pid);
    let list = match app.attribute("AXWindows") {
        Ok(list) => list,
        Err(ax_code::NO_VALUE) => return Ok(Vec::new()),
        Err(ax_code::API_DISABLED) => {
            return Err(SystemError::PermissionMissing(
                PermissionKind::Accessibility,
            ));
        }
        Err(code) => return Err(SystemError::Ax(ax_error(code))),
    };
    // 窗口自己的 AXFocused 不可靠（实测文本编辑、访达的窗口在前台时也一直报 false），
    // 「有键盘焦点」以应用的 AXFocusedWindow 为准，只认一个。
    const WINDOW_ATTRIBUTES: [&str; 5] =
        ["AXTitle", "AXPosition", "AXSize", "AXMinimized", "AXMain"];
    //
    // 窗口上挂着弹窗时，焦点窗口报的是弹窗，它不在 `AXWindows` 里：算到它所属的窗口头上。否则所属窗口一直不是
    // 「焦点窗口」，投键盘前的核对（`raise_before_keyboard`）过不去，弹窗里打字、按键全被拒绝。
    // 键盘事件进的是应用此刻的 key window，也就是弹窗，不会落到被它锁住的内容上。
    let focus = FocusTarget::new(focused_attribute(pid, "AXFocusedWindow").map(sheet_owner));
    let mut windows = Vec::new();
    for element in elements_of(&list) {
        let values = match element.attributes(&WINDOW_ATTRIBUTES) {
            Ok(values) => values,
            // 应用卡住、调用无法完成：后面的窗口多半也一样，每个再等 1 秒会把等待累加成 N 秒。
            // 停止列举，按超时报（服务层回 `timeout`）。
            Err(code @ ax_code::CANNOT_COMPLETE) => return Err(SystemError::Ax(ax_error(code))),
            // 其他错误（窗口刚关掉、元素失效等）只关这一个窗口的事，跳过它接着列。
            Err(_) => continue,
        };
        let value = |i: usize| values[i].as_ref().ok();
        let flag = |i: usize| value(i).and_then(cf_bool).unwrap_or(false);
        let frame = match (value(1).and_then(ax_point), value(2).and_then(ax_size)) {
            (Some(origin), Some(size)) => Some(Rect {
                x: origin.x,
                y: origin.y,
                width: size.width,
                height: size.height,
            }),
            _ => None,
        };
        windows.push(AxWindow {
            title: value(0).and_then(cf_string).filter(|t| !t.is_empty()),
            frame,
            minimized: flag(3),
            main: flag(4),
            focused: focus.claim(&element),
            element,
        });
    }
    Ok(windows)
}

/// 画中画按窗口号盯着的窗口此刻的事实（只有窗口号时用）。
#[derive(Debug, Clone)]
pub(crate) struct CgWindowFacts {
    pub(crate) bounds: Rect,
    pub(crate) on_screen: bool,
    pub(crate) layer: i64,
    pub(crate) name: Option<String>,
    /// 属主进程号（`kCGWindowOwnerPID`）：`view.stream` 按它找应用、过固定拒绝。
    pub(crate) owner: i32,
}

/// 按窗口号查一个窗口；窗口关了为 `None`。光标跟随每 `cursor_follow_poll`、取流每半秒查一次，都走这里。
///
/// 用 `CGWindowListCreateDescriptionFromArray` 只取这一个窗口：在屏、最小化、在别的桌面的窗口都查得到，窗口不在了
/// 回空。不用 `kCGWindowListOptionIncludingWindow`：它对不在屏上的窗口一条都不回（实机 macOS 15.3.1 上最小化的窗口、
/// macOS 27 上不在屏的窗口都是如此），分不出最小化与关掉，只能再枚举一次全部窗口兜底。
pub(crate) fn cg_window_facts(window_id: u32) -> Option<CgWindowFacts> {
    // `CGWindowID` 数组的约定：窗口号直接存进指针位，数组不 retain 元素。
    let ids = CFArray::from_copyable(&[window_id as usize as *const c_void]);
    // SAFETY: 参数是有效的窗口号数组；返回值按创建规则交给包装。
    let list = unsafe { CGWindowListCreateDescriptionFromArray(ids.as_concrete_TypeRef()) };
    if list.is_null() {
        return None;
    }
    // SAFETY: 上面拿到了非空数组，元素都是字典。
    let list: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_create_rule(list) };
    // SAFETY: 框架里的全局 CFString 常量。
    let key = |name: CFStringRef| unsafe { CFString::wrap_under_get_rule(name) };
    let (number_key, owner_key, bounds_key, name_key, onscreen_key, layer_key) = unsafe {
        (
            key(kCGWindowNumber),
            key(kCGWindowOwnerPID),
            key(kCGWindowBounds),
            key(kCGWindowName),
            key(kCGWindowIsOnscreen),
            key(kCGWindowLayer),
        )
    };
    list.iter().find_map(|info| {
        let number = |key: &CFString| {
            info.find(key)
                .and_then(|value| value.downcast::<CFNumber>())
                .and_then(|number| number.to_i64())
        };
        if number(&number_key) != Some(i64::from(window_id)) {
            return None;
        }
        let owner = i32::try_from(number(&owner_key)?).ok()?;
        let bounds = info.find(&bounds_key)?;
        let mut rect = CGRect::default();
        // SAFETY: 窗口信息里的 bounds 是 CGRect 的字典表示；出参指向本地变量。
        let ok = unsafe {
            bounds.type_of() == CFDictionary::<CFType, CFType>::type_id()
                && CGRectMakeWithDictionaryRepresentation(
                    bounds.as_CFTypeRef() as CFDictionaryRef,
                    &mut rect,
                )
        };
        if !ok {
            return None;
        }
        Some(CgWindowFacts {
            bounds: Rect {
                x: rect.origin.x,
                y: rect.origin.y,
                width: rect.size.width,
                height: rect.size.height,
            },
            on_screen: info
                .find(&onscreen_key)
                .and_then(|value| cf_bool(&value))
                .unwrap_or(false),
            layer: number(&layer_key).unwrap_or(NORMAL_WINDOW_LAYER),
            name: info
                .find(&name_key)
                .and_then(|value| cf_string(&value))
                .filter(|name| !name.is_empty()),
            owner,
        })
    })
}

/// 列这个进程的窗口。`only` 给了窗口号就只查它（`kCGWindowListOptionIncludingWindow`，不枚举全系统）：
/// 等窗口恢复时每 50 毫秒查一次，整份枚举全系统的窗口会把串行队列堵住。
///
/// 这个选项实机上靠不住：回来的不一定只有那一个窗口（调用方照样按窗口号过滤），对最小化的窗口
/// 拿不到它（macOS 15.3.1 上一条都不回）。所以单查为空不能当成窗口没了，要退回全量再判，
/// 见 `System::window_minimized`。
fn cg_windows(pid: i32, only: Option<u32>) -> Vec<CgWindow> {
    let (option, relative_to) = match only {
        Some(window_id) => (CG_WINDOW_LIST_OPTION_INCLUDING_WINDOW, window_id),
        // kCGWindowListOptionAll（0）：含屏幕外与最小化的窗口；kCGNullWindowID（0）。
        None => (0, 0),
    };
    // SAFETY: 参数都是常量或窗口号；返回值按创建规则交给包装。
    let list = unsafe { CGWindowListCopyWindowInfo(option, relative_to) };
    if list.is_null() {
        return Vec::new();
    }
    // SAFETY: 上面拿到了非空数组，元素都是字典。
    let list: CFArray<CFDictionary<CFString, CFType>> =
        unsafe { CFArray::wrap_under_create_rule(list) };
    // SAFETY: 框架里的全局 CFString 常量。
    let key = |name: CFStringRef| unsafe { CFString::wrap_under_get_rule(name) };
    let (number_key, owner_key, bounds_key, name_key, onscreen_key, layer_key) = unsafe {
        (
            key(kCGWindowNumber),
            key(kCGWindowOwnerPID),
            key(kCGWindowBounds),
            key(kCGWindowName),
            key(kCGWindowIsOnscreen),
            key(kCGWindowLayer),
        )
    };
    list.iter()
        .filter_map(|info| {
            let number = |key: &CFString| {
                info.find(key)
                    .and_then(|value| value.downcast::<CFNumber>())
                    .and_then(|number| number.to_i64())
            };
            if number(&owner_key) != Some(i64::from(pid)) {
                return None;
            }
            let id = u32::try_from(number(&number_key)?).ok()?;
            let bounds = info.find(&bounds_key)?;
            let mut rect = CGRect::default();
            // SAFETY: 窗口信息里的 bounds 是 CGRect 的字典表示；出参指向本地变量。
            let ok = unsafe {
                bounds.type_of() == CFDictionary::<CFType, CFType>::type_id()
                    && CGRectMakeWithDictionaryRepresentation(
                        bounds.as_CFTypeRef() as CFDictionaryRef,
                        &mut rect,
                    )
            };
            if !ok {
                return None;
            }
            Some(CgWindow {
                id,
                bounds: Rect {
                    x: rect.origin.x,
                    y: rect.origin.y,
                    width: rect.size.width,
                    height: rect.size.height,
                },
                name: info
                    .find(&name_key)
                    .and_then(|value| cf_string(&value))
                    .filter(|name| !name.is_empty()),
                on_screen: info
                    .find(&onscreen_key)
                    .and_then(|value| cf_bool(&value))
                    .unwrap_or(false),
                // 取不到层级按普通窗口算：宁可多列一个，也不把正常窗口当桌面藏掉。
                layer: number(&layer_key).unwrap_or(NORMAL_WINDOW_LAYER),
            })
        })
        .collect()
}

/// 按「进程 + 位置尺寸 + 标题」把 AX 窗口配上 `CGWindowID`，只用公开接口（不用 `_AXUIElementGetWindow`）。
///
/// - 两侧都在同一进程里（调用方已按进程筛过）；位置尺寸在 `FRAME_TOLERANCE` 内相等；
/// - 位置尺寸能唯一定位时直接采用，不比标题：Chromium 系的 AX 标题常带后缀
///   （「about:blank - Google Chrome」），CG 一侧只有「about:blank」，先按标题筛会把唯一候选筛掉；
/// - 几何匹配出多个候选时才用标题区分，两侧都有标题才比较（没有屏幕录制权限时 CG 一侧没有标题，
///   缺名字时放过）；
/// - 一个 AX 窗口恰好对上一个 CG 窗口、且这个 CG 窗口没被别的 AX 窗口对上，才算匹配；
///   对不上或撞车（如同一位置的多个标签页窗口）的不在结果里，调用方据此报 `window_unavailable`；
/// - 对上的 CG 窗口层级低于普通窗口的（访达的桌面窗口一类）不是操作对象，也不在结果里；
///   浮动面板、弹框的层级比普通窗口高，照常保留。
fn match_windows<E>(ax: Vec<AxWindow<E>>, cg: &[CgWindow]) -> WindowMatch<E> {
    let candidates: Vec<Vec<usize>> = ax
        .iter()
        .map(|window| {
            let Some(frame) = window.frame else {
                return Vec::new();
            };
            cg.iter()
                .enumerate()
                .filter(|(_, other)| same_frame(&frame, &other.bounds))
                .map(|(index, _)| index)
                .collect()
        })
        .collect();
    // 几何撞车（同一位置的多个标签页窗口一类）才用标题区分；区分后仍不唯一就当作没配上。
    let candidates: Vec<Vec<usize>> = candidates
        .into_iter()
        .zip(&ax)
        .map(|(list, window)| {
            if list.len() <= 1 {
                return list;
            }
            list.into_iter()
                .filter(|&index| match (&window.title, &cg[index].name) {
                    (Some(title), Some(name)) => title == name,
                    _ => true,
                })
                .collect()
        })
        .collect();
    let claims = |cg_index: usize| {
        candidates
            .iter()
            .filter(|list| list.contains(&cg_index))
            .count()
    };
    let mut result = WindowMatch {
        kept: Vec::new(),
        unmatched: 0,
    };
    for (window, list) in ax.into_iter().zip(&candidates) {
        let unique = match list.as_slice() {
            [cg_index] if claims(*cg_index) == 1 => Some(&cg[*cg_index]),
            _ => None,
        };
        let (Some(other), Some(frame)) = (unique, window.frame) else {
            result.unmatched += 1;
            continue;
        };
        if other.layer < NORMAL_WINDOW_LAYER {
            continue;
        }
        let info = WindowInfo {
            window_id: other.id,
            title: window.title,
            main: window.main,
            focused: window.focused,
            minimized: window.minimized,
            on_screen: other.on_screen,
            frame,
        };
        result.kept.push((info, window.element));
    }
    result
}

/// 弹窗（sheet）的窗口号：同一进程里在屏、位置尺寸与它相同、又不是所属窗口的那一个。
///
/// 弹窗不在应用的 `AXWindows` 里，`match_windows` 配不到它；同样只用公开接口。对上不止一个时不猜，回 `None`。
fn sheet_window_id(frame: &Rect, parent: u32, cg: &[CgWindow]) -> Option<u32> {
    let mut candidates = cg.iter().filter(|window| {
        window.id != parent && window.on_screen && same_frame(frame, &window.bounds)
    });
    match (candidates.next(), candidates.next()) {
        (Some(window), None) => Some(window.id),
        _ => None,
    }
}

/// 窗口匹配的结果。
struct WindowMatch<E> {
    /// 配上了编号、且不是桌面一类的窗口。
    kept: Vec<(WindowInfo, E)>,
    /// 配不上编号（对不上或撞车）的个数，只用于日志。
    unmatched: usize,
}

fn same_frame(a: &Rect, b: &Rect) -> bool {
    (a.x - b.x).abs() <= FRAME_TOLERANCE
        && (a.y - b.y).abs() <= FRAME_TOLERANCE
        && (a.width - b.width).abs() <= FRAME_TOLERANCE
        && (a.height - b.height).abs() <= FRAME_TOLERANCE
}

// ---------- 画中画：盯窗口（`view.watch`） ----------

/// 盯窗口时定时查窗口列表的间隔：无障碍通知挂不上、没送到（应用不响应、整个退出）时靠它兜底。与取流查窗口
/// （`macos_view` 的 `WINDOW_CHECK`）同一个值。
const WATCH_CHECK: Duration = Duration::from_millis(500);

/// 无障碍说窗口销毁了之后，最多等这么久窗口列表也去掉它，才确认关掉。**无依据**：列表一般只晚几毫秒；
/// 等不到就当没关、留给定时查，宁可晚一点退场，也不把还开着的窗口的卡片撤掉。
const WATCH_CONFIRM: Duration = Duration::from_millis(200);

/// `kAXUIElementDestroyedNotification`：头文件里是宏，不是导出的符号，只能按名字建。
const AX_UI_ELEMENT_DESTROYED: &str = "AXUIElementDestroyed";

type AXObserverRef = CFTypeRef;

/// `AXObserverCallback`。
type AXObserverCallback =
    unsafe extern "C" fn(AXObserverRef, AXUIElementRef, CFStringRef, *mut c_void);

#[link(name = "ApplicationServices", kind = "framework")]
unsafe extern "C" {
    fn AXObserverCreate(
        application: libc::pid_t,
        callback: AXObserverCallback,
        observer: *mut AXObserverRef,
    ) -> i32;
    fn AXObserverAddNotification(
        observer: AXObserverRef,
        element: AXUIElementRef,
        notification: CFStringRef,
        refcon: *mut c_void,
    ) -> i32;
    fn AXObserverRemoveNotification(
        observer: AXObserverRef,
        element: AXUIElementRef,
        notification: CFStringRef,
    ) -> i32;
    fn AXObserverGetRunLoopSource(observer: AXObserverRef) -> CFRunLoopSourceRef;
}

/// 「窗口销毁」通知的回调：记一笔，由 `MacWindowWatch::wait_closed` 去核对。`refcon` 是
/// `WindowObserver::destroyed` 的地址。
unsafe extern "C" fn on_window_destroyed(
    _observer: AXObserverRef,
    _element: AXUIElementRef,
    _notification: CFStringRef,
    refcon: *mut c_void,
) {
    // SAFETY: refcon 指向观察者在堆上持有的标记；观察者先去掉通知、摘下 run loop 来源，之后才释放它。
    let destroyed = unsafe { &*(refcon as *const AtomicBool) };
    destroyed.store(true, Ordering::SeqCst);
}

/// 挂在当前线程 run loop 上的「窗口销毁」通知。丢弃时先去掉通知、摘下来源，再释放标记。
///
/// 只在建它的那个线程上用：通知由这个线程的 run loop 送进来（`MacWindowWatch::wait_closed` 里跑一段 run loop）。
struct WindowObserver {
    observer: CFType,
    element: AxElement,
    notification: CFString,
    source: CFRunLoopSource,
    run_loop: CFRunLoop,
    /// 回调置位的标记。放在堆上：地址交给了 AX，结构体移动时不能跟着变。
    destroyed: Box<AtomicBool>,
}

impl WindowObserver {
    /// 在当前线程上给 `element` 挂通知。应用不响应、元素已失效等挂不上时回 `None`，调用方只靠定时查。
    fn attach(pid: i32, element: AxElement) -> Option<WindowObserver> {
        let mut raw: AXObserverRef = std::ptr::null();
        // SAFETY: 出参指向本地变量；回调是本模块的 extern "C" 函数，签名与 `AXObserverCallback` 一致。
        let code = unsafe { AXObserverCreate(pid, on_window_destroyed, &mut raw) };
        if code != 0 || raw.is_null() {
            log::info!("view.watch: AXObserverCreate for pid {pid} failed: {code}");
            return None;
        }
        // SAFETY: 按创建规则拿到的非空对象，交给包装管引用计数。
        let observer = unsafe { CFType::wrap_under_create_rule(raw) };
        let destroyed = Box::new(AtomicBool::new(false));
        let notification = CFString::from_static_string(AX_UI_ELEMENT_DESTROYED);
        let refcon = std::ptr::from_ref::<AtomicBool>(&destroyed)
            .cast_mut()
            .cast::<c_void>();
        // SAFETY: observer、element、notification 都有效；refcon 指向堆上的标记，活到去掉通知之后（见 `Drop`）。
        let code = unsafe {
            AXObserverAddNotification(
                observer.as_CFTypeRef(),
                element.0.as_CFTypeRef(),
                notification.as_concrete_TypeRef(),
                refcon,
            )
        };
        if code != 0 {
            log::info!(
                "view.watch: adding the destroyed notification for pid {pid} failed: {code}"
            );
            return None;
        }
        // SAFETY: observer 有效；来源按 get 规则取回，包装时 retain 一次。
        let source = unsafe {
            CFRunLoopSource::wrap_under_get_rule(AXObserverGetRunLoopSource(
                observer.as_CFTypeRef(),
            ))
        };
        let run_loop = CFRunLoop::get_current();
        // SAFETY: kCFRunLoopDefaultMode 是框架里的全局常量。
        run_loop.add_source(&source, unsafe { kCFRunLoopDefaultMode });
        Some(WindowObserver {
            observer,
            element,
            notification,
            source,
            run_loop,
            destroyed,
        })
    }
}

impl Drop for WindowObserver {
    fn drop(&mut self) {
        // SAFETY: 三个参数都是这个结构体持有的有效对象；元素已失效时 AX 只回错误码。
        unsafe {
            AXObserverRemoveNotification(
                self.observer.as_CFTypeRef(),
                self.element.0.as_CFTypeRef(),
                self.notification.as_concrete_TypeRef(),
            );
        }
        // SAFETY: 同上，kCFRunLoopDefaultMode 是框架常量。
        self.run_loop
            .remove_source(&self.source, unsafe { kCFRunLoopDefaultMode });
    }
}

/// `view.watch` 在 macOS 上的一路：挂得上就挂「窗口销毁」通知（照 Codex 的做法，关掉的当下就知道），另外每
/// [`WATCH_CHECK`] 查一次窗口列表兜底（照取流判断窗口关掉的办法，最小化、在别的桌面的窗口不算关掉）。
struct MacWindowWatch {
    window_id: u32,
    observer: Option<WindowObserver>,
    /// 上次查窗口列表的时刻；还没查过为 `None`（第一次等就先查一次：开始时窗口已不在的立刻回）。
    last_check: Option<Instant>,
}

impl crate::system::WindowWatch for MacWindowWatch {
    fn wait_closed(&mut self, timeout: Duration) -> bool {
        if self
            .last_check
            .is_none_or(|checked| checked.elapsed() >= WATCH_CHECK)
        {
            self.last_check = Some(Instant::now());
            if cg_window_facts(self.window_id).is_none() {
                return true;
            }
        }
        let since = self
            .last_check
            .map_or(Duration::ZERO, |checked| checked.elapsed());
        let wait = timeout.min(WATCH_CHECK.saturating_sub(since));
        let Some(observer) = &self.observer else {
            std::thread::sleep(wait);
            return false;
        };
        // 跑一段这个线程的 run loop，让 AX 把通知送进来；处理完一个来源就回来。
        // SAFETY: kCFRunLoopDefaultMode 是框架里的全局常量。
        CFRunLoop::run_in_mode(unsafe { kCFRunLoopDefaultMode }, wait, true);
        if !observer.destroyed.swap(false, Ordering::SeqCst) {
            return false;
        }
        confirm_window_gone(self.window_id)
    }
}

/// 无障碍说窗口销毁了：窗口列表里也没了才算关掉（列表可能晚几毫秒才去掉它），最多等 [`WATCH_CONFIRM`]。
fn confirm_window_gone(window_id: u32) -> bool {
    let deadline = Instant::now() + WATCH_CONFIRM;
    loop {
        if cg_window_facts(window_id).is_none() {
            return true;
        }
        if Instant::now() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(20));
    }
}

// ---------- 应用：路径、启动、前台 ----------

/// 一个运行中的应用；已退出、没有包名或没有进程号的不算。
fn running_entry(app: &NSRunningApplication) -> Option<RunningApp> {
    if app.isTerminated() {
        return None;
    }
    let bundle_id = app.bundleIdentifier()?.to_string();
    let pid = app.processIdentifier();
    if pid <= 0 {
        return None;
    }
    let name = app
        .localizedName()
        .map(|name| name.to_string())
        .unwrap_or_else(|| bundle_id.clone());
    Some(RunningApp {
        bundle_id,
        name,
        pid,
    })
}

/// 进程可执行文件所在的最近一层 `.app` 的包名。进程已经不在、不在应用包里或包里没有包名时为 `None`。
fn bundle_id_of_process(pid: i32) -> Option<String> {
    use std::os::unix::ffi::OsStrExt;
    let mut buffer = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    // SAFETY: 缓冲区长度如实给出；返回写入的字节数，≤ 0 表示失败。
    let written =
        unsafe { libc::proc_pidpath(pid, buffer.as_mut_ptr().cast(), buffer.len() as u32) };
    let written = usize::try_from(written).ok().filter(|&n| n > 0)?;
    let executable = Path::new(std::ffi::OsStr::from_bytes(&buffer[..written]));
    let bundle = executable.ancestors().find(|path| {
        path.extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
    })?;
    autoreleasepool(|_| {
        let bundle = NSBundle::bundleWithPath(&NSString::from_str(bundle.to_str()?))?;
        Some(bundle.bundleIdentifier()?.to_string())
    })
}

/// Carbon 进程管理器的进程编号（`ProcessSerialNumber`），布局照 `MacTypes.h`。
#[repr(C)]
#[derive(Default)]
struct ProcessSerialNumber {
    high_long: u32,
    low_long: u32,
}

/// `OSErr GetFrontProcess(ProcessSerialNumber *)`
type GetFrontProcessFn = unsafe extern "C" fn(*mut ProcessSerialNumber) -> i16;
/// `OSStatus GetProcessPID(const ProcessSerialNumber *, pid_t *)`
type GetProcessPidFn = unsafe extern "C" fn(*const ProcessSerialNumber, *mut libc::pid_t) -> i32;

/// 用 Carbon 的 `GetFrontProcess` 同步问前台进程号；这条路不可用或调用失败时返回 `None`。
///
/// 两个函数在第一次调用时按名字查找（`dlsym`），之后一直用查到的结果。不在编译期链接：它们已标为
/// 弃用，以后的系统删掉时，链接的写法会让小程序在加载时就起不来。
fn carbon_front_pid() -> Option<i32> {
    static FUNCTIONS: std::sync::OnceLock<Option<(GetFrontProcessFn, GetProcessPidFn)>> =
        std::sync::OnceLock::new();
    let (get_front, get_pid) = (*FUNCTIONS.get_or_init(|| {
        // SAFETY: 按名字在已加载的映像里查全局符号，查不到返回空指针。ApplicationServices 已由
        // AX 调用链接进来，这两个函数就在其中的 HIServices 里。
        let (front, pid) = unsafe {
            (
                libc::dlsym(libc::RTLD_DEFAULT, c"GetFrontProcess".as_ptr()),
                libc::dlsym(libc::RTLD_DEFAULT, c"GetProcessPID".as_ptr()),
            )
        };
        if front.is_null() || pid.is_null() {
            log::warn!("GetFrontProcess is unavailable; watching the foreground via NSWorkspace");
            return None;
        }
        // SAFETY: 两个符号就是这两个 C 函数，签名照 `Processes.h`。
        Some(unsafe {
            (
                std::mem::transmute::<*mut c_void, GetFrontProcessFn>(front),
                std::mem::transmute::<*mut c_void, GetProcessPidFn>(pid),
            )
        })
    }))?;
    let mut psn = ProcessSerialNumber::default();
    let mut pid: libc::pid_t = 0;
    // SAFETY: 出参都指向本地变量；返回 0（`noErr`）才算查到。
    let found = unsafe { get_front(&mut psn) == 0 && get_pid(&psn, &mut pid) == 0 };
    (found && pid > 0).then_some(pid)
}

fn bundle_path_of(pid: i32) -> Option<PathBuf> {
    let app = NSRunningApplication::runningApplicationWithProcessIdentifier(pid)?;
    let path = app.bundleURL()?.path()?;
    Some(PathBuf::from(path.to_string()))
}

/// 包里有 Chromium 内核的框架就算 Chromium 系：Electron Framework、Chromium Embedded Framework（CEF）
/// 以及 Chrome 一类浏览器自己的框架，资源里都有 `chrome_100_percent.pak`（本机各应用实测）。
/// 用这个共同特征而不是框架名单，换个名字的 Electron 应用也认得出。
fn is_chromium_based(bundle: &Path) -> bool {
    let Ok(frameworks) = std::fs::read_dir(bundle.join("Contents/Frameworks")) else {
        return false;
    };
    frameworks.flatten().any(|entry| {
        entry.file_name().to_string_lossy().ends_with(".framework")
            && entry
                .path()
                .join("Resources/chrome_100_percent.pak")
                .exists()
    })
}

fn collect_app_bundles(directory: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(entries) = std::fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        if name.to_lowercase().ends_with(".app") {
            out.push(path);
        } else if depth > 0 && path.is_dir() {
            collect_app_bundles(&path, depth - 1, out);
        }
    }
}

/// 跑 `open -g -a <路径>`，最多等到 `until`。它当场失败就报错。
///
/// 到点还没结束不算失败，也不结束它：启动请求已经交给 LaunchServices，慢应用的 `open` 本身就可能
/// 很久才返回，结束它没有好处。留一个线程等它退出，免得留下僵尸进程。
fn run_open(path: &str, until: Instant) -> Result<(), SystemError> {
    let mut child = Command::new("/usr/bin/open")
        .args(["-g", "-a", path])
        .spawn()
        .map_err(|e| SystemError::Other(format!("failed to run open: {e}")))?;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => return Ok(()),
            Ok(Some(status)) => {
                return Err(SystemError::Other(format!("open exited with {status}")));
            }
            Ok(None) if Instant::now() < until => nap_until(until),
            Ok(None) => {
                thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Err(e) => return Err(SystemError::Other(format!("failed to wait for open: {e}"))),
        }
    }
}

// ---------- 权限的「申请过」标记 ----------

/// 本应用偏好（`NSUserDefaults`）里的「申请过」标记。
struct DefaultsFlags(Retained<NSUserDefaults>);

impl PromptFlags for DefaultsFlags {
    fn get(&self, key: &str) -> bool {
        self.0.boolForKey(&NSString::from_str(key))
    }

    fn set(&mut self, key: &str) {
        self.0.setBool_forKey(true, &NSString::from_str(key));
    }

    fn remove(&mut self, key: &str) {
        self.0.removeObjectForKey(&NSString::from_str(key));
    }
}

/// 搬到安装包外后第一次启动时，清一次屏幕录制的「申请过」标记（规则与原因见 `prompted` 模块）。
/// 由 `main` 在拿到单实例之后、开始服务之前调用。
pub fn reset_screen_recording_prompt_after_relocation() {
    let Ok(executable) = std::env::current_exe() else {
        log::warn!("cannot locate own executable; screen recording prompt flag left as is");
        return;
    };
    // 经符号链接起的按真实位置判断在不在安装包里。
    let executable = executable.canonicalize().unwrap_or(executable);
    autoreleasepool(|_| {
        let mut flags = DefaultsFlags(NSUserDefaults::standardUserDefaults());
        if prompted::reset_screen_recording_after_relocation(&mut flags, &executable) {
            log::info!(
                "running outside the app bundle for the first time; screen recording will prompt again"
            );
        }
    });
}

// ---------- 屏幕录制：子进程查最新状态 ----------

/// 子进程模式：查一次屏幕录制授权，在标准输出写 `granted` 或 `denied`，退出码 0。
/// 由 `main` 在唯一的参数是 `SCREEN_PROBE_ARG` 时调用；不开日志、不绑 socket。
pub fn run_screen_probe() -> i32 {
    // SAFETY: 无参数的查询，不会弹框。
    let granted = unsafe { CGPreflightScreenCaptureAccess() };
    println!("{}", if granted { "granted" } else { "denied" });
    0
}

/// 另起本程序的子进程查屏幕录制的最新状态（为什么要这样见 `MacSystem::screen_recording`）。
/// 只有子进程正常退出、并明确写了 `granted` 才算已授权；启动失败、超时、输出不对都按没授权处理。
/// 最多等到 `until`。
fn probe_screen_recording_in_child(until: Instant) -> bool {
    let executable = match std::env::current_exe() {
        Ok(path) => path,
        Err(e) => {
            log::warn!("screen recording probe: cannot locate executable: {e}");
            return false;
        }
    };
    let spawned = Command::new(&executable)
        .arg(SCREEN_PROBE_ARG)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(e) => {
            log::warn!("screen recording probe: failed to start: {e}");
            return false;
        }
    };
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < until => thread::sleep(
                SCREEN_PROBE_POLL.min(until.saturating_duration_since(Instant::now())),
            ),
            outcome => {
                let _ = child.kill();
                let _ = child.wait();
                log::warn!("screen recording probe: no answer in time ({outcome:?})");
                return false;
            }
        }
    };
    // 子进程只写一个词，管道缓冲区放得下，先等它退出再读不会卡住。
    let mut output = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut output);
    }
    status.success() && output.trim() == "granted"
}

// ---------- 截图 ----------

/// 把系统回调里拿到的对象交给等待的线程。
///
/// SAFETY 前提：放进来的是系统交回的不可变快照（SCShareableContent、CGImage）或错误码，
/// 回调线程放进来之后不再碰它，只有等待的那一个线程取出来用。
struct Handoff<T>(T);
unsafe impl<T> Send for Handoff<T> {}

/// `SCStreamErrorUserDeclined`：用户没给屏幕录制权限。
const SC_ERROR_USER_DECLINED: isize = -3801;

/// 列出可截的窗口，最多等到 `until`。画中画按窗口取流（`macos_view`）也经它找窗口。
pub(crate) fn shareable_content(
    until: Instant,
) -> Result<Retained<SCShareableContent>, SystemError> {
    let (sender, receiver) = mpsc::channel();
    let handler = block2::RcBlock::new(
        move |content: *mut SCShareableContent, error: *mut NSError| {
            // SAFETY: 系统交回的指针要么为空、要么指向有效对象；retain 一份交出去。
            let content = unsafe { Retained::retain(content) };
            let code = (!error.is_null()).then(|| unsafe { (*error).code() });
            let _ = sender.send(Handoff((content, code)));
        },
    );
    // 含屏幕外的窗口（被遮挡、在别的桌面空间）；不含桌面本身。
    // SAFETY: handler 在调用期间与回调期间都有效（block 被系统复制保留）。
    unsafe {
        SCShareableContent::getShareableContentExcludingDesktopWindows_onScreenWindowsOnly_completionHandler(
            true, false, &handler,
        );
    }
    match receiver.recv_timeout(until.saturating_duration_since(Instant::now())) {
        Ok(Handoff((Some(content), _))) => Ok(content),
        Ok(Handoff((None, Some(SC_ERROR_USER_DECLINED)))) => Err(SystemError::PermissionMissing(
            PermissionKind::ScreenRecording,
        )),
        Ok(Handoff((None, code))) => Err(SystemError::Other(format!(
            "shareable content unavailable: {code:?}"
        ))),
        Err(_) => Err(SystemError::Other(
            "shareable content timed out".to_string(),
        )),
    }
}

/// 截一张图，最多等到 `until`。
fn capture_image(
    filter: &SCContentFilter,
    config: &SCStreamConfiguration,
    until: Instant,
) -> Result<CFType, SystemError> {
    let (sender, receiver) = mpsc::channel();
    let handler = block2::RcBlock::new(move |image: *mut CGImage, error: *mut NSError| {
        // SAFETY: 系统交回的指针要么为空、要么指向有效的 CGImage；get 规则 retain 一份交出去。
        let image =
            (!image.is_null()).then(|| unsafe { CFType::wrap_under_get_rule(image as CFTypeRef) });
        let code = (!error.is_null()).then(|| unsafe { (*error).code() });
        let _ = sender.send(Handoff((image, code)));
    });
    // SAFETY: filter、config 由调用方持有到本函数返回；handler 被系统复制保留。
    unsafe {
        SCScreenshotManager::captureImageWithFilter_configuration_completionHandler(
            filter,
            config,
            Some(&handler),
        );
    }
    match receiver.recv_timeout(until.saturating_duration_since(Instant::now())) {
        Ok(Handoff((Some(image), _))) => Ok(image),
        Ok(Handoff((None, Some(SC_ERROR_USER_DECLINED)))) => Err(SystemError::PermissionMissing(
            PermissionKind::ScreenRecording,
        )),
        Ok(Handoff((None, code))) => Err(SystemError::Other(format!("capture failed: {code:?}"))),
        // 原型实测：最小化的窗口会一直等到超时。
        Err(_) => Err(SystemError::WindowUnavailable),
    }
}

/// 按长边上限等比缩小（不放大），至少 1 像素。
fn scaled_size(native_width: f64, native_height: f64, max_edge: u32) -> (usize, usize) {
    let long_edge = native_width.max(native_height);
    let shrink = if long_edge > 0.0 {
        (f64::from(max_edge) / long_edge).min(1.0)
    } else {
        1.0
    };
    let width = (native_width * shrink).round().max(1.0) as usize;
    let height = (native_height * shrink).round().max(1.0) as usize;
    (width, height)
}

/// 用 ImageIO 编成 JPEG（质量 `JPEG_QUALITY`）。
fn encode_jpeg(image: &CFType) -> Result<Vec<u8>, SystemError> {
    encode_image(image, "public.jpeg", Some(JPEG_QUALITY))
}

/// 用 ImageIO 编成 PNG（画中画卡片上的应用图标，`macos_view::icon_png`）。
pub(crate) fn encode_png(image: &CFType) -> Result<Vec<u8>, SystemError> {
    encode_image(image, "public.png", None)
}

/// 用 ImageIO 把一张 CGImage 编成 `type_name` 格式；`quality` 只对有损格式有意义。
fn encode_image(
    image: &CFType,
    type_name: &str,
    quality: Option<f64>,
) -> Result<Vec<u8>, SystemError> {
    // SAFETY: 建一个空的可变数据对象，创建规则交给包装（CFMutableData 是 CFData 的一种）。
    let data: CFData =
        unsafe { CFData::wrap_under_create_rule(CFDataCreateMutable(std::ptr::null(), 0).cast()) };
    let image_type = CFString::new(type_name);
    // SAFETY: data 与类型名都是有效对象；成功时按创建规则拿到目标对象。
    let destination = unsafe {
        CGImageDestinationCreateWithData(
            data.as_CFTypeRef(),
            image_type.as_concrete_TypeRef(),
            1,
            std::ptr::null(),
        )
    };
    if destination.is_null() {
        return Err(SystemError::Other(format!(
            "failed to create the {type_name} encoder"
        )));
    }
    // SAFETY: 上面按创建规则拿到了非空对象。
    let destination = unsafe { CFType::wrap_under_create_rule(destination) };
    let properties = match quality {
        Some(quality) => CFDictionary::from_CFType_pairs(&[(
            // SAFETY: 框架里的全局常量。
            unsafe { CFString::wrap_under_get_rule(kCGImageDestinationLossyCompressionQuality) },
            CFNumber::from(quality).as_CFType(),
        )]),
        None => CFDictionary::from_CFType_pairs(&[]),
    };
    // SAFETY: 三个对象都由本函数或调用方持有；Finalize 之后数据写进 data。
    let finished = unsafe {
        CGImageDestinationAddImage(
            destination.as_CFTypeRef(),
            image.as_CFTypeRef(),
            properties.as_concrete_TypeRef(),
        );
        CGImageDestinationFinalize(destination.as_CFTypeRef())
    };
    if !finished {
        return Err(SystemError::Other(format!("{type_name} encoding failed")));
    }
    Ok(data.bytes().to_vec())
}

// ---------- 其他 ----------

fn sysctl_string(name: &str) -> Option<String> {
    let name = std::ffi::CString::new(name).ok()?;
    let mut buffer = vec![0u8; 256];
    let mut length = buffer.len();
    // SAFETY: 缓冲区与长度一致，内核最多写入这么多；不写入新值（newp 为空）。
    let status = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            buffer.as_mut_ptr().cast(),
            &mut length,
            std::ptr::null_mut(),
            0,
        )
    };
    if status != 0 {
        return None;
    }
    buffer.truncate(length);
    // 系统给的字符串带结尾 NUL。
    let text = String::from_utf8(buffer).ok()?;
    Some(text.trim_end_matches('\0').to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ax(id: &'static str, title: Option<&str>, frame: Rect) -> AxWindow<&'static str> {
        AxWindow {
            element: id,
            title: title.map(str::to_string),
            frame: Some(frame),
            minimized: false,
            main: false,
            focused: false,
        }
    }

    fn cg(id: u32, name: Option<&str>, bounds: Rect) -> CgWindow {
        CgWindow {
            id,
            bounds,
            name: name.map(str::to_string),
            on_screen: true,
            layer: NORMAL_WINDOW_LAYER,
        }
    }

    fn rect(x: f64, y: f64, width: f64, height: f64) -> Rect {
        Rect {
            x,
            y,
            width,
            height,
        }
    }

    fn matched(ax: Vec<AxWindow<&'static str>>, cg: &[CgWindow]) -> Vec<(&'static str, u32)> {
        match_windows(ax, cg)
            .kept
            .into_iter()
            .map(|(info, element)| (element, info.window_id))
            .collect()
    }

    #[test]
    fn 桌面层的窗口不列_浮动面板照常列且不算配不上() {
        let desktop = rect(0.0, 0.0, 1920.0, 1080.0);
        let panel = rect(200.0, 200.0, 300.0, 400.0);
        let result = match_windows(
            vec![ax("桌面", None, desktop), ax("面板", None, panel)],
            &[
                CgWindow {
                    // 访达桌面窗口的层级（kCGDesktopIconWindowLevel）。
                    layer: -2147483603,
                    ..cg(1, None, desktop)
                },
                CgWindow {
                    // 浮动面板（kCGFloatingWindowLevel）。
                    layer: 3,
                    ..cg(2, None, panel)
                },
            ],
        );
        let kept: Vec<_> = result
            .kept
            .iter()
            .map(|(info, element)| (*element, info.window_id))
            .collect();
        assert_eq!(kept, [("面板", 2)]);
        assert_eq!(result.unmatched, 0, "桌面是被排除的，不是配不上");
    }

    #[test]
    fn 窗口按位置尺寸配上编号() {
        let result = matched(
            vec![
                ax("甲", Some("文稿"), rect(0.0, 25.0, 800.0, 600.0)),
                ax("乙", None, rect(100.0, 100.0, 300.0, 200.0)),
            ],
            &[
                cg(7, None, rect(100.0, 100.0, 300.0, 200.0)),
                cg(9, None, rect(0.0, 25.0, 800.0, 600.0)),
                // 同进程里位置尺寸都对不上的窗口不影响匹配。
                cg(11, None, rect(5.0, 5.0, 10.0, 10.0)),
            ],
        );
        assert_eq!(result, [("甲", 9), ("乙", 7)]);
    }

    #[test]
    fn 弹窗按位置尺寸配上自己的窗口号_认不准时不猜() {
        const PARENT: u32 = 7;
        let sheet = rect(210.0, 158.0, 640.0, 560.0);
        let on_screen = |id: u32, bounds: Rect, on_screen: bool| CgWindow {
            on_screen,
            ..cg(id, None, bounds)
        };
        let parent = rect(0.0, 25.0, 1059.0, 826.0);

        assert_eq!(
            sheet_window_id(
                &sheet,
                PARENT,
                &[on_screen(9, sheet, true), on_screen(PARENT, parent, true)]
            ),
            Some(9)
        );
        // 弹窗铺满所属窗口：位置一样也不能认成所属窗口。
        assert_eq!(
            sheet_window_id(&parent, PARENT, &[on_screen(PARENT, parent, true)]),
            None
        );
        // 收起后留在屏外的旧弹窗不算；在屏的对上两个时不猜。
        assert_eq!(
            sheet_window_id(
                &sheet,
                PARENT,
                &[on_screen(8, sheet, false), on_screen(9, sheet, true)]
            ),
            Some(9)
        );
        assert_eq!(
            sheet_window_id(
                &sheet,
                PARENT,
                &[on_screen(8, sheet, true), on_screen(9, sheet, true)]
            ),
            None
        );
    }

    #[test]
    fn 位置尺寸撞车时两边都有标题就按标题分开_否则都报不可用() {
        let frame = rect(0.0, 25.0, 800.0, 600.0);
        // 有屏幕录制权限：CG 一侧有标题，按标题分得开。
        let result = matched(
            vec![ax("甲", Some("一"), frame), ax("乙", Some("二"), frame)],
            &[cg(1, Some("二"), frame), cg(2, Some("一"), frame)],
        );
        assert_eq!(result, [("甲", 2), ("乙", 1)]);

        // 没有屏幕录制权限：CG 一侧没有标题，同一位置的两个窗口分不开，都不给编号。
        let result = matched(
            vec![ax("甲", Some("一"), frame), ax("乙", Some("二"), frame)],
            &[cg(1, None, frame), cg(2, None, frame)],
        );
        assert!(result.is_empty(), "{result:?}");
    }

    #[test]
    fn 两个_ax_窗口抢同一个_cg_窗口时都不给编号() {
        let frame = rect(0.0, 0.0, 100.0, 100.0);
        let result = matched(
            vec![ax("甲", None, frame), ax("乙", None, frame)],
            &[cg(1, None, frame)],
        );
        assert!(result.is_empty(), "{result:?}");
    }

    #[test]
    fn 位置在误差内算相等_取不到位置的不匹配() {
        let result = matched(
            vec![
                ax("甲", None, rect(0.5, 0.0, 100.0, 99.5)),
                AxWindow {
                    frame: None,
                    ..ax("乙", None, rect(0.0, 0.0, 0.0, 0.0))
                },
            ],
            &[cg(3, None, rect(0.0, 0.0, 100.0, 100.0))],
        );
        assert_eq!(result, [("甲", 3)]);
    }

    #[test]
    fn 几何唯一时标题不同也能配上() {
        // 实测 Chrome：AX 标题 `about:blank - Google Chrome`，CG 名字 `about:blank`，
        // 几何四个数逐个相等。几何能唯一定位时不该再看标题。
        let frame = rect(22.0, 47.0, 1200.0, 926.0);
        let result = matched(
            vec![ax("Chrome", Some("about:blank - Google Chrome"), frame)],
            &[cg(1382, Some("about:blank"), frame)],
        );
        assert_eq!(result, [("Chrome", 1382)]);
    }

    #[test]
    fn 只有_15_之后的系统才另写窗口内坐标() {
        // 14 及以下不走后台原始投递；15 实测不写也准，不动它
        for version in ["14.7", "15.0", "15.3.1"] {
            assert!(!needs_window_location(version), "{version}");
        }
        // 认不出版本时照写：写对了没有坏处，不写则可能恒打在窗口左上角
        for version in ["26.0", "27.0.1", "", "未知"] {
            assert!(needs_window_location(version), "{version:?}");
        }
    }

    #[test]
    fn 截图尺寸按长边等比缩小且不放大() {
        assert_eq!(scaled_size(1600.0, 1200.0, 400), (400, 300));
        assert_eq!(scaled_size(1200.0, 1600.0, 400), (300, 400));
        assert_eq!(scaled_size(800.0, 600.0, 1568), (800, 600));
        assert_eq!(scaled_size(10000.0, 1.0, 100), (100, 1));
    }
}
