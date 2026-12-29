//! 命令行参数解析（基于 `clap` builder API）。
//!
//! 职责划分：
//! - `clap` 负责通用 POSIX/GNU 风格参数解析（任意位置全局参数、`--opt=val`、短参、别名、隐藏命令、拼写相似度建议）。
//! - 帮助输出与报错文案完全由 [`crate::help`] 与 [`crate::messages`] 控制，确保中英双语一致且无英文框架腔。
//! - `__complete` 在最外层短路解析，避免被 `--help` / `--lang` 拦截，保证任意半截命令行都能交给补全引擎处理。

use std::path::PathBuf;

use clap::error::{ContextKind, ContextValue, ErrorKind};
use clap::{Arg, ArgAction, Command as ClapCommand};

use crate::app::{self, AppArgs};
use crate::complete::{CompletionArgs, Shell};
use crate::flow::{PAIRING_NONE, PAIRING_REQUIRED, pairing_code};
use crate::help;
use crate::messages::{Lang, Text};
use crate::plugin::{self, PluginArgs};
use crate::run::{self, RunArgs};
use crate::tui::Screen;

/// 解析完成后的顶层命令。
#[derive(Debug)]
pub enum Command {
    /// 无参数运行 `ftai`：终端里展示紧凑状态与快捷引导，非终端输出帮助。
    Bare,
    /// `join` 是桌面端给的添加码：不透明，原样交给宿主，不写进日志、不存盘。
    Setup {
        join: Option<String>,
    },
    Status,
    Doctor,
    Run(RunArgs),
    Models {
        json: bool,
    },
    Remote(RemoteCommand),
    Pair(PairArgs),
    Login,
    Logout {
        yes: bool,
    },
    Start,
    Stop,
    Restart,
    Upgrade,
    DisableTelemetry,
    Completion(CompletionArgs),
    Language(Option<String>),
    Version,
    Help {
        command: Option<&'static str>,
        subcommand: Option<&'static str>,
        all: bool,
    },
    /// 高级/集成隐藏命令
    Serve,
    App(AppArgs),
    Plugin(PluginArgs),
    /// Shell 补全脚本回调的内部命令
    Complete {
        shell: Shell,
        cword: usize,
        words: Vec<String>,
    },
}

/// `ftai pair [验证码] [--watch]`（`ftai remote pair` 同）。
#[derive(Debug, PartialEq, Eq)]
pub struct PairArgs {
    /// 设备上显示的验证码，已去掉空白，一定是 6 位数字。没给时在终端里等配对请求、逐个问。
    pub code: Option<String>,
    /// 配对完一台不退出，接着等下一台。
    pub watch: bool,
}

#[derive(Debug)]
pub enum RemoteCommand {
    On {
        pairing: Option<&'static str>,
        autostart: bool,
    },
    Off {
        yes: bool,
    },
    Status,
    Devices,
    Revoke {
        id: Option<String>,
        yes: bool,
    },
    Qr(PathBuf),
}

impl Command {
    /// 会向用户要输入、用行内界面的命令；首次运行且未存语言时先问语言（国内服务器 locale 多为英文）。
    pub fn screen(&self) -> Option<Screen> {
        Some(match self {
            Command::Setup { .. } => Screen::Setup,
            Command::Login => Screen::Login,
            Command::Remote(RemoteCommand::On { .. }) => Screen::TurnOn,
            // 带验证码的是一步命令，不先问语言
            Command::Pair(PairArgs { code: None, .. }) => Screen::Pair,
            Command::Remote(RemoteCommand::Devices | RemoteCommand::Revoke { id: None, .. }) => {
                Screen::Devices
            }
            Command::Language(None) => Screen::Language,
            _ => return None,
        })
    }
}

/// 命令行解析结果：包含本次临时语言覆盖与解析后的命令。
#[derive(Debug)]
pub struct Parsed {
    pub lang_override: Option<Lang>,
    pub command: Command,
}

/// 解析失败的详细信息（已转换为中英文友好的结构，便于测试和统一排版）。
#[derive(Debug)]
pub struct ParseFailure {
    /// 已预扫描出的临时语言（确保报错本身用对语言）。
    pub lang_override: Option<Lang>,
    /// 面向用户的错误原因（不含「错误：」前缀）。
    pub kind: FailureKind,
    /// 出错时可引导查看帮助的命令路径（如 `Some(("remote", Some("on")))`）。
    pub help_topic: Option<(&'static str, Option<&'static str>)>,
}

