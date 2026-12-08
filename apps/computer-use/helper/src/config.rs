//! 运行限额与 socket 位置。

use std::time::Duration;

/// 运行限额。标了「无依据」的按实测调。
/// 测试可以整体替换（如把请求超时缩短），所以都做成字段而不是常量。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Limits {
    /// 每个请求最长处理时间，超了回 `timeout`。默认 10 秒（无依据）。
    pub request_timeout: Duration,
    /// 自动启动应用时 `app.state` 最多等窗口多久，等不到回 `app_launching`。
    /// 这一段不占 `request_timeout`。默认 5 秒（无实测依据）。
    pub launch_wait: Duration,
    /// 启动后多久还算「正在启动」：这段时间内没窗口回 `app_launching`，之后回 `window_unavailable`；
    /// 后台监视也最多盯这么久。默认 90 秒（无实测依据：曾引用的「VS Code 冷启动 75 秒」
    /// 后来查明是前台被占的时长，不是启动耗时）。
    pub launch_watch: Duration,
    /// 后台监视多久看一次前台。默认 100 毫秒（无实测依据）。
    pub focus_poll: Duration,
    /// 冷启动监视期间多久同步问一次前台进程（`System::frontmost_app_now`）：前台一变就当场观察，
    /// 不等 `focus_poll`（见 `launch_watch`）。默认 1 毫秒，依据是一次实机对照（Cherry Studio
    /// 冷启动，按 2 毫秒采样窗口叠放，记目标窗口露到最上层的时长）：
    /// - 原型（单独的进程按间隔调 `GetFrontProcess`、发现就还）：1 毫秒时 6 次里 3 次没露、其余
    ///   45～56 毫秒；5 毫秒时 5 次里 1 次没露、其余 9～100 毫秒。
    /// - 小程序：改前（只按 `focus_poll` 看）5 次里 1 次没露、其余 219～308 毫秒；改后 6 次里
    ///   3 次没露、其余 59～247 毫秒（剩下的是目标自己晚一步叠上来的窗口，见 `launch_watch`）。
    ///
    /// 一次查询约 3 微秒，1 毫秒一次只占单核 0.3%。
    pub launch_front_check: Duration,
    /// 窗口首次出现后还盯多久前台。默认 3 秒（无实测依据）。
    pub focus_watch_after_window: Duration,
    /// 一次启动、一个动作的善后最多还几次前台。默认 5 次（无实测依据）。
    pub focus_max_restores: u32,
    /// 写动作结束后还盯多久前台（善后），目标自己跳上来就还回去。默认 3 秒（无实测依据）。
    pub focus_watch_after_action: Duration,
    /// 善后期间有新应用启动时（被操作的应用把网页交给冷启动的浏览器之类），善后从动作结束起延长到多久。
    pub focus_watch_after_launch: Duration,
    /// 动作前等用户停下最多多久，到了报 `user_active`。默认 8 秒（无依据，只参考 Claude 实测等过 7 秒的
    /// 一次）。只管两处：短抢前台之前（全局没有外部输入、前台没开菜单、弹出框、没在组字），以及目标已在
    /// 前台时动真实光标的动作（拖拽、悬停、全局滚轮，只看全局没有外部输入）。定向发键、按菜单、目标已在
    /// 前台的其余动作不再等全局安静，按被操作的应用判（`user_quiet`）。
    pub user_wait: Duration,
    /// 用户停手多久才算停了：被操作的应用最近这么久内被用户操作过，受管的调用回 `user_interacting`。
    /// 默认 5 秒：对齐 Codex 实测，用户最后一次操作被操作的应用之后约 5.06～5.11 秒，Codex 才对它
    /// 恢复动作。
    pub user_quiet: Duration,
    /// 短抢前台时暂扣用户键鼠最多多久，到了强制放行、还前台，报 `foreground_timeout`。
    /// 默认 2 秒（无依据，看真实应用的激活耗时调）。
    pub foreground_hold: Duration,
    /// 后台原始投递（带 Cmd 的原始点击、后台滚轮）的总开关。依赖未公开的事件字段 51、58，
    /// 系统升级后失效时关掉，本该后台原始投递的动作改走短抢前台。默认开。
    pub background_raw: bool,
    /// 每次 AX 调用的超时，由真实系统实现设到 AX 元素上。默认 1 秒（无依据）。
    pub ax_call_timeout: Duration,
    /// 一次遍历最多访问的节点数（含被裁掉的分组层）。默认 3,000（无依据）。
    pub max_nodes: usize,
    /// 一次遍历最长时间。默认 3 秒（无依据）。
    pub max_traversal: Duration,
    /// 最后一个客户端断开后，过多久没有新连接就退出。默认 5 分钟（无依据）。
    pub idle_timeout: Duration,
    /// 画中画：真实屏幕上的光标静止多久之后降透明度。默认 2 秒（照现有浏览器光标）。
    pub cursor_idle_fade: Duration,
    /// 画中画：有光标显示期间多久查一轮。几个对话的光标共用这一个间隔，每一轮每个光标各查自己的目标窗口
    /// （层级变没变、最小化、关掉、透明度到点）。
    /// 默认 50 毫秒（无依据，与 `RESTORE_POLL` 同一量级；「抬到最前时立刻跟上」靠它，验收时按观感调）。
    /// 每个光标每次只查它的目标窗口与紧贴目标前面的那一个，不枚举全部窗口。
    pub cursor_follow_poll: Duration,
    /// 画中画：全部光标都藏着（目标窗口都最小化或不在当前桌面）时多久查一轮它们的窗口回来没有（以及发
    /// `cursor.show` 的进程还在不在）。只要还有一个光标在屏幕上就按 `cursor_follow_poll` 查，藏着的那几个随着一起查。
    /// 默认 500 毫秒（无依据）：藏着时没有要跟的位置与层级，只等窗口回来，回来后光标最多晚半秒出现。
    pub cursor_hidden_poll: Duration,
    /// 上次读之后对这个应用做过动作时，读状态等界面稳定，两次遍历之间隔多久。
    /// 默认 200 毫秒（无依据）。连续两次读到的一样就算稳定。
    pub settle_poll: Duration,
    /// 等界面稳定最多等多久。默认 1 秒（照 Codex）。
    pub settle_wait: Duration,
    /// 看到加载迹象（进度条、忙碌转圈）时，在 `settle_wait` 之外最多再等多久。默认 5 秒（照 Codex）。
    pub settle_loading_wait: Duration,
    /// 读状态要截图时，等界面稳定给截图留出的时间：剩下的时间不够「再遍历一次 + 截图」就不再遍历，
    /// 免得最后一次遍历把总时限用光、截图前整个请求超时。默认 1 秒（**无依据**，按窗口截图的常见耗时留余量）。
    pub settle_capture_reserve: Duration,
    /// 画中画取流：开流后窗口一直在屏上这么久还没有第一帧，就回一行错误、结束这一路。
    /// 默认 5 秒（**无依据**，实机开流约 120 毫秒出第一帧）。
    pub view_first_frame: Duration,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            request_timeout: Duration::from_secs(10),
            launch_wait: Duration::from_secs(5),
            launch_watch: Duration::from_secs(90),
            focus_poll: Duration::from_millis(100),
            launch_front_check: Duration::from_millis(1),
            focus_watch_after_window: Duration::from_secs(3),
            focus_max_restores: 5,
            focus_watch_after_action: Duration::from_secs(3),
            focus_watch_after_launch: Duration::from_secs(10),
            user_wait: Duration::from_secs(8),
            user_quiet: Duration::from_secs(5),
            foreground_hold: Duration::from_secs(2),
            // Windows 无后台定向原始投递（SendInput 始终作用于全局真实光标/前台），默认关闭。
            background_raw: !cfg!(target_os = "windows"),
            ax_call_timeout: Duration::from_secs(1),
            max_nodes: 3_000,
            max_traversal: Duration::from_secs(3),
            idle_timeout: Duration::from_secs(5 * 60),
            cursor_idle_fade: crate::system::CURSOR_IDLE_FADE,
            cursor_follow_poll: Duration::from_millis(50),
            cursor_hidden_poll: Duration::from_millis(500),
            settle_poll: Duration::from_millis(200),
            settle_wait: Duration::from_secs(1),
            settle_loading_wait: Duration::from_secs(5),
            settle_capture_reserve: Duration::from_secs(1),
            view_first_frame: Duration::from_secs(5),
        }
    }
}

