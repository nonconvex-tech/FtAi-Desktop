//! Windows 桌面穿透式操控光标叠层（对齐 `macos_view.rs` 与 `AGENT_CURSOR_STYLE`）。
//!
//! - 独立 GUI 线程创建透明无边框分层窗口（`WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`），
//!   不抢前台、不拦截鼠标点击、不进任务栏与 Alt+Tab；
//! - 经 `UpdateLayeredWindow` 绘制抗锯齿预乘 Alpha 圆点（12pt 主色圆点 + 2pt 白描边 + 30pt 柔光外圈 + 点击扩散脉冲），
//!   并按 `travelMs(240ms)` / `fadeMs(360ms)` / `clickBurstMs(480ms)` 平滑过渡；
//! - 层级紧贴目标窗口 `overlay.above` 正上一层（`SetWindowPos` 插在 `GetWindow(target, GW_HWNDPREV)` 之后），
//!   被用户其他窗口遮挡时一起被遮挡，绝不浮在用户当前工作窗口上方。

use crate::cursor::CursorSlot;
use crate::system::{CursorOverlay, SystemError};
use crate::windows::apps::{hwnd_from_id, id_from_hwnd, to_wide, window_state};
use cu_protocol::{Point, Rect};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::thread;
use std::time::Instant;
use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, POINT, SIZE, WPARAM};
use windows::Win32::Graphics::Gdi::{
    AC_SRC_ALPHA, AC_SRC_OVER, BI_RGB, BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION,
    CreateCompatibleDC, CreateDIBSection, DIB_RGB_COLORS, DeleteDC, DeleteObject, HBITMAP, HGDIOBJ,
    SelectObject,
};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::UI::HiDpi::GetDpiForWindow;
use windows::Win32::UI::WindowsAndMessaging::{
    CW_USEDEFAULT, CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GW_HWNDPREV,
    GetMessageW, GetWindow, HWND_TOP, KillTimer, MSG, PostMessageW, RegisterClassW, SW_HIDE,
    SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SetTimer, SetWindowPos, ShowWindow,
    TranslateMessage, ULW_ALPHA, UpdateLayeredWindow, WM_APP, WM_TIMER, WNDCLASSW, WS_EX_LAYERED,
    WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT, WS_POPUP,
};
use windows::core::PCWSTR;

/// 与 `AGENT_CURSOR_STYLE` / `macos_view.rs` 对齐的视觉与节奏常量。
const CURSOR_WINDOW_PT: f64 = 64.0;
const CURSOR_DOT_PT: f64 = 12.0;
const CURSOR_DOT_BORDER_PT: f64 = 2.0;
const CURSOR_HALO_PT: f64 = 30.0;
const CURSOR_HALO_OPACITY: f64 = 0.16;
const CURSOR_BURST_SECONDS: f64 = 0.48;
const CURSOR_BURST_SCALE: f64 = 2.1;
const CURSOR_TRAVEL_SECONDS: f64 = 0.24;
const CURSOR_FADE_SECONDS: f64 = 0.36;
/// 主色（浅色主题 `--primary` = `oklch(0.585 0.2 257)` -> sRGB）。
const PRIMARY_RGB: (f64, f64, f64) = (16.0 / 255.0, 119.0 / 255.0, 239.0 / 255.0);

const WM_CURSOR_CMD: u32 = WM_APP + 7;
const ANIM_TIMER_ID: usize = 1;
const ANIM_FRAME_MS: u32 = 16;

/// 每个活跃光标槽位对应的窗口号（`slot -> window_id`），供 `System::cursor_windows` 与 Z-order 过滤使用。
static CURSOR_WINDOW_IDS: OnceLock<Mutex<BTreeMap<u64, u32>>> = OnceLock::new();
static OVERLAY_CONTROLLER: OnceLock<OverlayController> = OnceLock::new();

