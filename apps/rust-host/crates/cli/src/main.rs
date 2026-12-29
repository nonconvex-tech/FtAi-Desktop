//! 命令行工具 `ftai`：和宿主放在同一个目录里，命令行安装包（没有桌面端的机器）与桌面安装包里都有。
//! 它是宿主的一个客户端：连上宿主，经宿主协议调用，业务都在宿主里。没有在跑的宿主时，命令行安装包拉起同目录的宿主作后台服务
//! （host.rs），桌面安装包打开应用（desktop.rs）。
//!
//! 公开命令（`ftai --help`）：
//! - `setup [--join <添加码>]`：一键登录、开启远程控制与开机自启、配对首台设备。
//! - `status`（`st`）：查看后台服务、账号与远程控制状态（只查不拉起，未运行时退出码 1）。
//! - `doctor`：一站式环境体检，输出可直接复制的修复命令。
//! - `run`：让 AI 执行一次任务后退出（自动使用默认模型，支持 `-m` / `-p` / `--preset` / `--json`）。
//! - `models`：列出可用模型与当前默认模型。
//! - `pair [验证码] [--watch]`（同 `remote pair`）：确认新设备的配对；带验证码时核对后退出，不带时等一台配对完退出。
//! - `remote`（`rc` / 兼容 `remote-control`）：`on | off | status | pair | devices (ls) | revoke (rm) | qr`。
//! - `login` / `logout`：登录与退出 FtAi 账号。
//! - `start` / `stop` / `restart`：后台服务（桌面安装包里是应用）的启动、停止与重启。
//! - `upgrade`：升级 Linux 命令行安装包。
//! - `telemetry disable`：在本机关闭桌面端匿名活跃统计，不启动后台服务。
//! - `completion install | uninstall | bash | zsh | fish`：安装或输出 Shell Tab 补全。
//! - `language`（`lang`）：切换终端显示语言（`zh` / `en` / `zh-CN` / `en-US`）。
//!
//! 高级/集成隐藏命令（`ftai --help-all` 可见，保持完全向后兼容）：
//! - `serve`：前台守护后台服务，供 systemd 等进程管理器调用。
//! - `app --profile <名> [--preset <预设>] [-- 参数]`：为外部应用拉起指定 profile 插件进程。
//! - `plugin --profile <名> add | remove | list`：管理外部应用 profile 的插件。
//! - `version` / `__complete`。
//!
//! 交互命令（`setup`、`login`、`pair`、`remote on | devices | revoke`、`language`）在终端里用行内界面（tui），
//! 不在终端里、`TERM=dumb` 或终端太窄时自动降级为纯文本（plain.rs）。

/// 写一行到 stdout（各子命令共用，定义在模块之前它们才看得到）。下游先走了（`ftai status | head -1`）不算程序错：安静地以 1 退出，不像 `println!` 那样 panic。
macro_rules! say {
    ($($arg:tt)*) => {{
        use std::io::Write as _;
        if writeln!(std::io::stdout().lock(), $($arg)*).is_err() {
            std::process::exit(1);
        }
    }};
}

mod app;
mod cli;
mod complete;
mod desktop;
mod doctor;
mod flow;
mod help;
mod host;
mod input;
mod messages;
mod models;
mod plain;
mod plugin;
mod prefs;
mod run;
mod service;
mod style;
mod tui;
mod upgrade;

use std::io::{IsTerminal, Read};
use std::path::Path;
use std::process::ExitCode;
use std::time::Duration;

use base64::Engine;
use ftai_linux_setup::autostart;
use serde_json::{Value, json};
use tokio::sync::watch;

use cli::{Command, PairArgs, RemoteCommand};
use flow::account::{self, Entry};
use flow::{Answer, Note, PAIRING_NONE, Prompt, Step, Ui, UiEvent, remote};
use help::display_width;
use host::{CallError, Client};
use messages::{Lang, Text};
use style::{Style, Tone};
use tui::Screen;

/// 宿主不在了之后多久重新拉起。
const RELAUNCH_DELAY: Duration = Duration::from_secs(3);

/// 读完 stdin。读不出来的部分（不是 UTF-8）按替换字符处理。
fn read_stdin() -> String {
    let mut bytes = Vec::new();
    let _ = std::io::stdin().lock().read_to_end(&mut bytes);
    String::from_utf8_lossy(&bytes).into_owned()
}

#[tokio::main]
async fn main() -> ExitCode {
    let env = |name: &str| std::env::var(name).ok();
    let terminal = std::io::stdout().is_terminal() && std::io::stderr().is_terminal();
    let style = Style::detect(terminal, env);
    let args: Vec<String> = std::env::args().skip(1).collect();

    // 语言优先级：命令行 `--lang` > 环境变量 FTAICLI_LANG > 已保存偏好 > 系统 locale
    let chosen = env(prefs::LANG_VARIABLE)
        .as_deref()
        .and_then(Lang::parse)
        .or_else(prefs::language);
    let mut lang = chosen.unwrap_or_else(|| Lang::detect(env));

    let parsed = match cli::parse(&args) {
        Ok(parsed) => parsed,
        Err(failure) => {
            if let Some(given) = failure.lang_override {
                lang = given;
            }
            let text = text_of(lang, style);
            eprintln!("{}", failure.render(text));
            return ExitCode::from(run::BAD_ARGS);
        }
    };
    let given = parsed.lang_override;
    if let Some(given) = given {
        lang = given;
    }
    let command = parsed.command;

    // 首次在终端里运行交互命令时先询问语言（国内服务器 locale 通常为英文，避免默认进英文引导）
    if given.is_none()
        && chosen.is_none()
        && let Some(screen) = command.screen()
        && screen != Screen::Language
        && tui::available(screen)
    {
        match choose_language(lang).await {
            Ok(choice) => lang = choice.unwrap_or(lang),
            Err(code) => return code,
        }
    }

    let text = text_of(lang, style);
    let done = match command {
        Command::Bare => bare(text, terminal).await,
        Command::Help {
            command: None, all, ..
        } => {
            say!("{}", help::render_overview(text, all));
            Ok(ExitCode::SUCCESS)
        }
        Command::Help {
            command: Some(cmd),
            subcommand,
            ..
        } => {
            if let Some(meta) = help::find_command(cmd) {
                match subcommand.and_then(|s| help::find_subcommand(meta, s)) {
                    Some(sub) => say!("{}", help::render_subcommand(text, meta, sub)),
                    None => say!("{}", help::render_command(text, meta)),
                }
            } else {
                say!("{}", help::render_overview(text, false));
            }
            Ok(ExitCode::SUCCESS)
        }
        Command::Version => {
            say!("ftai {}", version());
            Ok(ExitCode::SUCCESS)
        }
        Command::Setup { join } => setup(lang, text, join.as_deref()).await,
        Command::Status => status(text).await,
        Command::Doctor => doctor::run(text, &version()).await,
        Command::Models { json } => models::list(text, json).await,
        Command::Run(args) => {
            // 在登记 Ctrl-C 之前读 stdin：等输入时按 Ctrl-C 照常直接结束
            let stdin_is_terminal = std::io::stdin().is_terminal();
            match run::task(&args.task, stdin_is_terminal, read_stdin) {
                Ok(task) => Ok(ExitCode::from(run::run(text, args, task).await)),
                Err(bad) => {
                    let failure = cli::ParseFailure {
                        lang_override: given,
                        kind: cli::FailureKind::Run(bad),
                        help_topic: Some(("run", None)),
                    };
                    eprintln!("{}", failure.render(text));
                    return ExitCode::from(run::BAD_ARGS);
                }
            }
        }
        Command::Remote(sub) => match sub {
            RemoteCommand::On { pairing, autostart } => {
                turn_on(lang, text, pairing, autostart).await
            }
            RemoteCommand::Off { yes } => turn_off(text, yes).await,
            RemoteCommand::Status => remote_status(text).await,
            RemoteCommand::Devices => devices(lang, text).await,
            RemoteCommand::Revoke { id: Some(id), yes } => revoke(text, &id, yes).await,
            RemoteCommand::Revoke { id: None, .. } => pick_and_revoke(lang, text).await,
            RemoteCommand::Qr(file) => qr(text, &file).await,
        },
        Command::Pair(args) => pair(lang, text, args).await,
        Command::Login => login(lang, text).await,
        Command::Logout { yes } => logout(text, yes).await,
        Command::Start => service::start(text).await,
        Command::Stop => service::stop(text).await,
        Command::Restart => service::restart(text).await,
        Command::Upgrade => upgrade::upgrade(text, lang, &version()),
        Command::DisableTelemetry => disable_telemetry(text).await,
        Command::Completion(args) => complete::execute(text, args),
        Command::Language(value) => language(lang, style, value.as_deref()).await,
        Command::Serve => serve(text).await,
        Command::App(args) => {
            let code = app::app(text, args).await;
            // 不等运行时收尾：读 stdin 的阻塞线程可能还停在终端上，等它会卡到用户再按一次回车
            std::process::exit(i32::from(code));
        }
        Command::Plugin(args) => plugin::plugin(text, args).await,
        Command::Complete {
            shell,
            cword,
            words,
        } => return complete::run_dynamic(lang, shell, cword, &words).await,
    };

    done.unwrap_or_else(|error| {
        // 另一份安装占着数据目录不是出了错：说明情况与怎么换过来
        if let Some(Occupied(occupant)) = error.downcast_ref::<Occupied>() {
            eprintln!(
                "{}",
                text.occupied(&occupant.executable, occupant.version.as_deref())
            );
            return ExitCode::FAILURE;
        }
        let reason = failure_reason(text, &error);
        eprintln!("{}", text.failed(&reason));
        ExitCode::FAILURE
    })
}

