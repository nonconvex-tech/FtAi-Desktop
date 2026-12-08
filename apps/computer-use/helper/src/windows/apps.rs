//! Windows 进程、窗口枚举、应用发现、后台启动与显示器几何。
//! 参考 `mediar-ai/terminator` 的快速 Win32 `EnumWindows` 方案（比遍历 UIA 桌面树快 10–100 倍），
//! 并结合 DWM 扩展边框与 UWP `ApplicationFrameHost` 解包，保证窗口坐标与进程归属准确。

use crate::focus_guard::FrontApp;
use crate::system::{InstalledApp, RunningApp, SystemError, WindowAtPoint};
use cu_protocol::{Point, Rect, WindowInfo};
use std::collections::{HashMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::path::{Path, PathBuf};
use windows::Win32::Foundation::{
    CloseHandle, ERROR_SUCCESS, HANDLE, HWND, LPARAM, POINT, RECT, STILL_ACTIVE,
};
use windows::Win32::Graphics::Dwm::{
    DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute,
};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFO,
};
use windows::Win32::System::Diagnostics::ToolHelp::{
    CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW, TH32CS_SNAPPROCESS,
};
use windows::Win32::System::Registry::{
    HKEY, HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE, KEY_READ, REG_DWORD, REG_SZ, REG_VALUE_TYPE,
    RegCloseKey, RegEnumKeyExW, RegOpenKeyExW, RegQueryValueExW,
};
use windows::Win32::System::Threading::{
    GetExitCodeProcess, OpenProcess, PROCESS_NAME_FORMAT, PROCESS_QUERY_LIMITED_INFORMATION,
    QueryFullProcessImageNameW,
};
use windows::Win32::UI::Input::Ime::{
    GCS_COMPSTR, ImmGetCompositionStringW, ImmGetContext, ImmReleaseContext,
};
use windows::Win32::UI::Shell::ShellExecuteW;
use windows::Win32::UI::WindowsAndMessaging::{
    EnumChildWindows, EnumWindows, GA_ROOTOWNER, GW_HWNDPREV, GW_OWNER, GWL_EXSTYLE, GetAncestor,
    GetClassNameW, GetForegroundWindow, GetWindow, GetWindowLongPtrW, GetWindowRect,
    GetWindowTextW, GetWindowThreadProcessId, IsIconic, IsWindow, IsWindowVisible,
    SW_SHOWNOACTIVATE, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TRANSPARENT,
};
use windows::core::{BOOL, PCWSTR, PWSTR};

/// 常见 Chromium / Electron 系进程名（小写、含 `.exe`）。
const CHROMIUM_EXECUTABLES: &[&str] = &[
    "chrome.exe",
    "msedge.exe",
    "brave.exe",
    "arc.exe",
    "opera.exe",
    "vivaldi.exe",
    "electron.exe",
    "code.exe",
    "code - insiders.exe",
    "cursor.exe",
    "windsurf.exe",
    "slack.exe",
    "discord.exe",
    "notion.exe",
    "feishu.exe",
    "lark.exe",
    "dingtalk.exe",
    "wework.exe",
    "wxwork.exe",
    "obsidian.exe",
    "teams.exe",
    "ms-teams.exe",
    "cherrystudio.exe",
];

/// Windows 菜单弹窗窗口类（标准 Win32 菜单）。
const WIN32_MENU_CLASS: &str = "#32768";

/// 常见内置应用的快速映射（即使不在 Start Menu `.lnk` 里也能发现并启动）。
const INBOX_APPS: &[(&str, &str, &str)] = &[
    ("notepad.exe", "Notepad", r"C:\Windows\System32\notepad.exe"),
    ("mspaint.exe", "Paint", r"C:\Windows\System32\mspaint.exe"),
    ("calc.exe", "Calculator", r"C:\Windows\System32\calc.exe"),
    ("explorer.exe", "File Explorer", r"C:\Windows\explorer.exe"),
];

/// 把 `u32` 窗口号转换回 `HWND`（Windows 顶层用户态 `HWND` 低 32 位唯一）。
pub fn hwnd_from_id(window_id: u32) -> HWND {
    HWND(window_id as usize as *mut core::ffi::c_void)
}

/// 把 `HWND` 转成协议使用的 `u32` 窗口号。
pub fn id_from_hwnd(hwnd: HWND) -> u32 {
    hwnd.0 as usize as u32
}

