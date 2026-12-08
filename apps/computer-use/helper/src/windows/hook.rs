//! Windows 低级键鼠监视与短抢前台暂扣重放（`WH_KEYBOARD_LL` + `WH_MOUSE_LL`）。
//!
//! - 独立线程运行 Win32 消息循环（`GetMessageW`），安装全局低级键盘与鼠标钩子；
//! - 通过 `dwExtraInfo == SELF_INPUT_MAGIC` 精确排除本进程发出的合成事件，只统计真人操作；
//! - 回调里只做轻量的原子/短锁记录，不直接枚举窗口；窗口归属与 `input_target` 判定放在后台判定线程，
//!   避免阻塞低级钩子超过 Windows 300ms 的 `LowLevelHooksTimeout` 阈值而被系统静默摘掉；
//! - 短抢前台期间开启 `holding`：钩子吞掉真人按下的键盘与鼠标键并按序缓存，
//!   `release_input()` 时经 `SendInput`（带 `SELF_INPUT_MAGIC`）按原顺序重放回去。

use crate::focus_guard::SwitchSignals;
use crate::system::{InputKind, USER_ACTIVE_SECONDS, input_target, pointer_owner};
use crate::windows::apps::{frontmost_app, taskbar_at, windows_at_point};
use crate::windows::input::{SELF_INPUT_MAGIC, send_inputs, to_virtual_desktop_coords};
use cu_protocol::Point;
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
use windows::Win32::System::Threading::GetCurrentThreadId;
use windows::Win32::UI::Input::KeyboardAndMouse::{
    INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, MOUSE_EVENT_FLAGS, MOUSEEVENTF_ABSOLUTE,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEINPUT, VIRTUAL_KEY, VK_LMENU, VK_LWIN, VK_MENU, VK_RMENU, VK_RWIN,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, DispatchMessageW, GetMessageW, HHOOK, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT,
    PostThreadMessageW, SetWindowsHookExW, TranslateMessage, UnhookWindowsHookEx, WH_KEYBOARD_LL,
    WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MBUTTONUP,
    WM_MOUSEHWHEEL, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_QUIT, WM_RBUTTONDOWN, WM_RBUTTONUP,
    WM_SYSKEYDOWN, WM_SYSKEYUP,
};

const RESOLVE_POLL: Duration = Duration::from_millis(10);
const MAX_PENDING_INPUTS: usize = 64;
const MAX_HELD_EVENTS: usize = 256;
const REPLAY_ROUNDS: usize = 8;
const REPLAY_GAP: Duration = Duration::from_millis(2);
/// Win32 低级钩子标志：`MSLLHOOKSTRUCT.flags` / `KBDLLHOOKSTRUCT.flags` 的系统注入位。
const LLMHF_INJECTED: u32 = 0x0000_0001;
const LLKHF_INJECTED: u32 = 0x0000_0010;
/// 本进程 `SendInput` 返回后仍按自身事件忽略的宽限窗：低级钩子在独立线程上可能晚几毫秒收到回调。
const SELF_INJECT_GRACE_MS: u64 = 150;

/// 全局输入监视器单例（Win32 低级钩子回调没有用户数据参数，必须通过静态指针访问）。
static GLOBAL_MONITOR: OnceLock<Arc<HookState>> = OnceLock::new();
/// 自身输入计时基准（单调时钟零点，避免在热路径低级钩子回调里加锁）。
static SELF_INJECT_EPOCH: OnceLock<Instant> = OnceLock::new();
/// 当前正在执行 `SendInput` 的嵌套深度。
static SELF_INJECT_DEPTH: AtomicU32 = AtomicU32::new(0);
/// 最近一次 `SendInput` 的相对毫秒戳（+1 编码，0 表示尚未发送过）。
static LAST_SELF_INJECT_MS: AtomicU64 = AtomicU64::new(0);