/// 这份安装用的文案：桌面安装包里说的是应用，不是后台服务。
fn text_of(lang: Lang, style: Style) -> Text {
    Text::new(lang, style).of_desktop(desktop::current().is_some())
}

/// 走同目录宿主的一次性离线入口，由它在持锁期间写入选择。不能先探测再写，也不接管正在运行的服务。
async fn disable_telemetry(text: Text) -> anyhow::Result<ExitCode> {
    let status = tokio::process::Command::new(host::binary()?)
        .arg("--disable-activity")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .status()
        .await?;
    // 宿主已将具体原因写到 stderr，非零退出（包括被信号中断）绝不报告完成。
    if !status.success() {
        eprintln!("{}", text.telemetry_disable_failed());
        return Ok(ExitCode::FAILURE);
    }
    say!("{}", text.telemetry_disabled());
    Ok(ExitCode::SUCCESS)
}

/// 无参数直接运行 `ftai`：非终端输出完整帮助；终端下只读探测当前状态，给出最直接的下一步快捷命令。
async fn bare(text: Text, terminal: bool) -> anyhow::Result<ExitCode> {
    if !terminal {
        say!("{}", help::render_overview(text, false));
        return Ok(ExitCode::SUCCESS);
    }

    let s = text.style();
    let lang = text.lang();
    let mut lines = Vec::new();
    let mut alert = None;
    let mut needs_setup = true;

    match connect_running().await {
        Ok(Some((ep, client))) => {
            lines.push(match lang {
                Lang::Zh => format!(
                    "{}  {} (PID {})",
                    s.bold(text.service()),
                    s.good("✓ 运行中"),
                    ep.pid
                ),
                Lang::En => format!(
                    "{}  {} (PID {})",
                    s.bold(text.service()),
                    s.good("✓ running"),
                    ep.pid
                ),
            });
            if let Ok(account) =
                flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null)).await
                && let Some(name) = flow::signed_in_name(&account)
            {
                needs_setup = false;
                lines.push(match lang {
                    Lang::Zh => format!("{}  ✓ {}", s.bold("当前账号"), s.bold(&name)),
                    Lang::En => format!("{}  ✓ {}", s.bold("Account"), s.bold(&name)),
                });
            } else {
                lines.push(match lang {
                    Lang::Zh => format!("{}  {}", s.bold("当前账号"), s.warn("! 未登录")),
                    Lang::En => format!("{}  {}", s.bold("Account"), s.warn("! not signed in")),
                });
            }
            if let Ok(rc) = remote::state(&client).await {
                alert = pairing_alert(text, &rc);
                let enabled = rc["enabled"].as_bool().unwrap_or_default();
                let conn = rc["connection"].as_str().unwrap_or_default();
                let count = rc["trustedDevices"].as_array().map_or(0, Vec::len);
                let rc_line = match (lang, enabled, conn) {
                    (Lang::Zh, false, _) => s.dim("– 未开启"),
                    (Lang::Zh, true, "connected") => {
                        s.good(&format!("✓ 已连接（{count} 台已配对设备）"))
                    }
                    (Lang::Zh, true, "connecting") => s.warn("! 连接中"),
                    (Lang::Zh, true, _) => s.warn("! 未连接"),
                    (Lang::En, false, _) => s.dim("– off"),
                    (Lang::En, true, "connected") => {
                        s.good(&format!("✓ connected ({count} paired)"))
                    }
                    (Lang::En, true, "connecting") => s.warn("! connecting"),
                    (Lang::En, true, _) => s.warn("! disconnected"),
                };
                lines.push(match lang {
                    Lang::Zh => format!("{}  {rc_line}", s.bold("远程控制")),
                    Lang::En => format!("{}   {rc_line}", s.bold("Remote")),
                });
            }
        }
        Ok(None) => {
            lines.push(match lang {
                Lang::Zh => format!("{}  {}", s.bold(text.service()), s.warn("! 未运行")),
                Lang::En => format!("{}  {}", s.bold(text.service()), s.warn("! not running")),
            });
        }
        Err(err) => {
            if let Some(Occupied(occ)) = err.downcast_ref::<Occupied>() {
                say!("{}", text.occupied(&occ.executable, occ.version.as_deref()));
                return Ok(ExitCode::SUCCESS);
            }
            say!("{}", help::render_overview(text, false));
            return Ok(ExitCode::SUCCESS);
        }
    }

    say!(
        "{}",
        help::render_bare_guide(text, alert.as_deref(), &lines, needs_setup)
    );
    Ok(ExitCode::SUCCESS)
}

/// 版本记在宿主旁的安装说明里（crates/host/src/install.rs）；没有安装说明时（仓库里直接编出来的）是 dev。
fn version() -> String {
    host::binary()
        .ok()
        .and_then(|host| std::fs::read(host.with_file_name("ftai-rust-host.json")).ok())
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
        .and_then(|install| install["version"].as_str().map(str::to_owned))
        .unwrap_or_else(|| "dev".to_owned())
}