/// 读取 Windows 系统版本号（例如 `"10.0.22631"`；Win10/Win11 主版本号均为 10）。
pub fn os_version() -> String {
    let major = read_reg_dword(
        HKEY_LOCAL_MACHINE,
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        "CurrentMajorVersionNumber",
    )
    .unwrap_or(10);
    let minor = read_reg_dword(
        HKEY_LOCAL_MACHINE,
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        "CurrentMinorVersionNumber",
    )
    .unwrap_or(0);
    let build = read_reg_string(
        HKEY_LOCAL_MACHINE,
        r"SOFTWARE\Microsoft\Windows NT\CurrentVersion",
        "CurrentBuildNumber",
    )
    .unwrap_or_else(|| "0".to_string());
    format!("{major}.{minor}.{build}")
}

/// 读取进程可执行文件路径。
pub fn process_exe_path(pid: u32) -> Option<PathBuf> {
    // SAFETY: 只读查询目标进程可执行路径。
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buf = vec![0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe {
        QueryFullProcessImageNameW(
            handle,
            PROCESS_NAME_FORMAT(0),
            PWSTR(buf.as_mut_ptr()),
            &mut len,
        )
    }
    .is_ok();
    let _ = unsafe { CloseHandle(handle) };
    if !ok || len == 0 {
        return None;
    }
    Some(PathBuf::from(OsString::from_wide(&buf[..len as usize])))
}

/// Windows 上的应用标识（对应协议字段 `bundle_id`）：规范化的全小写可执行文件名（如 `"notepad.exe"`）。
pub fn app_id_for_pid(pid: u32) -> Option<String> {
    let path = process_exe_path(pid)?;
    let name = path.file_name()?.to_string_lossy().to_lowercase();
    (!name.is_empty()).then_some(name)
}

/// 显示名：去掉 `.exe` 后缀的原始文件名。
pub fn display_name_for_pid(pid: u32) -> Option<String> {
    let path = process_exe_path(pid)?;
    let stem = path.file_stem()?.to_string_lossy().into_owned();
    (!stem.is_empty()).then_some(stem)
}

/// 窗口实际归属的进程号：对 UWP 宿主 `ApplicationFrameHost.exe` 解包找到内部 `CoreWindow` 的真实进程号。
pub fn real_window_pid(hwnd: HWND) -> u32 {
    let mut host_pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut host_pid)) };
    if host_pid == 0 {
        return 0;
    }
    if app_id_for_pid(host_pid).as_deref() != Some("applicationframehost.exe") {
        return host_pid;
    }
    struct ChildSearch {
        host_pid: u32,
        real_pid: u32,
    }
    unsafe extern "system" fn on_child(child: HWND, lparam: LPARAM) -> BOOL {
        let state = unsafe { &mut *(lparam.0 as *mut ChildSearch) };
        let mut child_pid = 0u32;
        unsafe { GetWindowThreadProcessId(child, Some(&mut child_pid)) };
        if child_pid != 0 && child_pid != state.host_pid {
            state.real_pid = child_pid;
            return BOOL(0);
        }
        BOOL(1)
    }
    let mut search = ChildSearch {
        host_pid,
        real_pid: host_pid,
    };
    let _ = unsafe {
        EnumChildWindows(
            Some(hwnd),
            Some(on_child),
            LPARAM(std::ptr::addr_of_mut!(search) as isize),
        )
    };
    search.real_pid
}

/// 窗口是否被 DWM 隐藏（UWP 挂起窗口、非当前虚拟桌面窗口等）。
pub fn is_window_cloaked(hwnd: HWND) -> bool {
    let mut cloaked: u32 = 0;
    let res = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            std::ptr::addr_of_mut!(cloaked).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    };
    res.is_ok() && cloaked != 0
}

/// 窗口的可视屏幕矩形（优先 `DWMWA_EXTENDED_FRAME_BOUNDS` 剔除 Win10/11 透明阴影边框，失败退回 `GetWindowRect`）。
pub fn window_rect_px(hwnd: HWND) -> Option<RECT> {
    let mut rect = RECT::default();
    let dwm_ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            std::ptr::addr_of_mut!(rect).cast(),
            std::mem::size_of::<RECT>() as u32,
        )
    }
    .is_ok();
    if dwm_ok && rect.right > rect.left && rect.bottom > rect.top {
        return Some(rect);
    }
    if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
        && rect.right > rect.left
        && rect.bottom > rect.top
    {
        return Some(rect);
    }
    None
}

