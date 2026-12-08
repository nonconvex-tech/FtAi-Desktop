//! Windows 电脑操控系统实现（`WinSystem`）：组合 UIA 无障碍树、视觉窗口截图、
//! 多显示器 `SendInput`、低级键鼠监视/暂扣与 Win32 进程窗口发现。

pub mod apps;
pub mod capture;
pub mod cursor;
pub mod hook;
pub mod icon;
pub mod input;
pub mod uia;
pub mod view;

use crate::config::Limits;
use crate::focus_guard::{FrontApp, SwitchSignals};
use crate::system::{
    CapturedImage, ClipboardSnapshot, CursorOverlay, InstalledApp, KeyModifier, KeyName, RawClick,
    RawWheel, RunningApp, System, SystemError, TextRange, ViewCapture, WindowAtPoint, WindowWatch,
};
use cu_protocol::{
    PermissionKind, PermissionsRequestResult, PermissionsStatus, Point, Rect, WindowInfo,
};
use std::path::PathBuf;
use std::time::{Duration, Instant};
use windows::Win32::UI::HiDpi::{
    DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2, SetProcessDpiAwarenessContext,
};

/// 进程启动时开启 Per-Monitor DPI Aware V2：
/// 让 UIA 坐标、DWM 窗口矩形、桌面截图、`GetCursorPos` 与 `SendInput` 统一在物理像素空间里，
/// 消除高分屏与多屏混合缩放下的点击偏移。
pub fn enable_dpi_awareness() {
    let _ = unsafe { SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2) };
}

pub struct WinSystem {
    screenshot_dir: PathBuf,
    monitor: hook::InputMonitor,
}

impl WinSystem {
    pub fn new(_limits: &Limits, screenshot_dir: PathBuf) -> Self {
        enable_dpi_awareness();
        let monitor = hook::InputMonitor::start();
        Self {
            screenshot_dir,
            monitor,
        }
    }
}

impl System for WinSystem {
    type Node = uia::WinNode;

    fn os_version(&self) -> String {
        apps::os_version()
    }

    fn can_capture_window(&self) -> bool {
        true
    }

    fn permissions(&self) -> PermissionsStatus {
        // Windows 没有 macOS 式的三项 TCC 隐私开关，桌面会话内默认均可用。
        PermissionsStatus {
            accessibility: true,
            screen_recording: true,
            input_monitoring: self.monitor.is_ready(),
        }
    }

    fn request_permission(&self, kind: PermissionKind) -> PermissionsRequestResult {
        let granted = match kind {
            PermissionKind::Accessibility | PermissionKind::ScreenRecording => true,
            PermissionKind::InputMonitoring => self.monitor.is_ready(),
        };
        PermissionsRequestResult {
            prompted: false,
            opened_settings: false,
            granted,
        }
    }

    fn running_apps(&self) -> Vec<RunningApp> {
        apps::running_apps()
    }

    fn running_app(&self, bundle_id: &str) -> Option<RunningApp> {
        apps::running_app_by_id(bundle_id)
    }

    fn installed_apps(&self) -> Vec<InstalledApp> {
        apps::installed_apps()
    }

    fn parent_pid(&self, pid: i32) -> Option<i32> {
        apps::parent_pid(pid)
    }

    fn launch_app(&self, bundle_id: &str, _deadline: Instant) -> Result<(), SystemError> {
        apps::launch_app(bundle_id)
    }

    fn windows_raw(&self, pid: i32) -> Result<Vec<WindowInfo>, SystemError> {
        apps::windows_for_pid(pid)
    }

    fn windows_prepare_wait(&self) -> Duration {
        Duration::from_millis(400)
    }

    fn prepare_app_for_windows(&self, pid: i32, deadline: Instant) {
        if let Some(hwnd) = apps::primary_hwnd_for_pid(pid) {
            uia::wake_chromium_tree(hwnd, pid, deadline);
        }
    }

    fn window_minimized_single(
        &self,
        _pid: i32,
        window_id: u32,
    ) -> Result<Option<bool>, SystemError> {
        apps::window_minimized_single(window_id)
    }

    fn window_root(
        &self,
        pid: i32,
        window_id: u32,
        deadline: Instant,
    ) -> Result<Self::Node, SystemError> {
        uia::window_root(pid, window_id, deadline)
    }

    fn capture_window(
        &self,
        window_id: u32,
        max_edge: u32,
        deadline: Instant,
    ) -> Result<CapturedImage, SystemError> {
        capture::capture_window(window_id, max_edge, deadline)
    }