fn cursor_ids() -> std::sync::MutexGuard<'static, BTreeMap<u64, u32>> {
    CURSOR_WINDOW_IDS
        .get_or_init(|| Mutex::new(BTreeMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

enum CursorCmd {
    Show {
        slot: u64,
        overlay: CursorOverlay,
        target_frame: Rect,
    },
    Hide {
        slot: u64,
    },
}

struct OverlayController {
    ctrl_hwnd: usize,
    pending: Arc<Mutex<Vec<CursorCmd>>>,
}

thread_local! {
    static THREAD_STATE: RefCell<Option<OverlayThreadState>> = const { RefCell::new(None) };
}

struct OverlayThreadState {
    class_name: Vec<u16>,
    hinstance: Option<windows::Win32::Foundation::HMODULE>,
    pending: Arc<Mutex<Vec<CursorCmd>>>,
    /// 按光标编号保存各自的分层窗口与动画状态；收回时销毁并移除。
    slots: BTreeMap<u64, OverlayState>,
}

struct OverlayState {
    hwnd: HWND,
    visible: bool,
    target_above: u32,
    target_frame: Rect,
    dpi_scale: f64,
    // 当前渲染状态与动画起止点
    pos_from: Point,
    pos_to: Point,
    pos_start: Instant,
    pos_animating: bool,
    opacity_from: f64,
    opacity_to: f64,
    opacity_start: Instant,
    opacity_animating: bool,
    burst_start: Option<Instant>,
    timer_active: bool,
}

/// 此刻全部可见的光标窗口号；没有显示时为空。
pub fn cursor_windows() -> Vec<u32> {
    cursor_ids()
        .values()
        .copied()
        .filter(|id| *id != 0)
        .collect()
}

/// 显示或更新 `slot` 号真实桌面操控光标。
pub fn show_overlay(slot: CursorSlot, overlay: CursorOverlay) -> Result<(), SystemError> {
    let target = window_state(overlay.above).ok_or(SystemError::WindowUnavailable)?;
    let ctrl = ensure_controller()?;
    {
        let mut guard = ctrl.pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(CursorCmd::Show {
            slot: slot.0,
            overlay,
            target_frame: target.frame,
        });
    }
    let _ = unsafe {
        PostMessageW(
            Some(HWND(ctrl.ctrl_hwnd as *mut core::ffi::c_void)),
            WM_CURSOR_CMD,
            WPARAM(0),
            LPARAM(0),
        )
    };
    Ok(())
}

/// 收回并销毁 `slot` 号桌面光标叠层。未显示时为 no-op，可安全重复调用。
pub fn hide_overlay(slot: CursorSlot) {
    if !cursor_ids().contains_key(&slot.0) {
        return;
    }
    let Some(ctrl) = OVERLAY_CONTROLLER.get() else {
        cursor_ids().remove(&slot.0);
        return;
    };
    {
        let mut guard = ctrl.pending.lock().unwrap_or_else(|e| e.into_inner());
        guard.push(CursorCmd::Hide { slot: slot.0 });
    }
    let _ = unsafe {
        PostMessageW(
            Some(HWND(ctrl.ctrl_hwnd as *mut core::ffi::c_void)),
            WM_CURSOR_CMD,
            WPARAM(0),
            LPARAM(0),
        )
    };
}

/// 退出清理时收回全部活跃光标窗口。
pub fn hide_all_overlays() {
    let slots: Vec<CursorSlot> = cursor_ids().keys().copied().map(CursorSlot).collect();
    for slot in slots {
        hide_overlay(slot);
    }
}

fn ensure_controller() -> Result<&'static OverlayController, SystemError> {
    if let Some(ctrl) = OVERLAY_CONTROLLER.get() {
        return Ok(ctrl);
    }
    let pending = Arc::new(Mutex::new(Vec::new()));
    let (tx, rx) = mpsc::channel::<Result<usize, String>>();
    let thread_pending = Arc::clone(&pending);

    thread::Builder::new()
        .name("cu-win-cursor-overlay".to_string())
        .spawn(move || run_overlay_thread(thread_pending, tx))
        .map_err(|e| SystemError::Other(format!("spawn cursor overlay thread failed: {e}")))?;

    let hwnd_raw = rx
        .recv()
        .map_err(|_| SystemError::Other("cursor overlay thread exited early".into()))?
        .map_err(SystemError::Other)?;

    Ok(OVERLAY_CONTROLLER.get_or_init(|| OverlayController {
        ctrl_hwnd: hwnd_raw,
        pending,
    }))
}

fn create_layered_window(
    class_name: &[u16],
    hinstance: Option<windows::Win32::Foundation::HMODULE>,
) -> Result<HWND, String> {
    let ex_style = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;
    let hwnd = unsafe {
        CreateWindowExW(
            ex_style,
            PCWSTR(class_name.as_ptr()),
            PCWSTR::null(),
            WS_POPUP,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            64,
            64,
            None,
            None,
            hinstance.map(Into::into),
            None,
        )
    };
    match hwnd {
        Ok(h) if !h.0.is_null() => Ok(h),
        Ok(_) => Err("CreateWindowExW returned null HWND".into()),
        Err(e) => Err(format!("CreateWindowExW failed: {e}")),
    }
}

fn run_overlay_thread(
    pending: Arc<Mutex<Vec<CursorCmd>>>,
    ready: mpsc::Sender<Result<usize, String>>,
) {
    let hinstance = unsafe { GetModuleHandleW(None) }.ok();
    let class_name = to_wide("FtAiComputerUseCursorOverlay");
    let wc = WNDCLASSW {
        lpfnWndProc: Some(overlay_wnd_proc),
        hInstance: hinstance.unwrap_or_default().into(),
        lpszClassName: PCWSTR(class_name.as_ptr()),
        ..Default::default()
    };
    unsafe { RegisterClassW(&wc) };

    let ctrl_hwnd = match create_layered_window(&class_name, hinstance) {
        Ok(h) => h,
        Err(err) => {
            let _ = ready.send(Err(err));
            return;
        }
    };

    THREAD_STATE.with(|cell| {
        *cell.borrow_mut() = Some(OverlayThreadState {
            class_name,
            hinstance,
            pending,
            slots: BTreeMap::new(),
        });
    });

    let _ = ready.send(Ok(ctrl_hwnd.0 as usize));

    let mut msg = MSG::default();
    while unsafe { GetMessageW(&mut msg, None, 0, 0) }.as_bool() {
        let _ = unsafe { TranslateMessage(&msg) };
        unsafe { DispatchMessageW(&msg) };
    }
}

unsafe extern "system" fn overlay_wnd_proc(
    hwnd: HWND,
    msg: u32,
    wparam: WPARAM,
    lparam: LPARAM,
) -> LRESULT {
    match msg {
        WM_CURSOR_CMD => {
            THREAD_STATE.with(|cell| {
                if let Some(thread_state) = cell.borrow_mut().as_mut() {
                    let cmds: Vec<CursorCmd> = {
                        let mut guard = thread_state
                            .pending
                            .lock()
                            .unwrap_or_else(|e| e.into_inner());
                        std::mem::take(&mut *guard)
                    };
                    for cmd in cmds {
                        thread_state.handle_cmd(cmd);
                    }
                }
            });
            LRESULT(0)
        }
        WM_TIMER if wparam.0 == ANIM_TIMER_ID => {
            THREAD_STATE.with(|cell| {
                if let Some(thread_state) = cell.borrow_mut().as_mut() {
                    for slot_state in thread_state.slots.values_mut() {
                        if slot_state.hwnd == hwnd {
                            slot_state.tick();
                            break;
                        }
                    }
                }
            });
            LRESULT(0)
        }
        _ => unsafe { DefWindowProcW(hwnd, msg, wparam, lparam) },
    }
}

impl OverlayThreadState {
    fn handle_cmd(&mut self, cmd: CursorCmd) {
        match cmd {
            CursorCmd::Hide { slot } => {
                if let Some(mut state) = self.slots.remove(&slot) {
                    state.stop_timer();
                    let _ = unsafe { ShowWindow(state.hwnd, SW_HIDE) };
                    let _ = unsafe { DestroyWindow(state.hwnd) };
                }
                // 窗口从屏幕上拿掉并销毁后再移除登记号，避免过滤窗口列表时漏掉尚未撤掉的光标。
                cursor_ids().remove(&slot);
            }
            CursorCmd::Show {
                slot,
                overlay,
                target_frame,
            } => {
                let state = match self.slots.entry(slot) {
                    std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
                    std::collections::btree_map::Entry::Vacant(entry) => {
                        let Ok(hwnd) = create_layered_window(&self.class_name, self.hinstance)
                        else {
                            return;
                        };
                        let now = Instant::now();
                        entry.insert(OverlayState {
                            hwnd,
                            visible: false,
                            target_above: 0,
                            target_frame: Rect {
                                x: 0.0,
                                y: 0.0,
                                width: 0.0,
                                height: 0.0,
                            },
                            dpi_scale: 1.0,
                            pos_from: Point { x: 0.0, y: 0.0 },
                            pos_to: Point { x: 0.0, y: 0.0 },
                            pos_start: now,
                            pos_animating: false,
                            opacity_from: 0.0,
                            opacity_to: 0.0,
                            opacity_start: now,
                            opacity_animating: false,
                            burst_start: None,
                            timer_active: false,
                        })
                    }
                };
                state.apply_show(slot, overlay, target_frame);
            }
        }
    }
}

impl OverlayState {
    fn apply_show(&mut self, slot: u64, overlay: CursorOverlay, target_frame: Rect) {
        let now = Instant::now();
        let target_hwnd = hwnd_from_id(overlay.above);
        let dpi = unsafe { GetDpiForWindow(target_hwnd) };
        self.dpi_scale = if dpi >= 96 {
            f64::from(dpi) / 96.0
        } else {
            1.0
        };

        let cur_pos = self.current_pos(now);
        let cur_opacity = self.current_opacity(now);
        let should_travel = self.visible
            && self.target_above == overlay.above
            && self.target_frame == target_frame
            && (self.pos_to.x - overlay.at.x).abs() + (self.pos_to.y - overlay.at.y).abs() > 0.5;

        if should_travel {
            self.pos_from = cur_pos;
            self.pos_to = overlay.at;
            self.pos_start = now;
            self.pos_animating = true;
        } else {
            self.pos_from = overlay.at;
            self.pos_to = overlay.at;
            self.pos_animating = false;
        }

        if !self.visible {
            self.opacity_from = 0.0;
            self.opacity_to = overlay.opacity;
            self.opacity_start = now;
            self.opacity_animating = true;
        } else if (self.opacity_to - overlay.opacity).abs() > 0.005 {
            self.opacity_from = cur_opacity;
            self.opacity_to = overlay.opacity;
            self.opacity_start = now;
            self.opacity_animating = true;
        }

        if overlay.pulse {
            self.burst_start = Some(now);
        }

        self.target_above = overlay.above;
        self.target_frame = target_frame;
        self.visible = true;

        self.render_and_place(now);
        cursor_ids().insert(slot, id_from_hwnd(self.hwnd));
        self.sync_timer();
    }

    fn tick(&mut self) {
        if !self.visible {
            self.stop_timer();
            return;
        }
        let now = Instant::now();
        self.render_and_place(now);
        self.sync_timer();
    }

    fn current_pos(&self, now: Instant) -> Point {
        if !self.pos_animating {
            return self.pos_to;
        }
        let t = ease_out(now.duration_since(self.pos_start).as_secs_f64() / CURSOR_TRAVEL_SECONDS);
        Point {
            x: self.pos_from.x + (self.pos_to.x - self.pos_from.x) * t,
            y: self.pos_from.y + (self.pos_to.y - self.pos_from.y) * t,
        }
    }

    fn current_opacity(&self, now: Instant) -> f64 {
        if !self.opacity_animating {
            return self.opacity_to;
        }
        let t =
            ease_out(now.duration_since(self.opacity_start).as_secs_f64() / CURSOR_FADE_SECONDS);
        self.opacity_from + (self.opacity_to - self.opacity_from) * t
    }

    fn sync_timer(&mut self) {
        let need = self.visible
            && (self.pos_animating || self.opacity_animating || self.burst_start.is_some());
        if need && !self.timer_active {
            let _ = unsafe { SetTimer(Some(self.hwnd), ANIM_TIMER_ID, ANIM_FRAME_MS, None) };
            self.timer_active = true;
        } else if !need && self.timer_active {
            self.stop_timer();
        }
    }

    fn stop_timer(&mut self) {
        if self.timer_active {
            let _ = unsafe { KillTimer(Some(self.hwnd), ANIM_TIMER_ID) };
            self.timer_active = false;
        }
    }

    fn render_and_place(&mut self, now: Instant) {
        if self.pos_animating
            && now.duration_since(self.pos_start).as_secs_f64() >= CURSOR_TRAVEL_SECONDS
        {
            self.pos_animating = false;
        }
        if self.opacity_animating
            && now.duration_since(self.opacity_start).as_secs_f64() >= CURSOR_FADE_SECONDS
        {
            self.opacity_animating = false;
        }
        let burst_progress = self.burst_start.and_then(|start| {
            let p = now.duration_since(start).as_secs_f64() / CURSOR_BURST_SECONDS;
            if p >= 1.0 {
                None
            } else {
                Some(p.clamp(0.0, 1.0))
            }
        });
        if burst_progress.is_none() {
            self.burst_start = None;
        }

        let pos = self.current_pos(now);
        let opacity = self.current_opacity(now).clamp(0.0, 1.0);
        let size_px = ((CURSOR_WINDOW_PT * self.dpi_scale).round() as i32).clamp(32, 256);
        let bgra = rasterize_cursor(size_px as u32, self.dpi_scale, opacity, burst_progress);

        let left = (pos.x - f64::from(size_px) / 2.0).round() as i32;
        let top = (pos.y - f64::from(size_px) / 2.0).round() as i32;

        // 1. 更新分层窗口的每像素预乘 Alpha 内容与位置
        update_layered_bitmap(self.hwnd, left, top, size_px, size_px, &bgra);

        // 2. 排在目标窗口 `target_above` 正上一层：取其前一个兄弟窗口作为 insert_after，
        //    确保别的窗口压住目标窗口时也一并压住光标，不浮在用户窗口上。
        let target_hwnd = hwnd_from_id(self.target_above);
        let insert_after = insert_after_for_above(self.hwnd, target_hwnd);
        let _ = unsafe {
            SetWindowPos(
                self.hwnd,
                Some(insert_after),
                0,
                0,
                0,
                0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW,
            )
        };
    }
}

/// 计算把 `cursor_hwnd` 紧贴排在 `target_hwnd` 正上一层所需的 `SetWindowPos` `hWndInsertAfter`。
fn insert_after_for_above(cursor_hwnd: HWND, target_hwnd: HWND) -> HWND {
    let mut cur = target_hwnd;
    for _ in 0..16 {
        let Ok(prev) = (unsafe { GetWindow(cur, GW_HWNDPREV) }) else {
            return HWND_TOP;
        };
        if prev.0.is_null() {
            return HWND_TOP;
        }
        // 跳过光标窗口自己，避免传入自身句柄导致 Z-order 不更新。
        if prev == cursor_hwnd {
            cur = prev;
            continue;
        }
        return prev;
    }
    HWND_TOP
}

fn ease_out(t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    1.0 - (1.0 - t).powi(3)
}

/// 抗锯齿 SDF 渲染光标圆点、白描边、常驻外圈与点击扩散圈，返回预乘 Alpha 的 BGRA 字节流。
pub(crate) fn rasterize_cursor(
    size: u32,
    scale: f64,
    opacity: f64,
    burst_progress: Option<f64>,
) -> Vec<u8> {
    let n = size as usize;
    let mut out = vec![0u8; n * n * 4];
    let center = f64::from(size) / 2.0;

    let dot_r = (CURSOR_DOT_PT * scale) / 2.0;
    let border_r = dot_r + CURSOR_DOT_BORDER_PT * scale;
    let halo_r = (CURSOR_HALO_PT * scale) / 2.0;
    let (pr, pg, pb) = PRIMARY_RGB;

    let burst = burst_progress.map(|p| {
        let e = ease_out(p);
        let r = halo_r * (1.0 + (CURSOR_BURST_SCALE - 1.0) * e);
        let a = CURSOR_HALO_OPACITY * (1.0 - e);
        (r, a)
    });

    for y in 0..n {
        let dy = (y as f64 + 0.5) - center;
        for x in 0..n {
            let dx = (x as f64 + 0.5) - center;
            let dist = (dx * dx + dy * dy).sqrt();

            // Porter-Duff source-over 逐层叠加：外圈光晕 -> 点击扩散圈 -> 白描边 -> 主色圆点。
            let mut r = 0.0f64;
            let mut g = 0.0f64;
            let mut b = 0.0f64;
            let mut a = 0.0f64;

            let halo_cov = circle_coverage(dist, halo_r) * CURSOR_HALO_OPACITY;
            blend_over(&mut r, &mut g, &mut b, &mut a, pr, pg, pb, halo_cov);

            if let Some((br, ba)) = burst {
                let burst_cov = circle_coverage(dist, br) * ba;
                blend_over(&mut r, &mut g, &mut b, &mut a, pr, pg, pb, burst_cov);
            }

            let border_cov = circle_coverage(dist, border_r);
            blend_over(&mut r, &mut g, &mut b, &mut a, 1.0, 1.0, 1.0, border_cov);

            let dot_cov = circle_coverage(dist, dot_r);
            blend_over(&mut r, &mut g, &mut b, &mut a, pr, pg, pb, dot_cov);

            let final_a = (a * opacity).clamp(0.0, 1.0);
            let idx = (y * n + x) * 4;
            // `UpdateLayeredWindow` (`AC_SRC_ALPHA`) 要求预乘 Alpha 的 BGRA 通道值（不大于 alpha）。
            let a_u8 = (final_a * 255.0).round() as u8;
            let pm = |c: f64| ((c * opacity).clamp(0.0, final_a) * 255.0).round() as u8;
            out[idx] = pm(b);
            out[idx + 1] = pm(g);
            out[idx + 2] = pm(r);
            out[idx + 3] = a_u8;
        }
    }
    out
}

fn circle_coverage(dist: f64, radius: f64) -> f64 {
    (radius + 0.5 - dist).clamp(0.0, 1.0)
}

/// 预乘 Alpha 的 source-over 混合：`src` 为非预乘 RGB + alpha，`dst` 存预乘 RGB + alpha。
#[allow(clippy::too_many_arguments)]
fn blend_over(
    dst_r: &mut f64,
    dst_g: &mut f64,
    dst_b: &mut f64,
    dst_a: &mut f64,
    src_r: f64,
    src_g: f64,
    src_b: f64,
    src_a: f64,
) {
    if src_a <= 0.0 {
        return;
    }
    let inv = 1.0 - src_a;
    *dst_r = src_r * src_a + *dst_r * inv;
    *dst_g = src_g * src_a + *dst_g * inv;
    *dst_b = src_b * src_a + *dst_b * inv;
    *dst_a = src_a + *dst_a * inv;
}

fn update_layered_bitmap(hwnd: HWND, left: i32, top: i32, width: i32, height: i32, bgra: &[u8]) {
    let mem_dc = unsafe { CreateCompatibleDC(None) };
    if mem_dc.0.is_null() {
        return;
    }
    let bmi = BITMAPINFO {
        bmiHeader: BITMAPINFOHEADER {
            biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
            biWidth: width,
            biHeight: -height,
            biPlanes: 1,
            biBitCount: 32,
            biCompression: BI_RGB.0,
            ..Default::default()
        },
        ..Default::default()
    };
    let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
    let Ok(dib): Result<HBITMAP, _> =
        (unsafe { CreateDIBSection(Some(mem_dc), &bmi, DIB_RGB_COLORS, &mut bits, None, 0) })
    else {
        let _ = unsafe { DeleteDC(mem_dc) };
        return;
    };
    if !bits.is_null() {
        unsafe { std::ptr::copy_nonoverlapping(bgra.as_ptr(), bits as *mut u8, bgra.len()) };
        let old = unsafe { SelectObject(mem_dc, HGDIOBJ(dib.0)) };
        let dst_pt = POINT { x: left, y: top };
        let size = SIZE {
            cx: width,
            cy: height,
        };
        let src_pt = POINT { x: 0, y: 0 };
        let blend = BLENDFUNCTION {
            BlendOp: AC_SRC_OVER as u8,
            BlendFlags: 0,
            SourceConstantAlpha: 255,
            AlphaFormat: AC_SRC_ALPHA as u8,
        };
        let _ = unsafe {
            UpdateLayeredWindow(
                hwnd,
                None,
                Some(&dst_pt),
                Some(&size),
                Some(mem_dc),
                Some(&src_pt),
                COLORREF(0),
                Some(&blend),
                ULW_ALPHA,
            )
        };
        let _ = unsafe { SelectObject(mem_dc, old) };
    }
    let _ = unsafe { DeleteObject(HGDIOBJ(dib.0)) };
    let _ = unsafe { DeleteDC(mem_dc) };
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursor_raster_center_is_primary_and_corners_transparent() {
        let bgra = rasterize_cursor(64, 1.0, 1.0, None);
        // 左上角 (0, 0) 应完全透明
        assert_eq!(bgra[3], 0);
        // 中心 (32, 32) 应为不透明主色
        let idx = (32 * 64 + 32) * 4;
        assert_eq!(bgra[idx + 3], 255);
        assert!(
            bgra[idx] > 200,
            "主色蓝色通道应最高: {:?}",
            &bgra[idx..idx + 4]
        );
    }
}