pub fn rect_to_protocol(r: RECT) -> Rect {
    Rect {
        x: f64::from(r.left),
        y: f64::from(r.top),
        width: f64::from((r.right - r.left).max(0)),
        height: f64::from((r.bottom - r.top).max(0)),
    }
}

pub fn window_title(hwnd: HWND) -> Option<String> {
    let mut buf = [0u16; 512];
    let len = unsafe { GetWindowTextW(hwnd, &mut buf) };
    if len <= 0 {
        return None;
    }
    let text = String::from_utf16_lossy(&buf[..len as usize]);
    let trimmed = text.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

pub fn window_class_name(hwnd: HWND) -> String {
    let mut buf = [0u16; 256];
    let len = unsafe { GetClassNameW(hwnd, &mut buf) };
    if len <= 0 {
        return String::new();
    }
    String::from_utf16_lossy(&buf[..len as usize])
}

/// 判断一个顶层窗口是不是用户可见的常规应用窗口。
fn is_app_window(hwnd: HWND) -> bool {
    if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
        return false;
    }
    if is_window_cloaked(hwnd) {
        return false;
    }
    let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
    if (ex_style & WS_EX_TOOLWINDOW.0) != 0 {
        return false;
    }
    let class = window_class_name(hwnd);
    if matches!(
        class.as_str(),
        "Progman"
            | "WorkerW"
            | "Shell_TrayWnd"
            | "Shell_SecondaryTrayWnd"
            | "Windows.UI.Core.CoreWindow"
    ) {
        return false;
    }
    // 最小化窗口虽然 rect 可能是 (-32000, -32000)，仍然要列入窗口清单以便 `restoreWindow`。
    if unsafe { IsIconic(hwnd) }.as_bool() {
        return true;
    }
    window_rect_px(hwnd).is_some_and(|r| (r.right - r.left) >= 16 && (r.bottom - r.top) >= 16)
}

/// 枚举当前 Z-order 从前到后的全部顶层句柄。
pub fn enum_top_windows() -> Vec<HWND> {
    unsafe extern "system" fn callback(hwnd: HWND, lparam: LPARAM) -> BOOL {
        let list = unsafe { &mut *(lparam.0 as *mut Vec<HWND>) };
        list.push(hwnd);
        BOOL(1)
    }
    let mut list = Vec::with_capacity(128);
    let _ = unsafe {
        EnumWindows(
            Some(callback),
            LPARAM(std::ptr::addr_of_mut!(list) as isize),
        )
    };
    list
}

/// 列出正在运行、拥有可见应用窗口的应用（按规范化 exe 名去重）。
pub fn running_apps() -> Vec<RunningApp> {
    let mut seen = HashSet::new();
    let mut result = Vec::new();
    for hwnd in enum_top_windows() {
        if !is_app_window(hwnd) {
            continue;
        }
        let pid = real_window_pid(hwnd);
        if pid == 0 {
            continue;
        }
        let Some(bundle_id) = app_id_for_pid(pid) else {
            continue;
        };
        if seen.insert(bundle_id.clone()) {
            let name = display_name_for_pid(pid).unwrap_or_else(|| bundle_id.clone());
            result.push(RunningApp {
                bundle_id,
                name,
                pid: pid as i32,
            });
        }
    }
    result
}

/// 按应用标识（不区分大小写）查找运行中的进程：先找有可见窗口的，再退回全进程表（兼容托盘/后台进程）。
pub fn running_app_by_id(target_id: &str) -> Option<RunningApp> {
    let wanted = normalize_app_id(target_id);
    if let Some(app) = running_apps()
        .into_iter()
        .find(|app| app.bundle_id == wanted)
    {
        return Some(app);
    }
    // 兜底扫 ToolHelp32 进程快照（支持托盘运行、尚未出窗口的应用）。
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut found = None;
    if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
        loop {
            let nul = entry
                .szExeFile
                .iter()
                .position(|&c| c == 0)
                .unwrap_or(entry.szExeFile.len());
            let exe = String::from_utf16_lossy(&entry.szExeFile[..nul]).to_lowercase();
            if exe == wanted {
                let name = Path::new(&exe)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| exe.clone());
                found = Some(RunningApp {
                    bundle_id: exe,
                    name,
                    pid: entry.th32ProcessID as i32,
                });
                break;
            }
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snap) };
    found
}