/// 命令没做成的原因，写给用户看。
pub(crate) fn failure_reason(text: Text, error: &anyhow::Error) -> String {
    if let Some(error) = error.downcast_ref::<CallError>() {
        return explain(text, error);
    }
    match error.downcast_ref::<desktop::Unreached>() {
        Some(unreached) => text.app_unreached(unreached),
        None => format!("{error:#}"),
    }
}

/// 调用失败的原因，写给用户看。
pub(crate) fn explain(text: Text, error: &CallError) -> String {
    let CallError::Remote {
        code,
        message,
        reason,
        details,
    } = error
    else {
        return text.disconnected();
    };
    match code.as_str() {
        // 宿主等过了路由的第一次加载，还是没有：原因码见 plugins/ftai-account 的 `load_models`
        "llm/provider-unavailable" => text.provider_unavailable(
            details["provider"].as_str().unwrap_or_default(),
            details["reason"].as_str(),
        ),
        "ftai-account/unreachable" => text.account_unreachable().to_owned(),
        "ftai-account/rejected" | "ftai-remote-control/request-failed" => {
            text.rejected(reason.as_deref().unwrap_or(message))
        }
        "ftai-account/signed-out" | "ftai-remote-control/signed-out" => text.not_signed_in(),
        "ftai-remote-control/not-enrolled" => text.not_enrolled(),
        "unknown_method" => text.unavailable().to_owned(),
        // 提供这个方法的插件停了：后台服务正在退出（被新版本换掉、被别处请退出）
        "unavailable" => text.host_restarted(),
        _ => format!("{code}: {message}"),
    }
}

/// 这台机器的数据目录正由另一份安装的后台服务使用（宿主的 daemon.rs）：命令不动它，以这个错误结束，由 `main` 说明。
#[derive(Debug)]
pub(crate) struct Occupied(pub(crate) host::Occupant);

impl std::fmt::Display for Occupied {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "another installation ({}) serves this data directory",
            self.0.executable
        )
    }
}

impl std::error::Error for Occupied {}

/// 连上宿主（没在跑就拉起，桌面安装包里是打开应用），不连生命周期通道。另一份安装占着数据目录时是 [`Occupied`]。
pub(crate) async fn connect(text: Text) -> anyhow::Result<(host::Endpoint, Client)> {
    let launched = match desktop::current() {
        // 说在 stderr 上：stdout 可能接着管道（`ftai run`、`ftai app`）
        Some(desktop) => desktop::connect(desktop, || eprintln!("{}", text.opening_app())).await?,
        None => host::launch(false).await?,
    };
    match launched {
        host::Launched::Ready(endpoint) => {
            let client = Client::connect(&endpoint).await?;
            Ok((endpoint, client))
        }
        host::Launched::Occupied(occupant) => Err(Occupied(occupant).into()),
    }
}

/// 只连已在跑的宿主，不拉起（宿主的 `--find`）：查状态不该把没在跑的服务拉起来再报「在运行」。没在跑时为 None，另一份安装的
/// 后台服务占着数据目录时是 [`Occupied`]。
async fn connect_running() -> anyhow::Result<Option<(host::Endpoint, Client)>> {
    match host::find().await? {
        None => Ok(None),
        Some(host::Launched::Ready(endpoint)) => {
            let client = Client::connect(&endpoint).await?;
            Ok(Some((endpoint, client)))
        }
        Some(host::Launched::Occupied(occupant)) => Err(Occupied(occupant).into()),
    }
}

/// `ftai setup` 连宿主：另一份安装的后台服务占着数据目录时问用户要不要改用这一份。
async fn connect_for_setup<U: Ui>(text: Text, ui: &mut U) -> anyhow::Result<Option<Client>> {
    // 桌面端的数据目录不在命令行里换手：另一份开着时说明是谁，由用户退出它
    if desktop::current().is_some() {
        return Ok(Some(connect(text).await?.1));
    }
    let occupant = match host::launch(false).await? {
        host::Launched::Ready(endpoint) => return Ok(Some(Client::connect(&endpoint).await?)),
        host::Launched::Occupied(occupant) => occupant,
    };
    ui.prompt(Some(Prompt::Takeover {
        executable: occupant.executable.clone(),
        version: occupant.version.clone(),
    }));
    let answer = ui.next().await;
    ui.prompt(None);
    if answer != UiEvent::Answer(Answer::Choice(0)) {
        ui.note(Note::TakeoverDeclined);
        return Ok(None);
    }
    let _ = tokio::task::spawn_blocking(autostart::stop).await;
    match host::launch(true).await? {
        host::Launched::Ready(endpoint) => Ok(Some(Client::connect(&endpoint).await?)),
        host::Launched::Occupied(occupant) => Err(Occupied(occupant).into()),
    }
}

/// Ctrl-C，或被要求结束（SIGTERM：systemd 停服务）。登记之后任何时候都能等到。
pub(crate) fn interruption() -> watch::Receiver<bool> {
    let (interrupted, interruption) = watch::channel(false);
    tokio::spawn(async move {
        #[cfg(unix)]
        {
            use tokio::signal::unix::{SignalKind, signal};
            let mut terminate = signal(SignalKind::terminate()).expect("signal handler");
            tokio::select! {
                _ = tokio::signal::ctrl_c() => {}
                _ = terminate.recv() => {}
            }
        }
        #[cfg(not(unix))]
        {
            let _ = tokio::signal::ctrl_c().await;
        }
        let _ = interrupted.send(true);
    });
    interruption
}

pub(crate) async fn interrupted(interruption: &mut watch::Receiver<bool>) {
    let _ = interruption.wait_for(|interrupted| *interrupted).await;
}

// ── 交互命令 ──────────────────────────────────────────────────────────────

/// 交互命令的界面：能用行内界面时用它，否则纯文本（不在终端里、`TERM=dumb`、太窄或太矮）。
enum AnyUi {
    Tui(tui::Tui),
    Plain(plain::Plain),
}

impl AnyUi {
    fn open(lang: Lang, text: Text, screen: Screen) -> AnyUi {
        let interruption = interruption();
        if tui::available(screen)
            && let Ok(tui) = tui::Tui::open(lang, screen, interruption.clone())
        {
            return AnyUi::Tui(tui);
        }
        AnyUi::Plain(plain::Plain::new(text, interruption))
    }
}

impl Ui for AnyUi {
    fn lang(&self) -> Lang {
        match self {
            AnyUi::Tui(ui) => ui.lang(),
            AnyUi::Plain(ui) => ui.lang(),
        }
    }

    fn note(&mut self, note: Note) {
        match self {
            AnyUi::Tui(ui) => ui.note(note),
            AnyUi::Plain(ui) => ui.note(note),
        }
    }

    fn prompt(&mut self, prompt: Option<Prompt>) {
        match self {
            AnyUi::Tui(ui) => ui.prompt(prompt),
            AnyUi::Plain(ui) => ui.prompt(prompt),
        }
    }

    fn interactive(&self) -> bool {
        match self {
            AnyUi::Tui(ui) => ui.interactive(),
            AnyUi::Plain(ui) => ui.interactive(),
        }
    }

    fn live(&self) -> bool {
        match self {
            AnyUi::Tui(ui) => ui.live(),
            AnyUi::Plain(ui) => ui.live(),
        }
    }