#[derive(Debug)]
pub enum FailureKind {
    UnknownCommand {
        value: String,
        suggestion: Option<String>,
    },
    UnknownOption {
        value: String,
        suggestion: Option<String>,
    },
    MissingValue {
        option: String,
    },
    InvalidValue {
        option: String,
        value: String,
        valid: Vec<String>,
        suggestion: Option<String>,
    },
    MissingRequired {
        item: String,
    },
    UnexpectedArg {
        value: String,
    },
    BadLanguage(String),
    BadPairingCode(String),
    Run(run::BadArgs),
    App(app::BadArgs),
    Plugin(plugin::BadArgs),
    Message(String),
}

impl ParseFailure {
    /// 将解析失败渲染为给用户看的完整错误提示（含纠错建议与帮助入口）。
    pub fn render(&self, text: Text) -> String {
        let s = text.style();
        let lang = text.lang();
        let reason = match &self.kind {
            FailureKind::UnknownCommand { value, suggestion } => {
                let mut msg = match lang {
                    Lang::Zh => format!("{}：{}", s.bad("未知命令"), s.bold(value)),
                    Lang::En => format!("{}: {}", s.bad("Unknown command"), s.bold(value)),
                };
                if let Some(sug) = suggestion {
                    msg += &match lang {
                        Lang::Zh => {
                            format!("\n你是不是想输入 {}？", s.accent(&format!("ftai {sug}")))
                        }
                        Lang::En => format!("\nDid you mean {}?", s.accent(&format!("ftai {sug}"))),
                    };
                }
                msg
            }
            FailureKind::UnknownOption { value, suggestion } => {
                let mut msg = match lang {
                    Lang::Zh => format!("{}：{}", s.bad("未知选项"), s.bold(value)),
                    Lang::En => format!("{}: {}", s.bad("Unknown option"), s.bold(value)),
                };
                if let Some(sug) = suggestion {
                    msg += &match lang {
                        Lang::Zh => format!("\n你是不是想输入 {}？", s.accent(sug)),
                        Lang::En => format!("\nDid you mean {}?", s.accent(sug)),
                    };
                }
                msg
            }
            FailureKind::MissingValue { option } => match lang {
                Lang::Zh => format!(
                    "{}：{} 后面需要跟一个值",
                    s.bad("缺少参数值"),
                    s.bold(option)
                ),
                Lang::En => format!(
                    "{}: {} requires a value",
                    s.bad("Missing value"),
                    s.bold(option)
                ),
            },
            FailureKind::InvalidValue {
                option,
                value,
                valid,
                suggestion,
            } => {
                let mut msg = match lang {
                    Lang::Zh => format!(
                        "{}：{} 不能取 {}",
                        s.bad("参数值无效"),
                        s.bold(option),
                        s.bold(value)
                    ),
                    Lang::En => format!(
                        "{}: {} cannot be {}",
                        s.bad("Invalid value"),
                        s.bold(option),
                        s.bold(value)
                    ),
                };
                if !valid.is_empty() {
                    let sep = match lang {
                        Lang::Zh => "、",
                        Lang::En => ", ",
                    };
                    msg += &match lang {
                        Lang::Zh => format!("（可选：{}）", valid.join(sep)),
                        Lang::En => format!(" (valid: {})", valid.join(sep)),
                    };
                }
                if let Some(sug) = suggestion {
                    msg += &match lang {
                        Lang::Zh => format!("\n你是不是想输入 {}？", s.accent(sug)),
                        Lang::En => format!("\nDid you mean {}?", s.accent(sug)),
                    };
                }
                msg
            }
            FailureKind::MissingRequired { item } => match lang {
                Lang::Zh => format!("{}：缺少必填参数 {}", s.bad("参数不完整"), s.bold(item)),
                Lang::En => format!(
                    "{}: missing required {}",
                    s.bad("Missing argument"),
                    s.bold(item)
                ),
            },
            FailureKind::UnexpectedArg { value } => match lang {
                Lang::Zh => format!("{}：{}", s.bad("多余的参数"), s.bold(value)),
                Lang::En => format!("{}: {}", s.bad("Unexpected argument"), s.bold(value)),
            },
            FailureKind::BadLanguage(value) => text.bad_language(value),
            FailureKind::BadPairingCode(value) => text.bad_pairing_code(value),
            FailureKind::Run(bad) => text.bad_run_args(bad),
            FailureKind::App(bad) => text.bad_app_args(bad),
            FailureKind::Plugin(bad) => text.bad_plugin_args(bad),
            FailureKind::Message(msg) => format!(
                "{}：{msg}",
                s.bad(match lang {
                    Lang::Zh => "参数错误",
                    Lang::En => "Invalid arguments",
                })
            ),
        };

        let hint = match self.help_topic {
            Some((cmd, Some(sub))) => match lang {
                Lang::Zh => format!(
                    "运行 {} 查看用法和示例。",
                    s.accent(&format!("ftai {cmd} {sub} --help"))
                ),
                Lang::En => format!(
                    "Run {} for usage and examples.",
                    s.accent(&format!("ftai {cmd} {sub} --help"))
                ),
            },
            Some((cmd, None)) => match lang {
                Lang::Zh => format!(
                    "运行 {} 查看用法和示例。",
                    s.accent(&format!("ftai {cmd} --help"))
                ),
                Lang::En => format!(
                    "Run {} for usage and examples.",
                    s.accent(&format!("ftai {cmd} --help"))
                ),
            },
            None => text.see_help(),
        };
        format!("{reason}\n\n{hint}")
    }
}