/// 列出某进程所属的全部常规窗口（按 Z-order，支持多进程浏览器按同名进程归并？这里遵循 `pid` 契约，
/// 同时把同 exe 名的顶层窗口一并列出，解决 Chrome/Edge/Electron 多进程架构下窗口可能挂在兄弟进程上的问题）。
pub fn windows_for_pid(pid: i32) -> Result<Vec<WindowInfo>, SystemError> {
    let target_pid = pid as u32;
    let target_app = app_id_for_pid(target_pid);
    let fg = unsafe { GetForegroundWindow() };
    let mut windows = Vec::new();
    let mut has_main = false;

    for hwnd in enum_top_windows() {
        if !is_app_window(hwnd) {
            continue;
        }
        let win_pid = real_window_pid(hwnd);
        let matches = win_pid == target_pid
            || target_app
                .as_deref()
                .is_some_and(|wanted| app_id_for_pid(win_pid).as_deref() == Some(wanted));
        if !matches {
            continue;
        }
        let minimized = unsafe { IsIconic(hwnd) }.as_bool();
        let frame = window_rect_px(hwnd).map(rect_to_protocol).unwrap_or(Rect {
            x: 0.0,
            y: 0.0,
            width: 0.0,
            height: 0.0,
        });
        let owner = unsafe { GetWindow(hwnd, GW_OWNER) }.ok();
        let is_owned = owner.is_some_and(|o| !o.0.is_null());
        let main = !has_main && !is_owned;
        if main {
            has_main = true;
        }
        let focused = hwnd == fg;
        let on_screen = !minimized && !is_window_cloaked(hwnd);
        windows.push(WindowInfo {
            window_id: id_from_hwnd(hwnd),
            title: window_title(hwnd),
            main,
            focused,
            minimized,
            on_screen,
            frame,
        });
    }
    if !has_main && let Some(first) = windows.first_mut() {
        first.main = true;
    }
    Ok(windows)
}

/// 单窗口查询最小化状态。
pub fn window_minimized_single(window_id: u32) -> Result<Option<bool>, SystemError> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return Ok(None);
    }
    Ok(Some(unsafe { IsIconic(hwnd) }.as_bool()))
}

/// 单窗口查询状态（位置、最小化、是否在屏上），不枚举全部窗口。
pub fn window_state(window_id: u32) -> Option<WindowInfo> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return None;
    }
    let minimized = unsafe { IsIconic(hwnd) }.as_bool();
    let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
    let cloaked = is_window_cloaked(hwnd);
    let focused = unsafe { GetForegroundWindow() } == hwnd;
    let owner = unsafe { GetWindow(hwnd, GW_OWNER) }.ok();
    let main = focused || owner.is_none_or(|o| o.0.is_null());
    let frame = window_rect_px(hwnd).map(rect_to_protocol).unwrap_or(Rect {
        x: 0.0,
        y: 0.0,
        width: 0.0,
        height: 0.0,
    });
    Some(WindowInfo {
        window_id,
        title: window_title(hwnd),
        main,
        focused,
        minimized,
        on_screen: visible && !minimized && !cloaked,
        frame,
    })
}

/// 沿 Z-order 向上（`GW_HWNDPREV`）找紧贴在 `window_id` 前面的可见顶层窗口（含本进程的光标窗口）。
pub fn window_above(window_id: u32) -> Option<u32> {
    let mut cur = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(cur)) }.as_bool() || !unsafe { IsWindowVisible(cur) }.as_bool() {
        return None;
    }
    let cursor_ids = crate::windows::cursor::cursor_windows();
    for _ in 0..512 {
        let Ok(prev) = (unsafe { GetWindow(cur, GW_HWNDPREV) }) else {
            return None;
        };
        if prev.0.is_null() {
            return None;
        }
        let prev_id = id_from_hwnd(prev);
        if cursor_ids.contains(&prev_id)
            || (is_app_window(prev) && !unsafe { IsIconic(prev) }.as_bool())
        {
            return Some(prev_id);
        }
        cur = prev;
    }
    None
}