fn now_epoch_ms() -> u64 {
    let epoch = SELF_INJECT_EPOCH.get_or_init(Instant::now);
    epoch.elapsed().as_millis() as u64 + 1
}

fn stamp_self_inject() {
    LAST_SELF_INJECT_MS.store(now_epoch_ms(), Ordering::Release);
}

/// 标记当前作用域正在由本进程调用 `SendInput`：进入与离开时刷新时间戳，配合 `INJECTED` 标志兜底过滤自身事件。
pub(crate) struct SelfInjectGuard;

pub(crate) fn begin_self_inject() -> SelfInjectGuard {
    SELF_INJECT_DEPTH.fetch_add(1, Ordering::SeqCst);
    stamp_self_inject();
    SelfInjectGuard
}

impl Drop for SelfInjectGuard {
    fn drop(&mut self) {
        stamp_self_inject();
        SELF_INJECT_DEPTH.fetch_sub(1, Ordering::SeqCst);
    }
}

/// 判断低级钩子收到的事件是否来自本进程 `SendInput`：
/// 1. 优先匹配 `dwExtraInfo == SELF_INPUT_MAGIC`；
/// 2. 部分第三方低级钩子或驱动会清零/截断 `dwExtraInfo`，因此只要内核标了 `INJECTED` 位且正处于
///    本进程 `SendInput` 调用期间（或其后短暂宽限窗内），同样识别为自身事件，绝不吞掉或误计为用户操作；
/// 3. 物理键鼠事件永不带 `INJECTED` 位，因此在短抢前台暂扣期间仍会被完整捕获与重放。
pub(crate) fn is_self_injected(extra_info: usize, injected_flag: bool) -> bool {
    if extra_info == SELF_INPUT_MAGIC {
        return true;
    }
    if !injected_flag {
        return false;
    }
    if SELF_INJECT_DEPTH.load(Ordering::Acquire) > 0 {
        return true;
    }
    let last = LAST_SELF_INJECT_MS.load(Ordering::Acquire);
    last != 0 && now_epoch_ms().saturating_sub(last) <= SELF_INJECT_GRACE_MS
}

#[derive(Clone, Copy)]
struct PendingInput {
    at: Instant,
    kind: InputKind,
    point: Option<Point>,
    is_left_down: bool,
}

#[derive(Clone, Copy)]
enum HeldEvent {
    Key {
        vk: u16,
        scan: u16,
        extended: bool,
        key_up: bool,
    },
    MouseButton {
        point: Point,
        flags: MOUSE_EVENT_FLAGS,
    },
}

struct Activity {
    last_any: Option<Instant>,
    last_mouse: Option<Instant>,
    last_mouse_move: Option<Instant>,
    per_pid: HashMap<i32, Instant>,
    switch: SwitchSignals,
    pending: VecDeque<PendingInput>,
}

impl Default for Activity {
    fn default() -> Self {
        Self {
            last_any: None,
            last_mouse: None,
            last_mouse_move: None,
            per_pid: HashMap::new(),
            switch: SwitchSignals::default(),
            pending: VecDeque::with_capacity(MAX_PENDING_INPUTS),
        }
    }
}

struct HookState {
    ready: AtomicBool,
    holding: AtomicBool,
    stop: AtomicBool,
    hook_thread_id: AtomicU32,
    activity: Mutex<Activity>,
    held: Mutex<VecDeque<HeldEvent>>,
}

pub struct InputMonitor {
    state: Arc<HookState>,
}

impl InputMonitor {
    /// 启动低级键鼠钩子线程与输入归属判定线程。
    pub fn start() -> Self {
        let state = Arc::clone(GLOBAL_MONITOR.get_or_init(|| {
            let state = Arc::new(HookState {
                ready: AtomicBool::new(false),
                holding: AtomicBool::new(false),
                stop: AtomicBool::new(false),
                hook_thread_id: AtomicU32::new(0),
                activity: Mutex::new(Activity::default()),
                held: Mutex::new(VecDeque::with_capacity(MAX_HELD_EVENTS)),
            });
            spawn_hook_thread(Arc::clone(&state));
            spawn_resolver_thread(Arc::clone(&state));
            state
        }));
        Self { state }
    }

