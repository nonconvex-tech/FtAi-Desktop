//! Rust 宿主入口实现。由库函数 [`run_cli`] 暴露给默认二进制与下游发行版的二进制共用：
//! 客户端（桌面端主进程 `apps/electron/main/host/rust-host-connection.ts`）不带参数拉起可执行文件，
//! 它起一个脱离客户端的 `--serve` 进程，后者认领数据目录，要么自己当宿主，要么把已在跑的宿主交出来，
//! 要么告诉客户端另一份安装占着它；客户端明确要改用这一份安装时带 `--takeover` 拉起。
//! 测试以 `--standalone` 拉起，宿主跟着拉起它的进程；`--stop` 请这个数据目录的宿主退出；`--find` 只看有没有宿主在跑，不拉起；
//! `--code-worker` 是宿主自己起的脚本子进程。
//!
//! 与客户端之间只有生命周期（lifecycle.rs），与渲染进程之间是宿主协议（server.rs）。环境、日志、Sentry 与钥匙串都由宿主自己办，
//! 按本机的安装（[`crate::install`]）找应用的其余部分，谁拉起它都一样。

use std::sync::Arc;

use ftai_agent::remote::EngineConfig;
use ftai_llm::routes::{LLM, ModelRoutes};

#[cfg(not(windows))]
use crate::credentials::HelperKeyring;
use crate::daemon::{self, Claim, Executable, Found, Hold, Registry, Stopped};
use crate::importer;
use crate::launch;
use crate::lifecycle::{HostEvent, Lifecycle, send};
use crate::log;
use crate::server;
use crate::shell_env;
use crate::tier;
#[cfg(windows)]
use crate::windows_keyring::WindowsKeyring;
use crate::{HostExtensions, Paths};
use ftai_framework::{App, PLUGINS};
use ftai_remote::{REMOTE, Remote};
use tokio::net::TcpListener;

/// 运行 Rust 宿主命令行入口；`extensions` 由二进制入口注入（默认为 [`HostExtensions::empty`]，下游发行版追加自己的插件）。
pub fn run_cli(extensions: HostExtensions) {
    let (standalone, takeover) = match mode().unwrap_or_else(|error| fail(&error)) {
        Mode::Launch { takeover } => launch::launch(takeover),
        Mode::CodeWorker => ftai_plugin_code_mode::worker::main(),
        Mode::Stop => stop(),
        Mode::Find => find(),
        Mode::DisableActivity => {
            // 命令行预设拒绝时，只写本机偏好，不加载账号、插件或网络客户端。
            if let Err(error) = disable_activity() {
                eprintln!("{error:#}");
                std::process::exit(1);
            }
            return;
        }
        Mode::Serve { takeover } => {
            launch::detach_session();
            (false, takeover)
        }
        Mode::Standalone => (true, false),
    };
    let mut paths = Paths::from_env().unwrap_or_else(|error| fail(&error));
    // 自动测试即使使用正式打包的二进制，也不能沿用正式环境的活跃统计授权。
    if standalone {
        paths.install.activity_edition = None;
    }
    let executable = Executable::current().unwrap_or_else(|error| fail(&error));
    // 先认领数据目录，再读登录 shell（最多 10 秒）：已有宿主在跑时立即交出它的地址
    let (hold, previous) = match claim(&paths, standalone, &executable, takeover) {
        Ok(Some(claimed)) => claimed,
        Ok(None) => return,
        Err(error) => fail(&error),
    };
    // 登录 shell 的环境要在起任何线程之前写进本进程（shell_env::apply 的说明），日志线程在它之后
    let shell_failures = shell_env::apply();
    // 自己的 pid 写进环境：之后起的子进程（agent 的命令、应用内终端、插件进程与它们再起的子孙）都继承它，
    // 桌面端据此认出本应用启动的进程，包括父进程已退出的孤儿进程。必须盖掉从外面继承来的同名值：在应用内终端里
    // 再起一个开发版时，那个终端带着外层宿主的 pid，不覆盖就会把新宿主的子进程算到外层宿主名下。
    // SAFETY：此刻只有本线程与读 shell 输出的线程，后者不碰环境（同 shell_env::apply）
    unsafe { std::env::set_var(crate::HOST_PID_ENV, std::process::id().to_string()) };
    log::install(&paths.install);
    // 后台服务的 stderr 在起子进程之前接进日志
    let stderr_logged = !standalone && log::capture_stderr(&paths.install);
    for failure in shell_failures {
        tracing::warn!("login shell {} failed ({})", failure.shell, failure.reason);
    }
    if let Some(pid) = previous.replaced {
        tracing::info!(pid, takeover, "took over from the previous host");
    }
    // 宿主卡住是要查的问题：记 error，随之报 Sentry
    if let Some(pid) = previous.killed {
        tracing::error!(pid, "killed the unresponsive host");
    }
    let outcome = default_workspace(&paths).and_then(|()| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        let outcome = runtime.block_on(run(
            paths,
            &hold,
            standalone,
            stderr_logged,
            executable,
            extensions,
        ));
        // 插件起的后台任务不阻塞退出
        runtime.shutdown_timeout(std::time::Duration::from_secs(1));
        outcome
    });
    if let Err(error) = outcome {
        fail(&error);
    }
    log::flush();
}

