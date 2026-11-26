//! 命令行工具 `ftai`：和宿主放在同一个目录里，命令行安装包（没有桌面端的机器）与桌面安装包里都有（docs/rust-host/cli.md）。
//! 它是宿主的又一个客户端（同桌面端主进程）：拉起同目录的宿主，经宿主协议调用，业务都在宿主里。
//!
//! - `login`、`logout`：设备登录。验证码显示在终端里，用户在任意设备的浏览器里确认；宿主自己轮询账号服务，令牌不经过这里。
//!   若宿主装配了账号扩展要求补充凭据，登录后（已登录时也是）按宿主返回的引导完成校验与填写。
//! - `setup [--join <添加码>]`：安装脚本装完后接着运行的一键设置（flow/setup.rs）：登录、开启远程控制并设置开机自动运行、
//!   配对；带桌面端给的添加码时，用户只在浏览器里确认一次。
//! - `status`：后台服务、登录与远程控制的状态。只连不拉起（宿主的 `--find`），没在跑时说没在跑、以 1 退出。
//! - `serve`：让后台服务一直在跑，给 systemd 之类的进程管理器用：没在跑就拉起，不在了（被停掉、升级时被替换）过 3 秒重新拉起。
//!   只连宿主协议、不连生命周期通道，宿主照常按有没有客户端定分级。另一份安装占着数据目录时以 1 退出。
//! - `remote-control on [--pairing required|none] [--autostart] | off | status`：远程控制的开关（与桌面端「功能与插件」那一行
//!   是同一份，宿主记着，见 ftai_ext::switch）与配对方式。命令行安装的宿主无人值守：开关开着、已登录就连，不要求有进程陪着。
//! - `remote-control pair`：在终端里确认新设备的配对，输入新设备上显示的验证码，按 Ctrl-C 结束。
//! - `remote-control devices | revoke [<id>] | qr <文件>`：已配对的设备，与手机扫码用的小程序码。
//! - `language [zh-CN|en-US]`：界面语言（prefs.rs）。
//! - `run`：跑一次任务后退出（run.rs）。
//! - `app --profile <名> [-- 参数]`：给外部应用拉起只装这个 profile 的插件的应用进程，stdio 接到插件（app.rs）。
//! - `plugin --profile <名> add <包> | remove <包名> | list`：管理 profile 的插件（plugin.rs）。
//! - `stop`：停掉后台服务（宿主的 `--stop`），设置了开机自动运行时先停那个服务。
//! - `completion bash|zsh`：输出 Tab 补全的脚本（[`completion`]），不连后台服务。
//!
//! 交互命令（`setup`、`login`、`remote-control on | pair | devices | revoke`、`language`）在终端里用行内界面（tui），不在终端里、
//! `TERM=dumb` 或终端太窄时照旧逐行输出纯文本（plain.rs）；流程两边共用（flow）。参数、退出码与 `--json` 输出不随界面变。
//!
//! 都不连生命周期通道：查状态、改设置不该让宿主以为有人在用而把后台活动都启动起来；`run` 跑着时经宿主协议的 `host.attend`
//! 让宿主照常运行。命令会拉起后台服务（没在跑时），结束后服务留在后台；查状态的命令不拉起。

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
mod autostart;
mod completion;
mod flow;
mod host;
mod input;
mod messages;
mod plain;
mod plugin;
mod prefs;
mod run;
mod style;
mod tui;
mod upgrade;

use std::io::{IsTerminal, Read};
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::time::Duration;

use base64::Engine;
use serde_json::{Value, json};
use tokio::sync::watch;

use completion::Shell;
use flow::account::{self, Entry};
use flow::{Answer, Note, PAIRING_NONE, PAIRING_REQUIRED, Prompt, Step, Ui, UiEvent, remote};
use host::{CallError, Client};
use messages::{Lang, Text};
use style::Style;
use tui::Screen;

/// 宿主不在了之后多久重新拉起。
const RELAUNCH_DELAY: Duration = Duration::from_secs(3);