/// 按窗口号反查所属在运行应用（支持 UWP `ApplicationFrameHost` 解包）。
pub fn window_app(window_id: u32) -> Option<RunningApp> {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return None;
    }
    let pid = real_window_pid(hwnd);
    if pid == 0 {
        return None;
    }
    let bundle_id = app_id_for_pid(pid)?;
    let name = display_name_for_pid(pid).unwrap_or_else(|| bundle_id.clone());
    Some(RunningApp {
        bundle_id,
        name,
        pid: pid as i32,
    })
}

/// 查询目标进程是否仍存活（`OpenProcess` + `GetExitCodeProcess == STILL_ACTIVE`）。
pub fn process_alive(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    let Ok(handle) = (unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid as u32) })
    else {
        return false;
    };
    let mut code = 0u32;
    let ok = unsafe { GetExitCodeProcess(handle, &mut code) }.is_ok();
    let _ = unsafe { CloseHandle(handle) };
    ok && code == STILL_ACTIVE.0 as u32
}

/// 扫描已安装的常见桌面应用：Registry `App Paths` + Start Menu `.lnk` 快捷方式 + 内置系统应用。
pub fn installed_apps() -> Vec<InstalledApp> {
    let mut map: HashMap<String, InstalledApp> = HashMap::new();

    for &(id, name, path) in INBOX_APPS {
        let p = PathBuf::from(path);
        if p.exists() {
            map.insert(
                id.to_string(),
                InstalledApp {
                    bundle_id: id.to_string(),
                    name: name.to_string(),
                    path: p,
                },
            );
        }
    }

    for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
        collect_app_paths_from_registry(root, &mut map);
    }

    for env_key in ["ProgramData", "APPDATA"] {
        if let Some(base) = std::env::var_os(env_key) {
            let dir = PathBuf::from(base)
                .join("Microsoft")
                .join("Windows")
                .join("Start Menu")
                .join("Programs");
            collect_start_menu_shortcuts(&dir, 0, &mut map);
        }
    }

    let mut apps: Vec<InstalledApp> = map.into_values().collect();
    apps.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    apps
}

/// 在后台启动应用（仅允许启动 `installed_apps` 清单中已发现的可执行文件/快捷方式；
/// 未命中清单时直接返回 `AppNotFound`，绝不把任意路径/URL/命令直接交给 `ShellExecuteW`）。
pub fn launch_app(bundle_id: &str) -> Result<(), SystemError> {
    let wanted = normalize_app_id(bundle_id);
    let target = installed_apps()
        .into_iter()
        .find(|app| app.bundle_id == wanted)
        .map(|app| app.path)
        .ok_or(SystemError::AppNotFound)?;

    let wide_path: Vec<u16> = target.as_os_str().encode_wide().chain(Some(0)).collect();
    let op = to_wide("open");
    // SAFETY: ShellExecuteW 返回值 > 32 表示成功；SW_SHOWNOACTIVATE 尽量减少对用户前台的干扰。
    let res = unsafe {
        ShellExecuteW(
            None,
            PCWSTR(op.as_ptr()),
            PCWSTR(wide_path.as_ptr()),
            PCWSTR::null(),
            PCWSTR::null(),
            SW_SHOWNOACTIVATE,
        )
    };
    if (res.0 as isize) > 32 {
        Ok(())
    } else {
        Err(SystemError::AppNotFound)
    }
}

/// 查父进程号（`refusal::peer_chain` 用于识别 FtAi 自身进程树）。
pub fn parent_pid(pid: i32) -> Option<i32> {
    let target = u32::try_from(pid).ok()?;
    let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }.ok()?;
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..Default::default()
    };
    let mut parent = None;
    if unsafe { Process32FirstW(snap, &mut entry) }.is_ok() {
        loop {
            if entry.th32ProcessID == target {
                parent = Some(entry.th32ParentProcessID as i32);
                break;
            }
            if unsafe { Process32NextW(snap, &mut entry) }.is_err() {
                break;
            }
        }
    }
    let _ = unsafe { CloseHandle(snap) };
    parent
}