/// 认领时接替掉的上一个宿主，启动后记进日志（认领在装上日志之前）。
#[derive(Default)]
struct Previous {
    /// 请它退出的：过期，或被接管。
    replaced: Option<u32>,
    /// 因不响应而强行结束的。
    killed: Option<u32>,
}

/// 认领数据目录（daemon.rs），返回持有的锁与接替掉的上一个宿主；本可执行文件起的宿主已经在跑时把它作为 ready 交给客户端，
/// 另一份安装的宿主占着时以 occupied 告诉客户端，都返回 None。只在主线程上做，不起线程。
fn claim(
    paths: &Paths,
    standalone: bool,
    executable: &Executable,
    takeover: bool,
) -> anyhow::Result<Option<(Hold, Previous)>> {
    if standalone {
        return Ok(Some((
            daemon::standalone(&paths.data_home)?,
            Previous::default(),
        )));
    }
    match daemon::claim(&paths.data_home, executable, takeover)? {
        Claim::Host {
            hold,
            replaced,
            killed,
        } => Ok(Some((hold, Previous { replaced, killed }))),
        Claim::Running(running) => {
            send(&HostEvent::Ready {
                desktop_tickets: true,
                url: &running.url(),
                pid: running.pid,
            });
            Ok(None)
        }
        Claim::Occupied(running) => {
            send_occupied(&running);
            Ok(None)
        }
    }
}

/// 告诉客户端另一份安装的宿主占着数据目录。
fn send_occupied(running: &Registry) {
    let executable = running
        .executable
        .as_ref()
        .map(|executable| executable.path.display().to_string())
        .unwrap_or_default();
    send(&HostEvent::Occupied {
        pid: running.pid,
        executable: &executable,
        version: running.version.as_deref(),
    });
}

enum Mode {
    /// 不带参数或只带 `--takeover`（客户端拉起）：起 `--serve` 进程，把它的第一条消息转给客户端（launch.rs）。`takeover` 是客户端
    /// 明确要改用这一份安装：另一份安装起的宿主占着数据目录时请它退出（daemon.rs）。
    Launch { takeover: bool },
    /// `--serve`：后台服务（daemon.rs），由上面那样拉起的本可执行文件起，`--takeover` 原样带过来。
    Serve { takeover: bool },
    /// `--standalone`：宿主跟着拉起它的进程（stdin 结束或生命周期通道全部断开时退出），持有数据目录但不登记。
    Standalone,
    /// `--code-worker`：跑一段模型脚本的子进程，由可编程工具插件拉起。在读环境、认领数据目录之前就分出去，与宿主的其余部分无关。
    CodeWorker,
    /// `--stop`：请这个数据目录的宿主退出，不响应的强行结束。
    Stop,
    /// `--find`：只看这个数据目录上有没有宿主在跑，不拉起（`ftai status`）。
    Find,
    /// CLI 的一次性本地设置入口，不能经普通启动路径。
    DisableActivity,
}

fn disable_activity() -> anyhow::Result<()> {
    let home = crate::data_home()?;
    // 单独取得数据目录锁，避免正在运行的宿主将旧标识和同意状态写回。不接管后台进程。
    let _hold = daemon::standalone(&home)?;
    ftai_plugin_ftai_account::disable_desktop_activity(&home)
}