/// 后台原始投递能不能用：系统 macOS 15 以上，且开关开着。
///
/// `os_version` 是 `System::os_version` 给的版本串（如 `15.3.1`、`26.0`）；认不出主版本号的
/// 按不能用处理，宁可改走短抢前台，也不在不认识的系统上发依赖未公开字段的事件。
pub fn background_raw_available(os_version: &str, enabled: bool) -> bool {
    if !enabled {
        return false;
    }
    // 只看主版本：字段 51、58 只在 15.3.1 上实测过，15 起 Claude 也开了后台模式。
    // 26 是 macOS 的新编号（15 之后直接跳到 26），同样算「15 以上」。
    let major = os_version
        .split('.')
        .next()
        .and_then(|major| major.trim().parse::<u32>().ok());
    major.is_some_and(|major| major >= MIN_BACKGROUND_RAW_MAJOR)
}

/// 后台原始投递要求的最低系统主版本，取「15 以上」：字段 51、58 只在 15.3.1 上实测过，
/// 14 及以下改走短抢前台。
const MIN_BACKGROUND_RAW_MAJOR: u32 = 15;

/// 默认 socket 路径：本用户临时目录（`confstr(_CS_DARWIN_USER_TEMP_DIR)`，形如 `/var/folders/…/T/`）
/// 下的 `ftai-cu.sock`；`dev-peer` 构建为 `ftai-cu-dev.sock`。
/// 不用 `TMPDIR` 环境变量：它可能被调用方改掉，而两边必须算出同一个路径。
#[cfg(target_os = "macos")]
pub fn default_socket_path() -> std::io::Result<std::path::PathBuf> {
    let file_name = if cfg!(feature = "dev-peer") {
        cu_protocol::DEV_SOCKET_FILE_NAME
    } else {
        cu_protocol::SOCKET_FILE_NAME
    };
    Ok(user_temp_dir()?.join(file_name))
}

