//! Windows 键鼠事件合成（`SendInput`）、窗口激活/恢复与完整剪贴板快照。
//!
//! 关键工程细节：
//! - 多显示器虚拟桌面归一化坐标（`MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK`），
//!   解决副屏位于主屏左侧/上方（负坐标）与混合 DPI 下的点击偏移问题；
//! - 所有合成事件统一打上 `SELF_INPUT_MAGIC` 标记（`dwExtraInfo`），供低级键鼠钩子（`hook.rs`）
//!   精确过滤掉本进程发出的输入，避免把自己的动作误判成「用户正在操作」；
//! - 文本输入采用 `KEYEVENTF_UNICODE` 逐 UTF-16 码元投递，绕开当前中文/日文 IME 组字干扰。

use crate::system::{
    ClipboardItem, ClipboardSnapshot, DRAG_STEP_INTERVAL, DRAG_STEPS, KeyModifier, KeyName,
    RawClick, SystemError,
};
use crate::windows::apps::{
    app_id_for_pid, hwnd_from_id, primary_hwnd_for_pid, real_window_pid, to_wide,
};
use cu_protocol::Point;
use std::thread;
use std::time::{Duration, Instant};
use windows::Win32::Foundation::{GlobalFree, HANDLE, HGLOBAL, HWND, POINT};
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, EnumClipboardFormats, GetClipboardData,
    GetClipboardFormatNameW, OpenClipboard, RegisterClipboardFormatW, SetClipboardData,
};
use windows::Win32::System::Memory::{
    GMEM_MOVEABLE, GlobalAlloc, GlobalLock, GlobalSize, GlobalUnlock,
};
use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetAsyncKeyState, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBD_EVENT_FLAGS, KEYBDINPUT,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSE_EVENT_FLAGS,
    MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_VIRTUALDESK, MOUSEEVENTF_WHEEL, MOUSEINPUT, SendInput,
    VIRTUAL_KEY, VK_BACK, VK_CONTROL, VK_DOWN, VK_ESCAPE, VK_LBUTTON, VK_LEFT, VK_LWIN, VK_MBUTTON,
    VK_MENU, VK_RBUTTON, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_TAB, VK_UP, VK_XBUTTON1,
    VK_XBUTTON2, VkKeyScanW,
};
use windows::Win32::UI::WindowsAndMessaging::{
    ASFW_ANY, AllowSetForegroundWindow, BringWindowToTop, GetCursorPos, GetForegroundWindow,
    GetSystemMetrics, GetWindowThreadProcessId, IsIconic, IsWindow, SM_CXVIRTUALSCREEN,
    SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SW_RESTORE, SWP_NOACTIVATE,
    SWP_NOMOVE, SWP_NOSIZE, SetCursorPos, SetForegroundWindow, SetWindowPos, ShowWindowAsync,
    SwitchToThisWindow, WHEEL_DELTA,
};
use windows::core::PCWSTR;

/// 标记本进程通过 `SendInput` 投递的事件（写入 `dwExtraInfo`），让低级钩子忽略自身事件。
/// 取正 32 位魔数（`"FTCU"`），避免在 32/64 位跨进程钩子或驱动链路中被截断或符号扩展。
pub const SELF_INPUT_MAGIC: usize = 0x4654_4355;

/// `CF_UNICODETEXT` 剪贴板标准格式编号。
const CF_UNICODETEXT: u32 = 13;
const RAW_CLICK_PRESS: Duration = Duration::from_millis(24);
const RAW_CLICK_GAP: Duration = Duration::from_millis(45);

/// 将全局虚拟桌面物理像素坐标 `(x, y)` 换算成 `SendInput` `MOUSEEVENTF_VIRTUALDESK` 所需的 `0..=65535`。
pub fn to_virtual_desktop_coords(point: Point) -> (i32, i32) {
    let vx = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) } as f64;
    let vy = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) } as f64;
    let vw = unsafe { GetSystemMetrics(SM_CXVIRTUALSCREEN) }.max(1) as f64;
    let vh = unsafe { GetSystemMetrics(SM_CYVIRTUALSCREEN) }.max(1) as f64;
    let nx = (((point.x - vx) * 65535.0) / (vw - 1.0).max(1.0)).round() as i32;
    let ny = (((point.y - vy) * 65535.0) / (vh - 1.0).max(1.0)).round() as i32;
    (nx.clamp(0, 65535), ny.clamp(0, 65535))
}