/// 解析命令行参数（不含 argv[0]）。
pub fn parse(args: &[String]) -> Result<Parsed, ParseFailure> {
    // 1. 补全内部回调短路：原样透传后续词表，不触发 `--lang` / `--help` 拦截
    if args.first().map(String::as_str) == Some("__complete") {
        return parse_complete(&args[1..]);
    }

    // 2. 预扫描 `--lang`（只在 `--` 之前），使解析出错与帮助也能按指定语言呈现
    let lang_override = scan_lang(args)?;

    // 3. 无参数（仅有可选 `--lang`）：进入终端快捷引导
    let without_lang = strip_lang(args);
    if without_lang.is_empty() {
        return Ok(Parsed {
            lang_override,
            command: Command::Bare,
        });
    }

    // 4. 顶层 `--help-all`
    if without_lang.len() == 1 && without_lang[0] == "--help-all" {
        return Ok(Parsed {
            lang_override,
            command: Command::Help {
                command: None,
                subcommand: None,
                all: true,
            },
        });
    }

    // 5. 提前处理 `help` / `-h` / `--help`（只在 `--` 之前生效，确保 `ftai run -- --help` 与 `ftai app --profile a -- --help` 透传）
    if let Some(help_cmd) = detect_help(&without_lang, lang_override)? {
        return Ok(Parsed {
            lang_override,
            command: help_cmd,
        });
    }

    // 6. 顶层 `-V` / `--version`
    if without_lang.len() == 1 && matches!(without_lang[0].as_str(), "-V" | "--version") {
        return Ok(Parsed {
            lang_override,
            command: Command::Version,
        });
    }

    // 7. 交给 clap 做完整解析与拼写建议
    let mut argv = Vec::with_capacity(without_lang.len() + 1);
    argv.push("ftai".to_owned());
    argv.extend(without_lang.iter().cloned());

    let topic_hint = infer_topic(&without_lang);
    let matches = build_clap()
        .try_get_matches_from(&argv)
        .map_err(|err| translate_clap_error(err, lang_override, topic_hint))?;

    let command = dispatch(&matches, lang_override)?;
    Ok(Parsed {
        lang_override,
        command,
    })
}

/// 解析隐藏补全回调：`__complete <bash|zsh|fish> <cword> [--] <words...>`
fn parse_complete(rest: &[String]) -> Result<Parsed, ParseFailure> {
    let Some(shell) = rest.first().and_then(|s| Shell::parse(s)) else {
        return Err(ParseFailure {
            lang_override: None,
            kind: FailureKind::Message("invalid completion shell".into()),
            help_topic: None,
        });
    };
    let cword = rest
        .get(1)
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    let words_start = match rest.get(2).map(String::as_str) {
        Some("--") => 3,
        _ => 2,
    };
    let words = rest.get(words_start..).unwrap_or(&[]).to_vec();
    Ok(Parsed {
        lang_override: None,
        command: Command::Complete {
            shell,
            cword,
            words,
        },
    })
}

