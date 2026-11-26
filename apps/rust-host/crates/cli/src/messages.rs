//! 写给终端的文案，简体中文与英文各一份（产品只支持这两种语言）。语言按环境变量 `LC_ALL`、`LC_MESSAGES`、`LANG` 里第一个
//! 非空的定：以 `zh` 开头是中文，其余是英文。
//!
//! 要紧的部分带样式（[`Style`]）：结果与状态按好坏上色，名字、设备与编号加粗，要用户敲的命令与验证码用强调色。样式只加在
//! 文案里的一段上，整句的语序仍由各语言自己写。

use std::path::Path;

use crate::app::BadArgs as AppBadArgs;
use crate::plugin::BadArgs as PluginBadArgs;
use crate::run::BadArgs;
use crate::style::Style;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Lang {
    Zh,
    En,
}

impl Lang {
    /// `--lang`、环境变量与存下的偏好里的写法，不分大小写。
    pub fn parse(value: &str) -> Option<Lang> {
        match value.to_ascii_lowercase().as_str() {
            "zh-cn" => Some(Lang::Zh),
            "en-us" => Some(Lang::En),
            _ => None,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Lang::Zh => "zh-CN",
            Lang::En => "en-US",
        }
    }

    /// 语言自己的名字，选语言时两种并列。
    pub fn name(self) -> &'static str {
        match self {
            Lang::Zh => "简体中文",
            Lang::En => "English",
        }
    }

    pub fn detect(env: impl Fn(&str) -> Option<String>) -> Lang {
        let locale = ["LC_ALL", "LC_MESSAGES", "LANG"]
            .into_iter()
            .find_map(|name| env(name).filter(|value| !value.is_empty()));
        match locale {
            Some(locale) if locale.to_ascii_lowercase().starts_with("zh") => Lang::Zh,
            _ => Lang::En,
        }
    }
}

macro_rules! text {
    ($lang:expr, $zh:expr, $en:expr $(,)?) => {
        match $lang {
            Lang::Zh => $zh,
            Lang::En => $en,
        }
    };
}

/// 详细用法里的一行：(中文写法, 英文写法, 中文说明, 英文说明)。写法里的占位符随语言；以空格开头的是上一行命令的选项。
/// 说明里的 `\n` 处换行，续行与说明列对齐。
pub type Line = (&'static str, &'static str, &'static str, &'static str);

/// 一条命令的帮助。顶层的 `ftai --help` 按 `group` 分组，每条只列名字与 `summary`；`ftai <命令> --help` 列 `summary` 与
/// 它的全部写法和选项（`lines`），再附上 [`Text::topic_notes`] 的说明。用法细节只在这里写，顶层不重复。
pub struct Topic {
    pub name: &'static str,
    pub group: (&'static str, &'static str),
    pub summary: (&'static str, &'static str),
    pub lines: &'static [Line],
}

const GET_STARTED: (&str, &str) = ("开始使用", "Get started");
const REMOTE: (&str, &str) = ("远程控制", "Remote control");
const ACCOUNT: (&str, &str) = ("账号", "Account");
const TASKS: (&str, &str) = ("任务与集成", "Tasks and integrations");
const SERVICE: (&str, &str) = ("后台服务", "Background service");
const OTHER: (&str, &str) = ("其他", "Other");

/// 全部命令的帮助，按顶层帮助里的顺序。与 main.rs 的 `parse` 对应，测试核对写法都能补全出来。
pub const TOPICS: &[Topic] = &[
    Topic {
        name: "setup",
        group: GET_STARTED,
        summary: (
            "设置这台服务器给桌面端用",
            "Set up this server for the desktop app",
        ),
        lines: &[
            (
                "setup",
                "setup",
                "登录、开启远程控制（要配对）与开机自动运行，等第一台设备配对上后退出。\n安装脚本装完后接着运行它",
                "Sign in, turn on remote control (with pairing) and autostart, then wait\nuntil the first device pairs. The install script runs it",
            ),
            (
                "    --join <添加码>",
                "    --join <code>",
                "桌面端「添加新的 Linux 服务器」给的命令里带着：只在浏览器里确认一次，\n自动配对",
                "Included in the command from \"Add a new Linux server\" in the desktop app:\nconfirm once in the browser and pairing happens automatically",
            ),
        ],
    },
    Topic {
        name: "status",
        group: GET_STARTED,
        summary: (
            "查看后台服务、登录与远程控制的状态",
            "Show the background service, sign-in and remote control status",
        ),
        lines: &[(
            "status",
            "status",
            "查看后台服务、登录与远程控制的状态",
            "Show the background service, sign-in and remote control status",
        )],
    },
    Topic {
        name: "upgrade",
        group: GET_STARTED,
        summary: ("升级到最新版本", "Upgrade to the latest version"),
        lines: &[(
            "upgrade",
            "upgrade",
            "下载最新版本，在原来的安装目录里换掉文件；已是最新时不下载。\n在跑的后台服务等跑着的对话结束后换成新版本",
            "Download the latest version and replace the files where ftai is installed;\nnothing is downloaded when it is already the latest. A running background\nservice switches to the new version once its running conversations finish",
        )],
    },
    Topic {
        name: "remote-control",
        group: REMOTE,
        summary: (
            "开启、关闭远程控制，管理配对的设备",
            "Turn remote control on or off and manage paired devices",
        ),
        lines: &[
            (
                "remote-control on",
                "remote-control on",
                "开启远程控制，开启时选择要不要配对确认、要不要开机自动运行",
                "Turn remote control on and choose whether pairing must be confirmed\nand whether to start automatically at boot",
            ),
            (
                "    --pairing required|none",
                "    --pairing required|none",
                "不问，直接指定（不在终端里时没指定按 required）",
                "Choose without asking (outside a terminal the default is required)",
            ),
            (
                "    --autostart",
                "    --autostart",
                "不问，直接设置开机自动运行（Linux）",
                "Start automatically at boot without asking (Linux)",
            ),
            (
                "remote-control off [--yes]",
                "remote-control off [--yes]",
                "关闭远程控制，连着的设备随即断开；先确认，--yes 不问",
                "Turn remote control off; connected devices are disconnected. Asks first unless --yes",
            ),
            (
                "remote-control status",
                "remote-control status",
                "查看远程控制的状态",
                "Show the remote control status",
            ),
            (
                "remote-control pair",
                "remote-control pair",
                "确认新设备的配对：输入新设备上显示的验证码",
                "Confirm new devices by typing the code they show",
            ),
            (
                "remote-control devices",
                "remote-control devices",
                "列出已配对的设备",
                "List paired devices",
            ),
            (
                "remote-control revoke [<id> [--yes]]",
                "remote-control revoke [<id> [--yes]]",
                "移除一台已配对的设备；不给编号时从列表里选。先确认，--yes 不问",
                "Remove a paired device; without an id, choose it from a list. Asks first unless --yes",
            ),
            (
                "remote-control qr <文件>",
                "remote-control qr <file>",
                "把手机扫码用的小程序码存成图片",
                "Save the mini program code that phones scan as an image",
            ),
        ],
    },
    Topic {
        name: "login",
        group: ACCOUNT,
        summary: ("登录 FtAi 账号", "Sign in to your FtAi account"),
        lines: &[(
            "login",
            "login",
            "在任意设备的浏览器里输入验证码确认",
            "Confirm a code in a browser on any device",
        )],
    },
    Topic {
        name: "logout",
        group: ACCOUNT,
        summary: ("退出登录", "Sign out"),
        lines: &[(
            "logout [--yes]",
            "logout [--yes]",
            "退出登录；先确认，--yes 不问",
            "Sign out. Asks first unless --yes",
        )],
    },
    Topic {
        name: "run",
        group: TASKS,
        summary: ("跑一次任务后退出", "Run one task and exit"),
        lines: &[
            (
                "run [选项] [--] [任务...]",
                "run [options] [--] [task...]",
                "跑一次任务后退出；没给任务或写 - 时从 stdin 读",
                "Run one task and exit. The task is read from stdin when it is omitted or \"-\"",
            ),
            (
                "    --provider <路由>",
                "    --provider <route>",
                "模型路由（必填）",
                "Model route (required)",
            ),
            (
                "    --model <模型>",
                "    --model <id>",
                "模型（必填）",
                "Model (required)",
            ),
            (
                "    --preset <预设>",
                "    --preset <id>",
                "权限预设，默认 workspace-write；这个会话的审批一律拒绝，提问一律按关掉",
                "Permission preset (default workspace-write). Approvals in this session are\nrejected and questions are closed",
            ),
            (
                "    --reasoning <档位>",
                "    --reasoning <id>",
                "推理强度",
                "Reasoning effort",
            ),
            (
                "    --session <id>",
                "    --session <id>",
                "接着这个会话，不新建",
                "Continue this session instead of creating one",
            ),
            (
                "    --timeout <秒>",
                "    --timeout <seconds>",
                "超过这么久（从启动算起）就取消这一轮，默认 1800，退出码 124",
                "Cancel the turn after this long, counted from the start (default 1800, exit code 124)",
            ),
            (
                "    --cwd <目录>",
                "    --cwd <dir>",
                "工作目录，默认当前目录",
                "Working directory (default: the current one)",
            ),
            (
                "    --json",
                "    --json",
                "stdout 逐行写事件，最后一行是结果；不带时只写最后的回复",
                "Write newline-delimited events to stdout, the result last, instead of the final message",
            ),
        ],
    },
    Topic {
        name: "app",
        group: TASKS,
        summary: (
            "给外部应用拉起只装某个 profile 的插件的进程",
            "Start the plugins of a profile for an external app",
        ),
        lines: &[
            (
                "app --profile <名> [选项] [-- 参数...]",
                "app --profile <name> [options] [-- args...]",
                "-- 之后的参数交给插件，stdin、stdout、stderr 接到插件，退出码由插件给出",
                "Arguments after -- go to the plugins, stdin, stdout and stderr are connected\nto them, and they choose the exit code",
            ),
            (
                "    --preset <预设>",
                "    --preset <id>",
                "这个应用建的、续上的会话用的权限预设；不给时不改，新会话是 workspace-write。\n没人应答的审批照旧拒绝，除非插件代答",
                "Permission preset for the sessions this app creates or continues. Without it nothing\nchanges and new sessions use workspace-write. Approvals that nobody answers are still\nrejected unless a plugin answers them",
            ),
        ],
    },
    Topic {
        name: "plugin",
        group: TASKS,
        summary: ("管理 profile 里的插件", "Manage the plugins in a profile"),
        lines: &[
            (
                "plugin --profile <名> add <包>",
                "plugin --profile <name> add <package>",
                "往 profile 装插件：<包> 是本地的包文件（.tgz），或源上的包名[@版本]；\nprofile 不存在时建出来",
                "Install a plugin into the profile: a local package file (.tgz) or a registry\nname[@version]. The profile is created when it does not exist",
            ),
            (
                "plugin --profile <名> remove <包名>",
                "plugin --profile <name> remove <package>",
                "从 profile 卸载插件",
                "Remove a plugin from the profile",
            ),
            (
                "plugin --profile <名> list",
                "plugin --profile <name> list",
                "列出 profile 里的插件",
                "List the plugins in the profile",
            ),
        ],
    },
    Topic {
        name: "serve",
        group: SERVICE,
        summary: (
            "让后台服务一直在跑，交给 systemd 之类的进程管理器用",
            "Keep the background service running, for systemd or another process manager",
        ),
        lines: &[(
            "serve",
            "serve",
            "让后台服务一直在跑，不在了就重新拉起；交给 systemd 之类的进程管理器用",
            "Keep the background service running, starting it again when it is gone.\nFor systemd or another process manager",
        )],
    },
    Topic {
        name: "stop",
        group: SERVICE,
        summary: ("停掉后台服务", "Stop the background service"),
        lines: &[(
            "stop",
            "stop",
            "停掉后台服务；有对话在跑时等它跑完。设置了开机自动运行时一并停掉，下次开机还会起来",
            "Stop the background service, waiting for running conversations to finish.\nWith autostart on, it is stopped too and starts again at the next boot",
        )],
    },
    Topic {
        name: "language",
        group: OTHER,
        summary: ("界面语言", "Interface language"),
        lines: &[(
            "language [zh-CN|en-US]",
            "language [zh-CN|en-US]",
            "给了语言就改成它；不给时在终端里选，或查看当前的",
            "Change to this language; without one, choose it in the terminal or see the current one",
        )],
    },
    Topic {
        name: "completion",
        group: OTHER,
        summary: ("输出 Tab 补全的脚本", "Print the Tab completion script"),
        lines: &[(
            "completion bash|zsh",
            "completion bash|zsh",
            "输出这个 shell 的 Tab 补全脚本",
            "Print the Tab completion script for this shell",
        )],
    },
    Topic {
        name: "version",
        group: OTHER,
        summary: ("显示版本", "Show the version"),
        lines: &[("version", "version", "显示版本", "Show the version")],
    },
];