pub fn cursor_position() -> Option<Point> {
    let mut pt = POINT::default();
    unsafe { GetCursorPos(&mut pt) }.ok()?;
    Some(Point {
        x: f64::from(pt.x),
        y: f64::from(pt.y),
    })
}

pub fn move_mouse(point: Point) -> Result<(), SystemError> {
    let (dx, dy) = to_virtual_desktop_coords(point);
    send_inputs(&[mouse_input(
        dx,
        dy,
        0,
        MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
    )])
}

/// 任意鼠标按键此刻是否处于按下状态（读系统异步按键态，不依赖低级钩子）。
pub fn mouse_button_down() -> bool {
    const BUTTONS: [VIRTUAL_KEY; 5] =
        [VK_LBUTTON, VK_RBUTTON, VK_MBUTTON, VK_XBUTTON1, VK_XBUTTON2];
    BUTTONS
        .iter()
        .any(|vk| (unsafe { GetAsyncKeyState(i32::from(vk.0)) } as u16 & 0x8000) != 0)
}

/// 直接设置系统光标位置（对应 macOS `CGWarpMouseCursorPosition`）；套入自身注入保护避免误判为用户移动。
pub fn warp_cursor(point: Point) -> Result<(), SystemError> {
    let _guard = crate::windows::hook::begin_self_inject();
    unsafe { SetCursorPos(point.x.round() as i32, point.y.round() as i32) }
        .map_err(|e| SystemError::Other(format!("SetCursorPos failed: {e}")))
}

/// 原始点击（Windows 上通过 `SendInput` 在目标坐标点击；若 `service` 已先短抢前台，则直接落在目标窗口上）。
pub fn post_raw_click(click: RawClick) -> Result<(), SystemError> {
    let (dx, dy) = to_virtual_desktop_coords(click.point);
    let abs_move = MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let abs_down = MOUSEEVENTF_LEFTDOWN | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;
    let abs_up = MOUSEEVENTF_LEFTUP | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

    send_inputs(&[mouse_input(dx, dy, 0, abs_move)])?;
    let count = click.count.clamp(1, 3);
    for i in 0..count {
        send_inputs(&[mouse_input(dx, dy, 0, abs_down)])?;
        thread::sleep(RAW_CLICK_PRESS);
        send_inputs(&[mouse_input(dx, dy, 0, abs_up)])?;
        if i + 1 < count {
            thread::sleep(RAW_CLICK_GAP);
        }
    }
    Ok(())
}

/// 移动光标到 `point` 并滚动 `dx` 列、`dy` 行（正值向右/向下；Win32 `MOUSEEVENTF_WHEEL` 正值是向上，需取反）。
pub fn scroll_wheel(point: Point, dx: i32, dy: i32) -> Result<(), SystemError> {
    move_mouse(point)?;
    let mut batch = Vec::new();
    if dy != 0 {
        // 协议约定 dy > 0 向下滚；Win32 WHEEL_DELTA > 0 向上滚，因此取反。
        let delta = (-dy).saturating_mul(WHEEL_DELTA as i32) as u32;
        batch.push(mouse_input(0, 0, delta, MOUSEEVENTF_WHEEL));
    }
    if dx != 0 {
        let delta = dx.saturating_mul(WHEEL_DELTA as i32) as u32;
        batch.push(mouse_input(0, 0, delta, MOUSEEVENTF_HWHEEL));
    }
    if !batch.is_empty() {
        send_inputs(&batch)?;
    }
    Ok(())
}