/// 预扫描 `--lang <值>` 或 `--lang=<值>`（仅在 `--` 之前）。
fn scan_lang(args: &[String]) -> Result<Option<Lang>, ParseFailure> {
    let mut found = None;
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        if arg == "--" {
            break;
        }
        if let Some(value) = arg.strip_prefix("--lang=") {
            let lang = Lang::parse(value).ok_or_else(|| ParseFailure {
                lang_override: None,
                kind: FailureKind::BadLanguage(value.to_owned()),
                help_topic: Some(("language", None)),
            })?;
            found = Some(lang);
        } else if arg == "--lang" {
            let Some(value) = iter.next() else {
                return Err(ParseFailure {
                    lang_override: None,
                    kind: FailureKind::MissingValue {
                        option: "--lang".into(),
                    },
                    help_topic: Some(("language", None)),
                });
            };
            let lang = Lang::parse(value).ok_or_else(|| ParseFailure {
                lang_override: None,
                kind: FailureKind::BadLanguage(value.clone()),
                help_topic: Some(("language", None)),
            })?;
            found = Some(lang);
        }
    }
    Ok(found)
}

/// 剥离 `--` 之前已解析的 `--lang` 选项，保留 `--` 及之后全部参数原样不动。
fn strip_lang(args: &[String]) -> Vec<String> {
    let mut out = Vec::with_capacity(args.len());
    let mut iter = args.iter();
    let mut after_sep = false;
    while let Some(arg) = iter.next() {
        if after_sep {
            out.push(arg.clone());
            continue;
        }
        if arg == "--" {
            after_sep = true;
            out.push(arg.clone());
            continue;
        }
        if arg.starts_with("--lang=") {
            continue;
        }
        if arg == "--lang" {
            let _ = iter.next();
            continue;
        }
        out.push(arg.clone());
    }
    out
}

/// 检测 `help` 子命令或 `--` 之前的 `-h`/`--help`，定位到对应帮助主题。
fn detect_help(
    args: &[String],
    lang_override: Option<Lang>,
) -> Result<Option<Command>, ParseFailure> {
    let before_sep: Vec<&str> = args
        .iter()
        .map(String::as_str)
        .take_while(|a| *a != "--")
        .collect();

    // `ftai help [命令] [子命令]`
    if let Some(&"help") = before_sep.first() {
        return match &before_sep[1..] {
            [] => Ok(Some(Command::Help {
                command: None,
                subcommand: None,
                all: false,
            })),
            ["--all" | "-a"] => Ok(Some(Command::Help {
                command: None,
                subcommand: None,
                all: true,
            })),
            [cmd] => match help::find_command(cmd) {
                Some(meta) => Ok(Some(Command::Help {
                    command: Some(meta.name),
                    subcommand: None,
                    all: false,
                })),
                None => Err(ParseFailure {
                    lang_override,
                    kind: FailureKind::UnknownCommand {
                        value: (*cmd).to_owned(),
                        suggestion: suggest_command(cmd),
                    },
                    help_topic: None,
                }),
            },
            [cmd, sub] => match help::find_command(cmd) {
                Some(meta) => match help::find_subcommand(meta, sub) {
                    Some(sub_meta) => Ok(Some(Command::Help {
                        command: Some(meta.name),
                        subcommand: Some(sub_meta.name),
                        all: false,
                    })),
                    None => Err(ParseFailure {
                        lang_override,
                        kind: FailureKind::UnknownCommand {
                            value: format!("{cmd} {sub}"),
                            suggestion: suggest_subcommand(meta, sub)
                                .map(|s| format!("{} {s}", meta.name)),
                        },
                        help_topic: Some((meta.name, None)),
                    }),
                },
                None => Err(ParseFailure {
                    lang_override,
                    kind: FailureKind::UnknownCommand {
                        value: (*cmd).to_owned(),
                        suggestion: suggest_command(cmd),
                    },
                    help_topic: None,
                }),
            },
            rest => Err(ParseFailure {
                lang_override,
                kind: FailureKind::UnexpectedArg {
                    value: rest.join(" "),
                },
                help_topic: None,
            }),
        };
    }

    // 任意位置（`--` 之前）包含 `-h` / `--help` / `--help-all`
    let has_help_all = before_sep.contains(&"--help-all");
    let has_help = before_sep.iter().any(|a| matches!(*a, "-h" | "--help"));
    if !has_help && !has_help_all {
        return Ok(None);
    }

    // 跳过选项取命令名和可能的二级子命令名
    let words: Vec<&str> = before_sep
        .iter()
        .copied()
        .filter(|a| !a.starts_with('-'))
        .collect();
    if let Some(first) = words.first()
        && let Some(meta) = help::find_command(first)
    {
        let sub = words
            .get(1)
            .and_then(|second| help::find_subcommand(meta, second))
            .map(|s| s.name);
        return Ok(Some(Command::Help {
            command: Some(meta.name),
            subcommand: sub,
            all: false,
        }));
    }
    Ok(Some(Command::Help {
        command: None,
        subcommand: None,
        all: has_help_all,
    }))
}

