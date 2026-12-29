//! Rust 宿主入口实现。由库函数 [`run_cli`] 暴露给默认二进制与下游发行版的二进制共用。同一个可执行文件有两种宿主：
//! - `--managed`：桌面端主进程的直接子进程，跟着它启动、退出，之间走 broker.rs；另带 `--safe-mode` 时只启动最基本的部分，带
//!   `--takeover` 时另一份安装占着数据目录也请它退出（用户在界面上确认过）；
//! - `--serve`：后台服务，由不带参数拉起的本可执行文件起、脱离拉起者（launch.rs）。命令行 `ftai` 用它，规则见 daemon.rs。
//!
//! 其余参数做一件事就退出：`--stop` 请这个数据目录的宿主退出；`--find` 只看有没有宿主在跑；`--reap` 清理异常退出的宿主留下的
//! 进程；`--code-worker` 是宿主自己起的脚本子进程。
//!
//! 宿主与渲染进程、命令行之间是宿主协议（server.rs）。环境、日志、Sentry 与钥匙串都由宿主自己办，按本机的安装
//! （[`crate::install`]）找应用的其余部分，谁拉起它都一样。

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use ftai_agent::remote::EngineConfig;
use ftai_llm::routes::{LLM, ModelRoutes};
use ftai_plugin_host::{RUNTIME_PROCESSES, RuntimeProcesses};

use crate::broker::{self, Command, Commands};
#[cfg(not(windows))]
use crate::credentials::DesktopVault;
use crate::daemon::{self, Claim, Executable, Found, Hold, ManagedClaim, Registry, Stopped};
use crate::importer;
use crate::launch;
use crate::lifecycle::{HostEvent, Lifecycle, send};
use crate::log;
use crate::safe_mode;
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
    match mode().unwrap_or_else(|error| fail(&error)) {
        Mode::Launch { takeover } => {
            refuse_service_of_desktop();
            launch::launch(takeover)
        }
        Mode::CodeWorker => ftai_plugin_code_mode::worker::main(),
        Mode::Stop => stop(),
        Mode::Find => find(),
        Mode::Reap => reap(),
        Mode::DisableActivity => {
            // 命令行预设拒绝时，只写本机偏好，不加载账号、插件或网络客户端。
            if let Err(error) = disable_activity() {
                eprintln!("{error:#}");
                std::process::exit(1);
            }
        }
        Mode::Serve { takeover } => {
            refuse_service_of_desktop();
            launch::detach_session();
            if let Some(claimed) = claim_service(takeover).unwrap_or_else(|error| fail(&error)) {
                host(claimed, extensions);
            }
        }
        Mode::Managed {
            safe_mode,
            takeover,
        } => {
            // 离开主进程的进程组、自成一组：宿主起的进程没有另外成组的都在这一组里，收尾时找得全（ftai_process_guard）
            launch::detach_session();
            if let Some(claimed) =
                claim_managed(safe_mode, takeover).unwrap_or_else(|error| fail(&error))
            {
                host(claimed, extensions);
            }
        }
    }
}

/// 拿到了数据目录的宿主。
struct Claimed {
    paths: Paths,
    hold: Hold,
    previous: Previous,
    role: Role,
}

enum Role {
    /// 后台服务，记着起它的可执行文件（daemon.rs）。
    Service(Executable),
    /// 桌面端起的，带着主进程发来的通知。
    Managed { commands: Commands, safe_mode: bool },
}

/// 认领时接替掉的上一个宿主，启动后记进日志（认领在装上日志之前）。
#[derive(Default)]
struct Previous {
    /// 请它退出的。
    replaced: Option<u32>,
    /// 因不响应、或到时不退出而强行结束的。
    killed: Option<u32>,
    /// 上一个桌面端宿主没来得及结束、这次清理掉的进程树有几棵。
    reaped: usize,
}