/// 左键拖拽，途中检测到用户主动移动鼠标则发 Esc 并松开左键，返回 `UserInterrupted`。
pub fn drag_mouse(
    from: Point,
    to: Point,
    user_moved_since: impl Fn(Instant) -> bool,
) -> Result<(), SystemError> {
    let started = Instant::now();
    let (fx, fy) = to_virtual_desktop_coords(from);
    let abs = MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK;

    send_inputs(&[
        mouse_input(fx, fy, 0, MOUSEEVENTF_MOVE | abs),
        mouse_input(fx, fy, 0, MOUSEEVENTF_LEFTDOWN | abs),
    ])?;

    for step in 1..=DRAG_STEPS {
        thread::sleep(DRAG_STEP_INTERVAL);
        if user_moved_since(started) {
            let _ = post_key_global(KeyName::Escape, &[]);
            let _ = send_inputs(&[mouse_input(0, 0, 0, MOUSEEVENTF_LEFTUP)]);
            return Err(SystemError::UserInterrupted);
        }
        let t = step as f64 / DRAG_STEPS as f64;
        let cur = Point {
            x: from.x + (to.x - from.x) * t,
            y: from.y + (to.y - from.y) * t,
        };
        let (cx, cy) = to_virtual_desktop_coords(cur);
        if let Err(err) = send_inputs(&[mouse_input(cx, cy, 0, MOUSEEVENTF_MOVE | abs)]) {
            let _ = send_inputs(&[mouse_input(cx, cy, 0, MOUSEEVENTF_LEFTUP | abs)]);
            return Err(err);
        }
    }

    let (tx, ty) = to_virtual_desktop_coords(to);
    send_inputs(&[mouse_input(tx, ty, 0, MOUSEEVENTF_LEFTUP | abs)])
}

/// 全局投递 Unicode 文本（绕过 IME，完整支持中英文、符号与 Emoji 代理对）。
pub fn post_text_global(text: &str) -> Result<(), SystemError> {
    if text.is_empty() {
        return Ok(());
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut batch = Vec::with_capacity(units.len() * 2);
    for unit in units {
        batch.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: SELF_INPUT_MAGIC,
                },
            },
        });
        batch.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: unit,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: SELF_INPUT_MAGIC,
                },
            },
        });
    }
    send_inputs(&batch)
}

/// 全局投递单个按键或组合键（支持修饰键 + 字符键/功能键）。
pub fn post_key_global(key: KeyName, modifiers: &[KeyModifier]) -> Result<(), SystemError> {
    let mut mods: Vec<VIRTUAL_KEY> = modifiers.iter().map(|m| modifier_vk(*m)).collect();
    let (vk, extended, need_shift) = match key {
        KeyName::Char(ch) => {
            if modifiers.is_empty() {
                // 无修饰键的普通字符直接走 Unicode 输入，不受键盘布局与大小写锁定影响。
                let mut buf = [0u8; 4];
                return post_text_global(ch.encode_utf8(&mut buf));
            }
            let scan = unsafe { VkKeyScanW(ch as u16) };
            if scan == -1 {
                return Err(SystemError::Other(format!("unsupported key char: {ch:?}")));
            }
            let vk = VIRTUAL_KEY((scan & 0xFF) as u16);
            let shift = ((scan >> 8) & 1) != 0 && !modifiers.contains(&KeyModifier::Shift);
            (vk, false, shift)
        }
        KeyName::Return => (VK_RETURN, false, false),
        KeyName::Tab => (VK_TAB, false, false),
        KeyName::Escape => (VK_ESCAPE, false, false),
        KeyName::Delete => (VK_BACK, false, false),
        KeyName::Space => (VK_SPACE, false, false),
        KeyName::Left => (VK_LEFT, true, false),
        KeyName::Right => (VK_RIGHT, true, false),
        KeyName::Up => (VK_UP, true, false),
        KeyName::Down => (VK_DOWN, true, false),
    };
    if need_shift {
        mods.push(VK_SHIFT);
    }

    let mut batch = Vec::with_capacity(mods.len() * 2 + 2);
    for &m in &mods {
        batch.push(key_vk_input(m, false, false));
    }
    batch.push(key_vk_input(vk, extended, false));
    batch.push(key_vk_input(vk, extended, true));
    for &m in mods.iter().rev() {
        batch.push(key_vk_input(m, false, true));
    }
    send_inputs(&batch)
}