/// 根据用户输入的前 1~2 个词推测对应的帮助主题（用于在参数报错时给出精准 `--help` 指引）。
fn infer_topic(args: &[String]) -> Option<(&'static str, Option<&'static str>)> {
    let cmd = args.first().and_then(|w| help::find_command(w))?;
    let sub = args
        .get(1)
        .and_then(|w| help::find_subcommand(cmd, w))
        .map(|s| s.name);
    Some((cmd.name, sub))
}

/// 构造 `clap` 命令树（统一禁用内建英文 help/version，由本地双语层控制输出）。
fn build_clap() -> ClapCommand {
    let yes_arg = || {
        Arg::new("yes")
            .short('y')
            .long("yes")
            .action(ArgAction::SetTrue)
    };
    let pair = || {
        ClapCommand::new("pair")
            // 桌面端按「836 587」分组显示验证码，照着输入时中间有空格，收成几段再拼起来
            .arg(Arg::new("code").num_args(0..).action(ArgAction::Append))
            .arg(Arg::new("watch").long("watch").action(ArgAction::SetTrue))
    };

    ClapCommand::new("ftai")
        .disable_help_flag(true)
        .disable_help_subcommand(true)
        .disable_version_flag(true)
        .subcommand_required(true)
        .subcommand(
            ClapCommand::new("setup").arg(
                // 添加码是随机的 base64url，可能以 `-` 开头，不能当成下一个选项
                Arg::new("join")
                    .long("join")
                    .num_args(1)
                    .value_name("code")
                    .allow_hyphen_values(true),
            ),
        )
        .subcommand(ClapCommand::new("status").visible_alias("st"))
        .subcommand(ClapCommand::new("doctor"))
        .subcommand(
            ClapCommand::new("run")
                .arg(
                    Arg::new("provider")
                        .short('p')
                        .long("provider")
                        .num_args(1)
                        .overrides_with("provider"),
                )
                .arg(
                    Arg::new("model")
                        .short('m')
                        .long("model")
                        .num_args(1)
                        .overrides_with("model"),
                )
                .arg(
                    Arg::new("preset")
                        .long("preset")
                        .num_args(1)
                        .overrides_with("preset"),
                )
                .arg(
                    Arg::new("reasoning")
                        .long("reasoning")
                        .num_args(1)
                        .overrides_with("reasoning"),
                )
                .arg(
                    Arg::new("session")
                        .short('s')
                        .long("session")
                        .num_args(1)
                        .overrides_with("session"),
                )
                .arg(
                    Arg::new("timeout")
                        .short('t')
                        .long("timeout")
                        .num_args(1)
                        .overrides_with("timeout"),
                )
                .arg(
                    Arg::new("cwd")
                        .short('C')
                        .long("cwd")
                        .num_args(1)
                        .overrides_with("cwd"),
                )
                .arg(Arg::new("json").long("json").action(ArgAction::SetTrue))
                .arg(Arg::new("task").num_args(0..).action(ArgAction::Append)),
        )
        .subcommand(
            ClapCommand::new("models")
                .arg(Arg::new("json").long("json").action(ArgAction::SetTrue)),
        )
        .subcommand(pair())
        .subcommand(
            ClapCommand::new("remote")
                .visible_alias("rc")
                .alias("remote-control")
                .subcommand(
                    ClapCommand::new("on")
                        .arg(
                            Arg::new("pairing")
                                .long("pairing")
                                .num_args(1)
                                .value_parser([PAIRING_REQUIRED, PAIRING_NONE]),
                        )
                        .arg(
                            Arg::new("autostart")
                                .long("autostart")
                                .action(ArgAction::SetTrue),
                        ),
                )
                .subcommand(ClapCommand::new("off").arg(yes_arg()))
                .subcommand(ClapCommand::new("status"))
                .subcommand(pair())
                .subcommand(ClapCommand::new("devices").visible_alias("ls"))
                .subcommand(
                    ClapCommand::new("revoke")
                        .visible_alias("rm")
                        .arg(Arg::new("id").num_args(1))
                        .arg(yes_arg().requires("id")),
                )
                .subcommand(
                    ClapCommand::new("qr").arg(Arg::new("file").required(true).num_args(1)),
                ),
        )
        .subcommand(ClapCommand::new("login"))
        .subcommand(ClapCommand::new("logout").arg(yes_arg()))
        .subcommand(ClapCommand::new("start"))
        .subcommand(ClapCommand::new("stop"))
        .subcommand(ClapCommand::new("restart"))
        .subcommand(ClapCommand::new("upgrade"))
        .subcommand(ClapCommand::new("telemetry").subcommand(ClapCommand::new("disable")))
        .subcommand(
            ClapCommand::new("completion")
                .subcommand(
                    ClapCommand::new("install")
                        .arg(
                            Arg::new("shell")
                                .long("shell")
                                .num_args(1)
                                .value_parser(["bash", "zsh", "fish"]),
                        )
                        .arg(yes_arg()),
                )
                .subcommand(
                    ClapCommand::new("uninstall").arg(
                        Arg::new("shell")
                            .long("shell")
                            .num_args(1)
                            .value_parser(["bash", "zsh", "fish"]),
                    ),
                )
                .subcommand(ClapCommand::new("bash"))
                .subcommand(ClapCommand::new("zsh"))
                .subcommand(ClapCommand::new("fish")),
        )
        .subcommand(
            ClapCommand::new("language")
                .visible_alias("lang")
                .arg(Arg::new("lang").num_args(1)),
        )
        // 高级与集成隐藏命令
        .subcommand(ClapCommand::new("version").hide(true))
        .subcommand(ClapCommand::new("serve").hide(true))
        .subcommand(
            ClapCommand::new("app")
                .hide(true)
                .arg(Arg::new("profile").long("profile").num_args(1))
                .arg(Arg::new("preset").long("preset").num_args(1))
                .arg(Arg::new("stray").num_args(0..).action(ArgAction::Append))
                .arg(
                    Arg::new("args")
                        .last(true)
                        .num_args(0..)
                        .allow_hyphen_values(true),
                ),
        )
        .subcommand(
            ClapCommand::new("plugin")
                .hide(true)
                .arg(Arg::new("profile").long("profile").num_args(1).global(true))
                .arg(
                    Arg::new("positional")
                        .num_args(0..)
                        .action(ArgAction::Append),
                ),
        )
}