/// 拿到数据目录之后：备好环境与日志，跑到退出。
fn host(claimed: Claimed, extensions: HostExtensions) {
    let Claimed {
        paths,
        hold,
        previous,
        role,
    } = claimed;
    // 登录 shell 的环境要在起会读环境的线程之前写进本进程（shell_env::apply 的说明），日志线程在它之后
    let shell_failures = shell_env::apply();
    // 自己的 pid 写进环境：之后起的子进程（agent 的命令、应用内终端、插件进程与它们再起的子孙）都继承它，
    // 桌面端据此认出本应用启动的进程，包括父进程已退出的孤儿进程。必须盖掉从外面继承来的同名值：在应用内终端里
    // 再起一个开发版时，那个终端带着外层宿主的 pid，不覆盖就会把新宿主的子进程算到外层宿主名下。
    // SAFETY：此刻只有本线程、读 shell 输出的线程与读父子通道的线程，后两个不碰环境（同 shell_env::apply）
    unsafe { std::env::set_var(crate::HOST_PID_ENV, std::process::id().to_string()) };
    log::install(&paths.install);
    // stderr 在起子进程之前接进日志
    let stderr_logged = log::capture_stderr(&paths.install);
    for failure in shell_failures {
        tracing::warn!("login shell {} failed ({})", failure.shell, failure.reason);
    }
    if let Some(pid) = previous.replaced {
        tracing::info!(pid, "took over from the previous host");
    }
    // 宿主卡住是要查的问题：记 error，随之报 Sentry
    if let Some(pid) = previous.killed {
        tracing::error!(pid, "killed the unresponsive host");
    }
    if previous.reaped > 0 {
        tracing::warn!(
            groups = previous.reaped,
            "ended processes the previous host left behind"
        );
    }
    let outcome = default_workspace(&paths).and_then(|()| {
        let runtime = tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            .build()?;
        let outcome = runtime.block_on(run(paths, &hold, stderr_logged, role, extensions));
        // 插件起的后台任务不阻塞退出
        runtime.shutdown_timeout(Duration::from_secs(1));
        outcome
    });
    if let Err(error) = outcome {
        fail(&error);
    }
    // 各插件都收过尾了，还在的是没人管的
    ftai_process_guard::finish();
    log::flush();
}

/// 桌面端安装里的宿主不起后台服务：它没有主进程，读不到凭据、起不了插件，还会占住应用要用的数据目录。命令行要宿主时打开应用
/// （crates/cli 的 desktop.rs）。
fn refuse_service_of_desktop() {
    let install = crate::Install::load().unwrap_or_else(|error| fail(&error));
    if install.is_desktop() {
        fail(&anyhow::anyhow!(
            "this host belongs to the desktop app and only runs inside it"
        ));
    }
}