/// 按名字找命令的帮助。
pub fn topic(name: &str) -> Option<&'static Topic> {
    TOPICS.iter().find(|topic| topic.name == name)
}

/// 命令详细用法里命令列的宽度；放不下的命令把说明另起一行。
const COLUMN: usize = 32;
/// 顶层帮助里命令名一列的宽度。
const NAME_COLUMN: usize = 16;

/// 在终端里占的列数：帮助里的非 ASCII 字符都是中文，各占两列。
fn width(text: &str) -> usize {
    text.chars().map(|c| if c.is_ascii() { 1 } else { 2 }).sum()
}

/// 一种语言的全部文案，带着这次输出用的样式。
#[derive(Clone, Copy)]
pub struct Text {
    lang: Lang,
    style: Style,
}

impl Text {
    pub const fn new(lang: Lang, style: Style) -> Text {
        Text { lang, style }
    }

    pub fn style(self) -> Style {
        self.style
    }

    pub fn lang(self) -> Lang {
        self.lang
    }

    /// 顶层帮助：按组列出命令名与一句话，细节在各命令的 `--help` 里。
    pub fn usage(self) -> String {
        let s = self.style;
        let mut usage = text!(
            self.lang,
            format!(
                "{}\n\n{}{}\n",
                s.bold("FtAi 命令行"),
                s.bold("用法："),
                s.accent("ftai <命令> [选项]")
            ),
            format!(
                "{}\n\n{} {}\n",
                s.bold("FtAi command line"),
                s.bold("Usage:"),
                s.accent("ftai <command> [options]")
            ),
        );
        let mut group = None;
        for topic in TOPICS {
            if group != Some(topic.group) {
                group = Some(topic.group);
                usage += &format!(
                    "\n{}\n",
                    s.bold(text!(self.lang, topic.group.0, topic.group.1))
                );
            }
            let gap = " ".repeat(NAME_COLUMN.saturating_sub(topic.name.len()).max(1));
            usage += &format!(
                "  {}{gap}{}\n",
                s.accent(topic.name),
                text!(self.lang, topic.summary.0, topic.summary.1)
            );
        }
        usage += &text!(
            self.lang,
            format!(
                "\n用 {} 查看命令的详细用法。",
                s.accent("ftai <命令> --help")
            ),
            format!(
                "\nRun {} for the details of a command.",
                s.accent("ftai <command> --help")
            ),
        );
        usage
    }

    /// 一条命令的详细用法：一句话说明，它的全部写法与选项，再附上说明（若有）。
    pub fn topic_usage(self, topic: &Topic) -> String {
        let s = self.style;
        let indent = " ".repeat(2 + COLUMN);
        let mut usage = format!("{}\n\n", text!(self.lang, topic.summary.0, topic.summary.1));
        for (zh_command, en_command, zh, en) in topic.lines {
            let written = text!(self.lang, *zh_command, *en_command);
            // 命令写全（带 `ftai`）、用强调色；选项照表里的缩进、加粗，与它所属的命令区分开。缩进不带样式
            let name = written.trim_start();
            let (shown, styled) = if name.len() == written.len() {
                let command = format!("ftai {written}");
                (command.clone(), s.accent(&command))
            } else {
                (
                    written.to_owned(),
                    format!("{}{}", &written[..written.len() - name.len()], s.bold(name)),
                )
            };
            let gap = match COLUMN.checked_sub(width(&shown)) {
                Some(gap) if gap > 0 => " ".repeat(gap),
                _ => format!("\n{indent}"),
            };
            let about = text!(self.lang, *zh, *en).replace('\n', &format!("\n{indent}"));
            usage += &format!("  {styled}{gap}{about}\n");
        }
        if let Some(notes) = self.topic_notes(topic.name) {
            usage += &format!("\n{notes}\n");
        }
        usage.truncate(usage.trim_end().len());
        usage
    }