/// 将 `clap::ArgMatches` 转换为业务 [`Command`]。
fn dispatch(
    matches: &clap::ArgMatches,
    lang_override: Option<Lang>,
) -> Result<Command, ParseFailure> {
    let Some((name, sub)) = matches.subcommand() else {
        return Ok(Command::Bare);
    };
    match name {
        "setup" => {
            let join = sub.get_one::<String>("join").cloned();
            if join.as_deref() == Some("") {
                return Err(ParseFailure {
                    lang_override,
                    kind: FailureKind::MissingValue {
                        option: "--join".into(),
                    },
                    help_topic: Some(("setup", None)),
                });
            }
            Ok(Command::Setup { join })
        }
        "status" => Ok(Command::Status),
        "doctor" => Ok(Command::Doctor),
        "models" => Ok(Command::Models {
            json: sub.get_flag("json"),
        }),
        "run" => {
            let args = run::from_matches(sub).map_err(|bad| ParseFailure {
                lang_override,
                kind: FailureKind::Run(bad),
                help_topic: Some(("run", None)),
            })?;
            Ok(Command::Run(args))
        }
        "remote" => match sub.subcommand() {
            None => Ok(Command::Help {
                command: Some("remote"),
                subcommand: None,
                all: false,
            }),
            Some(("on", m)) => {
                let pairing = m.get_one::<String>("pairing").map(|v| match v.as_str() {
                    PAIRING_NONE => PAIRING_NONE,
                    _ => PAIRING_REQUIRED,
                });
                Ok(Command::Remote(RemoteCommand::On {
                    pairing,
                    autostart: m.get_flag("autostart"),
                }))
            }
            Some(("off", m)) => Ok(Command::Remote(RemoteCommand::Off {
                yes: m.get_flag("yes"),
            })),
            Some(("status", _)) => Ok(Command::Remote(RemoteCommand::Status)),
            Some(("pair", m)) => pair_args(m, lang_override, ("remote", Some("pair"))),
            Some(("devices", _)) => Ok(Command::Remote(RemoteCommand::Devices)),
            Some(("revoke", m)) => Ok(Command::Remote(RemoteCommand::Revoke {
                id: m.get_one::<String>("id").cloned(),
                yes: m.get_flag("yes"),
            })),
            Some(("qr", m)) => Ok(Command::Remote(RemoteCommand::Qr(PathBuf::from(
                m.get_one::<String>("file").expect("required"),
            )))),
            _ => unreachable!(),
        },
        "pair" => pair_args(sub, lang_override, ("pair", None)),
        "login" => Ok(Command::Login),
        "logout" => Ok(Command::Logout {
            yes: sub.get_flag("yes"),
        }),
        "start" => Ok(Command::Start),
        "stop" => Ok(Command::Stop),
        "restart" => Ok(Command::Restart),
        "upgrade" => Ok(Command::Upgrade),
        "telemetry" => match sub.subcommand_name() {
            Some("disable") => Ok(Command::DisableTelemetry),
            None => Ok(Command::Help {
                command: Some("telemetry"),
                subcommand: None,
                all: false,
            }),
            _ => unreachable!(),
        },
        "completion" => match sub.subcommand() {
            None => Ok(Command::Help {
                command: Some("completion"),
                subcommand: None,
                all: false,
            }),
            Some(("install", m)) => Ok(Command::Completion(CompletionArgs::Install {
                shell: m.get_one::<String>("shell").and_then(|s| Shell::parse(s)),
            })),
            Some(("uninstall", m)) => Ok(Command::Completion(CompletionArgs::Uninstall {
                shell: m.get_one::<String>("shell").and_then(|s| Shell::parse(s)),
            })),
            Some(("bash", _)) => Ok(Command::Completion(CompletionArgs::Script(Shell::Bash))),
            Some(("zsh", _)) => Ok(Command::Completion(CompletionArgs::Script(Shell::Zsh))),
            Some(("fish", _)) => Ok(Command::Completion(CompletionArgs::Script(Shell::Fish))),
            _ => unreachable!(),
        },
        "language" => match sub.get_one::<String>("lang") {
            None => Ok(Command::Language(None)),
            Some(raw) => match Lang::parse(raw) {
                Some(_) => Ok(Command::Language(Some(raw.clone()))),
                None => Err(ParseFailure {
                    lang_override,
                    kind: FailureKind::BadLanguage(raw.clone()),
                    help_topic: Some(("language", None)),
                }),
            },
        },
        "version" => Ok(Command::Version),
        "serve" => Ok(Command::Serve),
        "app" => {
            let args = app::from_matches(sub).map_err(|bad| ParseFailure {
                lang_override,
                kind: FailureKind::App(bad),
                help_topic: Some(("app", None)),
            })?;
            Ok(Command::App(args))
        }
        "plugin" => {
            let args = plugin::from_matches(sub).map_err(|bad| ParseFailure {
                lang_override,
                kind: FailureKind::Plugin(bad),
                help_topic: Some(("plugin", None)),
            })?;
            Ok(Command::Plugin(args))
        }
        _ => unreachable!(),
    }
}