    fn screenshot_dir(&self) -> PathBuf {
        self.screenshot_dir.clone()
    }

    fn restore_window(&self, _pid: i32, window_id: u32) -> Result<(), SystemError> {
        input::restore_window(window_id)
    }

    fn activate_app(&self, pid: i32) -> Result<(), SystemError> {
        input::activate_app(pid)
    }

    fn frontmost_bundle(&self) -> Option<String> {
        apps::frontmost_app().and_then(|f| f.bundle_id)
    }

    fn frontmost_app(&self) -> Option<FrontApp> {
        apps::frontmost_app()
    }

    fn element_at_position(
        &self,
        pid: i32,
        point: Point,
        deadline: Instant,
    ) -> Result<Option<Self::Node>, SystemError> {
        uia::element_at_position(pid, point, deadline)
    }

    fn cleanup(&self) {
        cursor::hide_all_overlays();
        self.monitor.shutdown();
    }

    fn post_text(&self, _pid: i32, _text: &str) -> Result<(), SystemError> {
        // Windows 不支持向后台进程定向投递文字，拒绝静默回退到全局 SendInput 避免误打进用户当前前台窗口。
        Err(SystemError::Other(
            "directed text input is not supported on Windows".into(),
        ))
    }

    fn post_key(
        &self,
        _pid: i32,
        _key: KeyName,
        _modifiers: &[KeyModifier],
    ) -> Result<(), SystemError> {
        // Windows 不支持向后台进程定向投递按键，拒绝静默回退到全局 SendInput 避免误打进用户当前前台窗口。
        Err(SystemError::Other(
            "directed key input is not supported on Windows".into(),
        ))
    }

    fn post_key_global(&self, key: KeyName, modifiers: &[KeyModifier]) -> Result<(), SystemError> {
        input::post_key_global(key, modifiers)
    }

    fn paste_modifier(&self) -> KeyModifier {
        KeyModifier::Ctrl
    }

    fn user_input_recent(&self) -> bool {
        self.monitor.user_input_recent()
    }

    fn user_mouse_recent(&self) -> bool {
        self.monitor.user_mouse_recent()
    }

    fn mouse_button_down(&self) -> bool {
        input::mouse_button_down()
    }

    fn last_app_interaction(&self, pid: i32) -> Option<Instant> {
        self.monitor.last_app_interaction(pid)
    }

    fn focused_element(
        &self,
        pid: i32,
        deadline: Instant,
    ) -> Result<Option<Self::Node>, SystemError> {
        uia::focused_element(pid, deadline)
    }

    fn menu_bar_root(&self, pid: i32, deadline: Instant) -> Result<Self::Node, SystemError> {
        uia::menu_bar_root(pid, deadline)
    }

    fn move_mouse(&self, point: Point) -> Result<(), SystemError> {
        input::move_mouse(point)
    }

    fn warp_cursor(&self, point: Point) -> Result<(), SystemError> {
        input::warp_cursor(point)
    }

    fn drag_mouse(&self, from: Point, to: Point) -> Result<(), SystemError> {
        input::drag_mouse(from, to, |since| self.monitor.user_moved_mouse_since(since))
    }

    fn scroll_wheel(&self, point: Point, dx: i32, dy: i32) -> Result<(), SystemError> {
        input::scroll_wheel(point, dx, dy)
    }

    fn is_chromium(&self, pid: i32) -> bool {
        apps::is_chromium(pid)
    }

    fn post_raw_click(&self, click: RawClick) -> Result<(), SystemError> {
        input::post_raw_click(click)
    }

    fn raw_click_uses_real_cursor(&self) -> bool {
        true
    }

    fn supports_directed_input(&self) -> bool {
        false
    }

    fn post_raw_wheel(&self, _wheel: RawWheel) -> Result<(), SystemError> {
        // Windows 滚轮依赖真实光标与全局 SendInput，必须经服务层 `in_foreground` + `scroll_wheel` 投递。
        Err(SystemError::Other(
            "background raw wheel is not supported on Windows".into(),
        ))
    }

    fn post_text_global(&self, text: &str) -> Result<(), SystemError> {
        input::post_text_global(text)
    }

    fn clipboard_text(&self) -> Option<String> {
        input::clipboard_text()
    }

    fn set_clipboard_text(&self, text: &str) -> Result<(), SystemError> {
        input::set_clipboard_text(text)
    }