    async fn next(&mut self) -> UiEvent {
        match self {
            AnyUi::Tui(ui) => ui.next().await,
            AnyUi::Plain(ui) => ui.next().await,
        }
    }
}

/// 在行内界面里选语言并存下；默认选中 `default`，按 Esc 取默认。界面打不开时为 `Ok(None)`，Ctrl-C 时为 Err（以 130 退出）。
async fn choose_language(default: Lang) -> Result<Option<Lang>, ExitCode> {
    let Ok(mut ui) = tui::Tui::open(default, Screen::Language, interruption()) else {
        return Ok(None);
    };
    ui.prompt(Some(Prompt::Language { default }));
    let answer = ui.next().await;
    ui.prompt(None);
    let lang = match answer {
        UiEvent::Answer(Answer::Choice(1)) => Lang::En,
        UiEvent::Answer(Answer::Choice(_)) => Lang::Zh,
        UiEvent::Ended | UiEvent::Answer(Answer::Text(_)) => default,
        UiEvent::Interrupted => return Err(ExitCode::from(flow::INTERRUPTED)),
    };
    // 存不下（数据目录写不了）不挡着命令：下次再问
    let _ = prefs::set_language(lang);
    ui.note(Note::LanguageSaved(lang));
    Ok(Some(lang))
}

/// `ftai setup`：要在终端里运行，登录码要看、配对的数字可能要输入（flow/setup.rs）。
async fn setup(lang: Lang, text: Text, join: Option<&str>) -> anyhow::Result<ExitCode> {
    anyhow::ensure!(
        std::io::stdin().is_terminal(),
        "{}",
        text.setup_needs_terminal()
    );
    let mut ui = AnyUi::open(lang, text, Screen::Setup);
    let Some(client) = connect_for_setup(text, &mut ui).await? else {
        return Ok(ExitCode::FAILURE);
    };
    let result = flow::setup::setup(&mut ui, &client, join).await;
    aborted_on_error(&mut ui, result)
}

/// 流程出错结束时，先让界面把进行中的步骤画成失败（不停在转圈），原因由 `main` 随后说明。
fn aborted_on_error<T>(ui: &mut AnyUi, result: anyhow::Result<T>) -> anyhow::Result<T> {
    if result.is_err() {
        ui.note(Note::Aborted);
    }
    result
}

async fn login(lang: Lang, text: Text) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    let mut ui = AnyUi::open(lang, text, Screen::Login);
    let result = login_steps(&mut ui, &client).await;
    aborted_on_error(&mut ui, result)
}

/// `ftai login` 的两步：登录、可选的宿主附加凭据。
async fn login_steps(ui: &mut AnyUi, client: &Client) -> anyhow::Result<ExitCode> {
    ui.note(Note::Steps(vec![Step::SignIn, Step::Key]));
    let _account = match account::signed_in(ui, client, Entry::Login, None).await? {
        Ok(account) => account,
        Err(code) => return Ok(code),
    };
    let code = match account::ensure_account_credential(ui, client, Entry::Login).await? {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => code,
    };
    if let Some((state, install)) = remote::sandbox(client).await {
        ui.note(Note::Sandbox(state, install));
    }
    Ok(code)
}

/// 会断开或撤掉东西的命令先确认：带 `--yes` 不问；终端里问一句，默认不做；不在终端里又没带 `--yes` 时不做，以 2 退出。
async fn confirmed(text: Text, yes: bool, question: &str, command: &str) -> Result<(), ExitCode> {
    use std::io::Write as _;
    if yes {
        return Ok(());
    }
    let mut input = input::Input::new();
    if !input.interactive() {
        eprintln!("{}", text.needs_yes(command));
        return Err(ExitCode::from(run::BAD_ARGS));
    }
    loop {
        print!("{question} [y/N] ");
        let _ = std::io::stdout().flush();
        let Some(line) = input.read().await else {
            say!();
            return Err(ExitCode::FAILURE);
        };
        match plain::yes_no(&line, false) {
            Some(true) => return Ok(()),
            Some(false) => {
                say!("{}", text.cancelled());
                return Err(ExitCode::FAILURE);
            }
            None => continue,
        }
    }
}

async fn logout(text: Text, yes: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    // 没登录时没有要确认的
    let account = flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null)).await?;
    if let Some(name) = flow::signed_in_name(&account)
        && let Err(code) = confirmed(text, yes, &text.logout_question(&name), "ftai logout").await
    {
        return Ok(code);
    }
    client.call("ftaiAccount.signOut", Value::Null).await?;
    say!("{}", text.signed_out());
    Ok(ExitCode::SUCCESS)
}

// ── 状态 ──────────────────────────────────────────────────────────────────