/// `pair` 的参数。验证码不是 6 位数字时当场报错：交上去就是答错，那台设备的配对会随之结束，还计入输错次数。
fn pair_args(
    matches: &clap::ArgMatches,
    lang_override: Option<Lang>,
    help_topic: (&'static str, Option<&'static str>),
) -> Result<Command, ParseFailure> {
    let words: Vec<&str> = matches
        .get_many::<String>("code")
        .into_iter()
        .flatten()
        .map(String::as_str)
        .collect();
    let code = if words.is_empty() {
        None
    } else {
        let given = words.join(" ");
        Some(pairing_code(&given).ok_or(ParseFailure {
            lang_override,
            kind: FailureKind::BadPairingCode(given),
            help_topic: Some(help_topic),
        })?)
    };
    Ok(Command::Pair(PairArgs {
        code,
        watch: matches.get_flag("watch"),
    }))
}

/// 将 `clap::Error` 翻译为双语友好的 [`ParseFailure`]（保留拼写建议与可选值）。
fn translate_clap_error(
    err: clap::Error,
    lang_override: Option<Lang>,
    help_topic: Option<(&'static str, Option<&'static str>)>,
) -> ParseFailure {
    let ctx_str = |kind: ContextKind| -> Option<String> {
        match err.get(kind)? {
            ContextValue::String(s) => Some(s.clone()),
            ContextValue::Strings(list) => list.first().cloned(),
            _ => None,
        }
    };
    let ctx_list = |kind: ContextKind| -> Vec<String> {
        match err.get(kind) {
            Some(ContextValue::Strings(list)) => list.clone(),
            Some(ContextValue::String(s)) => vec![s.clone()],
            _ => Vec::new(),
        }
    };

    let kind = match err.kind() {
        ErrorKind::InvalidSubcommand => {
            let value = ctx_str(ContextKind::InvalidSubcommand).unwrap_or_default();
            // 优先用编辑距离匹配最接近的公开命令/子命令（避免 Jaro 算法把 `statu` 误判成 `setup`）
            let suggestion = help_topic
                .and_then(|(cmd, _)| help::find_command(cmd))
                .and_then(|meta| {
                    suggest_subcommand(meta, &value).map(|s| format!("{} {s}", meta.name))
                })
                .or_else(|| suggest_command(&value))
                .or_else(|| ctx_str(ContextKind::SuggestedSubcommand));
            FailureKind::UnknownCommand { value, suggestion }
        }
        ErrorKind::UnknownArgument => {
            let value = ctx_str(ContextKind::InvalidArg).unwrap_or_default();
            if value.starts_with('-') {
                FailureKind::UnknownOption {
                    value,
                    suggestion: ctx_str(ContextKind::SuggestedArg),
                }
            } else {
                FailureKind::UnexpectedArg { value }
            }
        }
        ErrorKind::InvalidValue | ErrorKind::ValueValidation => FailureKind::InvalidValue {
            option: ctx_str(ContextKind::InvalidArg).unwrap_or_default(),
            value: ctx_str(ContextKind::InvalidValue).unwrap_or_default(),
            valid: ctx_list(ContextKind::ValidValue),
            suggestion: ctx_str(ContextKind::SuggestedValue),
        },
        ErrorKind::MissingRequiredArgument => FailureKind::MissingRequired {
            item: ctx_list(ContextKind::InvalidArg).join(", "),
        },
        ErrorKind::TooFewValues | ErrorKind::WrongNumberOfValues => FailureKind::MissingValue {
            option: ctx_str(ContextKind::InvalidArg).unwrap_or_default(),
        },
        ErrorKind::TooManyValues => FailureKind::UnexpectedArg {
            value: ctx_str(ContextKind::InvalidArg).unwrap_or_default(),
        },
        _ => FailureKind::Message(
            err.to_string()
                .lines()
                .next()
                .unwrap_or_default()
                .to_owned(),
        ),
    };

    ParseFailure {
        lang_override,
        kind,
        help_topic,
    }
}