enum Command {
    /// `join` 是桌面端给的添加码：不透明，原样交给宿主，不写进日志、不存盘。
    Setup {
        join: Option<String>,
    },
    Login,
    /// 会断开或撤掉东西的命令带 `yes`（`--yes`）时不问，见 {@link confirmed}。
    Logout {
        yes: bool,
    },
    Status,
    Serve,
    /// 开启。`pairing` 为 `None` 是没用 `--pairing` 指定；`autostart` 是用了 `--autostart`，不问就设置开机自动运行。
    TurnOn {
        pairing: Option<&'static str>,
        autostart: bool,
    },
    TurnOff {
        yes: bool,
    },
    RemoteStatus,
    Pair,
    Devices,
    /// 没给编号时在行内界面里从列表选（那里移除前另有确认）。
    Revoke {
        id: Option<String>,
        yes: bool,
    },
    Qr(PathBuf),
    /// 没给语言时在行内界面里选，或说当前的语言。
    Language(Option<String>),
    Run(run::RunArgs),
    App(app::AppArgs),
    Plugin(plugin::PluginArgs),
    Stop,
    Upgrade,
    Completion(Shell),
    Version,
    /// 没给命令时是顶层帮助，给了是那条命令的详细用法。
    Help(Option<&'static messages::Topic>),
}

impl Command {
    /// 会向用户要输入、用行内界面的命令，第一次在终端里运行时先问语言。
    fn screen(&self) -> Option<Screen> {
        Some(match self {
            Command::Setup { .. } => Screen::Setup,
            Command::Login => Screen::Login,
            Command::TurnOn { .. } => Screen::TurnOn,
            Command::Pair => Screen::Pair,
            Command::Devices | Command::Revoke { id: None, .. } => Screen::Devices,
            Command::Language(None) => Screen::Language,
            _ => return None,
        })
    }
}

/// 命令行不对。
enum Usage {
    /// 不认识的命令，原样带回。
    Unknown(String),
    /// 不认识的语言（`--lang` 或 `language` 的值）。
    Language(String),
    Run(run::BadArgs),
    App(app::BadArgs),
    Plugin(plugin::BadArgs),
}

fn parse(args: &[String]) -> Result<Command, Usage> {
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    // `ftai <命令> ... --help`：那条命令的详细用法。`--` 之后的是交给任务或插件的，不算
    if let [name, rest @ ..] = args.as_slice()
        && let Some(topic) = messages::topic(name)
        && rest
            .iter()
            .take_while(|arg| **arg != "--")
            .any(|arg| matches!(*arg, "--help" | "-h"))
    {
        return Ok(Command::Help(Some(topic)));
    }
    match args.as_slice() {
        ["run", rest @ ..] => run::parse(rest).map(Command::Run).map_err(Usage::Run),
        ["app", rest @ ..] => app::parse(rest).map(Command::App).map_err(Usage::App),
        ["plugin", rest @ ..] => plugin::parse(rest)
            .map(Command::Plugin)
            .map_err(Usage::Plugin),
        [] | ["help" | "--help" | "-h"] => Ok(Command::Help(None)),
        ["help", name] => messages::topic(name)
            .map(|topic| Command::Help(Some(topic)))
            .ok_or_else(|| Usage::Unknown((*name).to_owned())),
        // 只敲了带子命令的命令：给它的用法
        ["remote-control" | "completion"] => Ok(Command::Help(messages::topic(args[0]))),
        ["upgrade"] => Ok(Command::Upgrade),
        ["version" | "--version" | "-V"] => Ok(Command::Version),
        ["setup"] => Ok(Command::Setup { join: None }),
        ["setup", "--join", code] if !code.is_empty() => Ok(Command::Setup {
            join: Some((*code).to_owned()),
        }),
        ["login"] => Ok(Command::Login),
        ["logout", rest @ ..] => yes_option(rest)
            .map(|yes| Command::Logout { yes })
            .ok_or_else(|| Usage::Unknown(args.join(" "))),
        ["status"] => Ok(Command::Status),
        ["stop"] => Ok(Command::Stop),
        ["serve"] => Ok(Command::Serve),
        ["remote-control", "on", options @ ..] => {
            turn_on_options(options).ok_or_else(|| Usage::Unknown(args.join(" ")))
        }
        ["remote-control", "off", rest @ ..] => yes_option(rest)
            .map(|yes| Command::TurnOff { yes })
            .ok_or_else(|| Usage::Unknown(args.join(" "))),
        ["remote-control", "status"] => Ok(Command::RemoteStatus),
        ["remote-control", "pair"] => Ok(Command::Pair),
        ["remote-control", "devices"] => Ok(Command::Devices),
        ["remote-control", "revoke"] => Ok(Command::Revoke {
            id: None,
            yes: false,
        }),
        ["remote-control", "revoke", id, rest @ ..] if !id.starts_with('-') => yes_option(rest)
            .map(|yes| Command::Revoke {
                id: Some((*id).to_owned()),
                yes,
            })
            .ok_or_else(|| Usage::Unknown(args.join(" "))),
        ["remote-control", "qr", file] => Ok(Command::Qr(PathBuf::from(file))),
        ["language"] => Ok(Command::Language(None)),
        ["language", lang] => match Lang::parse(lang) {
            Some(_) => Ok(Command::Language(Some((*lang).to_owned()))),
            None => Err(Usage::Language((*lang).to_owned())),
        },
        ["completion", "bash"] => Ok(Command::Completion(Shell::Bash)),
        ["completion", "zsh"] => Ok(Command::Completion(Shell::Zsh)),
        _ => Err(Usage::Unknown(args.join(" "))),
    }
}

/// 命令后的 `--yes`（`-y`）：不问就做；没有其他选项。
fn yes_option(rest: &[&str]) -> Option<bool> {
    match rest {
        [] => Some(false),
        ["--yes" | "-y"] => Some(true),
        _ => None,
    }
}

/// 命令前的 `--lang zh-CN|en-US`：这次运行的语言，不存下。返回它与其余的参数。
fn lang_option(args: &[String]) -> Result<(Option<Lang>, &[String]), Usage> {
    match args {
        [flag, value, rest @ ..] if flag == "--lang" => match Lang::parse(value) {
            Some(lang) => Ok((Some(lang), rest)),
            None => Err(Usage::Language(value.clone())),
        },
        [flag] if flag == "--lang" => Err(Usage::Unknown(flag.clone())),
        _ => Ok((None, args)),
    }
}

/// 说明哪里不对，附上那条命令的用法（认不出是哪条时指去 `ftai --help`），以 2 退出。
fn bad_usage(text: Text, usage: &Usage) -> ExitCode {
    let (reason, topic) = match usage {
        Usage::Unknown(command) => (
            text.unknown_command(command),
            command.split_whitespace().next().and_then(messages::topic),
        ),
        Usage::Language(value) => (text.bad_language(value), messages::topic("language")),
        Usage::Run(bad) => (text.bad_run_args(bad), messages::topic("run")),
        Usage::App(bad) => (text.bad_app_args(bad), messages::topic("app")),
        Usage::Plugin(bad) => (text.bad_plugin_args(bad), messages::topic("plugin")),
    };
    let help = match topic {
        Some(topic) => text.topic_usage(topic),
        None => text.see_help(),
    };
    eprintln!("{reason}\n\n{help}");
    ExitCode::from(run::BAD_ARGS)
}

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
    // 语言：命令前的 `--lang`，环境变量，存下的选择，最后按 locale
    let chosen = env(prefs::LANG_VARIABLE)
        .as_deref()
        .and_then(Lang::parse)
        .or_else(prefs::language);
    let mut lang = chosen.unwrap_or_else(|| Lang::detect(env));
    let (given, args) = match lang_option(&args) {
        Ok(parsed) => parsed,
        Err(usage) => return bad_usage(Text::new(lang, style), &usage),
    };
    if let Some(given) = given {
        lang = given;
    }
    let command = match parse(args) {
        Ok(command) => command,
        Err(usage) => return bad_usage(Text::new(lang, style), &usage),
    };
    // 第一次在终端里运行交互命令时先问语言，默认选中按 locale 定的；`language` 自己会问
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
    let text = Text::new(lang, style);
    let done = match command {
        Command::Help(None) => {
            say!("{}", text.usage());
            Ok(ExitCode::SUCCESS)
        }
        Command::Help(Some(topic)) => {
            say!("{}", text.topic_usage(topic));
            Ok(ExitCode::SUCCESS)
        }
        Command::Version => {
            say!("ftai {}", version());
            Ok(ExitCode::SUCCESS)
        }
        Command::Setup { join } => setup(lang, text, join.as_deref()).await,
        Command::Login => login(lang, text).await,
        Command::Logout { yes } => logout(text, yes).await,
        Command::Status => status(text).await,
        Command::Serve => serve(text).await,
        Command::TurnOn { pairing, autostart } => turn_on(lang, text, pairing, autostart).await,
        Command::TurnOff { yes } => turn_off(text, yes).await,
        Command::RemoteStatus => remote_status(text).await,
        Command::Pair => pair(lang, text).await,
        Command::Devices => devices(lang, text).await,
        Command::Revoke { id: Some(id), yes } => revoke(text, &id, yes).await,
        Command::Revoke { id: None, .. } => pick_and_revoke(lang, text).await,
        Command::Qr(file) => qr(text, &file).await,
        Command::Language(value) => language(lang, style, value.as_deref()).await,
        Command::Run(args) => {
            // 在登记 Ctrl-C 之前读 stdin：等输入时按 Ctrl-C 照常直接结束
            let stdin_is_terminal = std::io::stdin().is_terminal();
            match run::task(&args.task, stdin_is_terminal, read_stdin) {
                Ok(task) => Ok(ExitCode::from(run::run(text, args, task).await)),
                Err(bad) => return bad_usage(text, &Usage::Run(bad)),
            }
        }
        Command::App(args) => {
            let code = app::app(text, args).await;
            // 不等运行时收尾：读 stdin 的阻塞线程可能还停在终端上，等它会卡到用户再按一次回车
            std::process::exit(i32::from(code));
        }
        Command::Plugin(args) => plugin::plugin(text, args).await,
        Command::Stop => stop(text).await,
        Command::Upgrade => upgrade::upgrade(text, lang, &version()),
        Command::Completion(shell) => {
            say!("{}", completion::script(shell));
            Ok(ExitCode::SUCCESS)
        }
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
        let reason = match error.downcast_ref::<CallError>() {
            Some(error) => explain(text, error),
            None => format!("{error:#}"),
        };
        eprintln!("{}", text.failed(&reason));
        ExitCode::FAILURE
    })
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