/// 取消窗口最小化（不抢前台）。
pub fn restore_window(window_id: u32) -> Result<(), SystemError> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(SystemError::WindowUnavailable);
    }
    if unsafe { IsIconic(hwnd) }.as_bool() {
        let _ = unsafe { ShowWindowAsync(hwnd, SW_RESTORE) };
    }
    Ok(())
}

/// 将目标进程的主窗口带到前台（结合 `AttachThreadInput` 绕开 Windows 前台锁限制）。
pub fn activate_app(pid: i32) -> Result<(), SystemError> {
    let hwnd = primary_hwnd_for_pid(pid).ok_or(SystemError::WindowUnavailable)?;
    activate_hwnd(hwnd)
}

pub fn activate_hwnd(hwnd: HWND) -> Result<(), SystemError> {
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(SystemError::WindowUnavailable);
    }
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindowAsync(hwnd, SW_RESTORE);
        }
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        if SetForegroundWindow(hwnd).as_bool() {
            let _ = BringWindowToTop(hwnd);
            return Ok(());
        }
        // Windows 前台锁不允许后台进程直接 SetForegroundWindow 时，临时挂载到当前前台线程输入队列。
        let fg = GetForegroundWindow();
        let fg_tid = if !fg.0.is_null() {
            GetWindowThreadProcessId(fg, None)
        } else {
            0
        };
        let cur_tid = GetCurrentThreadId();
        let target_tid = GetWindowThreadProcessId(hwnd, None);
        let attached_fg =
            fg_tid != 0 && fg_tid != cur_tid && AttachThreadInput(cur_tid, fg_tid, true).as_bool();
        let attached_target = target_tid != 0
            && target_tid != cur_tid
            && AttachThreadInput(cur_tid, target_tid, true).as_bool();
        let _ = BringWindowToTop(hwnd);
        let _ = SetForegroundWindow(hwnd);
        if attached_target {
            let _ = AttachThreadInput(cur_tid, target_tid, false);
        }
        if attached_fg {
            let _ = AttachThreadInput(cur_tid, fg_tid, false);
        }
        // 仍未置前时退回 `SwitchToThisWindow`：部分 Windows 10/11 前台锁场景下 `AttachThreadInput` 仍会落空。
        if GetForegroundWindow() != hwnd {
            SwitchToThisWindow(hwnd, true);
            let _ = BringWindowToTop(hwnd);
        }
    }
    Ok(())
}

/// 对应 `AXRaise`：把指定窗口升到应用内最前。
///
/// - 若目标应用当前就在前台（如短抢前台 `activate_app` 之后，或用户本身就在用它），直接把该 `hwnd`
///   激活置前，确保多窗口应用里被操作的是指定的 `window_id`；
/// - 若前台属于别的应用，仅通过 `SetWindowPos(..., fg, SWP_NOACTIVATE)` 将其插在当前前台窗口正后方，
///   使其成为本应用 Z-order 最前的窗口，而不抢占用户前台、不遮挡用户当前窗口；
/// - 最小化窗口不自动恢复（与 `AXRaise` 契约一致）。
pub fn raise_hwnd(hwnd: HWND) -> Result<(), SystemError> {
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Err(SystemError::WindowUnavailable);
    }
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return Ok(());
    }
    let fg = unsafe { GetForegroundWindow() };
    let target_pid = real_window_pid(hwnd);
    let fg_pid = if fg.0.is_null() {
        0
    } else {
        real_window_pid(fg)
    };
    let same_app = fg_pid == 0
        || (target_pid != 0
            && (fg_pid == target_pid
                || app_id_for_pid(target_pid)
                    .is_some_and(|t| app_id_for_pid(fg_pid).as_deref() == Some(t.as_str()))));
    if same_app {
        return activate_hwnd(hwnd);
    }
    let _ = unsafe {
        SetWindowPos(
            hwnd,
            Some(fg),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
    };
    Ok(())
}