/// 顶层公开命令的简单拼写建议（编辑距离 <= 2，供 `ftai help <误拼>` 等路径使用）。
fn suggest_command(input: &str) -> Option<String> {
    let candidates = help::COMMANDS.iter().filter(|c| !c.hidden).map(|c| c.name);
    closest_match(input, candidates)
}

fn suggest_subcommand(cmd: &help::CommandHelp, input: &str) -> Option<String> {
    let candidates = cmd.subcommands.iter().map(|s| s.name);
    closest_match(input, candidates)
}

/// 计算最接近的候选词（Damerau-Levenshtein / Levenshtein 距离 <= 2）。
pub fn closest_match<'a>(
    input: &str,
    candidates: impl IntoIterator<Item = &'a str>,
) -> Option<String> {
    let needle = input.to_ascii_lowercase();
    let max_dist = if needle.len() <= 3 { 1 } else { 2 };
    candidates
        .into_iter()
        .filter_map(|cand| {
            let d = levenshtein(&needle, &cand.to_ascii_lowercase());
            (d <= max_dist).then_some((d, cand))
        })
        .min_by_key(|(d, _)| *d)
        .map(|(_, cand)| cand.to_owned())
}

fn levenshtein(a: &str, b: &str) -> usize {
    let b_chars: Vec<char> = b.chars().collect();
    let mut prev: Vec<usize> = (0..=b_chars.len()).collect();
    let mut curr = vec![0; b_chars.len() + 1];
    for (i, ca) in a.chars().enumerate() {
        curr[0] = i + 1;
        for (j, cb) in b_chars.iter().enumerate() {
            let cost = usize::from(ca != *cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[b_chars.len()]
}