fn mode() -> anyhow::Result<Mode> {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    match args.as_slice() {
        [] => Ok(Mode::Launch { takeover: false }),
        [flag] if flag == "--takeover" => Ok(Mode::Launch { takeover: true }),
        [flag] if flag == "--serve" => Ok(Mode::Serve { takeover: false }),
        [serve, flag] if serve == "--serve" && flag == "--takeover" => {
            Ok(Mode::Serve { takeover: true })
        }
        [flag] if flag == "--standalone" => Ok(Mode::Standalone),
        [flag] if flag == ftai_plugin_code_mode::worker::FLAG => Ok(Mode::CodeWorker),
        [flag] if flag == "--stop" => Ok(Mode::Stop),
        [flag] if flag == "--find" => Ok(Mode::Find),
        [flag] if flag == "--disable-activity" => Ok(Mode::DisableActivity),
        _ => anyhow::bail!(
            "unexpected arguments {args:?}; expected none, --takeover, --serve, --standalone, --stop, --find or --disable-activity"
        ),
    }
}

/// `--stop`：结果写给在终端里运行它的人，失败时退出码为 1。
fn stop() -> ! {
    let paths = Paths::from_env().unwrap_or_else(|error| fail(&error));
    let home = paths.data_home.display();
    match daemon::stop(&paths.data_home) {
        Ok(Stopped::Exited(pid)) => println!("stopped the host (pid {pid}) of {home}"),
        Ok(Stopped::Killed(pid)) => println!("killed the unresponsive host (pid {pid}) of {home}"),
        Ok(Stopped::NotRunning) => println!("no host is running for {home}"),
        Err(error) => {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
    }
    std::process::exit(0);
}

/// `--find`：在跑的宿主交出地址（`ready`），另一份安装的占着时说是谁（`occupied`），没有时 `not-running`，同拉起时的消息。
fn find() -> ! {
    let paths = Paths::from_env().unwrap_or_else(|error| fail(&error));
    let executable = Executable::current().unwrap_or_else(|error| fail(&error));
    match daemon::find(&paths.data_home, &executable) {
        Ok(Found::NotRunning) => send(&HostEvent::NotRunning),
        Ok(Found::Running(running)) => send(&HostEvent::Ready {
            desktop_tickets: true,
            url: &running.url(),
            pid: running.pid,
        }),
        Ok(Found::Occupied(running)) => send_occupied(&running),
        Err(error) => fail(&error),
    }
    std::process::exit(0);
}

/// 启动失败：记进日志（error 级的同时报 Sentry），告诉拉起宿主的进程，退出。
pub(crate) fn fail(error: &anyhow::Error) -> ! {
    tracing::error!("rust host failed: {error:#}");
    send(&HostEvent::Fatal {
        message: &format!("{error:#}"),
        diagnostic: &format!("{error:?}"),
    });
    log::flush();
    std::process::exit(1);
}

/// 没有指定目录的会话的默认工作目录，也是宿主进程的当前目录（沙箱策略以它为默认工作区）：主目录下的 `FtAi`。
/// 不沿用继承来的当前目录：从 Finder、资源管理器或命令行入口拉起时它是 `/`、安装目录或随便哪里，沙箱的可写范围随之错位；
/// 也不用用户主目录——太大，且系统临时目录在它里面，沙箱要求临时目录在工作区之外；也不放在「文稿」下：macOS 上它受系统保护，
/// 以它为当前目录一起来就要等用户在授权框里点允许。没有安装说明的宿主（测试、cargo 直接起的）沿用当前目录。
fn default_workspace(paths: &Paths) -> anyhow::Result<()> {
    if paths.install.channel.is_none() {
        return Ok(());
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .ok_or_else(|| anyhow::anyhow!("cannot locate the home directory"))?;
    let dir = std::path::PathBuf::from(home).join("FtAi");
    std::fs::create_dir_all(&dir)?;
    std::env::set_current_dir(&dir)?;
    Ok(())
}

/// `hold` 由 `main` 持有到进程结束：插件的后台任务收尾完之前，别的宿主拿不到这个数据目录。
async fn run(
    paths: Paths,
    hold: &Hold,
    standalone: bool,
    stderr_logged: bool,
    executable: Executable,
    extensions: HostExtensions,
) -> anyhow::Result<()> {
    let app = App::new();
    let remote = Arc::new(Remote::starting());
    app.context().provide(REMOTE, remote.clone())?;
    // 界面插件的启动图：宿主协议的 HTTP 一开始就要读，由 TS 插件进程的监管者按插件清单给出
    let client = Arc::new(ftai_plugin_host::ClientPlugins::default());
    app.context()
        .provide(ftai_plugin_host::CLIENT_PLUGINS, client.clone())?;
    app.context()
        .provide(LLM, Arc::new(ModelRoutes::default()))?;
    let lifecycle = Arc::new(Lifecycle::new(standalone));
    // 分级在注册插件之前提供：没有客户端连着时，插件 apply 起来就是暂停的
    tier::keep(app.context(), lifecycle.clone())?;
    // `--standalone`：拉起宿主的进程不在了（stdin 结束）时宿主随之退出。stdin 上没有消息，读到的都丢掉。后台服务的 stdin 是空设备
    if standalone {
        tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move {
                let _ = tokio::io::copy(&mut tokio::io::stdin(), &mut tokio::io::sink()).await;
                lifecycle.request_exit("the launching process is gone");
            }
        });
    }
    // macOS 的钥匙串条目只信任创建它的应用，要经小助手代办；Windows 的凭据管理器没有这个限制，宿主自己读写
    #[cfg(not(windows))]
    let keyring = HelperKeyring::new(&paths.install);
    #[cfg(windows)]
    let keyring = WindowsKeyring::new()?;
    app.context().provide(
        ftai_plugin_credentials_keyring::HOST_KEYRING,
        Arc::new(keyring) as Arc<dyn ftai_plugin_credentials_keyring::keyring::HostKeyring>,
    )?;

    // 对外端口在组合之前定下：TS 插件进程拉起时就要知道它（插件的 `ctx.webServer.port`），插件路由经它转发
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    let web = Arc::new(ftai_plugin_host::PluginWeb::new(port));
    app.context()
        .provide(ftai_plugin_host::PLUGIN_WEB, web.clone())?;

    if let Some(on_startup) = extensions.on_startup {
        on_startup(&paths);
    }
    // 宿主的当前目录就是没有指定目录的会话的默认工作目录（主进程按此拉起，同 0.12 宿主）
    let config = EngineConfig {
        data_home: paths.data_home.clone(),
        agents_home: paths.agents_home.clone(),
        default_cwd: std::env::current_dir()?,
        http: ftai_llm::http_client()?,
    };
    crate::register_plugins_with_extensions(&app, config, &extensions)?;
    let mut composition = crate::composition_with_extensions(&paths, &extensions)?;
    // 一方功能的开关：常驻行的核心插件跟随它，插件宿主与命令行经它改（ftai_ext::switch）。没有 TS 插件进程时同样提供：
    // 命令行的 `ftai remote-control on | off` 改的就是它
    let switches = crate::feature_switches_with_extensions(&paths, &extensions)?;
    app.context().provide(
        ftai_ext::switch::FEATURE_SWITCHES,
        switches.clone() as Arc<dyn ftai_ext::switch::FeatureSwitches>,
    )?;
    app.context()
        .provide(ftai_plugin_host::SWITCHES, switches)?;
    // 受管控能力键（Chrome 扩展）的可用性：同样在插件启动之前提供，browser 核心插件起来就跟随它；有 TS 插件进程时插件宿主把
    // 远程结果写进来，没有时只有安装说明的强制开关能打开它
    crate::provide_capability_availability(app.context(), &paths)?;
    // 停用的「功能」行绑的核心插件一开始就不启用。没有 TS 插件进程就没有插件目录与「功能」行，核心插件全部启用
    let ts_plugins = crate::ts_plugins_with_extensions(&paths, &extensions)?;
    let disabled_core = match &ts_plugins {
        Some(_) => crate::disabled_core_plugins_with_extensions(&paths, &extensions)?,
        None => Vec::new(),
    };
    if let Some(config) = ts_plugins {
        composition.push(("ts-plugins", config));
    } else {
        // 不带 TS 插件进程（不经主进程直接起的宿主）就没有界面插件：给出空图，页面不必等
        client.publish(Default::default());
    }
    // 旧版数据导入：排在它要写的插件之后；读旧登录令牌的服务与它同开同关
    if let Some(row) = importer::composition(&paths) {
        app.context().provide(
            ftai_plugin_importer::targets::FTAI_LEGACY_DESKTOP,
            Arc::new(importer::MainProcessLegacyDesktop(lifecycle.clone()))
                as Arc<dyn ftai_plugin_importer::targets::LegacyDesktop>,
        )?;
        composition.push(row);
    }
    app.compose_except(&composition, &disabled_core)?;
    // 插件在后台 apply、陆续登记宿主协议方法，页面可能更早发来调用：插件都启动完（启动成功、失败，或等着不会再出现的
    // 依赖）之前，还没登记的方法先等，之后再查。不在这里等：ready 照常先发，界面插件的启动图不必等插件启动完
    let plugins = app
        .context()
        .get(PLUGINS)
        .ok_or_else(|| anyhow::anyhow!("the plugin table is gone"))?;
    tokio::spawn({
        let remote = remote.clone();
        async move {
            plugins.all_settled().await;
            remote.open();
            tracing::info!(methods = remote.method_count(), "plugins started");
        }
    });

    let registry = Registry {
        pid: std::process::id(),
        port,
        token: server::random_token()?,
        version: paths.install.version.clone(),
        executable: Some(executable),
    };
    let (stop, stopped) = tokio::sync::oneshot::channel::<()>();
    // 供主进程空闲自动更新查询：直接读根上下文内存态，不写盘不阻塞。
    let idle_ctx = app.context().clone();
    let idle_probe: server::IdleProbe = Arc::new(move || {
        let (active_sessions, pending_interactions) = idle_ctx
            .get(ftai_agent::remote::ENGINE)
            .map(|engine| {
                let sessions = engine
                    .live_sessions()
                    .iter()
                    .filter(|session| session.active())
                    .count();
                (sessions, engine.interactions().pending_count())
            })
            .unwrap_or((0, 0));
        let active_terminals = idle_ctx
            .get(ftai_plugin_terminal_controller::TERMINAL_CONTROLLER)
            .map(|controller| controller.running_count())
            .unwrap_or(0);
        let remote_control_connected = idle_ctx
            .get(ftai_plugin_remote_control::FTAI_REMOTE_CONTROL)
            .map(|rc| {
                let state = rc.state();
                !state.active_connections.is_empty() || !state.driven_session_ids.is_empty()
            })
            .unwrap_or(false);
        server::IdleSnapshot::from_counts(
            active_sessions,
            active_terminals,
            pending_interactions,
            remote_control_connected,
        )
    });
    let server = tokio::spawn(server::serve(
        listener,
        remote,
        client,
        Some(web),
        lifecycle.clone(),
        idle_probe,
        registry.token.clone(),
        async {
            let _ = stopped.await;
        },
    ));
    // 先登记再报就绪：客户端拿到地址时，别的客户端也已经能找到这个宿主
    if !standalone {
        hold.publish(&registry)?;
    }
    send(&HostEvent::Ready {
        desktop_tickets: true,
        url: &registry.url(),
        pid: registry.pid,
    });
    if !standalone {
        daemon::detach_stdio(stderr_logged);
    }
    tracing::info!(port, standalone, "rust host ready");
    // 后台服务的可执行文件被换掉（装了更新、拖入新版、重新编译）或删掉时退出，下一个客户端拉起新版本（daemon::replaced）
    if !standalone {
        tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move {
                daemon::replaced().await;
                lifecycle.request_exit("the host executable was replaced");
            }
        });
    }

    // 注册系统关机/注销与 SIGTERM 信号处理：主动给客户端发 WS Close 1001 并快速收尾，避免死在 Electron 之前导致 1006 假报警
    let _os_shutdown_guard = install_os_shutdown_handler(lifecycle.clone());

    // 客户端或 `--stop` 要求退出、可执行文件被换掉、系统关机/SIGTERM；`--standalone` 另有生命周期通道全部断开、stdin 结束
    lifecycle.exited().await;
    // 先撤登记：新来的客户端不再连这个正在退出的宿主，改为等锁释放后拉起新的
    hold.withdraw();
    if let Some(engine) = app.context().get(ftai_agent::remote::ENGINE) {
        // 后台服务先等此刻在跑的轮次跑完（最多 TURN_WAIT）：装更新、换构建、`--stop` 不打断进行中的对话。
        // 期间保持已有生命周期通道在线，桌面端可照常回答提问/审批，分级也继续反映真实连接状态；
        // `--standalone` 与系统关机/注销/SIGTERM 快速退出不等，等待期间若升级为快速退出也立刻打断。
        if !standalone && !lifecycle.is_fast_exit() {
            tokio::select! {
                _ = ftai_agent::turn::finish_before_exit(&engine, daemon::TURN_WAIT) => {}
                () = lifecycle.wait_fast_exit() => {}
            }
        }
        // 在跑的轮次已结束（或快速退出不再等待）：通知仍连着的生命周期通道发 WS Close 1001 并短暂等它们刷出，
        // 避免直接关停 runtime 导致客户端只看到异常 1006。
        lifecycle.close_clients();
        lifecycle
            .wait_no_clients(std::time::Duration::from_millis(200))
            .await;
        // 再让还在跑的轮次写下收尾（要趁工具还在），之后撤销插件树（会话落盘、子进程回收），最后停服务
        ftai_agent::turn::stop_for_exit(&engine).await;
    } else {
        lifecycle.close_clients();
        lifecycle
            .wait_no_clients(std::time::Duration::from_millis(200))
            .await;
    }
    // 结束 TS 插件进程之前让它收尾（有上限），撤销作用域时才硬杀
    if let Some(plugins) = app.context().get(ftai_plugin_host::TS_PLUGINS) {
        plugins.exit().await;
    }
    app.shutdown();
    let _ = stop.send(());
    let _ = server.await;
    tracing::info!("rust host stopped");
    Ok(())
}