/// 后台服务认领数据目录（daemon.rs）。本可执行文件起的宿主已经在跑时把它作为 ready 交给客户端，另一份安装的宿主占着时以
/// occupied 告诉客户端，都返回 None。只在主线程上做，不起线程。
fn claim_service(takeover: bool) -> anyhow::Result<Option<Claimed>> {
    let paths = Paths::from_env()?;
    let executable = Executable::current()?;
    // 先认领数据目录，再读登录 shell（最多 10 秒）：已有宿主在跑时立即交出它的地址
    match daemon::claim(&paths.data_home, &executable, takeover)? {
        Claim::Host {
            hold,
            replaced,
            killed,
        } => Ok(Some(Claimed {
            paths,
            hold,
            previous: Previous {
                replaced,
                killed,
                reaped: 0,
            },
            role: Role::Service(executable),
        })),
        Claim::Running(running) => {
            send(&HostEvent::Ready {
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

/// 桌面端的宿主：先与主进程打招呼，再认领数据目录。没认领到（另一份安装占着、旧的后台服务一直没退出、主进程中途不要了）时
/// 告诉主进程并返回 None。
fn claim_managed(safe_mode: bool, takeover: bool) -> anyhow::Result<Option<Claimed>> {
    let paths = Paths::from_env();
    let version = paths
        .as_ref()
        .ok()
        .and_then(|paths| paths.install.version.clone());
    // 接上之后的失败才报得到主进程，所以路径有问题也等接上再说
    let Some(mut commands) = broker::connect(version.as_deref(), safe_mode)? else {
        return Ok(None);
    };
    let paths = paths?;
    let executable = Executable::current()?;
    let claim = daemon::claim_managed(
        &paths.data_home,
        &executable,
        takeover,
        |running| {
            broker::emit(&broker::Event::Waiting {
                pid: running.map(|running| running.pid),
                version: running.and_then(|running| running.version.as_deref()),
            });
        },
        || commands.still_wanted(),
    )?;
    let (hold, replaced, killed) = match claim {
        ManagedClaim::Host {
            hold,
            replaced,
            killed,
        } => (hold, replaced, killed),
        ManagedClaim::Occupied(running) => {
            broker::emit(&broker::Event::Occupied {
                pid: running.pid,
                executable: &executable_path(&running),
                version: running.version.as_deref(),
            });
            return Ok(None);
        }
        ManagedClaim::Busy(error) => {
            broker::emit(&broker::Event::Busy {
                message: &format!("{error:#}"),
            });
            return Ok(None);
        }
        ManagedClaim::Abandoned => return Ok(None),
    };
    // 数据目录归自己了：先结束上一个宿主留下的进程，再开始登记自己的
    let processes = ftai_process_guard::dir(&paths.data_home);
    let reaped = ftai_process_guard::reap(&processes);
    ftai_process_guard::install(&processes)?;
    Ok(Some(Claimed {
        paths,
        hold,
        previous: Previous {
            replaced,
            killed,
            reaped,
        },
        role: Role::Managed {
            commands,
            safe_mode,
        },
    }))
}

fn executable_path(running: &Registry) -> String {
    running
        .executable
        .as_ref()
        .map(|executable| executable.path.display().to_string())
        .unwrap_or_default()
}

/// 告诉客户端另一份安装的宿主占着数据目录。
fn send_occupied(running: &Registry) {
    send(&HostEvent::Occupied {
        pid: running.pid,
        executable: &executable_path(running),
        version: running.version.as_deref(),
    });
}

enum Mode {
    /// 不带参数或只带 `--takeover`（客户端拉起）：起 `--serve` 进程，把它的第一条消息转给客户端（launch.rs）。`takeover` 是客户端
    /// 明确要改用这一份安装：另一份安装起的宿主占着数据目录时请它退出（daemon.rs）。
    Launch { takeover: bool },
    /// `--serve`：后台服务（daemon.rs），由上面那样拉起的本可执行文件起，`--takeover` 原样带过来。
    Serve { takeover: bool },
    /// `--managed`：桌面端主进程的直接子进程（broker.rs）。
    Managed { safe_mode: bool, takeover: bool },
    /// `--code-worker`：跑一段模型脚本的子进程，由可编程工具插件拉起。在读环境、认领数据目录之前就分出去，与宿主的其余部分无关。
    CodeWorker,
    /// `--stop`：请这个数据目录的宿主退出，不响应的强行结束。
    Stop,
    /// `--find`：只看这个数据目录上有没有宿主在跑，不拉起（`ftai status`）。
    Find,
    /// `--reap`：没有宿主在用这个数据目录时，结束上一个桌面端宿主留下的进程。宿主异常退出后由主进程运行。
    Reap,
    /// CLI 的一次性本地设置入口，不能经普通启动路径。
    DisableActivity,
}

fn disable_activity() -> anyhow::Result<()> {
    let home = crate::data_home()?;
    // 单独取得数据目录锁，避免正在运行的宿主将旧标识和同意状态写回。不接管后台进程。
    let _hold = daemon::exclusive(&home)?;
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
        [managed, flags @ ..] if managed == "--managed" => {
            let (mut safe_mode, mut takeover) = (false, false);
            for flag in flags {
                match flag.to_str() {
                    Some("--safe-mode") => safe_mode = true,
                    Some("--takeover") => takeover = true,
                    _ => anyhow::bail!("unexpected argument {flag:?} after --managed"),
                }
            }
            Ok(Mode::Managed {
                safe_mode,
                takeover,
            })
        }
        [flag] if flag == ftai_plugin_code_mode::worker::FLAG => Ok(Mode::CodeWorker),
        [flag] if flag == "--stop" => Ok(Mode::Stop),
        [flag] if flag == "--find" => Ok(Mode::Find),
        [flag] if flag == "--reap" => Ok(Mode::Reap),
        [flag] if flag == "--disable-activity" => Ok(Mode::DisableActivity),
        _ => anyhow::bail!(
            "unexpected arguments {args:?}; expected none, --takeover, --serve, --managed, --stop, --find, --reap or --disable-activity"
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
            url: &running.url(),
            pid: running.pid,
        }),
        Ok(Found::Occupied(running)) => send_occupied(&running),
        Err(error) => fail(&error),
    }
    std::process::exit(0);
}

/// `--reap`：有宿主在用时什么也不做，它认领时已经清理过了。
fn reap() -> ! {
    let ended = crate::data_home().and_then(|home| {
        let _hold = daemon::exclusive(&home)?;
        Ok(ftai_process_guard::reap(&ftai_process_guard::dir(&home)))
    });
    match ended {
        Ok(ended) => println!("ended {ended} leftover process groups"),
        Err(error) => {
            eprintln!("{error:#}");
            std::process::exit(1);
        }
    }
    std::process::exit(0);
}

/// 启动失败：记进日志（error 级的同时报 Sentry），告诉拉起宿主的进程，退出。
pub(crate) fn fail(error: &anyhow::Error) -> ! {
    tracing::error!("rust host failed: {error:#}");
    let (message, diagnostic) = (format!("{error:#}"), format!("{error:?}"));
    if broker::connected() {
        broker::emit(&broker::Event::Fatal {
            message: &message,
            diagnostic: &diagnostic,
        });
    } else {
        send(&HostEvent::Fatal {
            message: &message,
            diagnostic: &diagnostic,
        });
    }
    log::flush();
    std::process::exit(1);
}

/// 没有指定目录的会话的默认工作目录，也是宿主进程的当前目录（沙箱策略以它为默认工作区）：主目录下的 `FtAi`。
/// 不沿用继承来的当前目录：从 Finder、资源管理器或命令行入口拉起时它是 `/`、安装目录或随便哪里，沙箱的可写范围随之错位；
/// 也不用用户主目录——太大，且系统临时目录在它里面，沙箱要求临时目录在工作区之外；也不放在「文稿」下：macOS 上它受系统保护，
/// 以它为当前目录一起来就要等用户在授权框里点允许。没有安装说明的宿主（测试、cargo 直接起的）沿用当前目录。
///
/// `FtAi` 用不了时（指向没挂载的磁盘、被同名文件占着、没有权限）改用数据目录下的 `workspace`，不因此起不来：安全模式也要经过
/// 这里。它同样是专用的空目录，沙箱的可写范围仍然只有它。
fn default_workspace(paths: &Paths) -> anyhow::Result<()> {
    if paths.install.channel.is_none() {
        return Ok(());
    }
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|home| !home.is_empty());
    let usual = home.map(|home| PathBuf::from(home).join("FtAi"));
    let candidates: Vec<PathBuf> = usual
        .into_iter()
        .chain([paths.data_home.join("workspace")])
        .collect();
    let (entered, failures) = first_usable(&candidates, |dir| {
        std::fs::create_dir_all(dir)?;
        std::env::set_current_dir(dir)
    });
    let failures = failures.join("; ");
    let Some(entered) = entered else {
        anyhow::bail!("no usable default working directory: {failures}");
    };
    if !failures.is_empty() {
        tracing::warn!(
            "default working directory unavailable, using {} instead: {failures}",
            entered.display()
        );
    }
    Ok(())
}

/// 第一个能进入的目录，连同排在它前面的各自为什么不行（带路径与系统给的原因）。
fn first_usable<'a>(
    candidates: &'a [PathBuf],
    enter: impl Fn(&Path) -> std::io::Result<()>,
) -> (Option<&'a Path>, Vec<String>) {
    let mut failures = Vec::new();
    for dir in candidates {
        match enter(dir) {
            Ok(()) => return (Some(dir), failures),
            Err(error) => failures.push(format!("{}: {error}", dir.display())),
        }
    }
    (None, failures)
}

/// `hold` 由 [`host`] 持有到进程结束：插件的后台任务收尾完之前，别的宿主拿不到这个数据目录。
async fn run(
    paths: Paths,
    hold: &Hold,
    stderr_logged: bool,
    role: Role,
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
    let (executable, commands, safe_mode) = match role {
        Role::Service(executable) => (Some(executable), None, false),
        Role::Managed {
            commands,
            safe_mode,
        } => (None, Some(commands), safe_mode),
    };
    let managed = commands.is_some();
    let lifecycle = Arc::new(Lifecycle::new(managed));
    // 分级在注册插件之前提供：没有客户端连着时，插件 apply 起来就是暂停的
    tier::keep(app.context(), lifecycle.clone())?;
    // 对外端口在组合之前定下：插件进程起来时就要知道它（连宿主的地址，与插件的 `ctx.webServer.port`），插件路由也经它转发
    let listener = TcpListener::bind(("127.0.0.1", 0)).await?;
    let port = listener.local_addr()?.port();
    // 插件的进程由桌面端主进程起，没有桌面端时没有插件进程
    let processes =
        managed.then(|| Arc::new(RuntimeProcesses::new(port, Arc::new(broker::DesktopApp))));
    if let Some(processes) = &processes {
        app.context()
            .provide(RUNTIME_PROCESSES, processes.clone())?;
    }
    if let Some(commands) = commands {
        tokio::spawn(obey(commands, lifecycle.clone(), processes.clone()));
        tokio::spawn(async {
            loop {
                tokio::time::sleep(ftai_process_guard::SWEEP_EVERY).await;
                let _ = tokio::task::spawn_blocking(ftai_process_guard::sweep).await;
            }
        });
    }
    // macOS 的钥匙串只信任创建条目的应用，凭据由主进程代办；Windows 的凭据管理器没有这个限制，宿主自己读写
    #[cfg(not(windows))]
    let keyring = DesktopVault {
        dir: paths.data_home.clone(),
    };
    #[cfg(windows)]
    let keyring = WindowsKeyring::new()?;
    app.context().provide(
        ftai_plugin_credentials_keyring::HOST_KEYRING,
        Arc::new(keyring) as Arc<dyn ftai_plugin_credentials_keyring::keyring::HostKeyring>,
    )?;
    #[cfg(target_os = "macos")]
    app.context().provide(
        ftai_plugin_credentials_keyring::LEGACY_KEYRING,
        Arc::new(crate::credentials::LegacyKeychain)
            as Arc<dyn ftai_plugin_credentials_keyring::migrate::LegacyKeyring>,
    )?;

    let web = Arc::new(ftai_plugin_host::PluginWeb::new(port));
    app.context()
        .provide(ftai_plugin_host::PLUGIN_WEB, web.clone())?;

    if let Some(on_startup) = extensions.on_startup.filter(|_| !safe_mode) {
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
    let mut ts_plugins = match managed {
        true => crate::ts_plugins_with_extensions(&paths, &extensions)?,
        false => None,
    };
    let disabled_core = match &ts_plugins {
        _ if safe_mode => safe_mode::disabled_core(&composition),
        Some(_) => crate::disabled_core_plugins_with_extensions(&paths, &extensions)?,
        None => Vec::new(),
    };
    let disabled_features = match &mut ts_plugins {
        Some(config) if safe_mode => safe_mode::trim(config, &paths, &disabled_core),
        _ => Vec::new(),
    };
    if safe_mode {
        tracing::warn!(?disabled_core, "starting in safe mode");
    }
    if let Some(config) = ts_plugins {
        composition.push(("ts-plugins", config));
    } else {
        // 不带 TS 插件进程（没有桌面端）就没有界面插件：给出空图，页面不必等
        client.publish(Default::default());
    }
    // 旧版数据导入：排在它要写的插件之后；读旧登录令牌的服务与它同开同关。旧令牌只有主进程读得到，后台服务不导
    if let Some(row) = importer::composition(&paths).filter(|_| managed && !safe_mode) {
        app.context().provide(
            ftai_plugin_importer::targets::FTAI_LEGACY_DESKTOP,
            Arc::new(importer::MainProcessLegacyDesktop)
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
        let ctx = app.context().clone();
        async move {
            plugins.all_settled().await;
            remote.open();
            tracing::info!(methods = remote.method_count(), "plugins started");
            broker::emit(&broker::Event::Started);
            // 安全模式不算正常启动
            if let Some(store) = ctx
                .get(ftai_plugin_credentials_keyring::CREDENTIAL_STORE)
                .filter(|_| !safe_mode)
            {
                store.started_normally().await;
            }
        }
    });

    let registry = Registry {
        pid: std::process::id(),
        port,
        token: server::random_token()?,
        version: paths.install.version.clone(),
        // 桌面端起的也写：命令行据此认出是不是同一份安装
        executable: match &executable {
            Some(executable) => Some(executable.clone()),
            None => Some(Executable::current()?),
        },
        managed,
    };
    let ticket = managed.then(server::random_token).transpose()?;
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
        processes,
        lifecycle.clone(),
        idle_probe,
        registry.token.clone(),
        ticket.clone(),
        async {
            let _ = stopped.await;
        },
    ));
    // 先登记再报就绪：客户端拿到地址时，别的客户端也已经能找到这个宿主
    hold.publish(&registry)?;
    match &ticket {
        Some(ticket) => broker::emit(&broker::Event::Ready {
            url: &registry.url(),
            ticket,
            disabled: &disabled_features,
        }),
        None => {
            send(&HostEvent::Ready {
                url: &registry.url(),
                pid: registry.pid,
            });
            daemon::detach_stdio(stderr_logged);
        }
    }
    tracing::info!(port, managed, "rust host ready");
    // 后台服务的可执行文件被换掉（装了更新、拖入新版、重新编译）或删掉时退出，下一个客户端拉起新版本（daemon::replaced）。
    // 桌面端起的不看：它跟着桌面端，用户重开应用时一起换
    if !managed {
        tokio::spawn({
            let lifecycle = lifecycle.clone();
            async move {
                daemon::replaced().await;
                lifecycle.exit("the host executable was replaced", daemon::TURN_WAIT);
            }
        });
    }

    // 系统关机、注销与 SIGTERM：快速收尾
    let _os_shutdown_guard = install_os_shutdown_handler(lifecycle.clone());

    // 主进程或 `--stop` 要求退出、主进程不在了、可执行文件被换掉、系统关机或 SIGTERM
    let mut wait = lifecycle.exiting().await;
    // 先撤登记：新来的客户端不再连这个正在退出的宿主，改为等锁释放后拉起新的
    hold.withdraw();
    if let Some(engine) = app.context().get(ftai_agent::remote::ENGINE) {
        // 先等此刻在跑的轮次跑完：装更新、`--stop` 不打断进行中的对话。期间界面照常，可以回答提问与审批；有人催就照新的时限等
        while !wait.is_zero() {
            tokio::select! {
                _ = ftai_agent::turn::finish_before_exit(&engine, wait) => break,
                sooner = lifecycle.hurried(wait) => wait = sooner,
            }
        }
        lifecycle.close();
        // 再让还在跑的轮次写下收尾（要趁工具还在），之后撤销插件树（会话落盘、子进程回收），最后停服务
        ftai_agent::turn::stop_for_exit(&engine).await;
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

/// 照主进程的通知退出，转交插件进程的输出与退出；主进程不在了时立即收尾退出。
async fn obey(
    mut commands: Commands,
    lifecycle: Arc<Lifecycle>,
    processes: Option<Arc<RuntimeProcesses>>,
) {
    while let Some(command) = commands.next().await {
        match command {
            Command::Shutdown { mode, deadline_ms } => {
                lifecycle.exit("the desktop app asked", mode.wait(deadline_ms));
            }
            Command::RuntimeOutput { id, data } => {
                if let Some(processes) = &processes {
                    processes.output(id, &data);
                }
            }
            Command::RuntimeExited { id, code } => {
                if let Some(processes) = &processes {
                    processes.exited(id, code);
                }
            }
            Command::Welcome {} | Command::Refuse {} => {}
        }
    }
    lifecycle.exit("the desktop app is gone", Duration::ZERO);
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
                lifecycle.exit("signal sigterm", Duration::ZERO);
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
            lifecycle.exit("windows session ending", Duration::ZERO);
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

#[cfg(test)]
mod tests {
    use super::*;

    /// 默认工作目录被同名文件占着时用下一个，并说清是哪个路径、为什么。
    #[test]
    fn an_unusable_default_workspace_falls_back_and_says_why() {
        let root = tempfile::tempdir().unwrap();
        let (taken, spare) = (root.path().join("FtAi"), root.path().join("data/workspace"));
        std::fs::write(&taken, "a file").unwrap();
        let candidates = [taken.clone(), spare.clone()];
        let create = |dir: &Path| std::fs::create_dir_all(dir);
        let (entered, failures) = first_usable(&candidates, create);
        assert_eq!(entered, Some(spare.as_path()));
        assert_eq!(failures.len(), 1);
        assert!(failures[0].starts_with(&taken.display().to_string()));

        let (entered, failures) = first_usable(&candidates[..1], create);
        assert_eq!((entered, failures.len()), (None, 1));
    }
}
