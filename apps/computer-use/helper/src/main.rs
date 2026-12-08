//! 小程序入口 `ftai-computer-use`，由系统经 `open` 启动。
//!
//! 参数：两种构建都认
//! - `--background-raw=off`：关掉后台原始投递（带 Cmd 的原始点击、后台滚轮），本该后台原始投递的
//!   动作改走自动短抢前台。依赖的未公开字段 51、58 在系统升级后失效时用；插件经 `open --args` 传。
//!   不给（或 `=on`）就开着。
//!
//! `dev-peer` 构建额外认
//! - `--socket <路径>`：不用默认 socket 路径（测试与开发自测用）；
//! - `--idle-secs <秒>`：闲置退出时长，替换默认的 5 分钟。
//!
//! 两种构建都认一个内部参数 `--probe-screen-recording`（必须是唯一的参数）：小程序自己另起子进程
//! 查屏幕录制的最新状态时用，查完就退出，不开日志、不绑 socket（见 `macos::run_screen_probe`）。
//!
//! 流程：解析参数 → `Server::bind`（已有实例则安静退出，不动旧实例的 socket）→ 正式版搬到安装包外后
//! 第一次启动时清一次屏幕录制的「申请过」标记 → `run` 到闲置退出。
//!
//! 日志：`$HOME/Library/Logs/FtAi Desktop/` 下按天的文件，文件名带 `computer-use`；目录由 `HOME`
//! 环境变量推出（测试据此把日志引到临时目录）。日志的初始化只放在这里：`Server` / `Service`
//! 也会在测试进程里直接构造，在那里初始化会往开发者自己的日志目录写文件。