    fn clipboard_snapshot(&self) -> ClipboardSnapshot {
        input::clipboard_snapshot()
    }

    fn restore_clipboard(&self, snapshot: &ClipboardSnapshot) -> Result<(), SystemError> {
        input::restore_clipboard(snapshot)
    }

    fn hold_input(&self) -> Result<(), SystemError> {
        self.monitor.hold_input();
        Ok(())
    }

    fn release_input(&self) {
        self.monitor.release_input();
    }

    fn cursor_position(&self) -> Option<Point> {
        input::cursor_position()
    }

    fn menu_window_open(&self, pid: i32) -> bool {
        apps::menu_window_open(pid)
    }

    fn front_app_busy(&self) -> bool {
        apps::front_app_busy()
    }

    fn switch_signals(&self) -> SwitchSignals {
        self.monitor.switch_signals()
    }

    fn user_moved_mouse_since(&self, since: Instant) -> bool {
        self.monitor.user_moved_mouse_since(since)
    }

    fn topmost_window_at(&self, point: Point) -> Option<u32> {
        apps::topmost_window_at(point)
    }

    fn windows_at_point(&self, point: Point) -> Vec<WindowAtPoint> {
        apps::windows_at_point(point)
    }

    fn dock_icon_at(&self, point: Point) -> bool {
        apps::taskbar_at(point)
    }

    fn describe_window(&self, window_id: u32) -> String {
        apps::describe_window(window_id)
    }

    fn word_range(&self, text: &str, index: usize) -> Option<TextRange> {
        word_range_utf16(text, index)
    }

    fn displays(&self) -> Vec<Rect> {
        apps::displays()
    }

    fn start_view_capture(
        &self,
        window_id: u32,
        max_edge: u32,
        fps: u32,
    ) -> Result<Box<dyn ViewCapture>, SystemError> {
        view::start_capture(window_id, max_edge, fps)
    }

    fn watch_window(&self, _pid: i32, window_id: u32) -> Box<dyn WindowWatch> {
        Box::new(WinWindowWatch { window_id })
    }

    fn show_cursor_overlay(
        &self,
        slot: crate::cursor::CursorSlot,
        overlay: CursorOverlay,
    ) -> Result<(), SystemError> {
        cursor::show_overlay(slot, overlay)
    }

    fn hide_cursor_overlay(&self, slot: crate::cursor::CursorSlot) {
        cursor::hide_overlay(slot)
    }

    fn cursor_windows(&self) -> Vec<u32> {
        cursor::cursor_windows()
    }

    fn window_state(&self, window_id: u32) -> Option<WindowInfo> {
        apps::window_state(window_id)
    }

    fn window_above(&self, window_id: u32) -> Option<u32> {
        apps::window_above(window_id)
    }

    fn window_app(&self, window_id: u32) -> Option<RunningApp> {
        apps::window_app(window_id)
    }

    fn process_alive(&self, pid: i32) -> bool {
        apps::process_alive(pid)
    }

    fn app_icon_png(&self, bundle_id: &str, size: u32) -> Result<Vec<u8>, SystemError> {
        icon::app_icon_png(bundle_id, size)
    }
}

/// Windows 窗口关闭轮询监视器：定时查 `window_state`，窗口销毁立即返回 `true`。
struct WinWindowWatch {
    window_id: u32,
}

impl WindowWatch for WinWindowWatch {
    fn wait_closed(&mut self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            if apps::window_state(self.window_id).is_none() {
                return true;
            }
            let Some(remaining) = deadline.checked_duration_since(Instant::now()) else {
                return false;
            };
            if remaining.is_zero() {
                return false;
            }
            std::thread::sleep(remaining.min(Duration::from_millis(50)));
        }
    }
}

/// 按 UTF-16 码元位置切出所在词的范围（支持字母数字、下划线与连续非空白段）。
fn word_range_utf16(text: &str, index: usize) -> Option<TextRange> {
    let units: Vec<u16> = text.encode_utf16().collect();
    if index >= units.len() {
        return None;
    }
    let is_word =
        |u: u16| char::from_u32(u32::from(u)).is_some_and(|c| c.is_alphanumeric() || c == '_');
    let target_word = is_word(units[index]);
    let mut start = index;
    while start > 0 && is_word(units[start - 1]) == target_word {
        start -= 1;
    }
    let mut end = index + 1;
    while end < units.len() && is_word(units[end]) == target_word {
        end += 1;
    }
    Some(TextRange {
        location: start,
        length: end - start,
    })
}