/// 当前前台应用。
pub fn frontmost_app() -> Option<FrontApp> {
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.0.is_null() {
        return None;
    }
    let pid = real_window_pid(hwnd);
    if pid == 0 {
        return None;
    }
    Some(FrontApp {
        pid: pid as i32,
        bundle_id: app_id_for_pid(pid),
    })
}

/// 枚举所有显示器范围（物理像素虚拟桌面坐标）。
pub fn displays() -> Vec<Rect> {
    unsafe extern "system" fn on_monitor(
        monitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        lparam: LPARAM,
    ) -> BOOL {
        let list = unsafe { &mut *(lparam.0 as *mut Vec<Rect>) };
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        if unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
            list.push(rect_to_protocol(info.rcMonitor));
        }
        BOOL(1)
    }
    let mut list = Vec::new();
    let _ = unsafe {
        EnumDisplayMonitors(
            None,
            None,
            Some(on_monitor),
            LPARAM(std::ptr::addr_of_mut!(list) as isize),
        )
    };
    list
}

/// 屏幕坐标处从前到后的全部可见窗口。
pub fn windows_at_point(point: Point) -> Vec<WindowAtPoint> {
    let mut result = Vec::new();
    for hwnd in enum_top_windows() {
        if !unsafe { IsWindowVisible(hwnd) }.as_bool()
            || unsafe { IsIconic(hwnd) }.as_bool()
            || is_window_cloaked(hwnd)
        {
            continue;
        }
        // 跳过点击穿透的透明覆盖层（如录屏边框、悬浮提示），与 Win32 实际鼠标命中一致。
        let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0))
            == (WS_EX_LAYERED.0 | WS_EX_TRANSPARENT.0)
        {
            continue;
        }
        let Some(rect) = window_rect_px(hwnd) else {
            continue;
        };
        if point.x < f64::from(rect.left)
            || point.x >= f64::from(rect.right)
            || point.y < f64::from(rect.top)
            || point.y >= f64::from(rect.bottom)
        {
            continue;
        }
        let class = window_class_name(hwnd);
        let layer = if class == WIN32_MENU_CLASS {
            crate::system::MENU_WINDOW_LAYER
        } else if matches!(class.as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
            crate::system::POINTER_SKIP_MIN_LAYER
        } else if matches!(class.as_str(), "Progman" | "WorkerW") {
            continue;
        } else {
            0
        };
        let pid = real_window_pid(hwnd);
        if pid == 0 {
            continue;
        }
        result.push(WindowAtPoint {
            window_id: id_from_hwnd(hwnd),
            pid: pid as i32,
            layer,
        });
    }
    result
}

/// 坐标是否在 Windows 任务栏上（等价于 macOS 的 `dock_icon_at`，用于判断用户主动切应用）。
pub fn taskbar_at(point: Point) -> bool {
    for hwnd in enum_top_windows() {
        if !unsafe { IsWindowVisible(hwnd) }.as_bool() {
            continue;
        }
        let class = window_class_name(hwnd);
        if !matches!(class.as_str(), "Shell_TrayWnd" | "Shell_SecondaryTrayWnd") {
            continue;
        }
        if let Some(rect) = window_rect_px(hwnd)
            && point.x >= f64::from(rect.left)
            && point.x < f64::from(rect.right)
            && point.y >= f64::from(rect.top)
            && point.y < f64::from(rect.bottom)
        {
            return true;
        }
    }
    false
}

/// 屏幕坐标处最上层的普通应用窗口号。
pub fn topmost_window_at(point: Point) -> Option<u32> {
    windows_at_point(point)
        .into_iter()
        .find(|w| w.layer < crate::system::POINTER_SKIP_MIN_LAYER)
        .map(|w| w.window_id)
}

/// 诊断用窗口描述（只进日志）。
pub fn describe_window(window_id: u32) -> String {
    let hwnd = hwnd_from_id(window_id);
    if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
        return "window no longer exists".to_string();
    }
    let class = window_class_name(hwnd);
    let pid = real_window_pid(hwnd);
    let app = app_id_for_pid(pid).unwrap_or_else(|| "unknown".to_string());
    let rect = window_rect_px(hwnd)
        .map(|r| {
            format!(
                "{}x{}@({},{})",
                r.right - r.left,
                r.bottom - r.top,
                r.left,
                r.top
            )
        })
        .unwrap_or_else(|| "unknown".to_string());
    format!("hwnd={window_id} pid={pid} app={app} class={class} rect={rect}")
}