// ---------- 剪贴板完整快照与恢复 ----------

pub fn clipboard_text() -> Option<String> {
    let _guard = ClipboardGuard::open()?;
    let handle = unsafe { GetClipboardData(CF_UNICODETEXT) }.ok()?;
    let ptr = unsafe { GlobalLock(HGLOBAL(handle.0)) };
    if ptr.is_null() {
        return None;
    }
    let bytes = unsafe { GlobalSize(HGLOBAL(handle.0)) };
    let words = bytes / 2;
    let slice = unsafe { std::slice::from_raw_parts(ptr.cast::<u16>(), words) };
    let end = slice.iter().position(|&c| c == 0).unwrap_or(slice.len());
    let text = String::from_utf16_lossy(&slice[..end]);
    let _ = unsafe { GlobalUnlock(HGLOBAL(handle.0)) };
    Some(text)
}

pub fn set_clipboard_text(text: &str) -> Result<(), SystemError> {
    let _guard =
        ClipboardGuard::open().ok_or_else(|| SystemError::Other("cannot open clipboard".into()))?;
    unsafe { EmptyClipboard() }
        .map_err(|e| SystemError::Other(format!("EmptyClipboard failed: {e}")))?;
    let wide: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    let byte_len = wide.len() * 2;
    let hmem = unsafe { GlobalAlloc(GMEM_MOVEABLE, byte_len) }
        .map_err(|e| SystemError::Other(format!("GlobalAlloc failed: {e}")))?;
    let ptr = unsafe { GlobalLock(hmem) };
    if ptr.is_null() {
        let _ = unsafe { GlobalFree(Some(hmem)) };
        return Err(SystemError::Other("GlobalLock failed".into()));
    }
    unsafe {
        std::ptr::copy_nonoverlapping(wide.as_ptr().cast::<u8>(), ptr.cast::<u8>(), byte_len);
        let _ = GlobalUnlock(hmem);
        if let Err(e) = SetClipboardData(CF_UNICODETEXT, Some(HANDLE(hmem.0))) {
            let _ = GlobalFree(Some(hmem));
            return Err(SystemError::Other(format!("SetClipboardData failed: {e}")));
        }
    }
    Ok(())
}

/// 备份剪贴板所有基于全局内存的格式（含文本、HTML、RTF、文件列表、DIB 位图等）。
pub fn clipboard_snapshot() -> ClipboardSnapshot {
    let Some(_guard) = ClipboardGuard::open() else {
        return ClipboardSnapshot::Empty;
    };
    let mut types = Vec::new();
    let mut fmt = 0u32;
    loop {
        fmt = unsafe { EnumClipboardFormats(fmt) };
        if fmt == 0 {
            break;
        }
        // 跳过 GDI 句柄类格式（CF_BITMAP=2 / CF_PALETTE=9 / CF_ENHMETAFILE=14），只保留全局内存块格式。
        if matches!(fmt, 2 | 3 | 9 | 14) {
            continue;
        }
        let Ok(handle) = (unsafe { GetClipboardData(fmt) }) else {
            continue;
        };
        let size = unsafe { GlobalSize(HGLOBAL(handle.0)) };
        if size == 0 || size > 32 * 1024 * 1024 {
            continue;
        }
        let ptr = unsafe { GlobalLock(HGLOBAL(handle.0)) };
        if ptr.is_null() {
            continue;
        }
        let data = unsafe { std::slice::from_raw_parts(ptr.cast::<u8>(), size) }.to_vec();
        let _ = unsafe { GlobalUnlock(HGLOBAL(handle.0)) };
        let key = format_key(fmt);
        types.push((key, data));
    }
    if types.is_empty() {
        ClipboardSnapshot::Empty
    } else {
        ClipboardSnapshot::Items(vec![ClipboardItem { types }])
    }
}