/// 调用失败的原因，写给用户看。
fn explain(text: Text, error: &CallError) -> String {
    let CallError::Remote {
        code,
        message,
        reason,
        details,
    } = error
    else {
        return text.disconnected().to_owned();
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
        "unavailable" => text.host_restarted().to_owned(),
        _ => format!("{code}: {message}"),
    }
}

/// 这台机器的数据目录正由另一份安装的后台服务使用（宿主的 daemon.rs）：命令不动它，以这个错误结束，由 `main` 说明。
#[derive(Debug)]
struct Occupied(host::Occupant);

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

/// 连上宿主（没在跑就拉起），不连生命周期通道。另一份安装的后台服务占着数据目录时是 [`Occupied`]。
async fn connect() -> anyhow::Result<(host::Endpoint, Client)> {
    match host::launch(false).await? {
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

/// `ftai setup` 连宿主：另一份安装的后台服务占着数据目录时问用户要不要改用这一份。运行 setup 就是要用这一份来设置这台
/// 机器，所以由它来问；确认后先停掉开机自动运行的服务（它指着那一份，会在换手的间隙把那一份重新拉起），再接管。不改时
/// 返回 None。
async fn connect_for_setup<U: Ui>(ui: &mut U) -> anyhow::Result<Option<Client>> {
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
fn interruption() -> watch::Receiver<bool> {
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

async fn interrupted(interruption: &mut watch::Receiver<bool>) {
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
    let Some(client) = connect_for_setup(&mut ui).await? else {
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
    let (_, client) = connect().await?;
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

/// 会断开或撤掉东西的命令先确认：带 `--yes` 不问；终端里问一句，默认不做；不在终端里又没带 `--yes` 时不做，以 2 退出并说
/// 要带上它，免得脚本里一句命令就静默断开。用户答不做时说已取消，以 1 退出。返回 Err 时调用方直接以它退出。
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
    let (_, client) = connect().await?;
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

/// 后台服务、账号、远程控制与开机自动运行。只连不拉起：没在跑时说没在跑（开机自动运行照样说），以 1 退出。
async fn status(text: Text) -> anyhow::Result<ExitCode> {
    let Some((endpoint, client)) = connect_running().await? else {
        say!("{}", text.host_not_running());
        say_autostart(text).await;
        return Ok(ExitCode::FAILURE);
    };
    let host = client.call("host.status", Value::Null).await?;
    say!(
        "{}",
        text.host_status(
            endpoint.pid,
            host["tier"].as_str().unwrap_or_default(),
            host["clients"].as_u64().unwrap_or_default(),
        )
    );
    let sandbox = host["commandSandbox"].as_str().unwrap_or_default();
    say!("{}", text.command_sandbox(sandbox));
    // 账号查不到时同远程控制那一块一样降级成一行，其余照常说
    let _account = match flow::pushed(&mut client.subscribe("ftaiAccount.watch", Value::Null)).await
    {
        Ok(account) => {
            say!(
                "{}",
                text.account_status(flow::signed_in_name(&account).as_deref())
            );
            account
        }
        Err(error) => {
            let reason = match error.downcast_ref::<CallError>() {
                Some(error) => explain(text, error),
                None => format!("{error:#}"),
            };
            say!("{}", text.account_unavailable(&reason));
            Value::Null
        }
    };
    if let Ok(mut lines) = client
        .call(
            "ftaiAccount.statusLines",
            json!({ "lang": account::lang_code(text.lang()) }),
        )
        .await
        && let Some(items) = lines.as_array_mut()
    {
        for item in items {
            // 扩展取不到状态时给错误，按错误码翻译，与本命令其他行的说法一致
            let detail = match item.get_mut("error") {
                Some(error) if error.is_object() => explain(text, &CallError::remote(error)),
                _ => item["detail"].as_str().unwrap_or_default().to_owned(),
            };
            if let Some(label) = item["label"].as_str() {
                say!("{}", text.status_line(label, &detail));
            }
        }
    }
    match remote::state(&client).await {
        Ok(remote) => say_remote_control(text, &remote).await,
        Err(error) => say!("{}", text.remote_control(&explain(text, &error))),
    }
    Ok(ExitCode::SUCCESS)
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

/// 开机自动运行的一行，只在 Linux 上说（别的平台没有这件事）。设置过时另看 linger 与服务在不在跑：设置过不等于开机能起来。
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

/// `remote-control on` 的选项：`--pairing required|none` 与 `--autostart`，顺序随意，各至多一次。
fn turn_on_options(options: &[&str]) -> Option<Command> {
    let (mut pairing, mut autostart) = (None, false);
    let mut options = options.iter();
    while let Some(option) = options.next() {
        match *option {
            "--pairing" if pairing.is_none() => {
                pairing = Some(match *options.next()? {
                    "required" => PAIRING_REQUIRED,
                    "none" => PAIRING_NONE,
                    _ => return None,
                });
            }
            "--autostart" if !autostart => autostart = true,
            _ => return None,
        }
    }
    Some(Command::TurnOn { pairing, autostart })
}

async fn turn_on(
    lang: Lang,
    text: Text,
    pairing: Option<&'static str>,
    autostart: bool,
) -> anyhow::Result<ExitCode> {
    let (_, client) = connect().await?;
    let mut ui = AnyUi::open(lang, text, Screen::TurnOn);
    let result = remote::turn_on(&mut ui, &client, pairing, autostart).await;
    aborted_on_error(&mut ui, result)
}

async fn turn_off(text: Text, yes: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = connect().await?;
    if let Err(code) = confirmed(
        text,
        yes,
        &text.turn_off_question(),
        "ftai remote-control off",
    )
    .await
    {
        return Ok(code);
    }
    client
        .call("ftaiRemoteControl.turnOff", Value::Null)
        .await?;
    say!("{}", text.turned_off());
    // 开机自动运行只为远程控制设置，关掉远程控制就一并撤掉；撤不掉不影响已经关上的远程控制，只告诉用户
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
    say_remote_control(text, &remote::state(&client).await?).await;
    Ok(ExitCode::SUCCESS)
}

/// 在终端里确认新设备的配对，直到 Ctrl-C；与后台服务的连接断了时以失败结束。
async fn pair(lang: Lang, text: Text) -> anyhow::Result<ExitCode> {
    anyhow::ensure!(
        std::io::stdin().is_terminal(),
        "{}",
        text.pair_needs_terminal()
    );
    let (_, client) = connect().await?;
    let mut ui = AnyUi::open(lang, text, Screen::Pair);
    anyhow::ensure!(
        remote::pair(&mut ui, &client).await?,
        "{}",
        text.disconnected()
    );
    Ok(ExitCode::SUCCESS)
}

/// 已配对的设备：行内界面里是可以选中移除的列表，纯文本里逐行列出编号与设备名。
async fn devices(lang: Lang, text: Text) -> anyhow::Result<ExitCode> {
    let (_, client) = connect().await?;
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
    let (_, client) = connect().await?;
    let mut ui = AnyUi::open(lang, text, Screen::Devices);
    remote::manage_devices(&mut ui, &client, true).await?;
    Ok(ExitCode::SUCCESS)
}

/// 移除一台已配对的设备：编号不在已配对的设备里时报错、以 1 退出（宿主对不存在的编号也答成功，不能据此说「已移除」）。
async fn revoke(text: Text, id: &str, yes: bool) -> anyhow::Result<ExitCode> {
    let (_, client) = connect().await?;
    let state = remote::state(&client).await?;
    let Some((_, name)) = flow::entries(&state["trustedDevices"], "deviceId")
        .into_iter()
        .find(|(entry, _)| *entry == id)
    else {
        eprintln!("{}", text.unknown_device(id));
        return Ok(ExitCode::FAILURE);
    };
    let name = if name.is_empty() { id } else { name };
    let command = format!("ftai remote-control revoke {id}");
    if let Err(code) = confirmed(text, yes, &text.revoke_question(name), &command).await {
        return Ok(code);
    }
    client
        .call("ftaiRemoteControl.revokeDevice", json!({ "deviceId": id }))
        .await?;
    say!("{}", text.revoked(name));
    Ok(ExitCode::SUCCESS)
}

/// 入口码是小程序码图片的 data URL（plugins/remote-control 的 `entry_code`），终端里显示不了，存成文件。
async fn qr(text: Text, file: &Path) -> anyhow::Result<ExitCode> {
    let (_, client) = connect().await?;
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

/// `ftai language [zh-CN|en-US]`：给了语言就存下；没给时在行内界面里选，纯文本里说当前的语言与怎么改。
async fn language(lang: Lang, style: Style, value: Option<&str>) -> anyhow::Result<ExitCode> {
    let chosen = match value.and_then(Lang::parse) {
        Some(chosen) => {
            prefs::set_language(chosen)?;
            chosen
        }
        None if tui::available(Screen::Language) => match choose_language(lang).await {
            Ok(Some(_)) => return Ok(ExitCode::SUCCESS),
            Ok(None) => {
                say!("{}", Text::new(lang, style).language_current(lang));
                return Ok(ExitCode::SUCCESS);
            }
            Err(code) => return Ok(code),
        },
        None => {
            say!("{}", Text::new(lang, style).language_current(lang));
            return Ok(ExitCode::SUCCESS);
        }
    };
    say!("{}", Text::new(chosen, style).language_saved(chosen));
    Ok(ExitCode::SUCCESS)
}

// ── 常驻 ──────────────────────────────────────────────────────────────────

/// 让后台服务一直在跑，直到 Ctrl-C 或 SIGTERM（systemd 停服务）。
async fn serve(text: Text) -> anyhow::Result<ExitCode> {
    let mut interruption = interruption();
    loop {
        let lost = tokio::select! {
            () = interrupted(&mut interruption) => return Ok(ExitCode::SUCCESS),
            served = keep_host(text) => match served {
                Ok(()) => text.disconnected().to_owned(),
                // 另一份安装的后台服务在用这个数据目录：不抢，也不再守着。以失败退出：这一份没在服务，systemd 记为失败
                // （按 Restart=on-failure 重试几次后放弃），`ftai status` 据此说开机自动运行没生效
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

/// 拉起宿主（已在跑就连上），连着宿主协议直到它不在了。看的是账号状态的流：它随宿主常在，连接断了就结束。
async fn keep_host(text: Text) -> anyhow::Result<()> {
    let (endpoint, client) = connect().await?;
    say!("{}", text.serving(endpoint.pid));
    let mut account = client.subscribe("ftaiAccount.watch", Value::Null);
    while let Some(state) = account.next().await {
        state?;
    }
    Ok(())
}

// ── 停止 ──────────────────────────────────────────────────────────────────

/// 宿主的 `--stop`：有对话在跑时先等它跑完，结果由它自己写在终端上。设置了开机自动运行时先停掉那个服务（autostart.rs 的
/// `stop`），否则它几秒后又把后台服务拉起来；服务仍启用着，说明下次开机还会起来、怎么彻底关掉。
async fn stop(text: Text) -> anyhow::Result<ExitCode> {
    let autostart = tokio::task::spawn_blocking(autostart::stop).await?;
    let status = tokio::process::Command::new(host::binary()?)
        .arg("--stop")
        .status()
        .await?;
    let stopped = match autostart {
        Ok(enabled) => {
            if enabled {
                say!("{}", text.stopped_with_autostart());
            }
            status.success()
        }
        // 服务没停下：它会把后台服务重新拉起来，不能说停了
        Err(error) => {
            eprintln!("{}", text.autostart_stop_failed(&format!("{error:#}")));
            false
        }
    };
    Ok(if stopped {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(line: &str) -> Vec<String> {
        line.split_whitespace().map(str::to_owned).collect()
    }

    /// `--lang` 只认命令前的一个，值不对时报出来。
    #[test]
    fn the_language_option_comes_first() {
        let given = args("--lang en-US status");
        assert!(matches!(lang_option(&given), Ok((Some(Lang::En), rest)) if rest == ["status"]));
        let given = args("status");
        assert!(matches!(lang_option(&given), Ok((None, rest)) if rest == ["status"]));
        assert!(matches!(
            lang_option(&args("--lang fr status")),
            Err(Usage::Language(_))
        ));
        assert!(matches!(lang_option(&args("--lang")), Err(_)));
    }

    #[test]
    fn commands_are_parsed() {
        assert!(matches!(parse(&args("")), Ok(Command::Help(None))));
        assert!(matches!(parse(&args("--help")), Ok(Command::Help(None))));
        for line in [
            "help run",
            "run --help",
            "run --provider p -h",
            "remote-control",
            "remote-control on --help",
        ] {
            assert!(
                matches!(parse(&args(line)), Ok(Command::Help(Some(_)))),
                "{line}"
            );
        }
        // `--` 之后的 --help 是任务的一部分
        assert!(matches!(
            parse(&args("run --provider p --model m -- --help")),
            Ok(Command::Run(_))
        ));
        assert!(matches!(
            parse(&args("help nothing")),
            Err(Usage::Unknown(_))
        ));
        assert!(matches!(parse(&args("upgrade")), Ok(Command::Upgrade)));
        assert!(matches!(parse(&args("upgrade now")), Err(_)));
        assert!(matches!(parse(&args("login")), Ok(Command::Login)));
        assert!(matches!(
            parse(&args("setup")),
            Ok(Command::Setup { join: None })
        ));
        assert!(
            matches!(parse(&args("setup --join abc_DEF-123")), Ok(Command::Setup { join: Some(code) }) if code == "abc_DEF-123")
        );
        assert!(matches!(parse(&args("setup now")), Err(_)));
        assert!(matches!(parse(&args("setup --join")), Err(_)));
        assert!(matches!(
            parse(&args("language")),
            Ok(Command::Language(None))
        ));
        assert!(
            matches!(parse(&args("language en-US")), Ok(Command::Language(Some(lang))) if lang == "en-US")
        );
        assert!(matches!(
            parse(&args("language fr-FR")),
            Err(Usage::Language(_))
        ));
        assert!(matches!(parse(&args("serve")), Ok(Command::Serve)));
        assert!(matches!(
            parse(&args("remote-control on")),
            Ok(Command::TurnOn {
                pairing: None,
                autostart: false
            })
        ));
        assert!(matches!(
            parse(&args("remote-control on --pairing none")),
            Ok(Command::TurnOn {
                pairing: Some(PAIRING_NONE),
                autostart: false
            })
        ));
        assert!(matches!(
            parse(&args("remote-control on --pairing required --autostart")),
            Ok(Command::TurnOn {
                pairing: Some(PAIRING_REQUIRED),
                autostart: true
            })
        ));
        assert!(matches!(
            parse(&args("remote-control on --autostart --pairing none")),
            Ok(Command::TurnOn {
                pairing: Some(PAIRING_NONE),
                autostart: true
            })
        ));
        for bad in [
            "remote-control on --pairing maybe",
            "remote-control on --pairing",
            "remote-control on --autostart --autostart",
            "remote-control on --pairing none --pairing required",
            "remote-control on now",
        ] {
            assert!(matches!(parse(&args(bad)), Err(_)), "{bad}");
        }
        assert!(matches!(
            parse(&args("remote-control off")),
            Ok(Command::TurnOff { yes: false })
        ));
        assert!(matches!(
            parse(&args("remote-control off --yes")),
            Ok(Command::TurnOff { yes: true })
        ));
        assert!(matches!(
            parse(&args("logout -y")),
            Ok(Command::Logout { yes: true })
        ));
        assert!(matches!(parse(&args("logout now")), Err(_)));
        assert!(matches!(
            parse(&args("remote-control status")),
            Ok(Command::RemoteStatus)
        ));
        assert!(matches!(
            parse(&args("remote-control pair")),
            Ok(Command::Pair)
        ));
        assert!(matches!(
            parse(&args("remote-control")),
            Ok(Command::Help(Some(_)))
        ));
        assert!(matches!(
            parse(&args("remote-control devices")),
            Ok(Command::Devices)
        ));
        assert!(
            matches!(parse(&args("remote-control revoke abc")), Ok(Command::Revoke { id: Some(id), yes: false }) if id == "abc")
        );
        assert!(
            matches!(parse(&args("remote-control revoke abc --yes")), Ok(Command::Revoke { id: Some(id), yes: true }) if id == "abc")
        );
        assert!(matches!(
            parse(&args("remote-control revoke --yes")),
            Err(_)
        ));
        assert!(matches!(
            parse(&args("remote-control revoke")),
            Ok(Command::Revoke { id: None, .. })
        ));
        assert!(
            matches!(parse(&args("remote-control qr code.png")), Ok(Command::Qr(file)) if file == Path::new("code.png"))
        );
        assert!(
            matches!(parse(&args("login now")), Err(Usage::Unknown(command)) if command == "login now")
        );
        assert!(matches!(
            parse(&args("completion zsh")),
            Ok(Command::Completion(Shell::Zsh))
        ));
        assert!(matches!(parse(&args("completion fish")), Err(_)));
    }

    /// 补全里的每个候选都能接着补下去，或者已是一条命令（带参数的命令补上参数后是）。
    #[test]
    fn completion_candidates_are_commands() {
        for (typed, words) in completion::WORDS {
            for word in *words {
                let line = format!("{typed} {word}").trim().to_owned();
                let continues = [completion::WORDS, completion::OPTIONS]
                    .iter()
                    .any(|table| table.iter().any(|(typed, _)| *typed == line))
                    || completion::FILES.contains(&line.as_str());
                assert!(
                    continues
                        || parse(&args(&line)).is_ok()
                        || parse(&args(&format!("{line} x"))).is_ok(),
                    "{line}"
                );
            }
        }
    }

    /// 补全给的选项名都是那条命令认的（值是目录的选项补上目录）。
    #[test]
    fn completed_options_are_accepted() {
        for (command, options) in completion::OPTIONS {
            for option in *options {
                let value = match *option {
                    "--timeout" => "1",
                    _ => ".",
                };
                let line = match *command {
                    "run" => format!("run --provider p --model m {option} {value}"),
                    "plugin" => format!("plugin list {option} {value}"),
                    _ => format!("{command} --profile p {option} {value}"),
                };
                assert!(parse(&args(&line)).is_ok(), "{line}");
            }
        }
        assert!(completion::DIRECTORIES.iter().all(|option| {
            completion::OPTIONS
                .iter()
                .any(|(_, options)| options.contains(option))
        }));
    }

    /// 帮助里列出的命令都能补出来：子命令补到第一个参数为止，选项可以穿插的命令连同它的选项；选项行不算。
    #[test]
    fn listed_commands_can_be_completed() {
        for (_, command, _, _) in messages::TOPICS
            .iter()
            .flat_map(|topic| topic.lines)
            .filter(|(_, command, _, _)| !command.starts_with(' '))
        {
            let words: Vec<&str> = command
                .split_whitespace()
                .take_while(|word| !word.starts_with(['<', '[']) && !word.contains('|'))
                .collect();
            if let Some((_, options)) = completion::OPTIONS
                .iter()
                .find(|(known, _)| Some(known) == words.first())
            {
                assert!(
                    words[1..].iter().all(|word| options.contains(word)),
                    "{command}"
                );
                assert!(completion::WORDS[0].1.contains(&words[0]), "{command}");
                continue;
            }
            let Some((last, typed)) = words.split_last() else {
                continue;
            };
            let typed = typed.join(" ");
            assert!(
                completion::WORDS
                    .iter()
                    .any(|(known, words)| *known == typed && words.contains(last)),
                "{command}"
            );
        }
    }
}