/// Windows 默认 socket 路径（磁盘锚点，用于派生 Named Pipe 名称、单实例锁文件与截图目录）：
/// 优先使用 `%LOCALAPPDATA%\Temp`（避免被外部临时修改的 `TEMP`/`TMP` 导致两边算错路径），
/// 退回 `std::env::temp_dir()`。
#[cfg(target_os = "windows")]
pub fn default_socket_path() -> std::io::Result<std::path::PathBuf> {
    let file_name = if cfg!(feature = "dev-peer") {
        cu_protocol::DEV_SOCKET_FILE_NAME
    } else {
        cu_protocol::SOCKET_FILE_NAME
    };
    let dir = std::env::var_os("LOCALAPPDATA")
        .filter(|v| !v.is_empty())
        .map(|base| std::path::PathBuf::from(base).join("Temp"))
        .unwrap_or_else(std::env::temp_dir);
    Ok(dir.join(file_name))
}

/// 截图目录：socket 旁边的子目录，名字由 socket 文件名派生（`ftai-cu.sock` → `ftai-cu-screenshots`）。
///
/// 跟着 socket 走而不是另算一个固定路径：开发版与正式版因此自动分开，带 `--socket` 拉起的测试
/// 实例也不会去清空开发者正在用的那个实例的截图。
pub fn screenshot_dir_for(socket_path: &std::path::Path) -> std::path::PathBuf {
    let mut name = socket_path.file_stem().unwrap_or_default().to_os_string();
    name.push("-screenshots");
    socket_path.with_file_name(name)
}

/// 本用户的临时目录（`/var/folders/…/T/`）。目录本身只给本用户访问，socket 放在这里
/// 别的用户连目录都进不去。
#[cfg(target_os = "macos")]
fn user_temp_dir() -> std::io::Result<std::path::PathBuf> {
    use std::ffi::CStr;
    use std::io;

    // PATH_MAX 是 1024，confstr 返回的是含结尾 NUL 所需的长度。
    let mut buffer = vec![0 as libc::c_char; libc::PATH_MAX as usize];
    // SAFETY: 缓冲区与长度一致，confstr 最多写入这么多字节（含结尾 NUL）。
    let needed = unsafe {
        libc::confstr(
            libc::_CS_DARWIN_USER_TEMP_DIR,
            buffer.as_mut_ptr(),
            buffer.len(),
        )
    };
    if needed == 0 {
        return Err(io::Error::last_os_error());
    }
    if needed > buffer.len() {
        return Err(io::Error::other("本用户临时目录的路径过长"));
    }
    // SAFETY: confstr 成功且没截断时，缓冲区里是以 NUL 结尾的字符串。
    let text = unsafe { CStr::from_ptr(buffer.as_ptr()) };
    let text = text
        .to_str()
        .map_err(|_| io::Error::other("本用户临时目录的路径不是 UTF-8"))?;
    Ok(std::path::PathBuf::from(text))
}