pub fn restore_clipboard(snapshot: &ClipboardSnapshot) -> Result<(), SystemError> {
    match snapshot {
        ClipboardSnapshot::Empty => {
            if let Some(_guard) = ClipboardGuard::open() {
                let _ = unsafe { EmptyClipboard() };
            }
            Ok(())
        }
        ClipboardSnapshot::Text(text) => set_clipboard_text(text),
        ClipboardSnapshot::Items(items) => {
            let _guard = ClipboardGuard::open()
                .ok_or_else(|| SystemError::Other("cannot open clipboard".into()))?;
            unsafe { EmptyClipboard() }
                .map_err(|e| SystemError::Other(format!("EmptyClipboard failed: {e}")))?;
            for item in items {
                for (key, data) in &item.types {
                    let Some(fmt) = parse_format_key(key) else {
                        continue;
                    };
                    if data.is_empty() {
                        continue;
                    }
                    let Ok(hmem) = (unsafe { GlobalAlloc(GMEM_MOVEABLE, data.len()) }) else {
                        continue;
                    };
                    let ptr = unsafe { GlobalLock(hmem) };
                    if ptr.is_null() {
                        let _ = unsafe { GlobalFree(Some(hmem)) };
                        continue;
                    }
                    unsafe {
                        std::ptr::copy_nonoverlapping(data.as_ptr(), ptr.cast::<u8>(), data.len());
                        let _ = GlobalUnlock(hmem);
                        if SetClipboardData(fmt, Some(HANDLE(hmem.0))).is_err() {
                            let _ = GlobalFree(Some(hmem));
                        }
                    }
                }
            }
            Ok(())
        }
    }
}

struct ClipboardGuard;

impl ClipboardGuard {
    fn open() -> Option<Self> {
        // Windows 剪贴板可能被别的进程短暂占用，最多重试 5 次。
        for _ in 0..5 {
            if unsafe { OpenClipboard(None) }.is_ok() {
                return Some(Self);
            }
            thread::sleep(Duration::from_millis(10));
        }
        None
    }
}

impl Drop for ClipboardGuard {
    fn drop(&mut self) {
        let _ = unsafe { CloseClipboard() };
    }
}

fn format_key(fmt: u32) -> String {
    if fmt < 0xC000 {
        return format!("std:{fmt}");
    }
    let mut buf = [0u16; 256];
    let len = unsafe { GetClipboardFormatNameW(fmt, &mut buf) };
    if len > 0 {
        format!("reg:{}", String::from_utf16_lossy(&buf[..len as usize]))
    } else {
        format!("std:{fmt}")
    }
}

fn parse_format_key(key: &str) -> Option<u32> {
    if let Some(num) = key.strip_prefix("std:") {
        return num.parse::<u32>().ok();
    }
    if let Some(name) = key.strip_prefix("reg:") {
        let wide = to_wide(name);
        let id = unsafe { RegisterClipboardFormatW(PCWSTR(wide.as_ptr())) };
        return (id != 0).then_some(id);
    }
    None
}

fn modifier_vk(modifier: KeyModifier) -> VIRTUAL_KEY {
    match modifier {
        KeyModifier::Cmd => VK_LWIN,
        KeyModifier::Shift => VK_SHIFT,
        KeyModifier::Alt => VK_MENU,
        KeyModifier::Ctrl => VK_CONTROL,
    }
}

fn key_vk_input(vk: VIRTUAL_KEY, extended: bool, key_up: bool) -> INPUT {
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if extended {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if key_up {
        flags |= KEYEVENTF_KEYUP;
    }
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: SELF_INPUT_MAGIC,
            },
        },
    }
}

fn mouse_input(dx: i32, dy: i32, mouse_data: u32, flags: MOUSE_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: mouse_data,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: SELF_INPUT_MAGIC,
            },
        },
    }
}

pub fn send_inputs(inputs: &[INPUT]) -> Result<(), SystemError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let _guard = crate::windows::hook::begin_self_inject();
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        return Err(SystemError::Other(format!(
            "SendInput delivered {sent}/{} events (target window may be elevated / UIPI)",
            inputs.len()
        )));
    }
    Ok(())
}