/// 判断进程是否属于 Chromium / Electron 系应用。
pub fn is_chromium(pid: i32) -> bool {
    let Some(app) = app_id_for_pid(pid as u32) else {
        return false;
    };
    CHROMIUM_EXECUTABLES.iter().any(|&c| app == c)
}

/// 判断目标进程此刻是否开着弹出菜单窗口（`#32768`）。
pub fn menu_window_open(pid: i32) -> bool {
    let target = pid as u32;
    enum_top_windows().into_iter().any(|hwnd| {
        unsafe { IsWindowVisible(hwnd) }.as_bool()
            && window_class_name(hwnd) == WIN32_MENU_CLASS
            && real_window_pid(hwnd) == target
    })
}

/// 前台应用此刻是否在弹出菜单或输入法组字中（短抢前台前需避让）。
pub fn front_app_busy() -> bool {
    let fg = unsafe { GetForegroundWindow() };
    if fg.0.is_null() {
        return false;
    }
    let pid = real_window_pid(fg);
    if pid != 0 && menu_window_open(pid as i32) {
        return true;
    }
    // 检查前台窗口是否处于中文/日文 IME 组字状态。
    let himc = unsafe { ImmGetContext(fg) };
    if !himc.0.is_null() {
        let comp_len = unsafe { ImmGetCompositionStringW(himc, GCS_COMPSTR, None, 0) };
        let _ = unsafe { ImmReleaseContext(fg, himc) };
        if comp_len > 0 {
            return true;
        }
    }
    false
}

/// 找到进程最靠前的一个可激活主窗口句柄。
pub fn primary_hwnd_for_pid(pid: i32) -> Option<HWND> {
    let target_pid = pid as u32;
    let target_app = app_id_for_pid(target_pid);
    let mut fallback = None;
    for hwnd in enum_top_windows() {
        if !is_app_window(hwnd) {
            continue;
        }
        let win_pid = real_window_pid(hwnd);
        let matches = win_pid == target_pid
            || target_app
                .as_deref()
                .is_some_and(|wanted| app_id_for_pid(win_pid).as_deref() == Some(wanted));
        if !matches {
            continue;
        }
        let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) } as u32;
        if (ex_style & WS_EX_NOACTIVATE.0) != 0 {
            continue;
        }
        let root = unsafe { GetAncestor(hwnd, GA_ROOTOWNER) };
        let candidate = if !root.0.is_null() { root } else { hwnd };
        if !unsafe { IsIconic(candidate) }.as_bool() {
            return Some(candidate);
        }
        if fallback.is_none() {
            fallback = Some(candidate);
        }
    }
    fallback
}

/// 标准化 Windows 应用标识（小写，无后缀时保留原样以便与 `bundle_id` 兼容）。
pub fn normalize_app_id(id: &str) -> String {
    id.trim().to_lowercase()
}

fn collect_app_paths_from_registry(root: HKEY, out: &mut HashMap<String, InstalledApp>) {
    let subkey = to_wide(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths");
    let mut key = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(subkey.as_ptr()), None, KEY_READ, &mut key) }
        != ERROR_SUCCESS
    {
        return;
    }
    let mut index = 0u32;
    let mut name_buf = [0u16; 260];
    loop {
        let mut name_len = name_buf.len() as u32;
        let status = unsafe {
            RegEnumKeyExW(
                key,
                index,
                Some(PWSTR(name_buf.as_mut_ptr())),
                &mut name_len,
                None,
                None,
                None,
                None,
            )
        };
        if status != ERROR_SUCCESS {
            break;
        }
        index += 1;
        let exe_key = String::from_utf16_lossy(&name_buf[..name_len as usize]);
        let bundle_id = exe_key.to_lowercase();
        if !bundle_id.ends_with(".exe") || out.contains_key(&bundle_id) {
            continue;
        }
        let full_sub = format!(r"SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\{exe_key}");
        if let Some(raw_path) = read_reg_string(root, &full_sub, "") {
            let trimmed = raw_path.trim().trim_matches('"');
            let path = PathBuf::from(trimmed);
            if path.exists() {
                let display = Path::new(&exe_key)
                    .file_stem()
                    .map(|s| s.to_string_lossy().into_owned())
                    .unwrap_or_else(|| exe_key.clone());
                out.insert(
                    bundle_id.clone(),
                    InstalledApp {
                        bundle_id,
                        name: display,
                        path,
                    },
                );
            }
        }
    }
    let _ = unsafe { RegCloseKey(key) };
}