    /// 附在命令详细用法后的说明。
    fn topic_notes(self, name: &str) -> Option<String> {
        let s = self.style;
        Some(match name {
            "language" => text!(
                self.lang,
                format!(
                    "第一次在终端里运行时会选一次语言。命令前的 {} 与环境变量 {} 优先，不存下。",
                    s.bold("--lang zh-CN|en-US"),
                    s.bold(crate::prefs::LANG_VARIABLE),
                ),
                format!(
                    "The language is chosen the first time ftai runs in a terminal.\n{} before the command or the {} variable take precedence and are not saved.",
                    s.bold("--lang zh-CN|en-US"),
                    s.bold(crate::prefs::LANG_VARIABLE),
                ),
            ),
            "completion" => text!(
                self.lang,
                format!(
                    "bash：在 {} 里加 {}\nzsh：在 {} 里 compinit 之后加 {}",
                    s.bold("~/.bashrc"),
                    s.accent(r#"eval "$(ftai completion bash)""#),
                    s.bold("~/.zshrc"),
                    s.accent(r#"eval "$(ftai completion zsh)""#),
                ),
                format!(
                    "bash: add {} to {}\nzsh: add {} to {} after compinit",
                    s.accent(r#"eval "$(ftai completion bash)""#),
                    s.bold("~/.bashrc"),
                    s.accent(r#"eval "$(ftai completion zsh)""#),
                    s.bold("~/.zshrc"),
                ),
            ),
            "status" | "serve" => text!(
                self.lang,
                format!(
                    "数据目录由环境变量 {} 指定，默认是 {}。",
                    s.bold("FTAI_HOST_HOME"),
                    s.bold("~/.ftai/harness")
                ),
                format!(
                    "The data directory is set by {} and defaults to {}.",
                    s.bold("FTAI_HOST_HOME"),
                    s.bold("~/.ftai/harness")
                ),
            ),
            _ => return None,
        })
    }

    /// 不认识的命令：说一声去哪看有哪些命令，不把整份帮助铺出来。
    pub fn see_help(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("运行 {} 查看有哪些命令。", s.accent("ftai --help")),
            format!("Run {} to see the commands.", s.accent("ftai --help")),
        )
    }

    pub fn unknown_command(self, command: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{}", s.bad("不认识的命令"), s.bold(command)),
            format!("{}: {}", s.bad("Unknown command"), s.bold(command)),
        )
    }

    pub fn failed(self, reason: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{reason}", s.bad("失败")),
            format!("{}: {reason}", s.bad("Failed")),
        )
    }

    // ── 升级 ──────────────────────────────────────────────────────────────

    pub fn upgrade_desktop(self) -> String {
        text!(
            self.lang,
            "桌面端里的 ftai 随桌面端一起更新，不用单独升级。".to_owned(),
            "The ftai in the desktop app is updated together with the app.".to_owned(),
        )
    }

    pub fn upgrade_dev(self) -> String {
        text!(
            self.lang,
            "这份 ftai 是从源码编出来的，不是安装脚本装的，不能这样升级。".to_owned(),
            "This ftai was built from source rather than installed by the install script, so it cannot upgrade itself.".to_owned(),
        )
    }

    pub fn upgrade_not_writable(self, dir: &Path) -> String {
        let s = self.style;
        let dir = s.bold(&dir.display().to_string());
        text!(
            self.lang,
            format!(
                "{}：没有权限改 {dir}。用安装它的用户运行（装在 /opt/ftai 的要用 root）。",
                s.bad("不能升级")
            ),
            format!(
                "{}: no permission to change {dir}. Run it as the user who installed ftai (root for /opt/ftai).",
                s.bad("Cannot upgrade")
            ),
        )
    }

    pub fn upgrade_download_failed(self, url: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}：取不到安装脚本 {url}，检查网络后再试。",
                s.bad("升级失败")
            ),
            format!(
                "{}: could not download the install script from {url}. Check the network and try again.",
                s.bad("Upgrade failed")
            ),
        )
    }

    pub fn upgrade_no_downloader(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：需要 curl 或 wget。", s.bad("不能升级")),
            format!("{}: curl or wget is required.", s.bad("Cannot upgrade")),
        )
    }

    // ── 跑任务 ────────────────────────────────────────────────────────────

    pub fn bad_run_args(self, bad: &BadArgs) -> String {
        match bad {
            BadArgs::UnknownOption(option) => text!(
                self.lang,
                format!("不认识的选项：{option}"),
                format!("Unknown option: {option}"),
            ),
            BadArgs::MissingValue(option) => text!(
                self.lang,
                format!("{option} 后面要跟一个值"),
                format!("{option} needs a value"),
            ),
            BadArgs::Required => text!(
                self.lang,
                "要给出 --provider 与 --model".to_owned(),
                "--provider and --model are required".to_owned(),
            ),
            BadArgs::BadTimeout => text!(
                self.lang,
                "--timeout 要是正的秒数".to_owned(),
                "--timeout must be a positive number of seconds".to_owned(),
            ),
            BadArgs::NotADirectory(path) => text!(
                self.lang,
                format!("--cwd 不是目录：{}", path.display()),
                format!("--cwd is not a directory: {}", path.display()),
            ),
            BadArgs::NoTask => text!(
                self.lang,
                "要给出任务，或经 stdin 传进来".to_owned(),
                "A task is required, on the command line or through stdin".to_owned(),
            ),
            BadArgs::EmptyTask => text!(
                self.lang,
                "任务是空的".to_owned(),
                "The task is empty".to_owned()
            ),
        }
    }

    pub fn bad_app_args(self, bad: &AppBadArgs) -> String {
        match bad {
            AppBadArgs::MissingProfile => text!(
                self.lang,
                "要给出 --profile".to_owned(),
                "--profile is required".to_owned(),
            ),
            AppBadArgs::UnknownOption(option) => text!(
                self.lang,
                format!("不认识的选项：{option}（交给插件的参数写在 -- 之后）"),
                format!("Unknown option: {option} (arguments for the plugins go after --)"),
            ),
            AppBadArgs::MissingValue(option) => text!(
                self.lang,
                format!("{option} 后面要跟一个值"),
                format!("{option} needs a value"),
            ),
            AppBadArgs::StrayArgs(args) => text!(
                self.lang,
                format!("交给插件的参数写在 -- 之后：{}", args.join(" ")),
                format!("Arguments for the plugins go after --: {}", args.join(" ")),
            ),
        }
    }

    pub fn unknown_preset(self, preset: &str, available: &[&str]) -> String {
        let s = self.style;
        let name = s.bold(preset);
        text!(
            self.lang,
            format!(
                "{}：{name}（可用的有 {}）",
                s.bad("没有这个权限预设"),
                available.join("、"),
            ),
            format!(
                "{} {name} (available: {})",
                s.bad("No permission preset named"),
                available.join(", "),
            ),
        )
    }

    pub fn profile_not_found(self, profile: &str) -> String {
        let s = self.style;
        let name = s.bold(profile);
        text!(
            self.lang,
            format!(
                "{}：{name}（用 {} 往里装插件）",
                s.bad("没有这个 profile"),
                s.accent(&format!("ftai plugin --profile {profile} add <包>")),
            ),
            format!(
                "{} {name} (install plugins into it with {})",
                s.bad("No profile named"),
                s.accent(&format!("ftai plugin --profile {profile} add <package>")),
            ),
        )
    }

    // ── profile 的插件 ────────────────────────────────────────────────────

    pub fn bad_plugin_args(self, bad: &PluginBadArgs) -> String {
        match bad {
            PluginBadArgs::MissingProfile => text!(
                self.lang,
                "要给出 --profile（自己用的插件在设置页安装）".to_owned(),
                "--profile is required (install plugins for your own use in Settings)".to_owned(),
            ),
            PluginBadArgs::UnknownOption(option) => text!(
                self.lang,
                format!("不认识的选项：{option}"),
                format!("Unknown option: {option}"),
            ),
            PluginBadArgs::MissingValue(option) => text!(
                self.lang,
                format!("{option} 后面要跟一个值"),
                format!("{option} needs a value"),
            ),
            PluginBadArgs::Usage => text!(
                self.lang,
                "要写 add <包>、remove <包名> 或 list".to_owned(),
                "Use add <package>, remove <package> or list".to_owned(),
            ),
        }
    }

    pub fn tarball_unreadable(self, reason: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{reason}", s.bad("读不到包文件")),
            format!("{}: {reason}", s.bad("Cannot read the package file")),
        )
    }

    pub fn plugin_added(self, name: &str, version: &str, profile: &str) -> String {
        let s = self.style;
        let (name, profile) = (s.bold(name), s.bold(profile));
        text!(
            self.lang,
            format!("{} {profile}：{name} {version}", s.good("已装进")),
            format!("{} {name} {version} into {profile}", s.good("Installed")),
        )
    }

    pub fn plugin_removed(self, name: &str, profile: &str) -> String {
        let s = self.style;
        let (name, profile) = (s.bold(name), s.bold(profile));
        text!(
            self.lang,
            format!("{} {profile} {}：{name}", s.good("已从"), s.good("卸载")),
            format!("{} {name} from {profile}", s.good("Removed")),
        )
    }

    pub fn no_plugins(self, profile: &str) -> String {
        let profile = self.style.bold(profile);
        text!(
            self.lang,
            format!("{profile} 里没有插件"),
            format!("No plugins in {profile}"),
        )
    }

    /// 装卸 profile 插件的失败（宿主的错误码，见 crates/plugin-host/src/profiles.rs 与插件门禁），带上宿主给的包与原因；
    /// 不认识的错误码为 None。
    pub fn install_problem(self, code: &str, detail: &str) -> Option<String> {
        let problem = match (self.lang, code) {
            (Lang::Zh, "package_not_allowed") => "有包的来源不被允许",
            (Lang::Zh, "plugin_unsupported") => "不是为 FtAi 开发的插件",
            (Lang::Zh, "plugin_incompatible") => "与这个版本的 FtAi 不兼容",
            (Lang::Zh, "plugin_client_unavailable") => "插件的界面引用了这个版本没有的部分",
            (Lang::Zh, "reserved_plugin_name") => "与 FtAi 自带的插件同名",
            (Lang::Zh, "invalid_spec") => "不是包名或「包名@版本」",
            (Lang::Zh, "invalid_tarball") => "不是能用的插件包文件",
            (Lang::Zh, "installed_plugin_unavailable") => "已装的插件在源上找不到了，先卸载它",
            (Lang::Zh, "install_failed") => "安装失败",
            (Lang::Zh, "uninstall_failed") => "卸载失败",
            (Lang::Zh, "profile/plugin-not-installed") => "这个 profile 里没装这个插件",
            (Lang::En, "package_not_allowed") => {
                "A package comes from a source that is not allowed"
            }
            (Lang::En, "plugin_unsupported") => "Not a plugin made for FtAi",
            (Lang::En, "plugin_incompatible") => "Not compatible with this version of FtAi",
            (Lang::En, "plugin_client_unavailable") => {
                "The plugin's interface uses parts this version does not have"
            }
            (Lang::En, "reserved_plugin_name") => {
                "Shares a name with a plugin that comes with FtAi"
            }
            (Lang::En, "invalid_spec") => "Not a package name or name@version",
            (Lang::En, "invalid_tarball") => "Not a usable plugin package file",
            (Lang::En, "installed_plugin_unavailable") => {
                "An installed plugin is gone from the registry. Remove it first"
            }
            (Lang::En, "install_failed") => "The installation failed",
            (Lang::En, "uninstall_failed") => "Removing the plugin failed",
            (Lang::En, "profile/plugin-not-installed") => {
                "This plugin is not installed in the profile"
            }
            _ => return None,
        };
        let problem = self.style.bad(problem);
        Some(text!(
            self.lang,
            format!("{problem}：{detail}"),
            format!("{problem}: {detail}"),
        ))
    }

    /// 要的模型路由没有（宿主的 `llm/provider-unavailable`）。`reason` 是注册方说明的原因码，没有时是没有这条路由。
    pub fn provider_unavailable(self, provider: &str, reason: Option<&str>) -> String {
        let s = self.style;
        let route = s.bold(provider);
        let login = s.accent("ftai login");
        let why = match (self.lang, reason) {
            (_, None) => {
                return text!(
                    self.lang,
                    format!("{}：{route}", s.bad("没有这条模型路由")),
                    format!("{} {route}", s.bad("No model route named")),
                );
            }
            (Lang::Zh, Some("signed-out")) => format!("还没登录，先运行 {login}"),
            (Lang::Zh, Some("unreachable")) => "连不上 FtAi 服务端，拉不到模型清单".to_owned(),
            (Lang::Zh, Some("rejected")) => "服务端拒绝了模型清单的请求".to_owned(),
            (Lang::Zh, Some("invalid-response")) => "服务端返回的模型清单读不懂".to_owned(),
            (Lang::Zh, Some("credential-missing")) => {
                format!("模型凭据尚未配置，运行 {login} 填写")
            }
            (Lang::Zh, Some("no-models")) => "这个账号没有可用的模型".to_owned(),
            (Lang::Zh, Some("other-account")) => {
                "这条路由不适用于当前账号，请检查所选提供方与登录主体".to_owned()
            }
            (Lang::Zh, Some("loading")) => "模型清单等了 10 秒还没拉回来，稍后再试".to_owned(),
            (Lang::En, Some("signed-out")) => format!("not signed in. Run {login} first"),
            (Lang::En, Some("unreachable")) => {
                "cannot reach the FtAi service to load the model list".to_owned()
            }
            (Lang::En, Some("rejected")) => "the service rejected the model list request".to_owned(),
            (Lang::En, Some("invalid-response")) => {
                "the service returned a model list that could not be read".to_owned()
            }
            (Lang::En, Some("credential-missing")) => {
                format!("the model credential for this account is not configured yet. Run {login} to add it")
            }
            (Lang::En, Some("no-models")) => "this account has no models".to_owned(),
            (Lang::En, Some("other-account")) => {
                "this route is not available for this account; check the provider and active subject"
                    .to_owned()
            }
            (Lang::En, Some("loading")) => {
                "the model list did not arrive within 10 seconds. Try again later".to_owned()
            }
            (_, Some(other)) => other.to_owned(),
        };
        text!(
            self.lang,
            format!("{}：{why}", s.bad(&format!("模型路由 {provider} 用不了"))),
            format!(
                "{}: {why}",
                s.bad(&format!("Model route {provider} is unavailable"))
            ),
        )
    }

    pub fn plugin_not_loaded(self, name: &str, code: &str, message: &str) -> String {
        text!(
            self.lang,
            format!("插件没有加载起来：{name}（{code}）{message}"),
            format!("A plugin did not load: {name} ({code}) {message}"),
        )
    }

    pub fn unknown_session(self, id: &str) -> String {
        text!(
            self.lang,
            format!("没有这个会话：{id}"),
            format!("Unknown session: {id}"),
        )
    }

    /// 这一轮没有正常答完；`reason` 是 `turn/end` 的原因（JSON）。
    pub fn turn_ended(self, reason: &str, session: &str) -> String {
        text!(
            self.lang,
            format!("这一轮没有正常结束：{reason}（会话 {session}）"),
            format!("The turn ended with {reason} (session {session})"),
        )
    }

    pub fn timed_out(self, seconds: f64, session: Option<&str>) -> String {
        match session {
            Some(session) => text!(
                self.lang,
                format!("{seconds} 秒到了，已取消这一轮（会话 {session}）"),
                format!("Timed out after {seconds} s; the turn was cancelled (session {session})"),
            ),
            None => text!(
                self.lang,
                format!("{seconds} 秒到了，还没连上后台服务"),
                format!("Timed out after {seconds} s before reaching the background service"),
            ),
        }
    }

    // ── 调用失败的原因 ────────────────────────────────────────────────────

    pub fn account_unreachable(self) -> &'static str {
        text!(
            self.lang,
            "连不上账号服务，请检查网络后重试",
            "Cannot reach the account service. Check the network and try again"
        )
    }

    pub fn rejected(self, reason: &str) -> String {
        text!(
            self.lang,
            format!("服务端拒绝了请求：{reason}"),
            format!("The server rejected the request: {reason}"),
        )
    }

    pub fn not_signed_in(self) -> String {
        let login = self.style.accent("ftai login");
        text!(
            self.lang,
            format!("未登录，请先运行 {login}"),
            format!("Not signed in. Run {login} first"),
        )
    }

    pub fn not_enrolled(self) -> String {
        let s = self.style;
        let (on, status) = (
            s.accent("ftai remote-control on"),
            s.accent("ftai remote-control status"),
        );
        text!(
            self.lang,
            format!("远程控制还没连上：先运行 {on}，等 {status} 显示已连接"),
            format!(
                "Remote control is not connected yet. Run {on} and wait until {status} shows it is connected"
            ),
        )
    }

    pub fn unavailable(self) -> &'static str {
        text!(
            self.lang,
            "这项功能在这个账号或这次安装里不可用",
            "This feature is not available for this account or installation"
        )
    }

    pub fn host_restarted(self) -> &'static str {
        text!(
            self.lang,
            "后台服务中途重启了，请重新运行这条命令",
            "The background service restarted midway. Run the command again"
        )
    }

    pub fn disconnected(self) -> &'static str {
        text!(
            self.lang,
            "与后台服务的连接断了",
            "The connection to the background service was lost"
        )
    }

    // ── 登录 ──────────────────────────────────────────────────────────────

    pub fn signed_in(self, name: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{}", s.good("已登录"), s.bold(name)),
            format!("{} {}", s.good("Signed in as"), s.bold(name)),
        )
    }

    pub fn device_sign_in(self, uri: &str, code: &str, complete: &str) -> String {
        let s = self.style;
        let (uri, code, complete) = (s.link(uri), s.accent(code), s.link(complete));
        text!(
            self.lang,
            format!(
                "在任意设备的浏览器里打开 {uri} 并输入验证码：\n\n    {code}\n\n或直接打开：{complete}\n\n{}",
                s.dim("等待确认，按 Ctrl-C 取消。")
            ),
            format!(
                "Open {uri} in a browser on any device and enter the code:\n\n    {code}\n\nOr open: {complete}\n\n{}",
                s.dim("Waiting for confirmation. Press Ctrl-C to cancel.")
            ),
        )
    }

    /// 用户按 Ctrl-C 取消了登录。
    pub fn sign_in_cancelled(self) -> String {
        text!(
            self.lang,
            self.style.warn("已取消登录"),
            self.style.warn("Sign-in cancelled"),
        )
    }

    /// 登录在浏览器里被拒绝，或在别处被取消。
    pub fn sign_in_denied(self, again: &str) -> String {
        let s = self.style;
        let login = s.accent(again);
        text!(
            self.lang,
            format!(
                "{}，要登录请重新运行 {login}",
                s.bad("登录被拒绝或已在别处取消")
            ),
            format!(
                "{}. Run {login} again to sign in",
                s.bad("The sign-in was denied or cancelled elsewhere")
            ),
        )
    }

    /// `ftai login` 时已经登录着。
    pub fn switch_account(self) -> String {
        let s = self.style;
        let logout = s.accent("ftai logout");
        text!(
            self.lang,
            format!("{}{logout}{}", s.dim("要换账号，先运行 "), s.dim(" 再登录")),
            format!(
                "{}{logout}{}",
                s.dim("To switch accounts, run "),
                s.dim(" first, then sign in again")
            ),
        )
    }

    /// `again` 是要用户重新运行的命令（`ftai login` 或 `ftai setup`）。
    pub fn sign_in_expired(self, again: &str) -> String {
        let s = self.style;
        let login = s.accent(again);
        text!(
            self.lang,
            format!("{}，请重新运行 {login}", s.bad("验证码已过期")),
            format!("{}. Run {login} again", s.bad("The code expired")),
        )
    }

    pub fn sign_in_failed(self, again: &str) -> String {
        let s = self.style;
        let login = s.accent(again);
        text!(
            self.lang,
            format!("{}，请重新运行 {login}", s.bad("登录没有通过校验")),
            format!(
                "{}. Run {login} again",
                s.bad("The sign-in could not be verified")
            ),
        )
    }

    pub fn sign_in_retrying(self) -> String {
        text!(
            self.lang,
            self.style.warn("已确认，但连不上账号服务，正在重试…"),
            self.style
                .warn("Confirmed, but the account service cannot be reached. Retrying…"),
        )
    }

    pub fn signed_out(self) -> String {
        text!(
            self.lang,
            self.style.good("已退出登录"),
            self.style.good("Signed out")
        )
    }

    // ── 附加凭据与扩展状态行 ──────────────────────────────────────────────

    pub fn secret_prompt(self, label: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}{}：",
                s.bold(label),
                s.dim("（输入时不显示，回车确认；直接回车跳过）")
            ),
            format!(
                "{}{}: ",
                s.bold(label),
                s.dim(" (hidden as you type; press Enter when done, or Enter alone to skip)")
            ),
        )
    }

    pub fn status_line(self, label: &str, detail: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}{detail}", s.bold(&format!("{label}："))),
            format!("{} {detail}", s.bold(&format!("{label}:"))),
        )
    }

    // ── 状态 ──────────────────────────────────────────────────────────────

    pub fn host_status(self, pid: u32, tier: &str, clients: u64) -> String {
        let s = self.style;
        // attended 是有客户端连着，或开着远程控制（无人值守）
        let tier = match (self.lang, tier) {
            (Lang::Zh, "attended") => s.good("照常运行"),
            (Lang::Zh, "draining") => s.warn("没有客户端，等对话跑完"),
            (Lang::Zh, "idle") => s.dim("空闲"),
            (Lang::En, "attended") => s.good("active"),
            (Lang::En, "draining") => s.warn("no clients, finishing turns"),
            (Lang::En, "idle") => s.dim("idle"),
            (_, other) => other.to_owned(),
        };
        text!(
            self.lang,
            format!(
                "{}进程 {pid}，{tier}（{clients} 个客户端）",
                s.bold("后台服务：")
            ),
            format!(
                "{} pid {pid}, {tier} ({clients} {})",
                s.bold("Background service:"),
                if clients == 1 { "client" } else { "clients" }
            ),
        )
    }

    /// `ftai status` 时后台服务没在跑：不替用户拉起，说怎么拉起。
    pub fn host_not_running(self) -> String {
        let s = self.style;
        let serve = s.accent("ftai serve");
        text!(
            self.lang,
            format!(
                "{}{}。运行 {serve} 或其他命令时会拉起它",
                s.bold("后台服务："),
                s.warn("没在运行")
            ),
            format!(
                "{} {}. Running {serve} or any other command starts it",
                s.bold("Background service:"),
                s.warn("not running")
            ),
        )
    }

    /// 账号状态取不到：只这一行降级，其余照常。
    pub fn account_unavailable(self, reason: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}{}（{reason}）", s.bold("账号："), s.warn("查不到")),
            format!(
                "{} {} ({reason})",
                s.bold("Account:"),
                s.warn("unavailable")
            ),
        )
    }

    pub fn account_status(self, name: Option<&str>) -> String {
        let s = self.style;
        let value = match (self.lang, name) {
            (_, Some(name)) => s.bold(name),
            (Lang::Zh, None) => s.warn("未登录"),
            (Lang::En, None) => s.warn("not signed in"),
        };
        text!(
            self.lang,
            format!("{}{value}", s.bold("账号：")),
            format!("{} {value}", s.bold("Account:")),
        )
    }

    pub fn remote_control(self, detail: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}{detail}", s.bold("远程控制：")),
            format!("{} {detail}", s.bold("Remote control:")),
        )
    }

    /// 开关（「功能与插件」里远程控制那一行的）与配对方式。
    pub fn switch(self, enabled: bool, pairing_required: bool) -> String {
        let s = self.style;
        match (enabled, pairing_required) {
            (false, _) => s.dim(text!(self.lang, "未开启", "off")),
            (true, true) => text!(
                self.lang,
                format!("{}，新设备要在这台机器上确认配对", s.good("已开启")),
                format!(
                    "{}; new devices must be confirmed on this machine",
                    s.good("on")
                ),
            ),
            (true, false) => text!(
                self.lang,
                format!("{}，同账号的设备直接连上，不用配对确认", s.good("已开启")),
                format!(
                    "{}; devices signed in to the same account connect without pairing",
                    s.good("on")
                ),
            ),
        }
    }

    pub fn connection(self, status: &str) -> String {
        let s = self.style;
        let status = match (self.lang, status) {
            (Lang::Zh, "disabled") => s.dim("未连接"),
            (Lang::Zh, "connecting") => s.warn("连接中"),
            (Lang::Zh, "connected") => s.good("已连接"),
            (Lang::Zh, "errored") => s.bad("连接出错，稍后重试"),
            (Lang::Zh, "replaced") => s.warn("同一台设备的另一个实例占着连接，等它让出"),
            (Lang::En, "disabled") => s.dim("not connected"),
            (Lang::En, "connecting") => s.warn("connecting"),
            (Lang::En, "connected") => s.good("connected"),
            (Lang::En, "errored") => s.bad("connection error, will retry"),
            (Lang::En, "replaced") => {
                s.warn("another instance of this device holds the connection")
            }
            (_, other) => other.to_owned(),
        };
        text!(
            self.lang,
            format!("{}{status}", s.bold("连接：")),
            format!("{} {status}", s.bold("Connection:")),
        )
    }

    pub fn paired_count(self, count: usize) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}{count} 台", s.bold("已配对的设备：")),
            format!("{} {count}", s.bold("Paired devices:")),
        )
    }

    // ── 命令沙箱 ──────────────────────────────────────────────────────────

    /// 状态里命令沙箱的一行；`state` 是 `host.status` 的 `commandSandbox`。
    pub fn command_sandbox(self, state: &str) -> String {
        let s = self.style;
        let detail = match (self.lang, state) {
            (Lang::Zh, "ready") => s.good("可用"),
            (Lang::Zh, "missing") => s.warn("没装 bubblewrap，命令逐条批准"),
            (Lang::Zh, "unusable") => s.warn("bubblewrap 用不了，命令逐条批准"),
            (Lang::Zh, "unsupported") => s.dim("这个平台没有，命令逐条批准"),
            (Lang::En, "ready") => s.good("available"),
            (Lang::En, "missing") => {
                s.warn("bubblewrap is not installed; each command needs approval")
            }
            (Lang::En, "unusable") => {
                s.warn("bubblewrap does not work; each command needs approval")
            }
            (Lang::En, "unsupported") => s.dim("not on this platform; each command needs approval"),
            (_, other) => other.to_owned(),
        };
        text!(
            self.lang,
            format!("{}{detail}", s.bold("命令沙箱：")),
            format!("{} {detail}", s.bold("Command sandbox:")),
        )
    }

    /// Linux 上命令沙箱用不了时的建议：没装时给出安装命令（`install`），装了用不了时给出查看原因的命令；修好后重启后台服务
    /// 才认。其他状况（能用、Windows 本来就没有）为 None。
    pub fn sandbox_advice(self, state: &str, install: &str) -> Option<String> {
        let s = self.style;
        let (stop, check) = (s.accent("ftai stop"), s.accent("bwrap --ro-bind / / true"));
        let advice = match (self.lang, state) {
            (Lang::Zh, "missing") => format!(
                "{}：其他设备上发起的对话每跑一条命令都要你批准（可以选总是允许）。装上 bubblewrap 后命令在沙箱里跑，不用逐条批准：\n\n    {}\n\n装好后运行 {stop} 重启后台服务。",
                s.warn("这台机器没有命令沙箱"),
                s.accent(install),
            ),
            (Lang::Zh, "unusable") => format!(
                "{}：这台机器上的 bubblewrap 跑不起来（多见于容器里，或系统限制了非特权用户的命名空间），其他设备上发起的对话每跑一条命令都要你批准（可以选总是允许）。运行 {check} 查看原因，修好后运行 {stop} 重启后台服务。",
                s.warn("命令沙箱用不了"),
            ),
            (Lang::En, "missing") => format!(
                "{}: in conversations started from another device, each command needs your approval (you can choose to always allow one). Install bubblewrap to run commands in a sandbox without asking:\n\n    {}\n\nThen run {stop} to restart the background service.",
                s.warn("This machine has no command sandbox"),
                s.accent(install),
            ),
            (Lang::En, "unusable") => format!(
                "{}: bubblewrap is installed but does not work here (common in containers, or when the system restricts unprivileged user namespaces), so in conversations started from another device each command needs your approval (you can choose to always allow one). Run {check} to see why, then run {stop} to restart the background service once it works.",
                s.warn("The command sandbox does not work"),
            ),
            _ => return None,
        };
        Some(advice)
    }

    // ── 远程控制 ──────────────────────────────────────────────────────────

    pub fn waiting_for_sign_in(self) -> String {
        let s = self.style;
        let login = s.accent("ftai login");
        text!(
            self.lang,
            format!(
                "{}：在另一个终端运行 {login}，登录后远程控制自动连接",
                s.warn("未登录")
            ),
            format!(
                "{}: run {login} in another terminal. Remote control connects once signed in",
                s.warn("Not signed in")
            ),
        )
    }

    /// 开启时问要不要配对确认，方括号里大写的是直接回车时的选择。
    pub fn pairing_question(self, default_required: bool) -> String {
        let choices = self
            .style
            .bold(if default_required { "[Y/n]" } else { "[y/N]" });
        text!(
            self.lang,
            format!(
                "连接到这台机器是否需要配对确认？需要时，要在这里输入新设备上显示的验证码，确认过的之后免确认。{choices} "
            ),
            format!(
                "Require pairing confirmation for devices connecting to this machine? If so, new devices are confirmed here with the code they show, and confirmed ones connect freely afterwards. {choices} "
            ),
        )
    }

    pub fn turned_on(self, pairing_required: bool) -> String {
        let s = self.style;
        let pair = s.accent("ftai remote-control pair");
        match (self.lang, pairing_required) {
            (Lang::Zh, true) => format!(
                "{}。新设备连上来时，运行 {pair}，输入新设备上显示的验证码确认",
                s.good("远程控制已开启")
            ),
            (Lang::Zh, false) => format!(
                "{}：同账号的设备直接连上，不用配对确认",
                s.good("远程控制已开启")
            ),
            (Lang::En, true) => format!(
                "{}. When a new device connects, run {pair} and type the code it shows",
                s.good("Remote control is on")
            ),
            (Lang::En, false) => format!(
                "{}: devices signed in to the same account connect without pairing",
                s.good("Remote control is on")
            ),
        }
    }

    /// 开启后等了一会儿还没连上：此刻的连接状态与怎么办。
    pub fn not_connected_yet(self, status: &str) -> String {
        let s = self.style;
        let check = s.accent("ftai status");
        let login = s.accent("ftai login");
        match (self.lang, status) {
            (Lang::Zh, "errored") => format!(
                "{}，会自动重试。用 {check} 查看",
                s.bad("还没连上远程控制服务")
            ),
            (Lang::Zh, "replaced") => format!(
                "{}：这台机器上另一个 FtAi 开着远程控制，等它关掉后这里会自动连上",
                s.warn("还没连上")
            ),
            (Lang::Zh, "disabled") => {
                format!("{}：先运行 {login} 登录", s.warn("还没连上"))
            }
            (Lang::Zh, _) => format!("{}，稍后用 {check} 查看", s.warn("还在连接")),
            (Lang::En, "errored") => format!(
                "{}; it keeps retrying. Run {check} to check",
                s.bad("Not connected to the remote control service yet")
            ),
            (Lang::En, "replaced") => format!(
                "{}: another FtAi on this machine has remote control on. This one connects once that one turns it off",
                s.warn("Not connected yet")
            ),
            (Lang::En, "disabled") => {
                format!(
                    "{}: run {login} to sign in first",
                    s.warn("Not connected yet")
                )
            }
            (Lang::En, _) => format!("{}; run {check} later to check", s.warn("Still connecting")),
        }
    }

    pub fn serve_hint(self) -> String {
        let s = self.style;
        let serve = s.accent("ftai serve");
        text!(
            self.lang,
            format!(
                "{}{serve}{}",
                s.dim("后台服务不在时（如重启机器后）远程控制也不在：要开机后自动运行，把 "),
                s.dim(" 交给 systemd 之类的进程管理器")
            ),
            format!(
                "{}{serve}{}",
                s.dim(
                    "Remote control stops while the background service is not running (after a reboot, for example). To start it automatically, run "
                ),
                s.dim(" under systemd or another process manager")
            ),
        )
    }

    pub fn turned_off(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}，连着的设备都已断开", s.good("远程控制已关闭")),
            format!(
                "{}; connected devices were disconnected",
                s.good("Remote control is off")
            ),
        )
    }

    // ── 开机自动运行 ──────────────────────────────────────────────────────

    /// 开启远程控制时问要不要开机自动运行，直接回车是要。
    pub fn autostart_question(self) -> String {
        let s = self.style;
        let choices = s.bold("[Y/n]");
        let unit = s.accent("ftai");
        text!(
            self.lang,
            format!(
                "要设置开机自动运行吗？会添加一个 systemd 用户服务 {unit}，服务器重启后远程控制自动恢复；关闭远程控制时一并撤掉。{choices} "
            ),
            format!(
                "Start automatically at boot? This adds a systemd user service named {unit} so remote control comes back after a reboot. It is removed when you turn remote control off. {choices} "
            ),
        )
    }

    pub fn autostart_enabled(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}：服务器重启后远程控制自动恢复",
                s.good("已设置开机自动运行")
            ),
            format!(
                "{}: remote control comes back after a reboot",
                s.good("Autostart is set up")
            ),
        )
    }

    /// 用户级服务要开 linger 才在没人登录时运行，而这台机器不让用户自己开。
    pub fn autostart_needs_linger(self, command: &str) -> String {
        let s = self.style;
        let command = s.accent(command);
        text!(
            self.lang,
            format!(
                "{}：运行 {command}，服务器重启后不用登录也能自动运行",
                s.warn("还差一步")
            ),
            format!(
                "{}: run {command} so it starts at boot without anyone logging in",
                s.warn("One more step")
            ),
        )
    }

    /// 没设置开机自动运行：用户答了不要（`declined`），或不在终端里又没用 `--autostart`。
    pub fn autostart_skipped(self, declined: bool) -> String {
        let s = self.style;
        let flag = s.accent("--autostart");
        let line = match (self.lang, declined) {
            (Lang::Zh, true) => {
                "没有设置开机自动运行：服务器重启后，运行任意 ftai 命令即可恢复远程控制".to_owned()
            }
            (Lang::Zh, false) => format!(
                "没有设置开机自动运行：服务器重启后，运行任意 ftai 命令即可恢复远程控制。要设置，加上 {flag} 再运行一次"
            ),
            (Lang::En, true) => {
                "Autostart is not set up: after a reboot, run any ftai command to bring remote control back".to_owned()
            }
            (Lang::En, false) => format!(
                "Autostart is not set up: after a reboot, run any ftai command to bring remote control back. To set it up, run this again with {flag}"
            ),
        };
        s.dim(&line)
    }

    pub fn autostart_failed(self, error: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{error}", s.warn("开机自动运行没有设置成功")),
            format!("{}: {error}", s.warn("Autostart could not be set up")),
        )
    }

    pub fn autostart_removed(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            s.good("已撤掉开机自动运行"),
            s.good("Autostart is removed")
        )
    }

    pub fn autostart_remove_failed(self, error: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{error}", s.warn("开机自动运行没有撤掉")),
            format!("{}: {error}", s.warn("Autostart could not be removed")),
        )
    }

    /// 状态里开机自动运行的一行。设置过时另说 linger 没开（重启后不会起来）、服务没在跑（没生效）。
    pub fn autostart(self, state: &crate::autostart::State) -> String {
        use crate::autostart::State;
        let s = self.style;
        let status = s.accent("systemctl --user status ftai.service");
        let state = match (self.lang, state) {
            (Lang::Zh, State::Unsupported) => s.dim("这台机器不支持（没有用户级 systemd）"),
            (Lang::En, State::Unsupported) => {
                s.dim("not supported on this machine (no user systemd)")
            }
            (Lang::Zh, State::Off) => s.dim("未设置"),
            (Lang::En, State::Off) => s.dim("off"),
            (Lang::Zh, State::On { running: false, .. }) => format!(
                "{}，运行 {status} 查看原因",
                s.warn("已设置，但服务现在没在运行")
            ),
            (Lang::En, State::On { running: false, .. }) => format!(
                "{}; run {status} to see why",
                s.warn("on, but the service is not running")
            ),
            (
                Lang::Zh,
                State::On {
                    linger: Some(command),
                    ..
                },
            ) => format!(
                "{}：运行 {}",
                s.warn("已设置，但重启后不会自动起来"),
                s.accent(command)
            ),
            (
                Lang::En,
                State::On {
                    linger: Some(command),
                    ..
                },
            ) => format!(
                "{}: run {}",
                s.warn("on, but it will not start after a reboot"),
                s.accent(command)
            ),
            (Lang::Zh, State::On { .. }) => s.good("已设置"),
            (Lang::En, State::On { .. }) => s.good("on"),
        };
        text!(
            self.lang,
            format!("{}{state}", s.bold("开机自动运行：")),
            format!("{} {state}", s.bold("Autostart:")),
        )
    }

    /// `ftai stop` 停了开机自动运行的服务与后台服务：服务仍启用着，下次开机还会起来。
    pub fn stopped_with_autostart(self) -> String {
        let s = self.style;
        let off = s.accent("ftai remote-control off");
        text!(
            self.lang,
            format!(
                "{}下次开机还会起来。要彻底关掉，运行 {off}",
                s.dim("开机自动运行还设置着：")
            ),
            format!(
                "{}it starts again at the next boot. To turn it off for good, run {off}",
                s.dim("Autostart is still on: ")
            ),
        )
    }

    /// 开机自动运行的服务停不掉：它会把后台服务重新拉起来。
    pub fn autostart_stop_failed(self, error: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}，它会把后台服务重新拉起来：{error}",
                s.bad("开机自动运行的服务没有停下")
            ),
            format!(
                "{}, and it will start the background service again: {error}",
                s.bad("The autostart service could not be stopped")
            ),
        )
    }

    pub fn pair_needs_terminal(self) -> &'static str {
        text!(
            self.lang,
            "要在终端里运行：配对时要输入新设备上显示的验证码",
            "Run this in a terminal: pairing needs the code shown on the new device"
        )
    }

    pub fn setup_needs_terminal(self) -> &'static str {
        text!(
            self.lang,
            "要在终端里运行：要看登录码，还要输入桌面端显示的配对数字",
            "Run this in a terminal: it shows a sign-in code and asks for the pairing digits shown in the desktop app"
        )
    }

    /// `ftai setup` 等配对：桌面端添加这台服务器后显示 6 位数字，在这里输入。
    pub fn setup_pair_waiting(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}\n{}",
                s.bold("回到 FtAi 桌面端：它找到这台服务器后会显示一串 6 位数字，在这里输入。用手机连接时，输入手机上显示的验证码。"),
                s.dim("等待配对，按 Ctrl-C 结束。"),
            ),
            format!(
                "{}\n{}",
                s.bold("Back in the FtAi desktop app: once it finds this server it shows 6 digits. Type them here. When connecting from a phone, type the code the phone shows."),
                s.dim("Waiting to pair. Press Ctrl-C to stop."),
            ),
        )
    }

    pub fn setup_done(self) -> String {
        let s = self.style;
        let status = s.accent("ftai status");
        text!(
            self.lang,
            format!(
                "{}：可以在其他设备上使用这台服务器了。之后用 {status} 查看状态",
                s.good("设置完成")
            ),
            format!(
                "{}: you can use this server from your other devices. Run {status} to check on it later",
                s.good("All set")
            ),
        )
    }

    pub fn pair_waiting(self) -> String {
        text!(
            self.lang,
            self.style.dim("等新设备的配对请求，按 Ctrl-C 结束"),
            self.style
                .dim("Waiting for pairing requests from new devices. Press Ctrl-C to stop"),
        )
    }

    pub fn serving(self, pid: u32) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}（进程 {pid}）", s.good("后台服务在运行")),
            format!(
                "{} (pid {pid})",
                s.good("The background service is running")
            ),
        )
    }

    pub fn pairing_prompt(self, device: &str) -> String {
        let s = self.style;
        let device = s.bold(device);
        text!(
            self.lang,
            format!(
                "设备「{device}」{}。输入它上面显示的 6 位验证码后回车，直接回车表示拒绝：",
                s.warn("请求配对")
            ),
            format!(
                "Device \"{device}\" {}. Type the 6-digit code shown on it and press Enter, or just press Enter to reject: ",
                s.warn("asks to pair")
            ),
        )
    }

    /// 纯文本里输入的验证码不是 6 位数字。
    pub fn pairing_code_invalid(self) -> String {
        text!(
            self.lang,
            "验证码是 6 位数字，请重新输入；直接回车表示拒绝",
            "The code is 6 digits. Type it again, or just press Enter to reject"
        )
        .to_owned()
    }

    pub fn pairing_answer(self, answer: &str) -> String {
        let s = self.style;
        match (self.lang, answer) {
            (Lang::Zh, "approved") => format!("{}，这台设备之后免确认", s.good("已允许")),
            (Lang::Zh, "rejected") => s.warn("已拒绝"),
            (Lang::Zh, "mismatch") => {
                format!(
                    "{}，这次配对已结束，请在那台设备上重新发起",
                    s.bad("验证码不对")
                )
            }
            (Lang::Zh, "locked") => format!("{}，暂时不接受新的配对", s.bad("验证码错得太多")),
            (Lang::Zh, "gone") => s.dim("这个配对请求已经结束"),
            (Lang::En, "approved") => {
                format!(
                    "{}. This device no longer needs confirmation",
                    s.good("Approved")
                )
            }
            (Lang::En, "rejected") => s.warn("Rejected"),
            (Lang::En, "mismatch") => format!(
                "{}. This pairing ended; start again on the device",
                s.bad("Wrong code")
            ),
            (Lang::En, "locked") => format!(
                "{}. New pairing requests are paused for a while",
                s.bad("Too many wrong codes")
            ),
            (Lang::En, "gone") => s.dim("This pairing request has ended"),
            (_, other) => other.to_owned(),
        }
    }

    pub fn pairing_ended(self) -> String {
        let ended = text!(
            self.lang,
            "这个配对请求已经结束",
            "This pairing request has ended"
        );
        self.style.dim(ended)
    }

    pub fn paired(self, device: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{}", s.good("已配对"), s.bold(device)),
            format!("{} {}", s.good("Paired:"), s.bold(device)),
        )
    }

    pub fn host_lost(self, reason: &str) -> String {
        text!(
            self.lang,
            self.style
                .warn(&format!("后台服务不在了（{reason}），稍后重新拉起")),
            self.style.warn(&format!(
                "The background service is gone ({reason}); starting it again shortly"
            )),
        )
    }

    // ── 已配对的设备 ──────────────────────────────────────────────────────

    pub fn no_devices(self) -> String {
        text!(
            self.lang,
            self.style.dim("没有已配对的设备"),
            self.style.dim("No paired devices")
        )
    }

    /// 已配对的设备一行：编号（移除时要用）与设备名。
    pub fn device(self, id: &str, name: &str) -> String {
        format!("{}  {name}", self.style.bold(id))
    }

    pub fn revoked(self, name: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{} {}", s.good("已移除"), s.bold(name)),
            format!("{} {}", s.good("Removed"), s.bold(name)),
        )
    }

    /// `revoke` 给的编号不在已配对的设备里。
    pub fn unknown_device(self, id: &str) -> String {
        let s = self.style;
        let devices = s.accent("ftai remote-control devices");
        text!(
            self.lang,
            format!(
                "{} {}：用 {devices} 查看编号",
                s.bad("没有这台已配对的设备"),
                s.bold(id)
            ),
            format!(
                "{} {}: run {devices} to see them",
                s.bad("No paired device with id"),
                s.bold(id)
            ),
        )
    }

    pub fn revoke_question(self, name: &str) -> String {
        text!(
            self.lang,
            format!("移除「{name}」？它会立即断开，之后再连要在这台机器上重新输入验证码确认。"),
            format!(
                "Remove \u{201c}{name}\u{201d}? It disconnects right away and must confirm a code on this machine to connect again."
            ),
        )
    }

    pub fn turn_off_question(self) -> String {
        text!(
            self.lang,
            "关闭远程控制？连着的设备会立即断开，之后都连不上这台机器，直到重新开启。",
            "Turn off remote control? Connected devices disconnect right away and can't reach this machine until you turn it back on.",
        )
        .to_owned()
    }

    pub fn logout_question(self, account: &str) -> String {
        text!(
            self.lang,
            format!("退出「{account}」？远程控制会断开，要登录的功能都用不了，直到重新登录。"),
            format!(
                "Sign out of \u{201c}{account}\u{201d}? Remote control disconnects, and features that need an account stop working until you sign in again."
            ),
        )
    }

    /// 不在终端里运行会断开或撤掉东西的命令，又没带 `--yes`。
    pub fn needs_yes(self, command: &str) -> String {
        let s = self.style;
        let again = s.accent(&format!("{command} --yes"));
        text!(
            self.lang,
            format!("{}：不在终端里运行时，用 {again} 确认", s.bad("没有执行")),
            format!(
                "{}: outside a terminal, confirm with {again}",
                s.bad("Not done")
            ),
        )
    }

    pub fn cancelled(self) -> String {
        text!(self.lang, "已取消", "Cancelled").to_owned()
    }

    /// 纯文本里 `revoke` 没给编号：列表选择只在行内界面里有。
    pub fn revoke_needs_id(self) -> String {
        let s = self.style;
        let devices = s.accent("ftai remote-control devices");
        text!(
            self.lang,
            format!("{}：先用 {devices} 查看编号", s.bad("要给出设备编号")),
            format!("{}: run {devices} to see them", s.bad("Give the device id")),
        )
    }

    // ── 添加码 ────────────────────────────────────────────────────────────

    /// 带添加码登录：桌面端已替用户打开确认页，这里只请用户在浏览器里确认；`complete` 是确认页，以次要样式给出，桌面端的窗口
    /// 被关掉、浏览器没打开时用户自己打开它。
    pub fn join_sign_in(self, device: &str, complete: &str) -> String {
        let s = self.style;
        let fallback = s.dim(&self.browser_fallback(&s.link(complete)));
        text!(
            self.lang,
            format!(
                "\n{}\n{}\n{fallback}\n\n{}",
                s.bold("请在浏览器里确认登录。"),
                format!(
                    "FtAi 桌面端已为这台服务器（{}）打开确认页。",
                    s.bold(device)
                ),
                s.dim("等待确认，按 Ctrl-C 取消。"),
            ),
            format!(
                "\n{}\n{}\n{fallback}\n\n{}",
                s.bold("Confirm the sign-in in your browser."),
                format!(
                    "The FtAi desktop app opened the confirmation page for this server ({}).",
                    s.bold(device)
                ),
                s.dim("Waiting for confirmation. Press Ctrl-C to cancel."),
            ),
        )
    }

    /// 确认页没自动打开时的说法（带添加码登录）。
    pub fn browser_fallback(self, complete: &str) -> String {
        text!(
            self.lang,
            format!("浏览器没有自动打开时，自己打开 {complete}"),
            format!("If the browser did not open, open {complete}"),
        )
    }

    pub fn join_code_invalid(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}：回到 FtAi 桌面端「添加新的 Linux 服务器」，重新生成命令再运行",
                s.bad("这条命令里的添加码已失效")
            ),
            format!(
                "{}: go back to \"Add a new Linux server\" in the FtAi desktop app, get a new command and run it",
                s.bad("The join code in this command is no longer valid")
            ),
        )
    }

    pub fn join_waiting(self, device: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}\n{}",
                format!("正在与 FtAi 桌面端配对这台服务器（{}）…", s.bold(device)),
                s.dim("按 Ctrl-C 结束。"),
            ),
            format!(
                "{}\n{}",
                format!(
                    "Pairing this server ({}) with the FtAi desktop app…",
                    s.bold(device)
                ),
                s.dim("Press Ctrl-C to stop."),
            ),
        )
    }

    /// 自动配对没成：`failed`、`expired`，或宿主不认添加码（`unsupported`）。随后改为手动输入配对数字。
    pub fn join_failed(self, status: &str) -> String {
        let s = self.style;
        let reason = match (self.lang, status) {
            (Lang::Zh, "expired") => "等太久已过期",
            (Lang::Zh, "unsupported") => "这个版本不支持",
            (Lang::Zh, _) => "没有成功",
            (Lang::En, "expired") => "it took too long",
            (Lang::En, "unsupported") => "this version does not support it",
            (Lang::En, _) => "it did not succeed",
        };
        text!(
            self.lang,
            format!("{}（{reason}），改为手动配对", s.warn("自动配对没有完成")),
            format!(
                "{} ({reason}); pair by hand instead",
                s.warn("Automatic pairing did not finish")
            ),
        )
    }

    /// 行内界面里登录码过期后原地换了新的。
    pub fn sign_in_renewed(self) -> String {
        text!(
            self.lang,
            self.style.dim("登录码已过期，换了一个新的"),
            self.style
                .dim("The sign-in code expired; here is a new one"),
        )
    }

    // ── 语言 ──────────────────────────────────────────────────────────────

    pub fn language_saved(self, lang: Lang) -> String {
        let s = self.style;
        let command = s.accent("ftai language");
        text!(
            self.lang,
            format!(
                "{}：{}。之后用 {command} 修改",
                s.good("界面语言"),
                s.bold(lang.name())
            ),
            format!(
                "{} {}. Run {command} to change it",
                s.good("Language:"),
                s.bold(lang.name())
            ),
        )
    }

    /// 纯文本里的 `ftai language`：说当前的语言与怎么改。
    pub fn language_current(self, lang: Lang) -> String {
        let s = self.style;
        let command = s.accent("ftai language zh-CN|en-US");
        text!(
            self.lang,
            format!(
                "{}{}。用 {command} 修改",
                s.bold("界面语言："),
                s.bold(lang.name())
            ),
            format!(
                "{} {}. Run {command} to change it",
                s.bold("Language:"),
                s.bold(lang.name())
            ),
        )
    }

    pub fn bad_language(self, value: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}：{}，可选 zh-CN、en-US",
                s.bad("不认识的语言"),
                s.bold(value)
            ),
            format!(
                "{}: {}. Use zh-CN or en-US",
                s.bad("Unknown language"),
                s.bold(value)
            ),
        )
    }

    // ── 一键设置的总结（纯文本） ──────────────────────────────────────────

    /// 设置好的开机自动运行在纯文本里的说法；`AlreadyOn` 时也说一声。
    pub fn autostart_outcome(self, outcome: &crate::flow::Autostart) -> String {
        use crate::flow::Autostart;
        match outcome {
            Autostart::Unsupported => self.serve_hint(),
            Autostart::AlreadyOn => self.autostart(&crate::autostart::State::On {
                linger: None,
                running: true,
            }),
            Autostart::Declined => self.autostart_skipped(true),
            Autostart::NotAsked => self.autostart_skipped(false),
            Autostart::Enabled { linger: None } => self.autostart_enabled(),
            Autostart::Enabled {
                linger: Some(command),
            } => format!(
                "{}\n{}",
                self.autostart_enabled(),
                self.autostart_needs_linger(command)
            ),
            Autostart::Failed(error) => self.autostart_failed(error),
        }
    }

    // ── 行内界面 ──────────────────────────────────────────────────────────

    pub fn title(self, screen: crate::tui::Screen) -> &'static str {
        use crate::tui::Screen;
        match screen {
            Screen::Setup => text!(self.lang, "设置这台服务器", "Set up this server"),
            Screen::Login => text!(self.lang, "登录 FtAi", "Sign in to FtAi"),
            Screen::TurnOn => text!(self.lang, "开启远程控制", "Turn on remote control"),
            Screen::Pair => text!(self.lang, "确认新设备的配对", "Confirm new devices"),
            Screen::Devices => text!(self.lang, "已配对的设备", "Paired devices"),
            Screen::Language => "选择语言 · Choose a language",
        }
    }

    pub fn step_name(self, step: crate::flow::Step) -> &'static str {
        use crate::flow::Step;
        match step {
            Step::SignIn => text!(self.lang, "登录", "Sign in"),
            Step::Key => text!(self.lang, "模型 Key", "Model key"),
            Step::Remote => text!(self.lang, "远程控制", "Remote control"),
            Step::Pairing => text!(self.lang, "配对", "Pairing"),
        }
    }

    /// 步骤清单里跳过的一步（不是内部账号时的模型 Key）。
    pub fn step_skipped(self) -> &'static str {
        text!(self.lang, "这个账号不需要", "not needed for this account")
    }

    pub fn step_later(self) -> &'static str {
        text!(self.lang, "已跳过，稍后再填", "skipped for now")
    }

    pub fn step_progress(self, done: usize, total: usize) -> String {
        text!(
            self.lang,
            format!("第 {done}/{total} 步"),
            format!("step {done} of {total}")
        )
    }

    pub fn code_heading(self) -> &'static str {
        text!(
            self.lang,
            "在任意设备的浏览器里确认登录，验证码是：",
            "Confirm the sign-in in a browser on any device. The code is:"
        )
    }

    /// 登录码下面的说明：去哪里输入它。
    pub fn code_fallback(self, uri: &str, code: &str, complete: &str) -> String {
        text!(
            self.lang,
            format!("打开 {uri} 输入 {code}，或直接打开 {complete}"),
            format!("Open {uri} and enter {code}, or open {complete}"),
        )
    }

    pub fn browser_heading(self) -> &'static str {
        text!(
            self.lang,
            "请在浏览器里确认登录",
            "Confirm the sign-in in your browser"
        )
    }

    pub fn browser_detail(self, device: &str) -> String {
        text!(
            self.lang,
            format!("FtAi 桌面端已为这台服务器（{device}）打开确认页。"),
            format!(
                "The FtAi desktop app opened the confirmation page for this server ({device})."
            ),
        )
    }

    pub fn key_label(self) -> &'static str {
        text!(self.lang, "Key：", "Key: ")
    }

    pub fn pairing_request(self, device: &str) -> String {
        text!(
            self.lang,
            format!("设备「{device}」请求配对：输入它上面显示的 6 位验证码"),
            format!("Device \"{device}\" asks to pair. Type the 6-digit code it shows"),
        )
    }

    pub fn code_label(self) -> &'static str {
        text!(self.lang, "验证码：", "Code: ")
    }

    pub fn setup_pair_heading(self) -> &'static str {
        text!(
            self.lang,
            "回到 FtAi 桌面端：它找到这台服务器后会显示 6 位数字，到时在这里输入。用手机连接时，输入手机上显示的验证码。",
            "Back in the FtAi desktop app: once it finds this server it shows 6 digits to type here. When connecting from a phone, type the code the phone shows."
        )
    }

    pub fn join_heading(self, device: &str) -> String {
        text!(
            self.lang,
            format!("正在与 FtAi 桌面端配对这台服务器（{device}）…"),
            format!("Pairing this server ({device}) with the FtAi desktop app…"),
        )
    }

    pub fn pair_heading(self) -> &'static str {
        text!(
            self.lang,
            "等新设备的配对请求",
            "Waiting for pairing requests from new devices"
        )
    }

    /// 选择题的题目（行内界面；纯文本的题目带 [Y/n]，见 `pairing_question` 等）。
    pub fn choice_question(self, prompt: &crate::flow::Prompt) -> String {
        use crate::flow::Prompt;
        match prompt {
            Prompt::Pairing { .. } => text!(
                self.lang,
                "连接到这台机器是否需要配对确认？".to_owned(),
                "Require pairing confirmation for devices connecting to this machine?".to_owned()
            ),
            Prompt::Autostart => text!(
                self.lang,
                "要设置开机自动运行吗？会添加 systemd 用户服务 ftai，关闭远程控制时一并撤掉。"
                    .to_owned(),
                "Start automatically at boot? This adds a systemd user service named ftai, removed when you turn remote control off."
                    .to_owned()
            ),
            Prompt::Language { .. } => "界面用哪种语言？ · Which language should ftai use?".to_owned(),
            Prompt::Revoke { name } => text!(
                self.lang,
                format!("移除「{name}」？它要重新配对才能再连上。"),
                format!("Remove \"{name}\"? It has to pair again to reconnect."),
            ),
            Prompt::Device { .. } => text!(
                self.lang,
                "选一台设备移除：".to_owned(),
                "Choose a device to remove:".to_owned()
            ),
            Prompt::Takeover {
                executable,
                version,
            } => self.takeover_question(executable, version.as_deref()),
            Prompt::Secret { .. } | Prompt::PairingCode { .. } => String::new(),
        }
    }

    /// 另一份安装是哪一份：它的目录，带版本。
    fn other_installation(self, executable: &str, version: Option<&str>) -> String {
        let directory = std::path::Path::new(executable)
            .parent()
            .map_or_else(|| executable.to_owned(), |dir| dir.display().to_string());
        match version {
            Some(version) => text!(
                self.lang,
                format!("{directory}，{version}"),
                format!("{directory}, {version}"),
            ),
            None => directory,
        }
    }

    /// `ftai setup` 遇到另一份安装占着数据目录时问的。
    pub fn takeover_question(self, executable: &str, version: Option<&str>) -> String {
        let other = self.other_installation(executable, version);
        text!(
            self.lang,
            format!(
                "这台机器上还有另一份 FtAi（{other}），它的后台服务正在使用这里的数据。改用现在这一份？那一份的后台服务会退出，开机自动运行也改到这一份。"
            ),
            format!(
                "Another FtAi installation ({other}) is running the background service on this machine's data. Switch to this one? The other background service will exit, and starting at boot moves to this installation."
            ),
        )
    }

    /// 普通命令遇到另一份安装占着数据目录：不动它，说明是谁、怎么换过来。
    pub fn occupied(self, executable: &str, version: Option<&str>) -> String {
        let other = self.other_installation(executable, version);
        let setup = self.style.accent("ftai setup");
        text!(
            self.lang,
            format!(
                "这台机器上另一份 FtAi（{other}）的后台服务正在使用这里的数据，现在这一份不会去动它。要改用这一份，运行 {setup}"
            ),
            format!(
                "Another FtAi installation ({other}) is running the background service on this machine's data, and this one leaves it alone. To switch to this installation, run {setup}"
            ),
        )
    }

    /// `ftai serve` 遇到另一份安装占着数据目录：不抢，退出。
    pub fn serve_standing_down(self, executable: &str, version: Option<&str>) -> String {
        let other = self.other_installation(executable, version);
        text!(
            self.lang,
            self.style.warn(&format!(
                "另一份 FtAi（{other}）的后台服务在使用这里的数据，这一份不再守着"
            )),
            self.style.warn(&format!(
                "Another FtAi installation ({other}) is running the background service on this data; this one stands down"
            )),
        )
    }

    pub fn takeover_declined(self) -> String {
        text!(
            self.lang,
            self.style
                .warn("没有改动：仍由另一份 FtAi 的后台服务使用这里的数据"),
            self.style
                .warn("Nothing changed: the other FtAi installation keeps serving this data"),
        )
    }

    /// 选择题的选项，顺序即答案的序号。
    pub fn choices(self, prompt: &crate::flow::Prompt) -> Vec<String> {
        use crate::flow::Prompt;
        let two = |zh: [&str; 2], en: [&str; 2]| {
            text!(self.lang, zh, en)
                .iter()
                .map(|choice| (*choice).to_owned())
                .collect()
        };
        match prompt {
            Prompt::Pairing { .. } => two(
                [
                    "需要：新设备在这里输入验证码确认，确认过的之后免确认",
                    "不需要：同账号的设备直接连上",
                ],
                [
                    "Yes: confirm new devices here with the code they show",
                    "No: devices signed in to the same account connect directly",
                ],
            ),
            Prompt::Autostart => two(["设置", "不设置"], ["Yes", "No"]),
            Prompt::Language { .. } => vec![Lang::Zh.name().to_owned(), Lang::En.name().to_owned()],
            Prompt::Revoke { .. } => two(["移除", "取消"], ["Remove", "Cancel"]),
            Prompt::Takeover { .. } => {
                two(["改用这一份", "取消"], ["Switch to this one", "Cancel"])
            }
            Prompt::Device { devices } => {
                devices.iter().map(|device| device.name.clone()).collect()
            }
            Prompt::Secret { .. } | Prompt::PairingCode { .. } => Vec::new(),
        }
    }

    /// 界面最下面一行的按键说明。
    pub fn hint(self, prompt: Option<&crate::flow::Prompt>, stop_ends: bool) -> String {
        use crate::flow::Prompt;
        match prompt {
            Some(Prompt::Secret { hint, .. }) if !hint.is_empty() => hint.clone(),
            Some(Prompt::Secret { .. }) => text!(
                self.lang,
                "粘贴后按 Enter · Esc 跳过 · Ctrl-C 退出",
                "Paste, then press Enter · Esc to skip · Ctrl-C to quit"
            )
            .to_owned(),
            Some(Prompt::PairingCode { .. }) => text!(
                self.lang,
                "输满 6 位按 Enter 确认 · 空着按 Enter 拒绝 · Ctrl-C 结束",
                "Enter: 6 digits confirm, none rejects · Ctrl-C to stop"
            )
            .to_owned(),
            Some(Prompt::Device { .. }) => text!(
                self.lang,
                "↑↓ 选择 · Enter 移除 · Esc 退出",
                "↑↓ to choose · Enter to remove · Esc to quit"
            )
            .to_owned(),
            // Esc 的含义随问题：取默认（选中的那项）、不设置、取消。英文放不下「to choose」，60 列宽时也要整行看得见
            Some(Prompt::Pairing { .. } | Prompt::Language { .. }) => text!(
                self.lang,
                "↑↓ 选择 · Enter 确认 · Esc 用默认 · Ctrl-C 退出",
                "↑↓ · Enter to confirm · Esc for default · Ctrl-C to quit"
            )
            .to_owned(),
            Some(Prompt::Autostart) => text!(
                self.lang,
                "↑↓ 选择 · Enter 确认 · Esc 不设置 · Ctrl-C 退出",
                "↑↓ · Enter to confirm · Esc to skip · Ctrl-C to quit"
            )
            .to_owned(),
            Some(Prompt::Revoke { .. } | Prompt::Takeover { .. }) => text!(
                self.lang,
                "↑↓ 选择 · Enter 确认 · Esc 取消 · Ctrl-C 退出",
                "↑↓ · Enter to confirm · Esc to cancel · Ctrl-C to quit"
            )
            .to_owned(),
            None if stop_ends => text!(self.lang, "Ctrl-C 结束", "Ctrl-C to stop").to_owned(),
            None => text!(self.lang, "Ctrl-C 退出", "Ctrl-C to quit").to_owned(),
        }
    }

    /// 验证码没输满就按了 Enter。
    pub fn code_missing(self, count: usize) -> String {
        match (self.lang, count) {
            (Lang::Zh, count) => format!("还差 {count} 位"),
            (Lang::En, 1) => "1 more digit to go".to_owned(),
            (Lang::En, count) => format!("{count} more digits to go"),
        }
    }

    /// 设备列表滚动时上面（`up`）或下面还有几台没画出来。
    pub fn more_devices(self, count: usize, up: bool) -> String {
        let arrow = if up { "↑" } else { "↓" };
        match (self.lang, count) {
            (Lang::Zh, count) => format!("{arrow} 还有 {count} 台"),
            (Lang::En, 1) => format!("{arrow} 1 more device"),
            (Lang::En, count) => format!("{arrow} {count} more devices"),
        }
    }

    /// 终端在运行中被拉得放不下行内界面。
    pub fn too_small(self, width: u16, height: u16) -> String {
        text!(
            self.lang,
            format!("终端太小，请把窗口放大到至少 {width} 列、{height} 行"),
            format!("The terminal is too small. Enlarge the window to at least {width}×{height}"),
        )
    }

    pub fn summary_title(self) -> &'static str {
        text!(self.lang, "设置完成", "All set")
    }

    /// 总结里的一行：(标签, 值)。
    pub fn summary_rows(self, summary: &crate::flow::Summary) -> Vec<(&'static str, String)> {
        use crate::flow::Autostart;
        let none = text!(self.lang, "无", "none");
        let paired = if summary.paired.is_empty() {
            none.to_owned()
        } else {
            summary.paired.join(text!(self.lang, "、", ", "))
        };
        let autostart = match (self.lang, &summary.autostart) {
            (Lang::Zh, Autostart::Enabled { linger: None } | Autostart::AlreadyOn) => {
                "已设置，服务器重启后自动恢复".to_owned()
            }
            (
                Lang::Zh,
                Autostart::Enabled {
                    linger: Some(command),
                },
            ) => {
                format!("已设置；还要运行 {command}，重启后不用登录也能运行")
            }
            (Lang::Zh, Autostart::Failed(error)) => format!("没有设置成功：{error}"),
            (Lang::Zh, Autostart::Unsupported) => {
                "这台机器没有用户级 systemd：把 ftai serve 交给进程管理器".to_owned()
            }
            (Lang::Zh, _) => "未设置".to_owned(),
            (Lang::En, Autostart::Enabled { linger: None } | Autostart::AlreadyOn) => {
                "on; it comes back after a reboot".to_owned()
            }
            (
                Lang::En,
                Autostart::Enabled {
                    linger: Some(command),
                },
            ) => {
                format!("on; also run {command} so it starts without anyone logging in")
            }
            (Lang::En, Autostart::Failed(error)) => format!("could not be set up: {error}"),
            (Lang::En, Autostart::Unsupported) => {
                "no user systemd here: run ftai serve under a process manager".to_owned()
            }
            (Lang::En, _) => "off".to_owned(),
        };
        let mut rows = vec![
            (
                text!(self.lang, "本机", "This server"),
                summary.device.clone(),
            ),
            (text!(self.lang, "已配对", "Paired"), paired),
            (text!(self.lang, "开机自动运行", "Autostart"), autostart),
        ];
        if let Some((state, install)) = &summary.sandbox {
            rows.push((
                text!(self.lang, "命令沙箱", "Command sandbox"),
                match (self.lang, state.as_str()) {
                    (Lang::Zh, "missing") => {
                        format!("没装，命令要逐条批准；运行 {install} 后再运行 ftai stop")
                    }
                    (Lang::Zh, _) => {
                        "bubblewrap 用不了，命令要逐条批准；运行 bwrap --ro-bind / / true 查看原因"
                            .to_owned()
                    }
                    (Lang::En, "missing") => format!(
                        "not installed, so each command needs approval; run {install}, then ftai stop"
                    ),
                    (Lang::En, _) => {
                        "bubblewrap does not work, so each command needs approval; run bwrap --ro-bind / / true to see why"
                            .to_owned()
                    }
                },
            ));
        }
        rows.push((
            text!(self.lang, "下一步", "Next"),
            text!(
                self.lang,
                "在其他设备上使用这台服务器；之后用 ftai status 查看状态",
                "use this server from your other devices; run ftai status to check on it"
            )
            .to_owned(),
        ));
        rows
    }

    pub fn qr_saved(self, path: &Path) -> String {
        let s = self.style;
        let path = s.bold(&path.display().to_string());
        text!(
            self.lang,
            format!("{} {path}，用微信扫它", s.good("小程序码已存到")),
            format!(
                "{} {path}. Scan it with WeChat",
                s.good("The mini program code was saved to")
            ),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detect(vars: &[(&str, &str)]) -> Lang {
        Lang::detect(|name| {
            vars.iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_owned())
        })
    }

    /// 先看 LC_ALL，再看 LC_MESSAGES、LANG；空值不算；没有或不是中文时是英文。
    #[test]
    fn the_language_follows_the_locale() {
        assert!(detect(&[("LANG", "zh_CN.UTF-8")]) == Lang::Zh);
        assert!(detect(&[("LC_ALL", "en_US.UTF-8"), ("LANG", "zh_CN.UTF-8")]) == Lang::En);
        assert!(detect(&[("LC_ALL", ""), ("LC_MESSAGES", "zh_TW"), ("LANG", "C")]) == Lang::Zh);
        assert!(detect(&[("LANG", "C.UTF-8")]) == Lang::En);
        assert!(detect(&[]) == Lang::En);
    }

    /// 只有 Linux 上用不了时给建议；能用、Windows 上没有时不说。
    #[test]
    fn the_sandbox_is_recommended_only_when_it_could_work() {
        let zh = Text::new(Lang::Zh, Style::PLAIN);
        for state in ["missing", "unusable"] {
            assert!(zh.sandbox_advice(state, "x").is_some());
        }
        for state in ["ready", "unsupported", ""] {
            assert!(zh.sandbox_advice(state, "x").is_none());
        }
        assert!(
            zh.sandbox_advice("missing", "apk add bubblewrap")
                .unwrap()
                .contains("apk add bubblewrap")
        );
    }

    /// `--lang` 与存下的写法认 zh-CN、en-US，不分大小写。
    #[test]
    fn languages_are_parsed() {
        assert_eq!(Lang::parse("zh-CN"), Some(Lang::Zh));
        assert_eq!(Lang::parse("EN-us"), Some(Lang::En));
        assert_eq!(Lang::parse("zh"), None);
        assert_eq!(Lang::parse(Lang::En.code()), Some(Lang::En));
    }

    /// 两种语言、每条命令的详细用法里，说明都从同一列开始（中文按两列算）；放不下的命令把说明放在下一行的这一列，续行也对齐。
    #[test]
    fn the_usage_columns_line_up() {
        for lang in [Lang::Zh, Lang::En] {
            for topic in TOPICS {
                let usage = Text::new(lang, Style::PLAIN).topic_usage(topic);
                let lines: Vec<&str> = usage.lines().collect();
                let mut from = 0;
                for (zh_command, en_command, zh, en) in topic.lines {
                    let (command, about) = text!(lang, (*zh_command, *zh), (*en_command, *en));
                    let shown = if command.starts_with(' ') {
                        command.to_owned()
                    } else {
                        format!("ftai {command}")
                    };
                    let at = from
                        + lines[from..]
                            .iter()
                            .position(|line| {
                                line.strip_prefix("  ")
                                    .and_then(|line| line.strip_prefix(shown.as_str()))
                                    .is_some_and(|rest| rest.is_empty() || rest.starts_with(' '))
                            })
                            .unwrap_or_else(|| panic!("{shown}"));
                    from = at + 1;
                    let first = usize::from(width(&shown) >= COLUMN);
                    for (offset, part) in about.lines().enumerate() {
                        let line = lines[at + first + offset];
                        let start = line.find(part).unwrap_or_else(|| panic!("{part}"));
                        assert_eq!(width(&line[..start]), 2 + COLUMN, "{line}");
                    }
                }
            }
        }
    }

    /// 顶层帮助按组列出每条命令，名字后的一句话从同一列开始，不带选项。
    #[test]
    fn the_overview_lists_every_command_once() {
        for lang in [Lang::Zh, Lang::En] {
            let usage = Text::new(lang, Style::PLAIN).usage();
            for topic in TOPICS {
                let summary = text!(lang, topic.summary.0, topic.summary.1);
                let line = format!("  {:<width$}{summary}", topic.name, width = NAME_COLUMN);
                assert_eq!(
                    usage.lines().filter(|row| *row == line).count(),
                    1,
                    "{line}"
                );
            }
            assert!(!usage.contains("--pairing"));
        }
    }
}