/// 后台服务、账号、远程控制、命令沙箱与开机自启。只连不拉起：没在跑时以 1 退出，并在底部给出下一步命令。
async fn status(text: Text) -> anyhow::Result<ExitCode> {
    let s = text.style();
    let lang = text.lang();
    let Some((endpoint, client)) = connect_running().await? else {
        let mut rows: Vec<(String, Tone, String)> = vec![(
            text.service().into(),
            Tone::Bad,
            pick(lang, "未运行", "not running").into(),
        )];
        if cfg!(target_os = "linux")
            && let Ok(state) = tokio::task::spawn_blocking(autostart::state).await
        {
            let (tone, detail) = format_autostart_compact(lang, &state);
            rows.push((pick(lang, "开机自启", "Autostart").into(), tone, detail));
        }
        let mut actions = vec![(
            if text.desktop() {
                pick(lang, "打开 FtAi Desktop", "Open FtAi Desktop").into()
            } else {
                pick(lang, "启动后台服务", "Start the service").into()
            },
            "ftai start".into(),
        )];
        if !text.desktop() {
            actions.push((
                pick(lang, "首次配置远程控制", "First-time setup").into(),
                "ftai setup".into(),
            ));
        }
        say!("{}", render_status_card(text, None, &rows, &actions));
        return Ok(ExitCode::FAILURE);
    };

    let mut rows: Vec<(String, Tone, String)> = Vec::new();
    let mut actions: Vec<(String, String)> = Vec::new();
    let mut alert = None;

    // 1. 后台服务
    let host = client.call("host.status", Value::Null).await?;
    let tier = host["tier"].as_str().unwrap_or_default();
    let (svc_tone, svc_detail) = match (lang, tier) {
        (Lang::Zh, "attended") => (Tone::Good, format!("运行中 (PID {})", endpoint.pid)),
        (Lang::Zh, "draining") => (
            Tone::Warn,
            format!("正在收尾，等待当前任务完成 (PID {})", endpoint.pid),
        ),
        (Lang::Zh, "idle") => (Tone::Good, format!("空闲 (PID {})", endpoint.pid)),
        (Lang::En, "attended") => (Tone::Good, format!("running (PID {})", endpoint.pid)),
        (Lang::En, "draining") => (
            Tone::Warn,
            format!("finishing active turns (PID {})", endpoint.pid),
        ),
        (Lang::En, "idle") => (Tone::Good, format!("idle (PID {})", endpoint.pid)),
        (_, other) => (Tone::Good, format!("{other} (PID {})", endpoint.pid)),
    };
    rows.push((text.service().into(), svc_tone, svc_detail));

    // 2. 当前账号与扩展状态行
    match flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null)).await {
        Ok(account) => match flow::signed_in_name(&account) {
            Some(name) if flow::sign_in_is_stale(&account) => rows.push((
                pick(lang, "当前账号", "Account").into(),
                Tone::Warn,
                match lang {
                    Lang::Zh => format!("{}（暂时无法连接账号服务）", s.bold(&name)),
                    Lang::En => format!("{} (account service unavailable)", s.bold(&name)),
                },
            )),
            Some(name) => rows.push((
                pick(lang, "当前账号", "Account").into(),
                Tone::Good,
                s.bold(&name),
            )),
            None => {
                rows.push((
                    pick(lang, "当前账号", "Account").into(),
                    Tone::Warn,
                    pick(lang, "未登录", "not signed in").into(),
                ));
                actions.push((
                    pick(lang, "登录 FtAi 账号", "Sign in to your account").into(),
                    "ftai login".into(),
                ));
            }
        },
        Err(error) => {
            let reason = match error.downcast_ref::<CallError>() {
                Some(error) => explain(text, error),
                None => format!("{error:#}"),
            };
            rows.push((
                pick(lang, "当前账号", "Account").into(),
                Tone::Warn,
                format!("{} ({reason})", pick(lang, "获取失败", "unavailable")),
            ));
        }
    }

    if let Ok(mut lines) = client
        .call(
            "ftaiAccount.statusLines",
            json!({ "lang": account::lang_code(lang) }),
        )
        .await
        && let Some(items) = lines.as_array_mut()
    {
        for item in items {
            let (tone, detail) = match item.get_mut("error") {
                Some(error) if error.is_object() => {
                    (Tone::Warn, explain(text, &CallError::remote(error)))
                }
                _ => (
                    Tone::Good,
                    item["detail"].as_str().unwrap_or_default().to_owned(),
                ),
            };
            if let Some(label) = item["label"].as_str() {
                rows.push((label.to_owned(), tone, detail));
            }
        }
    }

    // 3. 远程控制（将开关、连接状态与已配对设备数汇总为清晰的一行）
    match remote::state(&client).await {
        Ok(rc) => {
            alert = pairing_alert(text, &rc);
            let enabled = rc["enabled"].as_bool().unwrap_or_default();
            let pairing_req = rc["pairing"].as_str() != Some(PAIRING_NONE);
            let conn = rc["connection"].as_str().unwrap_or_default();
            let count = rc["trustedDevices"].as_array().map_or(0, Vec::len);
            if !enabled {
                rows.push((
                    pick(lang, "远程控制", "Remote control").into(),
                    Tone::Dim,
                    pick(lang, "未开启", "off").into(),
                ));
            } else {
                let mode = match (lang, pairing_req) {
                    (Lang::Zh, true) => "新设备需确认",
                    (Lang::Zh, false) => "同账号免确认",
                    (Lang::En, true) => "pairing required",
                    (Lang::En, false) => "same-account auto",
                };
                let (tone, detail) = match conn {
                    "connected" => (
                        Tone::Good,
                        match lang {
                            Lang::Zh => format!("已连接（{count} 台已配对设备，{mode}）"),
                            Lang::En => format!("connected ({count} paired, {mode})"),
                        },
                    ),
                    "connecting" => (
                        Tone::Warn,
                        match lang {
                            Lang::Zh => format!("连接中（{count} 台已配对设备）"),
                            Lang::En => format!("connecting ({count} paired)"),
                        },
                    ),
                    "replaced" => (
                        Tone::Warn,
                        pick(
                            lang,
                            "连接被同一设备的另一实例占用",
                            "held by another instance of this device",
                        )
                        .into(),
                    ),
                    "paused" => (Tone::Warn, text.remote_paused().into()),
                    _ => (
                        Tone::Bad,
                        pick(lang, "未连接（将自动重试）", "disconnected (retrying)").into(),
                    ),
                };
                rows.push((
                    pick(lang, "远程控制", "Remote control").into(),
                    tone,
                    detail,
                ));
            }
        }
        Err(error) => rows.push((
            pick(lang, "远程控制", "Remote control").into(),
            Tone::Warn,
            explain(text, &error),
        )),
    }

    // 4. Linux 开机自启
    if cfg!(target_os = "linux")
        && let Ok(state) = tokio::task::spawn_blocking(autostart::state).await
    {
        let (tone, detail) = format_autostart_compact(lang, &state);
        if let autostart::State::On {
            linger: Some(cmd), ..
        } = &state
        {
            actions.push((
                pick(
                    lang,
                    "开启开机自启后台驻留",
                    "Enable linger so autostart works without login",
                )
                .into(),
                cmd.clone(),
            ));
        } else if matches!(state, autostart::State::On { running: false, .. }) {
            actions.push((
                pick(lang, "重启后台服务", "Restart the background service").into(),
                "ftai restart".into(),
            ));
        }
        rows.push((pick(lang, "开机自启", "Autostart").into(), tone, detail));
    }

    // 5. 命令沙箱（仅在状态异常或 Linux 上展示，避免无关信息刷屏）
    let sandbox = host["commandSandbox"].as_str().unwrap_or_default();
    match sandbox {
        "ready" => rows.push((
            pick(lang, "命令沙箱", "Command sandbox").into(),
            Tone::Good,
            pick(lang, "已启用", "enabled").into(),
        )),
        "missing" | "unusable" => {
            rows.push((
                pick(lang, "命令沙箱", "Command sandbox").into(),
                Tone::Warn,
                pick(
                    lang,
                    "未启用（远程执行命令前需手动确认）",
                    "not enabled (remote commands require confirmation)",
                )
                .into(),
            ));
            actions.push((
                pick(
                    lang,
                    "查看沙箱安装与完整环境诊断",
                    "View sandbox setup and full diagnostics",
                )
                .into(),
                "ftai doctor".into(),
            ));
        }
        _ => {}
    }

    say!(
        "{}",
        render_status_card(text, alert.as_deref(), &rows, &actions)
    );
    Ok(ExitCode::SUCCESS)
}

/// 此刻有设备在等这台机器确认配对时的提醒（[`Text::pairing_alert`]）：配对请求只等两分钟，用户查状态时多半就是在找从哪里输码。
fn pairing_alert(text: Text, remote: &Value) -> Option<String> {
    let now = now();
    text.pairing_alert(&flow::pairing_requests(remote, now), now)
}

/// 此刻的毫秒时间戳。
fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn format_autostart_compact(lang: Lang, state: &autostart::State) -> (Tone, String) {
    match (lang, state) {
        (Lang::Zh, autostart::State::Unsupported) => (Tone::Dim, "当前环境不支持".into()),
        (Lang::En, autostart::State::Unsupported) => (Tone::Dim, "not supported".into()),
        (Lang::Zh, autostart::State::Off) => (Tone::Dim, "未开启".into()),
        (Lang::En, autostart::State::Off) => (Tone::Dim, "off".into()),
        (Lang::Zh, autostart::State::On { running: false, .. }) => {
            (Tone::Warn, "已配置，但服务当前未运行".into())
        }
        (Lang::En, autostart::State::On { running: false, .. }) => {
            (Tone::Warn, "configured, service not running".into())
        }
        (
            Lang::Zh,
            autostart::State::On {
                linger: Some(_), ..
            },
        ) => (Tone::Warn, "已配置，但重启无人登录时不会自动启动".into()),
        (
            Lang::En,
            autostart::State::On {
                linger: Some(_), ..
            },
        ) => (Tone::Warn, "configured, needs linger for reboot".into()),
        (Lang::Zh, autostart::State::On { .. }) => (Tone::Good, "已启用".into()),
        (Lang::En, autostart::State::On { .. }) => (Tone::Good, "enabled".into()),
    }
}