fn collect_start_menu_shortcuts(dir: &Path, depth: usize, out: &mut HashMap<String, InstalledApp>) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_start_menu_shortcuts(&path, depth + 1, out);
            continue;
        }
        let is_lnk = path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("lnk"));
        if !is_lnk {
            continue;
        }
        let Some(name) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .map(str::to_string)
        else {
            continue;
        };
        let lower_stem = name.to_lowercase();
        if lower_stem.contains("uninstall") || lower_stem.contains("卸载") {
            continue;
        }
        let id = format!("{lower_stem}.lnk");
        out.entry(id.clone()).or_insert_with(|| InstalledApp {
            bundle_id: id,
            name,
            path,
        });
    }
}

fn read_reg_dword(root: HKEY, subkey: &str, value_name: &str) -> Option<u32> {
    let sub = to_wide(subkey);
    let val = to_wide(value_name);
    let mut key = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(sub.as_ptr()), None, KEY_READ, &mut key) }
        != ERROR_SUCCESS
    {
        return None;
    }
    let mut reg_type = REG_VALUE_TYPE(0);
    let mut data: u32 = 0;
    let mut len = std::mem::size_of::<u32>() as u32;
    let ok = unsafe {
        RegQueryValueExW(
            key,
            PCWSTR(val.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(std::ptr::addr_of_mut!(data).cast()),
            Some(&mut len),
        )
    } == ERROR_SUCCESS;
    let _ = unsafe { RegCloseKey(key) };
    (ok && reg_type == REG_DWORD).then_some(data)
}

fn read_reg_string(root: HKEY, subkey: &str, value_name: &str) -> Option<String> {
    let sub = to_wide(subkey);
    let val = to_wide(value_name);
    let mut key = HKEY::default();
    if unsafe { RegOpenKeyExW(root, PCWSTR(sub.as_ptr()), None, KEY_READ, &mut key) }
        != ERROR_SUCCESS
    {
        return None;
    }
    let mut reg_type = REG_VALUE_TYPE(0);
    let mut len: u32 = 0;
    let ok = unsafe {
        RegQueryValueExW(
            key,
            PCWSTR(val.as_ptr()),
            None,
            Some(&mut reg_type),
            None,
            Some(&mut len),
        )
    } == ERROR_SUCCESS;
    if !ok || len < 2 || reg_type != REG_SZ {
        let _ = unsafe { RegCloseKey(key) };
        return None;
    }
    let mut buf = vec![0u16; (len as usize).div_ceil(2)];
    let ok = unsafe {
        RegQueryValueExW(
            key,
            PCWSTR(val.as_ptr()),
            None,
            Some(&mut reg_type),
            Some(buf.as_mut_ptr().cast()),
            Some(&mut len),
        )
    } == ERROR_SUCCESS;
    let _ = unsafe { RegCloseKey(key) };
    if !ok {
        return None;
    }
    let end = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
    Some(String::from_utf16_lossy(&buf[..end]))
}

pub fn to_wide(s: &str) -> Vec<u16> {
    OsStr::new(s).encode_wide().chain(Some(0)).collect()
}

/// 辅助：检查窗口坐标里 `point` 是否在屏幕内（供截图/点击边界检查用）。
pub fn point_to_win(p: Point) -> POINT {
    POINT {
        x: p.x.round() as i32,
        y: p.y.round() as i32,
    }
}

/// 忽略 unused 警告（保留 HANDLE 引入给模块内类型对齐）。
#[allow(dead_code)]
fn _handle_check(_: HANDLE) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launch_app_rejects_arbitrary_paths_and_urls_not_in_installed_apps() {
        for candidate in [
            r"C:\Windows\System32\cmd.exe",
            r"\\evil-host\share\payload.exe",
            "https://example.com",
            "nonexistent-ftai-test-app-xyz.exe",
        ] {
            assert!(
                matches!(launch_app(candidate), Err(SystemError::AppNotFound)),
                "未在已安装清单中的输入 `{candidate}` 必须返回 AppNotFound，不得直接交给 ShellExecuteW"
            );
        }
    }
}