    pub fn is_ready(&self) -> bool {
        self.state.ready.load(Ordering::Acquire)
    }

    pub fn user_input_recent(&self) -> bool {
        let guard = self
            .state
            .activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .last_any
            .is_some_and(|at| at.elapsed().as_secs_f64() <= USER_ACTIVE_SECONDS)
    }

    pub fn user_mouse_recent(&self) -> bool {
        let guard = self
            .state
            .activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard
            .last_mouse
            .is_some_and(|at| at.elapsed().as_secs_f64() <= USER_ACTIVE_SECONDS)
    }

    pub fn last_app_interaction(&self, pid: i32) -> Option<Instant> {
        let guard = self
            .state
            .activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.per_pid.get(&pid).copied()
    }

    pub fn user_moved_mouse_since(&self, since: Instant) -> bool {
        let guard = self
            .state
            .activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.last_mouse_move.is_some_and(|at| at >= since)
    }

    pub fn switch_signals(&self) -> SwitchSignals {
        let guard = self
            .state
            .activity
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        guard.switch
    }

    pub fn hold_input(&self) {
        self.state.holding.store(true, Ordering::SeqCst);
    }

    pub fn release_input(&self) {
        // 多轮重放：防止重放期间新来的按键插队到旧键前面。
        for _ in 0..REPLAY_ROUNDS {
            let events: Vec<HeldEvent> = {
                let mut q = self.state.held.lock().unwrap_or_else(|e| e.into_inner());
                q.drain(..).collect()
            };
            if events.is_empty() {
                break;
            }
            replay_events(&events);
            thread::sleep(REPLAY_GAP);
        }
        self.state.holding.store(false, Ordering::SeqCst);
        let remaining: Vec<HeldEvent> = {
            let mut q = self.state.held.lock().unwrap_or_else(|e| e.into_inner());
            q.drain(..).collect()
        };
        if !remaining.is_empty() {
            replay_events(&remaining);
        }
    }

    pub fn shutdown(&self) {
        self.release_input();
        self.state.stop.store(true, Ordering::SeqCst);
        let tid = self.state.hook_thread_id.load(Ordering::Acquire);
        if tid != 0 {
            let _ = unsafe { PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0)) };
        }
    }
}

fn spawn_hook_thread(state: Arc<HookState>) {
    let _ = thread::Builder::new()
        .name("cu-win-input-hook".to_string())
        .spawn(move || {
            let tid = unsafe { GetCurrentThreadId() };
            state.hook_thread_id.store(tid, Ordering::Release);

            let kb_hook =
                unsafe { SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0) };
            let ms_hook = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0) };

            let kb: Option<HHOOK> = kb_hook.ok();
            let ms: Option<HHOOK> = ms_hook.ok();
            if kb.is_some() && ms.is_some() {
                state.ready.store(true, Ordering::Release);
            } else {
                log::warn!("failed to install Windows low-level input hooks");
            }

            let mut msg = MSG::default();
            // GetMessageW 返回 > 0 表示取到消息，0 表示 WM_QUIT，-1 表示错误（as_bool() 会把 -1 当成 true 死循环）。
            while unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 > 0 {
                unsafe {
                    let _ = TranslateMessage(&msg);
                    let _ = DispatchMessageW(&msg);
                }
            }

            if let Some(h) = ms {
                let _ = unsafe { UnhookWindowsHookEx(h) };
            }
            if let Some(h) = kb {
                let _ = unsafe { UnhookWindowsHookEx(h) };
            }
            state.ready.store(false, Ordering::Release);
        });
}