fn render_status_card(
    text: Text,
    alert: Option<&str>,
    rows: &[(String, Tone, String)],
    actions: &[(String, String)],
) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = format!("{}\n\n", s.bold(pick(lang, "FtAi 状态", "FtAi Status")));
    help::push_alert(&mut out, alert);

    let label_col = rows
        .iter()
        .map(|(label, _, _)| display_width(label))
        .max()
        .unwrap_or(10)
        + 3;
    for (label, tone, detail) in rows {
        let gap = " ".repeat(label_col.saturating_sub(display_width(label)).max(2));
        let mark = match tone {
            Tone::Good => s.good("✓"),
            Tone::Warn => s.warn("!"),
            Tone::Bad => s.bad("✗"),
            Tone::Dim => s.dim("–"),
        };
        out += &format!("  {}{gap}{mark} {detail}\n", s.bold(label));
    }

    if !actions.is_empty() {
        out += &format!("\n{}:\n", s.bold(pick(lang, "建议操作", "Next steps")));
        for (idx, (title, cmd)) in actions.iter().enumerate() {
            out += &format!("  {}. {}:  {}\n", idx + 1, title, s.accent(cmd));
        }
    }

    out.trim_end().to_owned()
}

/// 远程控制的开关、连接与已配对的设备数；能设置开机自动运行的机器上加一行它的情况。
async fn say_remote_control(text: Text, remote: &Value) {
    say!("{}", text.remote_control(&switch_of(text, remote)));
    say!(
        "{}",
        text.connection(remote["connection"].as_str().unwrap_or_default())
    );
    say!(
        "{}",
        text.paired_count(remote["trustedDevices"].as_array().map_or(0, Vec::len))
    );
    say_autostart(text).await;
}

/// 开机自动运行的一行，只在 Linux 上说（别的平台没有这件事）。
async fn say_autostart(text: Text) {
    if !cfg!(target_os = "linux") {
        return;
    }
    if let Ok(state) = tokio::task::spawn_blocking(autostart::state).await {
        say!("{}", text.autostart(&state));
    }
}

/// 状态里开关与配对方式的说法。
fn switch_of(text: Text, remote: &Value) -> String {
    text.switch(
        remote["enabled"].as_bool().unwrap_or_default(),
        remote["pairing"].as_str() != Some(PAIRING_NONE),
    )
}

// ── 远程控制 ──────────────────────────────────────────────────────────────

async fn turn_on(
    lang: Lang,
    text: Text,
    pairing: Option<&'static str>,
    autostart: bool,
) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    let mut ui = AnyUi::open(lang, text, Screen::TurnOn);
    let result = remote::turn_on(&mut ui, &client, pairing, autostart).await;
    aborted_on_error(&mut ui, result)
}

async fn turn_off(text: Text, yes: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    if let Err(code) = confirmed(text, yes, &text.turn_off_question(), "ftai remote off").await {
        return Ok(code);
    }
    client
        .call("ftaiRemoteControl.turnOff", Value::Null)
        .await?;
    say!("{}", text.turned_off());
    match tokio::task::spawn_blocking(autostart::disable).await {
        Ok(Ok(true)) => say!("{}", text.autostart_removed()),
        Ok(Ok(false)) => {}
        Ok(Err(error)) => say!("{}", text.autostart_remove_failed(&format!("{error:#}"))),
        Err(error) => say!("{}", text.autostart_remove_failed(&error.to_string())),
    }
    Ok(ExitCode::SUCCESS)
}

/// 同 `status`，只连不拉起。
async fn remote_status(text: Text) -> anyhow::Result<ExitCode> {
    let Some((_, client)) = connect_running().await? else {
        say!("{}", text.host_not_running());
        say_autostart(text).await;
        return Ok(ExitCode::FAILURE);
    };
    let state = remote::state(&client).await?;
    if let Some(alert) = pairing_alert(text, &state) {
        say!("{alert}\n");
    }
    say_remote_control(text, &state).await;
    Ok(ExitCode::SUCCESS)
}

/// 确认新设备的配对。带验证码时核对完就结束，不在终端里也能用；否则在终端里等配对请求（flow/remote.rs）。
async fn pair(lang: Lang, text: Text, args: PairArgs) -> anyhow::Result<ExitCode> {
    let PairArgs { code, watch } = args;
    anyhow::ensure!(
        std::io::stdin().is_terminal() || (code.is_some() && !watch),
        "{}",
        text.pair_needs_terminal()
    );
    let (_, client) = connect(text).await?;
    let Some(code) = code else {
        let mut ui = AnyUi::open(lang, text, Screen::Pair);
        return remote::pair(&mut ui, &client, watch).await;
    };
    let requests = flow::pairing_requests(&remote::state(&client).await?, now());
    // 只有要选设备、或之后还要等下一台时才需要输入
    let mut ui = if requests.len() > 1 || watch {
        AnyUi::open(lang, text, Screen::Pair)
    } else {
        AnyUi::Plain(plain::Plain::output_only(text, interruption()))
    };
    let done = remote::pair_with_code(&mut ui, &client, &requests, &code).await?;
    if !watch || done == ExitCode::from(flow::INTERRUPTED) {
        return Ok(done);
    }
    remote::pair(&mut ui, &client, watch).await
}

/// 已配对的设备：行内界面里是可以选中移除的列表，纯文本里逐行列出编号与设备名。
async fn devices(lang: Lang, text: Text) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    if tui::available(Screen::Devices) {
        let mut ui = AnyUi::open(lang, text, Screen::Devices);
        remote::manage_devices(&mut ui, &client, false).await?;
        return Ok(ExitCode::SUCCESS);
    }
    let state = remote::state(&client).await?;
    let devices = flow::entries(&state["trustedDevices"], "deviceId");
    if devices.is_empty() {
        say!("{}", text.no_devices());
    }
    for (id, name) in devices {
        say!("{}", text.device(id, name));
    }
    Ok(ExitCode::SUCCESS)
}

/// `revoke` 不带编号：在行内界面里从列表选一台；纯文本里要给编号。
async fn pick_and_revoke(lang: Lang, text: Text) -> anyhow::Result<ExitCode> {
    if !tui::available(Screen::Devices) {
        eprintln!("{}", text.revoke_needs_id());
        return Ok(ExitCode::from(run::BAD_ARGS));
    }
    let (_, client) = connect(text).await?;
    let mut ui = AnyUi::open(lang, text, Screen::Devices);
    remote::manage_devices(&mut ui, &client, true).await?;
    Ok(ExitCode::SUCCESS)
}

/// 移除一台已配对的设备：编号不在已配对的设备里时报错、以 1 退出。
async fn revoke(text: Text, id: &str, yes: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    let state = remote::state(&client).await?;
    let Some((_, name)) = flow::entries(&state["trustedDevices"], "deviceId")
        .into_iter()
        .find(|(entry, _)| *entry == id)
    else {
        eprintln!("{}", text.unknown_device(id));
        return Ok(ExitCode::FAILURE);
    };
    let name = if name.is_empty() { id } else { name };
    let command = format!("ftai remote revoke {id}");
    if let Err(code) = confirmed(text, yes, &text.revoke_question(name), &command).await {
        return Ok(code);
    }
    client
        .call("ftaiRemoteControl.revokeDevice", json!({ "deviceId": id }))
        .await?;
    say!("{}", text.revoked(name));
    Ok(ExitCode::SUCCESS)
}