#[cfg(any(target_os = "macos", target_os = "windows"))]
fn main() {
    std::process::exit(app::run());
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn main() {
    eprintln!("ftai-computer-use: unsupported platform");
    std::process::exit(1);
}

#[cfg(target_os = "macos")]
mod app {
    use cu_helper::config::{Limits, default_socket_path, screenshot_dir_for};
    use cu_helper::logfile;
    use cu_helper::macos::{self, MacSystem};
    use cu_helper::server::{self, BindError, Server};
    use cu_helper::service::Service;
    use cu_protocol::PeerCheck;
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::thread;
    use std::time::Duration;

    /// 命令行参数。`socket`、`idle_secs` 只有 `dev-peer` 构建会有值。
    #[derive(Default)]
    struct Args {
        socket: Option<PathBuf>,
        idle_secs: Option<u64>,
        /// `--background-raw=off` 时为 `true`。
        background_raw_off: bool,
    }

    /// 返回进程退出码：正常（含闲置退出、已有实例）为 0，参数错误为 2，其他失败为 1。
    pub fn run() -> i32 {
        let raw: Vec<OsString> = std::env::args_os().skip(1).collect();
        if raw.len() == 1 && raw[0] == macos::SCREEN_PROBE_ARG {
            return macos::run_screen_probe();
        }
        let args = match parse_args(raw.into_iter()) {
            Ok(args) => args,
            Err(message) => {
                eprintln!("ftai-computer-use: {message}");
                return 2;
            }
        };
        logfile::init();
        server::handle_termination_signals();

        let mut limits = Limits::default();
        if let Some(seconds) = args.idle_secs {
            limits.idle_timeout = Duration::from_secs(seconds);
        }
        if args.background_raw_off {
            limits.background_raw = false;
        }
        // 正式构建只认团队签名的调用方；开发版放宽为同一用户（见 Cargo.toml 的 dev-peer）。
        let peer_check = if cfg!(feature = "dev-peer") {
            PeerCheck::SameUser
        } else {
            PeerCheck::Team
        };
        let socket_path = match args.socket {
            Some(path) => path,
            None => match default_socket_path() {
                Ok(path) => path,
                Err(e) => {
                    log::error!("cannot resolve socket path: {e}");
                    return 1;
                }
            },
        };

        // MacSystem 要在主线程建：它负责初始化应用对象（截图的前提）。
        let system = MacSystem::new(&limits, screenshot_dir_for(&socket_path));
        let service = Service::new(system, limits, peer_check);
        let server = match Server::bind(&socket_path, service) {
            Ok(server) => server,
            Err(BindError::AlreadyRunning) => {
                log::info!("another instance is already serving; exiting");
                return 0;
            }
            Err(BindError::Io(e)) => {
                log::error!("failed to bind socket: {e}");
                eprintln!("ftai-computer-use: failed to bind socket: {e}");
                return 1;
            }
        };
        // 正式版被宿主搬到安装包外后第一次启动：清一次屏幕录制的「申请过」标记（见 `prompted` 模块）。
        // 放在拿到单实例之后：被挤掉、马上退出的实例不碰偏好。开发版本来就在包外，它的标记不动。
        if !cfg!(feature = "dev-peer") {
            macos::reset_screen_recording_prompt_after_relocation();
        }
        log::info!(
            "started version={} peer_check={peer_check:?} background_raw_switch={}",
            env!("CARGO_PKG_VERSION"),
            if args.background_raw_off { "off" } else { "on" }
        );

        // 服务跑在后台线程，主线程跑 run loop（NSWorkspace 的应用列表靠它更新，见 macos 模块文档）。
        let handle = thread::spawn(move || {
            let outcome = server.run();
            macos::wake_main_loop();
            outcome
        });
        macos::run_main_loop_until(|| handle.is_finished());
        match handle.join() {
            Ok(Ok(())) => {
                log::info!("exited normally");
                0
            }
            Ok(Err(e)) => {
                log::error!("server failed: {e}");
                1
            }
            Err(_) => {
                log::error!("server thread panicked");
                1
            }
        }
    }

    fn parse_args(raw: impl Iterator<Item = OsString>) -> Result<Args, String> {
        let mut args = Args::default();
        let mut raw = raw;
        while let Some(arg) = raw.next() {
            let text = arg.to_string_lossy().into_owned();
            // 经访达启动的应用在一些系统版本上会带 `-psn_…`（进程序列号），不是我们的参数。
            if text.starts_with("-psn_") {
                continue;
            }
            // 写成一个参数（带等号）：经 `open --args` 传时不用操心两段的顺序。
            if let Some(value) = text.strip_prefix("--background-raw=") {
                args.background_raw_off = match value {
                    "off" => true,
                    "on" => false,
                    _ => return Err(format!("--background-raw needs on or off: {value}")),
                };
                continue;
            }
            #[cfg(feature = "dev-peer")]
            match text.as_str() {
                "--socket" => {
                    let path = raw.next().ok_or("--socket needs a path")?;
                    args.socket = Some(PathBuf::from(path));
                    continue;
                }
                "--idle-secs" => {
                    let seconds = raw.next().ok_or("--idle-secs needs a number")?;
                    let seconds = seconds
                        .to_string_lossy()
                        .parse::<u64>()
                        .map_err(|_| "--idle-secs needs a non-negative integer")?;
                    args.idle_secs = Some(seconds);
                    continue;
                }
                _ => {}
            }
            // 其余参数一律不认：调用方只经 socket 指挥它，参数只会是误用。
            return Err(format!("unknown argument: {text}"));
        }
        Ok(args)
    }
}

#[cfg(target_os = "windows")]
mod app {
    use cu_helper::config::{Limits, default_socket_path, screenshot_dir_for};
    use cu_helper::logfile;
    use cu_helper::server_win::{self, BindError, Server};
    use cu_helper::service::Service;
    use cu_helper::windows::{self, WinSystem};
    use cu_protocol::PeerCheck;
    use std::ffi::OsString;
    use std::path::PathBuf;
    use std::time::Duration;

    #[derive(Default)]
    struct Args {
        socket: Option<PathBuf>,
        idle_secs: Option<u64>,
        background_raw_off: bool,
    }

    pub fn run() -> i32 {
        windows::enable_dpi_awareness();
        let raw: Vec<OsString> = std::env::args_os().skip(1).collect();
        let args = match parse_args(raw.into_iter()) {
            Ok(args) => args,
            Err(message) => {
                eprintln!("ftai-computer-use: {message}");
                return 2;
            }
        };
        logfile::init();
        server_win::handle_termination_signals();

        let mut limits = Limits::default();
        if let Some(seconds) = args.idle_secs {
            limits.idle_timeout = Duration::from_secs(seconds);
        }
        if args.background_raw_off {
            limits.background_raw = false;
        }
        let peer_check = if cfg!(feature = "dev-peer") {
            PeerCheck::SameUser
        } else {
            PeerCheck::Team
        };
        let socket_path = match args.socket {
            Some(path) => path,
            None => match default_socket_path() {
                Ok(path) => path,
                Err(e) => {
                    log::error!("cannot resolve socket path: {e}");
                    return 1;
                }
            },
        };

        let system = WinSystem::new(&limits, screenshot_dir_for(&socket_path));
        let service = Service::new(system, limits, peer_check);
        let server = match Server::bind(&socket_path, service) {
            Ok(server) => server,
            Err(BindError::AlreadyRunning) => {
                log::info!("another instance is already serving; exiting");
                return 0;
            }
            Err(BindError::Io(e)) => {
                log::error!("failed to bind named pipe: {e}");
                eprintln!("ftai-computer-use: failed to bind named pipe: {e}");
                return 1;
            }
        };
        log::info!(
            "started (windows) version={} peer_check={peer_check:?}",
            env!("CARGO_PKG_VERSION")
        );
        match server.run() {
            Ok(()) => {
                log::info!("exited normally");
                0
            }
            Err(e) => {
                log::error!("server failed: {e}");
                1
            }
        }
    }

    fn parse_args(raw: impl Iterator<Item = OsString>) -> Result<Args, String> {
        let mut args = Args::default();
        let mut raw = raw;
        while let Some(arg) = raw.next() {
            let text = arg.to_string_lossy().into_owned();
            if let Some(value) = text.strip_prefix("--background-raw=") {
                args.background_raw_off = match value {
                    "off" => true,
                    "on" => false,
                    _ => return Err(format!("--background-raw needs on or off: {value}")),
                };
                continue;
            }
            #[cfg(feature = "dev-peer")]
            match text.as_str() {
                "--socket" => {
                    let path = raw.next().ok_or("--socket needs a path")?;
                    args.socket = Some(PathBuf::from(path));
                    continue;
                }
                "--idle-secs" => {
                    let seconds = raw.next().ok_or("--idle-secs needs a number")?;
                    let seconds = seconds
                        .to_string_lossy()
                        .parse::<u64>()
                        .map_err(|_| "--idle-secs needs a non-negative integer")?;
                    args.idle_secs = Some(seconds);
                    continue;
                }
                _ => {}
            }
            return Err(format!("unknown argument: {text}"));
        }
        Ok(args)
    }
}