/// 系统关机/注销与 SIGTERM 信号监听的生命周期守卫。
struct OsShutdownGuard {
    #[cfg(windows)]
    registered: bool,
}

impl Drop for OsShutdownGuard {
    fn drop(&mut self) {
        #[cfg(windows)]
        if self.registered {
            clear_windows_ctrl_handler();
        }
    }
}

#[cfg(unix)]
fn install_os_shutdown_handler(lifecycle: Arc<Lifecycle>) -> OsShutdownGuard {
    tokio::spawn(async move {
        if let Ok(mut sigterm) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            if sigterm.recv().await.is_some() {
                lifecycle.request_fast_exit("signal sigterm");
            }
        }
    });
    OsShutdownGuard {}
}

#[cfg(windows)]
static WINDOWS_SHUTDOWN_LIFECYCLE: parking_lot::Mutex<Option<std::sync::Weak<Lifecycle>>> =
    parking_lot::Mutex::new(None);

#[cfg(windows)]
unsafe extern "system" fn windows_ctrl_handler(ctrl_type: u32) -> i32 {
    use windows_sys::Win32::System::Console::{
        CTRL_CLOSE_EVENT, CTRL_LOGOFF_EVENT, CTRL_SHUTDOWN_EVENT,
    };
    if matches!(
        ctrl_type,
        CTRL_LOGOFF_EVENT | CTRL_SHUTDOWN_EVENT | CTRL_CLOSE_EVENT
    ) {
        let lifecycle = WINDOWS_SHUTDOWN_LIFECYCLE
            .lock()
            .as_ref()
            .and_then(std::sync::Weak::upgrade);
        if let Some(lifecycle) = lifecycle {
            lifecycle.request_fast_exit("windows session ending");
            return 1;
        }
    }
    0
}

#[cfg(windows)]
fn install_os_shutdown_handler(lifecycle: Arc<Lifecycle>) -> OsShutdownGuard {
    *WINDOWS_SHUTDOWN_LIFECYCLE.lock() = Some(Arc::downgrade(&lifecycle));
    // SAFETY: windows_ctrl_handler 符合 PHANDLER_ROUTINE ABI，只锁一个 parking_lot::Mutex 并通知 watch 通道
    let registered = unsafe {
        windows_sys::Win32::System::Console::SetConsoleCtrlHandler(Some(windows_ctrl_handler), 1)
            != 0
    };
    if !registered {
        tracing::warn!("failed to register Windows console control handler");
    }
    OsShutdownGuard { registered }
}

#[cfg(windows)]
fn clear_windows_ctrl_handler() {
    // SAFETY: 摘除先前由 install_os_shutdown_handler 注册的同一个回调函数
    unsafe {
        let _ = windows_sys::Win32::System::Console::SetConsoleCtrlHandler(
            Some(windows_ctrl_handler),
            0,
        );
    }
    *WINDOWS_SHUTDOWN_LIFECYCLE.lock() = None;
}