/// 入口码是小程序码图片的 data URL，终端里显示不了，存成文件。
async fn qr(text: Text, file: &Path) -> anyhow::Result<ExitCode> {
    let (_, client) = connect(text).await?;
    let code = client
        .call("ftaiRemoteControl.entryCode", Value::Null)
        .await?;
    let image = code
        .as_str()
        .and_then(|url| url.split_once(";base64,"))
        .and_then(|(_, data)| base64::engine::general_purpose::STANDARD.decode(data).ok())
        .ok_or_else(|| anyhow::anyhow!("the entry code is not an image"))?;
    std::fs::write(file, image)?;
    say!("{}", text.qr_saved(file));
    Ok(ExitCode::SUCCESS)
}

// ── 语言 ──────────────────────────────────────────────────────────────────

/// `ftai language [zh|en|zh-CN|en-US]`：给了语言就存下；没给时在行内界面里选，纯文本里说当前语言。
async fn language(lang: Lang, style: Style, value: Option<&str>) -> anyhow::Result<ExitCode> {
    let chosen = match value.and_then(Lang::parse) {
        Some(chosen) => {
            prefs::set_language(chosen)?;
            chosen
        }
        None if tui::available(Screen::Language) => match choose_language(lang).await {
            Ok(Some(_)) => return Ok(ExitCode::SUCCESS),
            Ok(None) => {
                say!("{}", text_of(lang, style).language_current(lang));
                return Ok(ExitCode::SUCCESS);
            }
            Err(code) => return Ok(code),
        },
        None => {
            say!("{}", text_of(lang, style).language_current(lang));
            return Ok(ExitCode::SUCCESS);
        }
    };
    say!("{}", text_of(chosen, style).language_saved(chosen));
    Ok(ExitCode::SUCCESS)
}

// ── 常驻（systemd 入口） ──────────────────────────────────────────────────

/// 让后台服务一直在跑，直到 Ctrl-C 或 SIGTERM（systemd 停服务）。
async fn serve(text: Text) -> anyhow::Result<ExitCode> {
    if desktop::current().is_some() {
        eprintln!("{}", text.serve_not_for_desktop());
        return Ok(ExitCode::FAILURE);
    }
    let mut interruption = interruption();
    loop {
        let lost = tokio::select! {
            () = interrupted(&mut interruption) => return Ok(ExitCode::SUCCESS),
            served = keep_host(text) => match served {
                Ok(()) => text.disconnected(),
                Err(error) if error.is::<Occupied>() => {
                    if let Some(Occupied(occupant)) = error.downcast_ref::<Occupied>() {
                        eprintln!(
                            "{}",
                            text.serve_standing_down(
                                &occupant.executable,
                                occupant.version.as_deref()
                            )
                        );
                    }
                    return Ok(ExitCode::FAILURE);
                }
                Err(error) => match error.downcast_ref::<CallError>() {
                    Some(error) => explain(text, error),
                    None => format!("{error:#}"),
                },
            },
        };
        eprintln!("{}", text.host_lost(&lost));
        tokio::select! {
            () = interrupted(&mut interruption) => return Ok(ExitCode::SUCCESS),
            () = tokio::time::sleep(RELAUNCH_DELAY) => {}
        }
    }
}

/// 拉起宿主（已在跑就连上），连着宿主协议直到它不在了。
async fn keep_host(text: Text) -> anyhow::Result<()> {
    let (endpoint, client) = connect(text).await?;
    say!("{}", text.serving(endpoint.pid));
    let mut account = client.subscribe("ftaiAccount.watch", Value::Null);
    while let Some(state) = account.next().await {
        state?;
    }
    Ok(())
}