fn spawn_resolver_thread(state: Arc<HookState>) {
    let _ = thread::Builder::new()
        .name("cu-win-input-resolver".to_string())
        .spawn(move || {
            while !state.stop.load(Ordering::Relaxed) {
                let batch: Vec<PendingInput> = {
                    let mut guard = state.activity.lock().unwrap_or_else(|e| e.into_inner());
                    guard.pending.drain(..).collect()
                };
                if batch.is_empty() {
                    thread::sleep(RESOLVE_POLL);
                    continue;
                }
                let front_pid = frontmost_app().map(|f| f.pid);
                for item in batch {
                    let pointer = match item.point {
                        Some(pt) => {
                            let wins = windows_at_point(pt);
                            let on_dock = taskbar_at(pt);
                            pointer_owner(&wins, on_dock)
                        }
                        None => crate::focus_guard::PointerOwner::Unknown,
                    };
                    let target = input_target(item.kind, front_pid, pointer, false);
                    let mut guard = state.activity.lock().unwrap_or_else(|e| e.into_inner());
                    if let Some(pid) = target {
                        guard.per_pid.insert(pid, item.at);
                    }
                    if item.is_left_down {
                        guard.switch.left_down = Some((item.at, pointer));
                    }
                }
            }
        });
}

unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0
        && let Some(state) = GLOBAL_MONITOR.get()
    {
        let kb = unsafe { &*(lparam.0 as *const KBDLLHOOKSTRUCT) };
        let injected = (kb.flags.0 & LLKHF_INJECTED) != 0;
        if !is_self_injected(kb.dwExtraInfo, injected) {
            let msg = wparam.0 as u32;
            let now = Instant::now();
            let vk = kb.vkCode as u16;
            let is_up = matches!(msg, WM_KEYUP | WM_SYSKEYUP);
            let is_down = matches!(msg, WM_KEYDOWN | WM_SYSKEYDOWN);
            let is_switch_key = matches!(
                VIRTUAL_KEY(vk),
                VK_MENU | VK_LMENU | VK_RMENU | VK_LWIN | VK_RWIN
            );

            if is_down || is_up {
                if let Ok(mut act) = state.activity.lock() {
                    act.last_any = Some(now);
                    if is_up && is_switch_key {
                        // Windows 用 Alt+Tab / Win 切应用，借用 `cmd_up` 字段记下松开时刻。
                        act.switch.cmd_up = Some(now);
                    }
                    if !is_switch_key {
                        if act.pending.len() >= MAX_PENDING_INPUTS {
                            act.pending.pop_front();
                        }
                        act.pending.push_back(PendingInput {
                            at: now,
                            kind: InputKind::Key,
                            point: None,
                            is_left_down: false,
                        });
                    }
                }

                if state.holding.load(Ordering::Acquire) {
                    if let Ok(mut held) = state.held.lock()
                        && held.len() < MAX_HELD_EVENTS
                    {
                        held.push_back(HeldEvent::Key {
                            vk,
                            scan: kb.scanCode as u16,
                            extended: (kb.flags.0 & 1) != 0,
                            key_up: is_up,
                        });
                    }
                    return LRESULT(1);
                }
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code >= 0
        && let Some(state) = GLOBAL_MONITOR.get()
    {
        let ms = unsafe { &*(lparam.0 as *const MSLLHOOKSTRUCT) };
        let injected = (ms.flags & LLMHF_INJECTED) != 0;
        if !is_self_injected(ms.dwExtraInfo, injected) {
            let msg = wparam.0 as u32;
            let now = Instant::now();
            let point = Point {
                x: f64::from(ms.pt.x),
                y: f64::from(ms.pt.y),
            };
            let hold_flags = match msg {
                WM_LBUTTONDOWN => Some(MOUSEEVENTF_LEFTDOWN),
                WM_LBUTTONUP => Some(MOUSEEVENTF_LEFTUP),
                WM_RBUTTONDOWN => Some(MOUSEEVENTF_RIGHTDOWN),
                WM_RBUTTONUP => Some(MOUSEEVENTF_RIGHTUP),
                WM_MBUTTONDOWN => Some(MOUSEEVENTF_MIDDLEDOWN),
                WM_MBUTTONUP => Some(MOUSEEVENTF_MIDDLEUP),
                _ => None,
            };

            if let Ok(mut act) = state.activity.lock() {
                act.last_any = Some(now);
                act.last_mouse = Some(now);
                match msg {
                    WM_MOUSEMOVE => {
                        act.last_mouse_move = Some(now);
                    }
                    WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN => {
                        if act.pending.len() >= MAX_PENDING_INPUTS {
                            act.pending.pop_front();
                        }
                        act.pending.push_back(PendingInput {
                            at: now,
                            kind: InputKind::MouseDown,
                            point: Some(point),
                            is_left_down: msg == WM_LBUTTONDOWN,
                        });
                    }
                    WM_MOUSEWHEEL | WM_MOUSEHWHEEL => {
                        if act.pending.len() >= MAX_PENDING_INPUTS {
                            act.pending.pop_front();
                        }
                        act.pending.push_back(PendingInput {
                            at: now,
                            kind: InputKind::Scroll,
                            point: Some(point),
                            is_left_down: false,
                        });
                    }
                    _ => {}
                }
            }

            if let Some(flags) = hold_flags
                && state.holding.load(Ordering::Acquire)
            {
                if let Ok(mut held) = state.held.lock()
                    && held.len() < MAX_HELD_EVENTS
                {
                    held.push_back(HeldEvent::MouseButton { point, flags });
                }
                return LRESULT(1);
            }
        }
    }
    unsafe { CallNextHookEx(None, code, wparam, lparam) }
}

fn replay_events(events: &[HeldEvent]) {
    let mut batch = Vec::with_capacity(events.len());
    for event in events {
        match *event {
            HeldEvent::Key {
                vk,
                scan,
                extended,
                key_up,
            } => {
                let mut flags = KEYBD_EVENT_FLAGS(0);
                if extended {
                    flags |= KEYEVENTF_EXTENDEDKEY;
                }
                if key_up {
                    flags |= KEYEVENTF_KEYUP;
                }
                batch.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: VIRTUAL_KEY(vk),
                            wScan: scan,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: SELF_INPUT_MAGIC,
                        },
                    },
                });
            }
            HeldEvent::MouseButton { point, flags } => {
                let (dx, dy) = to_virtual_desktop_coords(point);
                batch.push(INPUT {
                    r#type: INPUT_MOUSE,
                    Anonymous: INPUT_0 {
                        mi: MOUSEINPUT {
                            dx,
                            dy,
                            mouseData: 0,
                            dwFlags: flags
                                | MOUSEEVENTF_MOVE
                                | MOUSEEVENTF_ABSOLUTE
                                | MOUSEEVENTF_VIRTUALDESK,
                            time: 0,
                            dwExtraInfo: SELF_INPUT_MAGIC,
                        },
                    },
                });
            }
        }
    }
    let _ = send_inputs(&batch);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn self_injected_matches_magic_and_guard_but_never_hardware_input() {
        // 1. 显式携带 SELF_INPUT_MAGIC 始终按自身事件识别。
        assert!(is_self_injected(SELF_INPUT_MAGIC, false));
        assert!(is_self_injected(SELF_INPUT_MAGIC, true));

        // 2. 即使第三方低级钩子清零了 dwExtraInfo，只要正处于 send_inputs 作用域且内核标了 INJECTED，仍须识别为自身事件。
        let guard = begin_self_inject();
        assert!(is_self_injected(0, true));
        // 3. 真实硬件键鼠（无 INJECTED 标志）绝不能被当成自身事件过滤掉，避免短抢暂扣期间漏抓真人输入。
        assert!(!is_self_injected(0, false));
        drop(guard);

        // 刚离开 send_inputs 的宽限窗内，异步到达钩子线程的注入事件也应继续识别。
        assert!(is_self_injected(0, true));
        assert!(!is_self_injected(0, false));
    }
}