fn pick(lang: Lang, zh: &'static str, en: &'static str) -> &'static str {
    match lang {
        Lang::Zh => zh,
        Lang::En => en,
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;
    use crate::complete::{CompletionArgs, Shell};
    use crate::flow::{PAIRING_NONE, PAIRING_REQUIRED};

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    #[test]
    fn global_lang_works_anywhere_before_double_dash() {
        for line in [
            "--lang en-US status",
            "status --lang en",
            "status --lang=zh",
            "remote on --lang zh-CN --autostart",
        ] {
            let parsed = cli::parse(&args(line)).unwrap_or_else(|e| panic!("{line}: {e:?}"));
            assert!(parsed.lang_override.is_some(), "{line}");
        }
        // `--` 之后的 `--lang` 不被当作全局参数消费
        let parsed = cli::parse(&args("app --profile od -- --lang fr --help")).unwrap();
        assert_eq!(parsed.lang_override, None);
        assert!(matches!(
            parsed.command,
            Command::App(a) if a.args == ["--lang", "fr", "--help"]
        ));
    }

    #[test]
    fn commands_aliases_and_backward_compatibility_parse() {
        assert!(matches!(
            cli::parse(&args("")).unwrap().command,
            Command::Bare
        ));
        assert!(matches!(
            cli::parse(&args("--help")).unwrap().command,
            Command::Help {
                command: None,
                all: false,
                ..
            }
        ));
        assert!(matches!(
            cli::parse(&args("--help-all")).unwrap().command,
            Command::Help {
                command: None,
                all: true,
                ..
            }
        ));
        assert!(matches!(
            cli::parse(&args("help remote on")).unwrap().command,
            Command::Help {
                command: Some("remote"),
                subcommand: Some("on"),
                ..
            }
        ));
        assert!(matches!(
            cli::parse(&args("remote-control on --help"))
                .unwrap()
                .command,
            Command::Help {
                command: Some("remote"),
                subcommand: Some("on"),
                ..
            }
        ));
        // 新命令与别名
        assert!(matches!(
            cli::parse(&args("st")).unwrap().command,
            Command::Status
        ));
        assert!(matches!(
            cli::parse(&args("doctor")).unwrap().command,
            Command::Doctor
        ));
        assert!(matches!(
            cli::parse(&args("start")).unwrap().command,
            Command::Start
        ));
        assert!(matches!(
            cli::parse(&args("restart")).unwrap().command,
            Command::Restart
        ));
        assert!(matches!(
            cli::parse(&args("models --json")).unwrap().command,
            Command::Models { json: true }
        ));
        assert!(matches!(
            cli::parse(&args("rc ls")).unwrap().command,
            Command::Remote(RemoteCommand::Devices)
        ));
        assert!(matches!(
            cli::parse(&args("remote-control revoke --yes abc")).unwrap().command,
            Command::Remote(RemoteCommand::Revoke { id: Some(id), yes: true }) if id == "abc"
        ));
        assert!(matches!(
            cli::parse(&args("remote on --pairing=none --autostart"))
                .unwrap()
                .command,
            Command::Remote(RemoteCommand::On {
                pairing: Some(PAIRING_NONE),
                autostart: true
            })
        ));
        assert!(matches!(
            cli::parse(&args("remote-control on --pairing required"))
                .unwrap()
                .command,
            Command::Remote(RemoteCommand::On {
                pairing: Some(PAIRING_REQUIRED),
                autostart: false
            })
        ));
        assert!(matches!(
            cli::parse(&args("remote qr out.png")).unwrap().command,
            Command::Remote(RemoteCommand::Qr(p)) if p == Path::new("out.png")
        ));
        assert!(matches!(
            cli::parse(&args("setup --join=abc_123")).unwrap().command,
            Command::Setup { join: Some(code) } if code == "abc_123"
        ));
        // 添加码以 `-` 开头时，两种写法都原样取到
        for line in ["setup --join -p8_a-b", "setup --join=-p8_a-b"] {
            assert!(matches!(
                cli::parse(&args(line)).unwrap().command,
                Command::Setup { join: Some(code) } if code == "-p8_a-b"
            ));
        }
        assert!(matches!(
            cli::parse(&args("lang zh")).unwrap().command,
            Command::Language(Some(v)) if v == "zh"
        ));
        assert!(matches!(
            cli::parse(&args("completion install --shell zsh"))
                .unwrap()
                .command,
            Command::Completion(CompletionArgs::Install {
                shell: Some(Shell::Zsh),
                ..
            })
        ));
        assert!(matches!(
            cli::parse(&args("completion fish")).unwrap().command,
            Command::Completion(CompletionArgs::Script(Shell::Fish))
        ));
        // `ftai run` 可以省略 `--provider` 与 `--model`
        assert!(matches!(
            cli::parse(&args("run hello world")).unwrap().command,
            Command::Run(r) if r.provider.is_none() && r.model.is_none() && r.task == ["hello", "world"]
        ));
        assert!(matches!(
            cli::parse(&args("run -m flash -- --help")).unwrap().command,
            Command::Run(r) if r.model.as_deref() == Some("flash") && r.task == ["--help"]
        ));
        // 隐藏的高级命令保持兼容
        assert!(matches!(
            cli::parse(&args("serve")).unwrap().command,
            Command::Serve
        ));
        assert!(matches!(
            cli::parse(&args("version")).unwrap().command,
            Command::Version
        ));
        assert!(matches!(
            cli::parse(&args("-V")).unwrap().command,
            Command::Version
        ));
        assert!(matches!(
            cli::parse(&args("plugin --profile od list"))
                .unwrap()
                .command,
            Command::Plugin(_)
        ));
    }

    /// `ftai pair` 与 `ftai remote pair` 是同一条命令；验证码中间可以有空格，不是 6 位数字时当场报错。
    #[test]
    fn pair_takes_a_code_with_spaces_or_waits() {
        let parsed = |line: &str| cli::parse(&args(line)).map(|parsed| parsed.command);
        for (line, code, watch) in [
            ("pair", None, false),
            ("pair --watch", None, true),
            ("pair 836587", Some("836587"), false),
            ("pair 836 587", Some("836587"), false),
            ("pair 836587 --watch", Some("836587"), true),
            ("pair --watch 836 587", Some("836587"), true),
            ("remote pair", None, false),
            ("rc pair 836 587", Some("836587"), false),
            ("remote-control pair --watch", None, true),
        ] {
            assert!(
                matches!(
                    parsed(line),
                    Ok(Command::Pair(ref given))
                        if given.code.as_deref() == code && given.watch == watch
                ),
                "{line}"
            );
        }
        // 整个用引号括起来的
        assert!(matches!(
            cli::parse(&["pair".to_owned(), "836 587".to_owned()]).unwrap().command,
            Command::Pair(PairArgs { code: Some(code), .. }) if code == "836587"
        ));
        for line in ["pair 12345", "pair 8365870", "remote pair 83a587"] {
            assert!(
                matches!(
                    cli::parse(&args(line)),
                    Err(cli::ParseFailure {
                        kind: cli::FailureKind::BadPairingCode(_),
                        ..
                    })
                ),
                "{line}"
            );
        }
        // 带验证码的一步命令不进行内界面，也就不会先问语言
        assert_eq!(parsed("pair").unwrap().screen(), Some(Screen::Pair));
        assert_eq!(parsed("pair 836587").unwrap().screen(), None);
    }

    /// 有设备在等确认时，`ftai` 与 `ftai status` 最上面给出设备名、剩余时间与要运行的命令；没有或都过期了时不出现。
    #[test]
    fn pending_pairings_are_shown_first() {
        let state = json!({ "pairingRequests": [
            { "requestId": "r1", "deviceId": "d1", "deviceName": "MacBook-A", "expiresAt": 92_000 },
            { "requestId": "r2", "deviceId": "d2", "deviceName": "MacBook-B", "expiresAt": 5_000 },
        ] });
        let alert_at =
            |text: Text, now| text.pairing_alert(&flow::pairing_requests(&state, now), now);
        let rows = [("ROW".to_owned(), Tone::Good, "detail".to_owned())];
        for lang in [Lang::Zh, Lang::En] {
            let text = Text::new(lang, Style::PLAIN);
            let alert = alert_at(text, 0).unwrap();
            for part in ["MacBook-A", "92", "MacBook-B", "ftai pair"] {
                assert!(alert.contains(part), "{alert}");
            }
            // 过期的不提
            let alert = alert_at(text, 6_000).unwrap();
            assert!(!alert.contains("MacBook-B"), "{alert}");
            assert_eq!(alert_at(text, 92_000), None);
            assert_eq!(text.pairing_alert(&[], 0), None);

            let card = render_status_card(text, Some(&alert), &rows, &[]);
            assert!(card.find("MacBook-A") < card.find("ROW"), "{card}");
            let guide = help::render_bare_guide(text, Some(&alert), &["ROW".to_owned()], false);
            assert!(guide.find("MacBook-A") < guide.find("ROW"), "{guide}");
        }
    }

    #[test]
    fn telemetry_disable_is_noninteractive_and_never_enables_collection() {
        let command = cli::parse(&args("telemetry disable")).unwrap().command;
        assert!(matches!(command, Command::DisableTelemetry));
        assert!(command.screen().is_none());
        let parsed = cli::parse(&args("telemetry --lang en disable")).unwrap();
        assert_eq!(parsed.lang_override, Some(Lang::En));
        assert!(matches!(parsed.command, Command::DisableTelemetry));
        for line in [
            "telemetry enable",
            "telemetry status",
            "telemetry disable extra",
            "telemetry disable --yes",
        ] {
            assert!(cli::parse(&args(line)).is_err(), "{line}");
        }
    }

    #[test]
    fn telemetry_help_never_changes_the_preference() {
        for line in ["telemetry", "telemetry --help", "help telemetry"] {
            assert!(matches!(
                cli::parse(&args(line)).unwrap().command,
                Command::Help {
                    command: Some("telemetry"),
                    subcommand: None,
                    ..
                }
            ));
        }
        for line in [
            "help telemetry disable",
            "telemetry disable -h",
            "telemetry disable --help --lang zh",
        ] {
            assert!(matches!(
                cli::parse(&args(line)).unwrap().command,
                Command::Help {
                    command: Some("telemetry"),
                    subcommand: Some("disable"),
                    ..
                }
            ));
        }
    }

    #[test]
    fn typos_produce_helpful_did_you_mean_suggestions() {
        let zh = Text::new(Lang::Zh, Style::PLAIN);
        let err = cli::parse(&args("statu")).unwrap_err().render(zh);
        assert!(err.contains("status"), "{err}");
        let err = cli::parse(&args("remote on --pairng none"))
            .unwrap_err()
            .render(zh);
        assert!(err.contains("--pairing"), "{err}");
    }
}
