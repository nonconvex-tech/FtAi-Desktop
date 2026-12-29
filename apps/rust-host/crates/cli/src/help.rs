//! 命令行帮助、命令元数据与错误排版：中英文共用同一份结构化定义，既渲染 `--help`，也为 Shell 补全提供命令与选项说明。
//!
//! 设计原则：
//! - 顶层 `ftai --help` 只列出面向普通用户的高频命令；面向进程管理器或外部应用集成的底层命令（`serve`、`app`、`plugin`）
//!   默认隐藏，需要时通过 `ftai --help-all` 或 `ftai <命令> --help` 查看。
//! - 所有子命令帮助统一采用「用途 → 用法 → 子命令/选项 → 说明 → 示例」结构，按内容实际显示宽度自适应对齐，避免固定宽列
//!   造成的异常折行。

use ratatui::text::Span;

use crate::messages::{Lang, Text};

/// 顶层帮助里的命令分组。
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Group {
    Common,
    Tasks,
    Remote,
    Service,
    /// 面向进程管理器或外部应用集成的高级命令，仅在 `--help-all` 展示。
    Advanced,
}

impl Group {
    pub fn title(self, lang: Lang) -> &'static str {
        match (lang, self) {
            (Lang::Zh, Group::Common) => "常用命令",
            (Lang::Zh, Group::Tasks) => "AI 任务",
            (Lang::Zh, Group::Remote) => "远程控制与账号",
            (Lang::Zh, Group::Service) => "服务与设置",
            (Lang::Zh, Group::Advanced) => "高级与集成",
            (Lang::En, Group::Common) => "Common",
            (Lang::En, Group::Tasks) => "AI tasks",
            (Lang::En, Group::Remote) => "Remote control & account",
            (Lang::En, Group::Service) => "Service & settings",
            (Lang::En, Group::Advanced) => "Advanced & integrations",
        }
    }
}

/// 一项选项的帮助信息（用于 `--help` 与补全说明）。
pub struct OptionHelp {
    /// 展示用写法（中/英），例如 `"-m, --model <模型>"` / `"-m, --model <id>"`。
    pub spec: (&'static str, &'static str),
    /// 供补全使用的长选项名（例如 `"--model"`）。
    pub long: &'static str,
    /// 供补全使用的短选项名（例如 `Some("-m")`）。
    pub short: Option<&'static str>,
    /// 是否需要紧跟一个参数值。
    pub takes_value: bool,
    /// 一句话说明（中/英），可含 `\n` 分行。
    pub about: (&'static str, &'static str),
}

/// 二级子命令的帮助信息。
pub struct SubcommandHelp {
    pub name: &'static str,
    pub aliases: &'static [&'static str],
    pub summary: (&'static str, &'static str),
    pub usage: &'static [(&'static str, &'static str)],
    pub options: &'static [OptionHelp],
    pub examples: &'static [Example],
}

/// 一条可直接复制运行的示例命令。
pub struct Example {
    pub command: (&'static str, &'static str),
    pub about: (&'static str, &'static str),
}

/// 一条顶层命令的完整元数据。
pub struct CommandHelp {
    pub name: &'static str,
    pub aliases: &'static [&'static str],
    pub group: Group,
    pub hidden: bool,
    pub summary: (&'static str, &'static str),
    pub usage: &'static [(&'static str, &'static str)],
    pub subcommands: &'static [SubcommandHelp],
    pub options: &'static [OptionHelp],
    pub notes: Option<(&'static str, &'static str)>,
    pub examples: &'static [Example],
}

/// `ftai pair` 与 `ftai remote pair` 是同一条命令，说明只写一份。
const PAIR_SUMMARY: (&str, &str) = (
    "用 6 位验证码确认新设备的配对",
    "Confirm a new device with its 6-digit code",
);
const PAIR_WATCH: OptionHelp = OptionHelp {
    spec: ("--watch", "--watch"),
    long: "--watch",
    short: None,
    takes_value: false,
    about: (
        "配对完一台后继续等待下一台",
        "Keep waiting for more devices after pairing one",
    ),
};

/// 顶层全部命令元数据，按帮助中的展示顺序排列。
pub const COMMANDS: &[CommandHelp] = &[
    // ── 常用命令 ──────────────────────────────────────────────────────────
    CommandHelp {
        name: "setup",
        aliases: &[],
        group: Group::Common,
        hidden: false,
        summary: (
            "一键登录并配置这台服务器的远程控制",
            "Sign in and set up remote control for this server",
        ),
        usage: &[
            ("ftai setup", "ftai setup"),
            ("ftai setup --join <添加码>", "ftai setup --join <code>"),
        ],
        subcommands: &[],
        options: &[OptionHelp {
            spec: ("--join <添加码>", "--join <code>"),
            long: "--join",
            short: None,
            takes_value: true,
            about: (
                "桌面端「接入 Linux 服务器」提供的添加码：浏览器确认一次即可自动配对",
                "Join code from \"Add Linux server\" in the desktop app for automatic pairing",
            ),
        }],
        notes: Some((
            "将依次完成：登录 FtAi 账号 → 开启远程控制与开机自启 → 配对首台设备。\n中途按 Ctrl-C 退出后，已完成步骤会保留，再次运行自动跳过。",
            "Walks through signing in, turning on remote control & autostart, and pairing your first device.\nIf interrupted with Ctrl-C, completed steps are kept when you run it again.",
        )),
        examples: &[
            Example {
                command: ("ftai setup", "ftai setup"),
                about: ("按向导完成全部配置", "Run the interactive setup wizard"),
            },
            Example {
                command: ("ftai setup --join <添加码>", "ftai setup --join <code>"),
                about: (
                    "配合桌面端一键添加服务器",
                    "Pair automatically using a desktop join code",
                ),
            },
        ],
    },
    CommandHelp {
        name: "status",
        aliases: &["st"],
        group: Group::Common,
        hidden: false,
        summary: (
            "查看服务、账号和远程控制状态",
            "Show service, account, and remote control status",
        ),
        usage: &[("ftai status", "ftai status")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "只检查当前状态，不会自动启动后台服务；服务未运行时退出码为 1。\n数据目录由环境变量 FTAI_HOST_HOME 指定，默认 ~/.ftai/harness。",
            "Read-only check; does not start the background service (exits with 1 when stopped).\nData directory defaults to ~/.ftai/harness (override with FTAI_HOST_HOME).",
        )),
        examples: &[
            Example {
                command: ("ftai status", "ftai status"),
                about: ("查看整体运行状态", "Check current status"),
            },
            Example {
                command: ("ftai status --lang en", "ftai status --lang zh"),
                about: ("临时以英文查看状态", "Temporarily view status in Chinese"),
            },
        ],
    },
    CommandHelp {
        name: "doctor",
        aliases: &[],
        group: Group::Common,
        hidden: false,
        summary: (
            "检查环境问题并给出修复建议",
            "Diagnose common issues and show exact fix commands",
        ),
        usage: &[("ftai doctor", "ftai doctor")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "检查后台服务、账号与可用模型、远程控制、开机自启、命令沙箱及终端 Tab 补全状态。",
            "Checks the background service, account & models, remote control, autostart, command sandbox, and shell completion.",
        )),
        examples: &[Example {
            command: ("ftai doctor", "ftai doctor"),
            about: ("运行完整环境体检", "Run full environment diagnostics"),
        }],
    },
    // ── AI 任务 ───────────────────────────────────────────────────────────
    CommandHelp {
        name: "run",
        aliases: &[],
        group: Group::Tasks,
        hidden: false,
        summary: (
            "让 AI 执行一次任务",
            "Run a single AI task and print the result",
        ),
        usage: &[
            ("ftai run [选项] <任务内容>", "ftai run [options] <task>"),
            (
                "<命令输出> | ftai run [选项]",
                "<command> | ftai run [options]",
            ),
        ],
        subcommands: &[],
        options: &[
            OptionHelp {
                spec: ("-m, --model <模型>", "-m, --model <id>"),
                long: "--model",
                short: Some("-m"),
                takes_value: true,
                about: (
                    "指定模型（省略时使用当前默认模型，支持 <来源>/<模型>；用 ftai models 查看）",
                    "Model ID (defaults to your default model; also accepts <provider>/<model>; see ftai models)",
                ),
            },
            OptionHelp {
                spec: ("-p, --provider <来源>", "-p, --provider <name>"),
                long: "--provider",
                short: Some("-p"),
                takes_value: true,
                about: (
                    "指定模型来源（仅在多个来源存在同名模型时需要指定）",
                    "Model provider (only needed when multiple providers share a model ID)",
                ),
            },
            OptionHelp {
                spec: ("--reasoning <强度>", "--reasoning <level>"),
                long: "--reasoning",
                short: None,
                takes_value: true,
                about: (
                    "推理强度（各模型支持的档位见 ftai models）",
                    "Reasoning effort (supported levels shown in ftai models)",
                ),
            },
            OptionHelp {
                spec: ("--preset <权限>", "--preset <id>"),
                long: "--preset",
                short: None,
                takes_value: true,
                about: (
                    "工具执行权限，默认 workspace-write\n可选: read-only | workspace-write | danger-full-access",
                    "Tool permission preset (default: workspace-write)\nValues: read-only | workspace-write | danger-full-access",
                ),
            },
            OptionHelp {
                spec: ("-C, --cwd <目录>", "-C, --cwd <dir>"),
                long: "--cwd",
                short: Some("-C"),
                takes_value: true,
                about: (
                    "任务工作目录（默认当前目录）",
                    "Working directory (default: current directory)",
                ),
            },
            OptionHelp {
                spec: ("-s, --session <ID>", "-s, --session <id>"),
                long: "--session",
                short: Some("-s"),
                takes_value: true,
                about: (
                    "继续已有会话，而不是新建会话",
                    "Continue an existing session instead of creating a new one",
                ),
            },
            OptionHelp {
                spec: ("-t, --timeout <秒>", "-t, --timeout <secs>"),
                long: "--timeout",
                short: Some("-t"),
                takes_value: true,
                about: (
                    "超时时间，默认 1800 秒（超时退出码 124）",
                    "Cancel the run after this many seconds (default: 1800, exit code 124)",
                ),
            },
            OptionHelp {
                spec: ("--json", "--json"),
                long: "--json",
                short: None,
                takes_value: false,
                about: (
                    "以 NDJSON 逐行输出过程事件与最终结果（适合脚本解析）",
                    "Stream newline-delimited JSON events and final result to stdout",
                ),
            },
        ],
        notes: Some((
            "非交互执行时，触发需要手动确认的操作会被自动跳过；如需放行命令或写操作，请配合 --preset 调整。\n默认只在 stdout 输出最终回复（进度提示写到 stderr），可直接接入管道。",
            "In non-interactive mode, actions requiring manual approval are declined automatically; adjust --preset if needed.\nOnly the final reply goes to stdout (progress is written to stderr) for clean piping.",
        )),
        examples: &[
            Example {
                command: (
                    "ftai run \"总结当前目录的项目结构\"",
                    "ftai run \"Summarize this repository\"",
                ),
                about: ("使用默认模型执行任务", "Run with your default model"),
            },
            Example {
                command: (
                    "ftai run -m deepseek-v4 \"检查 src/ 里的错误\"",
                    "ftai run -m deepseek-v4 \"Check src/ for bugs\"",
                ),
                about: ("指定模型执行", "Run with a specific model"),
            },
            Example {
                command: (
                    "git diff | ftai run \"生成简洁的 commit 说明\"",
                    "git diff | ftai run \"Write a concise commit message\"",
                ),
                about: ("从标准输入读取内容", "Pipe task input via stdin"),
            },
            Example {
                command: (
                    "ftai run --preset read-only --json \"分析近期提交\"",
                    "ftai run --preset read-only --json \"Analyze recent commits\"",
                ),
                about: ("只读模式 + JSON 事件流", "Read-only mode with JSON output"),
            },
        ],
    },
    CommandHelp {
        name: "models",
        aliases: &[],
        group: Group::Tasks,
        hidden: false,
        summary: (
            "查看可用模型和当前默认模型",
            "List available models and the current default",
        ),
        usage: &[
            ("ftai models", "ftai models"),
            ("ftai models --json", "ftai models --json"),
        ],
        subcommands: &[],
        options: &[OptionHelp {
            spec: ("--json", "--json"),
            long: "--json",
            short: None,
            takes_value: false,
            about: (
                "以 JSON 格式输出完整模型目录",
                "Output the model catalog as JSON",
            ),
        }],
        notes: Some((
            "默认模型与桌面端保持同步；在 ftai run 中省略 -m / -p 时会自动使用带 * 标记的模型。",
            "Your default model is shared with the desktop app and used automatically by ftai run.",
        )),
        examples: &[
            Example {
                command: ("ftai models", "ftai models"),
                about: ("列出所有可用模型", "List all available models"),
            },
            Example {
                command: ("ftai models --json", "ftai models --json"),
                about: ("以 JSON 输出模型信息", "Print model catalog as JSON"),
            },
        ],
    },
    // ── 远程控制与账号 ────────────────────────────────────────────────────
    CommandHelp {
        name: "pair",
        aliases: &[],
        group: Group::Remote,
        hidden: false,
        summary: PAIR_SUMMARY,
        usage: &[("ftai pair [验证码] [--watch]", "ftai pair [code] [--watch]")],
        subcommands: &[],
        options: &[PAIR_WATCH],
        notes: Some((
            "验证码是请求配对的设备上显示的 6 位数字，中间可以有空格。\n多台设备同时请求配对时，会先请你选择要确认的设备。\n不带验证码时在终端里等待配对请求，完成一台后退出。",
            "The code is the 6 digits shown on the device asking to pair; spaces are fine.\nWhen several devices ask at once, you choose which one to confirm.\nWithout a code, waits for a request in the terminal and exits after pairing one device.",
        )),
        examples: &[
            Example {
                command: ("ftai pair 836587", "ftai pair 836587"),
                about: ("用验证码确认新设备", "Confirm a device with its code"),
            },
            Example {
                command: ("ftai pair", "ftai pair"),
                about: ("等待新设备请求配对", "Wait for a device to ask"),
            },
            Example {
                command: ("ftai pair --watch", "ftai pair --watch"),
                about: (
                    "连续确认多台设备（按 Ctrl-C 结束）",
                    "Confirm several devices until Ctrl-C",
                ),
            },
        ],
    },
    CommandHelp {
        name: "remote",
        aliases: &["rc", "remote-control"],
        group: Group::Remote,
        hidden: false,
        summary: (
            "开启/关闭远程控制、配对与管理设备",
            "Turn remote control on/off, pair, and manage devices",
        ),
        usage: &[(
            "ftai remote <子命令> [选项]",
            "ftai remote <subcommand> [options]",
        )],
        subcommands: &[
            SubcommandHelp {
                name: "on",
                aliases: &[],
                summary: (
                    "开启远程控制，并可配置配对方式与开机自启",
                    "Turn remote control on and configure pairing & autostart",
                ),
                usage: &[
                    ("ftai remote on", "ftai remote on"),
                    (
                        "ftai remote on --pairing required|none [--autostart]",
                        "ftai remote on --pairing required|none [--autostart]",
                    ),
                ],
                options: &[
                    OptionHelp {
                        spec: ("--pairing <方式>", "--pairing <mode>"),
                        long: "--pairing",
                        short: None,
                        takes_value: true,
                        about: (
                            "直接指定配对方式（可选: required 需确认 | none 同账号免确认）",
                            "Set pairing mode without prompting (required | none)",
                        ),
                    },
                    OptionHelp {
                        spec: ("--autostart", "--autostart"),
                        long: "--autostart",
                        short: None,
                        takes_value: false,
                        about: (
                            "直接开启开机自动运行（Linux）",
                            "Enable autostart at boot without prompting (Linux)",
                        ),
                    },
                ],
                examples: &[
                    Example {
                        command: ("ftai remote on", "ftai remote on"),
                        about: ("交互式开启远程控制", "Turn on interactively"),
                    },
                    Example {
                        command: (
                            "ftai remote on --pairing required --autostart",
                            "ftai remote on --pairing required --autostart",
                        ),
                        about: (
                            "开启需配对确认的远程控制并启用开机自启",
                            "Enable with pairing confirmation and autostart",
                        ),
                    },
                ],
            },
            SubcommandHelp {
                name: "off",
                aliases: &[],
                summary: (
                    "关闭远程控制并断开已连接设备",
                    "Turn remote control off and disconnect devices",
                ),
                usage: &[("ftai remote off [-y|--yes]", "ftai remote off [-y|--yes]")],
                options: &[OptionHelp {
                    spec: ("-y, --yes", "-y, --yes"),
                    long: "--yes",
                    short: Some("-y"),
                    takes_value: false,
                    about: ("跳过确认直接关闭", "Skip confirmation prompt"),
                }],
                examples: &[Example {
                    command: ("ftai remote off -y", "ftai remote off -y"),
                    about: ("直接关闭远程控制", "Turn off without prompting"),
                }],
            },
            SubcommandHelp {
                name: "status",
                aliases: &[],
                summary: ("查看远程控制连接与设备状态", "Show remote control status"),
                usage: &[("ftai remote status", "ftai remote status")],
                options: &[],
                examples: &[Example {
                    command: ("ftai remote status", "ftai remote status"),
                    about: ("查看远程控制状态", "Check remote control status"),
                }],
            },
            SubcommandHelp {
                name: "pair",
                aliases: &[],
                summary: PAIR_SUMMARY,
                usage: &[(
                    "ftai remote pair [验证码] [--watch]",
                    "ftai remote pair [code] [--watch]",
                )],
                options: &[PAIR_WATCH],
                examples: &[Example {
                    command: ("ftai pair 836587", "ftai pair 836587"),
                    about: (
                        "简写形式，用验证码确认新设备",
                        "Short form: confirm a device with its code",
                    ),
                }],
            },
            SubcommandHelp {
                name: "devices",
                aliases: &["ls"],
                summary: ("查看或管理已配对设备", "List or manage paired devices"),
                usage: &[("ftai remote devices", "ftai remote devices")],
                options: &[],
                examples: &[Example {
                    command: ("ftai remote devices", "ftai remote devices"),
                    about: ("查看已配对设备列表", "List paired devices"),
                }],
            },
            SubcommandHelp {
                name: "revoke",
                aliases: &["rm"],
                summary: ("移除一台已配对设备", "Remove a paired device"),
                usage: &[
                    ("ftai remote revoke", "ftai remote revoke"),
                    (
                        "ftai remote revoke <设备ID> [-y|--yes]",
                        "ftai remote revoke <id> [-y|--yes]",
                    ),
                ],
                options: &[OptionHelp {
                    spec: ("-y, --yes", "-y, --yes"),
                    long: "--yes",
                    short: Some("-y"),
                    takes_value: false,
                    about: ("跳过确认直接移除", "Skip confirmation prompt"),
                }],
                examples: &[
                    Example {
                        command: ("ftai remote revoke", "ftai remote revoke"),
                        about: ("从列表中选择设备移除", "Pick a device interactively"),
                    },
                    Example {
                        command: ("ftai remote revoke <ID> -y", "ftai remote revoke <id> -y"),
                        about: ("按 ID 直接移除设备", "Revoke a device by ID"),
                    },
                ],
            },
            SubcommandHelp {
                name: "qr",
                aliases: &[],
                summary: (
                    "将手机扫码用的微信小程序码保存为图片",
                    "Save the WeChat mini-program QR code to an image file",
                ),
                usage: &[("ftai remote qr <文件路径>", "ftai remote qr <file>")],
                options: &[],
                examples: &[Example {
                    command: ("ftai remote qr ftai-qr.png", "ftai remote qr ftai-qr.png"),
                    about: (
                        "导出小程序码到当前目录",
                        "Save QR image to current directory",
                    ),
                }],
            },
        ],
        options: &[],
        notes: Some((
            "简写别名：ftai rc（兼容旧写法 ftai remote-control）。",
            "Aliases: ftai rc, ftai remote-control.",
        )),
        examples: &[
            Example {
                command: ("ftai remote on", "ftai remote on"),
                about: ("开启远程控制", "Turn on remote control"),
            },
            Example {
                command: ("ftai pair <验证码>", "ftai pair <code>"),
                about: ("用验证码确认新设备", "Confirm a device with its code"),
            },
            Example {
                command: ("ftai remote devices", "ftai remote devices"),
                about: ("查看或移除已配对设备", "View or remove paired devices"),
            },
        ],
    },
    CommandHelp {
        name: "login",
        aliases: &[],
        group: Group::Remote,
        hidden: false,
        summary: ("登录 FtAi 账号", "Sign in to your FtAi account"),
        usage: &[("ftai login", "ftai login")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "终端会显示一次性验证码，在任意设备的浏览器里打开链接确认即可完成登录。",
            "Displays a one-time code to confirm in any browser.",
        )),
        examples: &[Example {
            command: ("ftai login", "ftai login"),
            about: ("开始登录流程", "Start sign-in flow"),
        }],
    },
    CommandHelp {
        name: "logout",
        aliases: &[],
        group: Group::Remote,
        hidden: false,
        summary: ("退出当前登录账号", "Sign out of the current account"),
        usage: &[("ftai logout [-y|--yes]", "ftai logout [-y|--yes]")],
        subcommands: &[],
        options: &[OptionHelp {
            spec: ("-y, --yes", "-y, --yes"),
            long: "--yes",
            short: Some("-y"),
            takes_value: false,
            about: ("跳过确认直接退出", "Skip confirmation prompt"),
        }],
        notes: None,
        examples: &[
            Example {
                command: ("ftai logout", "ftai logout"),
                about: ("确认后退出登录", "Sign out with confirmation"),
            },
            Example {
                command: ("ftai logout -y", "ftai logout -y"),
                about: ("直接退出登录（适合脚本）", "Sign out without prompting"),
            },
        ],
    },
    // ── 服务与设置 ────────────────────────────────────────────────────────
    CommandHelp {
        name: "start",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: ("启动后台服务", "Start the background service"),
        usage: &[("ftai start", "ftai start")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "服务已在运行时不会重复启动。Linux 上若已开启开机自启，会通过 systemd 用户服务启动。在 macOS / Windows 上打开 FtAi Desktop。",
            "No-op if already running. Uses the systemd user service on Linux when autostart is enabled. On macOS/Windows, opens FtAi Desktop.",
        )),
        examples: &[Example {
            command: ("ftai start", "ftai start"),
            about: ("启动后台服务", "Start the background service"),
        }],
    },
    CommandHelp {
        name: "stop",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: ("停止后台服务", "Stop the background service"),
        usage: &[("ftai stop", "ftai stop")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "若有正在进行的对话，会等待当前轮次结束后优雅退出。如已开启开机自启，下次重启仍会自动启动。在 macOS / Windows 上退出 FtAi Desktop。",
            "Waits for active turns to finish before stopping. If autostart is enabled, it will still start on next boot. On macOS/Windows, quits FtAi Desktop.",
        )),
        examples: &[Example {
            command: ("ftai stop", "ftai stop"),
            about: ("停止后台服务", "Stop the background service"),
        }],
    },
    CommandHelp {
        name: "restart",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: ("重启后台服务", "Restart the background service"),
        usage: &[("ftai restart", "ftai restart")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "安装命令沙箱或修改环境配置后，可运行此命令使改动生效。在 macOS / Windows 上重启 FtAi Desktop。",
            "Use after installing the command sandbox or changing environment settings. On macOS/Windows, restarts FtAi Desktop.",
        )),
        examples: &[Example {
            command: ("ftai restart", "ftai restart"),
            about: ("重启后台服务", "Restart the background service"),
        }],
    },
    CommandHelp {
        name: "upgrade",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: ("升级到最新版本", "Upgrade to the latest version"),
        usage: &[("ftai upgrade", "ftai upgrade")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "仅适用于 Linux 命令行安装包（macOS / Windows 请在桌面端内更新）。已是最新时不会重复下载，登录与会话数据会完整保留。",
            "For standalone Linux CLI installs (macOS/Windows update with the desktop app). Keeps your sign-in and conversations.",
        )),
        examples: &[Example {
            command: ("ftai upgrade", "ftai upgrade"),
            about: ("检查并升级到最新版本", "Check and upgrade to latest"),
        }],
    },
    CommandHelp {
        name: "telemetry",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: (
            "关闭桌面端匿名活跃统计",
            "Disable anonymous activity statistics for FtAi Desktop",
        ),
        usage: &[("ftai telemetry disable", "ftai telemetry disable")],
        subcommands: &[SubcommandHelp {
            name: "disable",
            aliases: &[],
            summary: (
                "在本机关闭匿名活跃统计，不联网，也不启动后台服务",
                "Opt out of anonymous activity statistics locally, without network access or starting the service",
            ),
            usage: &[("ftai telemetry disable", "ftai telemetry disable")],
            options: &[],
            examples: &[Example {
                command: ("ftai telemetry disable", "ftai telemetry disable"),
                about: (
                    "可在首次启动桌面端前运行，支持重复执行",
                    "Run before opening FtAi Desktop for the first time. Safe to repeat",
                ),
            }],
        }],
        options: &[],
        notes: Some((
            "选择保存在当前数据目录。若后台服务正在运行，请在桌面端设置中关闭，或先停止服务再试。",
            "Your choice is saved in the current data directory. If the service is running, opt out in the desktop app's settings or stop the service and retry.",
        )),
        examples: &[],
    },
    CommandHelp {
        name: "completion",
        aliases: &[],
        group: Group::Service,
        hidden: false,
        summary: (
            "安装或导出终端 Tab 补全",
            "Install or print shell Tab completion",
        ),
        usage: &[
            (
                "ftai completion install [--shell bash|zsh|fish]",
                "ftai completion install [--shell bash|zsh|fish]",
            ),
            (
                "ftai completion uninstall [--shell bash|zsh|fish]",
                "ftai completion uninstall [--shell bash|zsh|fish]",
            ),
            (
                "ftai completion bash|zsh|fish",
                "ftai completion bash|zsh|fish",
            ),
        ],
        subcommands: &[
            SubcommandHelp {
                name: "install",
                aliases: &[],
                summary: (
                    "自动为当前终端安装 Tab 补全配置",
                    "Automatically install Tab completion for your shell",
                ),
                usage: &[
                    ("ftai completion install", "ftai completion install"),
                    (
                        "ftai completion install --shell bash|zsh|fish",
                        "ftai completion install --shell bash|zsh|fish",
                    ),
                ],
                options: &[OptionHelp {
                    spec: ("--shell <终端>", "--shell <shell>"),
                    long: "--shell",
                    short: None,
                    takes_value: true,
                    about: (
                        "指定目标 Shell（可选: bash | zsh | fish，默认自动检测 $SHELL）",
                        "Target shell (bash | zsh | fish; defaults to $SHELL)",
                    ),
                }],
                examples: &[
                    Example {
                        command: ("ftai completion install", "ftai completion install"),
                        about: ("自动检测并安装补全", "Auto-detect shell and install"),
                    },
                    Example {
                        command: (
                            "ftai completion install --shell zsh",
                            "ftai completion install --shell zsh",
                        ),
                        about: ("为 zsh 安装补全", "Install completion for zsh"),
                    },
                ],
            },
            SubcommandHelp {
                name: "uninstall",
                aliases: &[],
                summary: (
                    "移除已安装的 Tab 补全配置",
                    "Remove installed Tab completion",
                ),
                usage: &[(
                    "ftai completion uninstall [--shell bash|zsh|fish]",
                    "ftai completion uninstall [--shell bash|zsh|fish]",
                )],
                options: &[OptionHelp {
                    spec: ("--shell <终端>", "--shell <shell>"),
                    long: "--shell",
                    short: None,
                    takes_value: true,
                    about: (
                        "指定目标 Shell（可选: bash | zsh | fish，默认自动检测 $SHELL）",
                        "Target shell (bash | zsh | fish; defaults to $SHELL)",
                    ),
                }],
                examples: &[Example {
                    command: ("ftai completion uninstall", "ftai completion uninstall"),
                    about: (
                        "移除当前终端的补全配置",
                        "Remove completion for current shell",
                    ),
                }],
            },
            SubcommandHelp {
                name: "bash",
                aliases: &[],
                summary: ("打印 bash 补全脚本", "Print bash completion script"),
                usage: &[("ftai completion bash", "ftai completion bash")],
                options: &[],
                examples: &[],
            },
            SubcommandHelp {
                name: "zsh",
                aliases: &[],
                summary: ("打印 zsh 补全脚本", "Print zsh completion script"),
                usage: &[("ftai completion zsh", "ftai completion zsh")],
                options: &[],
                examples: &[],
            },
            SubcommandHelp {
                name: "fish",
                aliases: &[],
                summary: ("打印 fish 补全脚本", "Print fish completion script"),
                usage: &[("ftai completion fish", "ftai completion fish")],
                options: &[],
                examples: &[],
            },
        ],
        options: &[],
        notes: Some((
            "推荐直接运行 ftai completion install；补全支持命令说明，且在后台服务运行时自动补全模型与已配对设备。",
            "Run ftai completion install for one-step setup. Includes descriptions and dynamic model/device completion when the service is running.",
        )),
        examples: &[
            Example {
                command: ("ftai completion install", "ftai completion install"),
                about: (
                    "一键安装当前终端的 Tab 补全",
                    "Install completion automatically",
                ),
            },
            Example {
                command: (
                    r#"eval "$(ftai completion zsh)""#,
                    r#"eval "$(ftai completion zsh)""#,
                ),
                about: (
                    "在当前 zsh 会话立即生效",
                    "Enable immediately in current zsh",
                ),
            },
        ],
    },
    CommandHelp {
        name: "language",
        aliases: &["lang"],
        group: Group::Service,
        hidden: false,
        summary: (
            "切换显示语言（中文 / English）",
            "Switch display language (Chinese / English)",
        ),
        usage: &[
            ("ftai language", "ftai language"),
            ("ftai language zh|en", "ftai language zh|en"),
        ],
        subcommands: &[],
        options: &[],
        notes: Some((
            "也接受完整写法 zh-CN / en-US。使用 --lang <语言> 或环境变量 FTAICLI_LANG 可临时覆盖而不保存。",
            "Also accepts zh-CN / en-US. Use --lang <lang> or FTAICLI_LANG to override temporarily.",
        )),
        examples: &[
            Example {
                command: ("ftai language", "ftai language"),
                about: ("交互式选择语言", "Choose language interactively"),
            },
            Example {
                command: ("ftai language zh", "ftai language en"),
                about: ("切换为简体中文", "Switch to English"),
            },
        ],
    },
    // ── 高级与集成（默认隐藏，--help-all 可见） ────────────────────────────
    CommandHelp {
        name: "serve",
        aliases: &[],
        group: Group::Advanced,
        hidden: true,
        summary: (
            "前台守护后台服务（供 systemd 等进程管理器调用）",
            "Keep the background service running (for systemd or process managers)",
        ),
        usage: &[("ftai serve", "ftai serve")],
        subcommands: &[],
        options: &[],
        notes: Some((
            "此命令会阻塞当前终端并持续守护后台服务，普通用户请使用 ftai start / ftai restart。仅适用于 Linux 命令行安装包。",
            "Blocks the foreground to supervise the background service. For everyday use, prefer ftai start / ftai restart. For standalone Linux CLI installs only.",
        )),
        examples: &[],
    },
    CommandHelp {
        name: "app",
        aliases: &[],
        group: Group::Advanced,
        hidden: true,
        summary: (
            "为外部应用启动指定 profile 的插件进程",
            "Launch a profile's plugin process for an external application",
        ),
        usage: &[(
            "ftai app --profile <名称> [--preset <权限>] [-- 参数...]",
            "ftai app --profile <name> [--preset <id>] [-- args...]",
        )],
        subcommands: &[],
        options: &[
            OptionHelp {
                spec: ("--profile <名称>", "--profile <name>"),
                long: "--profile",
                short: None,
                takes_value: true,
                about: (
                    "外部应用使用的插件 profile 名称（必填）",
                    "Plugin profile name (required)",
                ),
            },
            OptionHelp {
                spec: ("--preset <权限>", "--preset <id>"),
                long: "--preset",
                short: None,
                takes_value: true,
                about: (
                    "应用会话的默认权限预设（可选: read-only | workspace-write | danger-full-access）",
                    "Permission preset for sessions created by this app",
                ),
            },
        ],
        notes: Some((
            "`--` 之后的参数原样交给插件，stdin/stdout/stderr 透传至插件进程。",
            "Arguments after `--` are forwarded verbatim to plugins with stdio attached.",
        )),
        examples: &[],
    },
    CommandHelp {
        name: "plugin",
        aliases: &[],
        group: Group::Advanced,
        hidden: true,
        summary: (
            "管理外部应用 profile 内的插件",
            "Manage plugins in an external application profile",
        ),
        usage: &[
            (
                "ftai plugin --profile <名称> add <包名或路径>",
                "ftai plugin --profile <name> add <package>",
            ),
            (
                "ftai plugin --profile <名称> remove <包名>",
                "ftai plugin --profile <name> remove <package>",
            ),
            (
                "ftai plugin --profile <名称> list",
                "ftai plugin --profile <name> list",
            ),
        ],
        subcommands: &[
            SubcommandHelp {
                name: "add",
                aliases: &[],
                summary: (
                    "安装插件到指定 profile",
                    "Install a plugin into the profile",
                ),
                usage: &[(
                    "ftai plugin --profile <名称> add <包名或.tgz>",
                    "ftai plugin --profile <name> add <package>",
                )],
                options: &[],
                examples: &[],
            },
            SubcommandHelp {
                name: "remove",
                aliases: &[],
                summary: (
                    "从指定 profile 卸载插件",
                    "Remove a plugin from the profile",
                ),
                usage: &[(
                    "ftai plugin --profile <名称> remove <包名>",
                    "ftai plugin --profile <name> remove <package>",
                )],
                options: &[],
                examples: &[],
            },
            SubcommandHelp {
                name: "list",
                aliases: &[],
                summary: ("列出指定 profile 中的插件", "List plugins in the profile"),
                usage: &[(
                    "ftai plugin --profile <名称> list",
                    "ftai plugin --profile <name> list",
                )],
                options: &[],
                examples: &[],
            },
        ],
        options: &[OptionHelp {
            spec: ("--profile <名称>", "--profile <name>"),
            long: "--profile",
            short: None,
            takes_value: true,
            about: (
                "目标 profile 名称（必填；个人日常插件请在桌面端设置页管理）",
                "Target profile name (required; manage personal plugins in desktop Settings)",
            ),
        }],
        notes: None,
        examples: &[],
    },
    CommandHelp {
        name: "version",
        aliases: &[],
        group: Group::Advanced,
        hidden: true,
        summary: ("显示版本号", "Show version"),
        usage: &[("ftai version", "ftai version")],
        subcommands: &[],
        options: &[],
        notes: None,
        examples: &[],
    },
];

/// 按名称或别名查找顶层命令元数据。
pub fn find_command(name: &str) -> Option<&'static CommandHelp> {
    COMMANDS
        .iter()
        .find(|cmd| cmd.name == name || cmd.aliases.contains(&name))
}

/// 按名称或别名查找某命令下的二级子命令元数据。
pub fn find_subcommand(cmd: &CommandHelp, name: &str) -> Option<&'static SubcommandHelp> {
    cmd.subcommands
        .iter()
        .find(|sub| sub.name == name || sub.aliases.contains(&name))
}

/// 计算字符串在终端中的显示列数（兼容中英文宽字符）。
pub fn display_width(text: &str) -> usize {
    Span::raw(text).width()
}

/// 顶层帮助输出。`show_all` 为 true 时额外列出高级与集成命令。
pub fn render_overview(text: Text, show_all: bool) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = String::new();
    out += &match lang {
        Lang::Zh => format!(
            "{} — 管理远程控制、后台服务，或在终端直接让 AI 执行任务。\n\n{}\n  {}\n",
            s.bold("FtAi 命令行工具"),
            s.bold("用法:"),
            s.accent("ftai <命令> [选项]"),
        ),
        Lang::En => format!(
            "{} — manage remote control, the background service, or run AI tasks from your terminal.\n\n{}\n  {}\n",
            s.bold("FtAi CLI"),
            s.bold("Usage:"),
            s.accent("ftai <command> [options]"),
        ),
    };

    let visible: Vec<&CommandHelp> = COMMANDS
        .iter()
        .filter(|cmd| show_all || !cmd.hidden)
        .collect();
    let name_col = visible
        .iter()
        .map(|cmd| display_width(cmd.name))
        .max()
        .unwrap_or(10)
        + 3;

    let mut current_group = None;
    for cmd in &visible {
        if current_group != Some(cmd.group) {
            current_group = Some(cmd.group);
            out += &format!("\n{}:\n", s.bold(cmd.group.title(lang)));
        }
        let gap = " ".repeat(name_col.saturating_sub(display_width(cmd.name)).max(2));
        out += &format!("  {}{gap}{}\n", s.accent(cmd.name), pick(lang, cmd.summary));
    }

    // 全局选项
    out += &format!(
        "\n{}:\n",
        s.bold(match lang {
            Lang::Zh => "全局选项",
            Lang::En => "Global options",
        })
    );
    let globals: &[(&str, &str)] = match lang {
        Lang::Zh => &[
            ("--lang <语言>", "临时指定本次输出语言（zh / en）"),
            ("-h, --help", "查看帮助（--help-all 显示全部高级命令）"),
            ("-V, --version", "显示版本号"),
        ],
        Lang::En => &[
            (
                "--lang <lang>",
                "Override output language for this run (zh / en)",
            ),
            (
                "-h, --help",
                "Show help (--help-all includes advanced commands)",
            ),
            ("-V, --version", "Show version"),
        ],
    };
    render_aligned_rows(&mut out, globals, |k| s.bold(k));

    // 快速开始示例
    out += &format!(
        "\n{}:\n",
        s.bold(match lang {
            Lang::Zh => "快速开始",
            Lang::En => "Quick start",
        })
    );
    let quick: &[(&str, &str)] = match lang {
        Lang::Zh => &[
            ("ftai setup", "首次登录并配置远程控制"),
            ("ftai pair <验证码>", "用 6 位验证码确认新设备的配对"),
            ("ftai status", "查看当前运行状态"),
            (
                "ftai run \"总结当前目录的报错日志\"",
                "使用默认模型执行任务",
            ),
            ("ftai completion install", "为当前终端开启 Tab 命令补全"),
        ],
        Lang::En => &[
            ("ftai setup", "Sign in and set up remote control"),
            (
                "ftai pair <code>",
                "Confirm a new device with its 6-digit code",
            ),
            ("ftai status", "Check current status"),
            (
                "ftai run \"Summarize recent errors\"",
                "Run a task with your default model",
            ),
            (
                "ftai completion install",
                "Enable Tab completion for your shell",
            ),
        ],
    };
    render_aligned_rows(&mut out, quick, |k| s.accent(k));

    out += &match lang {
        Lang::Zh => format!(
            "\n运行 {} 查看具体用法和示例。",
            s.accent("ftai <命令> --help")
        ),
        Lang::En => format!(
            "\nRun {} for detailed usage and examples.",
            s.accent("ftai <command> --help")
        ),
    };
    out
}

/// 单个顶层命令的详细帮助。
pub fn render_command(text: Text, cmd: &CommandHelp) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = format!("{}\n", pick(lang, cmd.summary));

    if !cmd.usage.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "用法",
                Lang::En => "Usage",
            })
        );
        for line in cmd.usage {
            out += &format!("  {}\n", s.accent(pick(lang, *line)));
        }
    }

    if !cmd.subcommands.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "子命令",
                Lang::En => "Subcommands",
            })
        );
        let rows: Vec<(&str, &str)> = cmd
            .subcommands
            .iter()
            .map(|sub| (sub.name, pick(lang, sub.summary)))
            .collect();
        render_aligned_rows(&mut out, &rows, |k| s.accent(k));
    }

    if !cmd.options.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "选项",
                Lang::En => "Options",
            })
        );
        let mut rows: Vec<(&str, &str)> = cmd
            .options
            .iter()
            .map(|opt| (pick(lang, opt.spec), pick(lang, opt.about)))
            .collect();
        rows.push((
            "-h, --help",
            match lang {
                Lang::Zh => "查看帮助",
                Lang::En => "Show help",
            },
        ));
        render_aligned_rows(&mut out, &rows, |k| s.bold(k));
    }

    if let Some(notes) = cmd.notes {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "说明",
                Lang::En => "Notes",
            })
        );
        for line in pick(lang, notes).lines() {
            out += &format!("  {}\n", s.dim(line));
        }
    }

    if !cmd.examples.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "示例",
                Lang::En => "Examples",
            })
        );
        render_examples(&mut out, lang, s, cmd.examples);
    }

    if !cmd.subcommands.is_empty() {
        out += &match lang {
            Lang::Zh => format!(
                "\n运行 {} 查看子命令选项。",
                s.accent(&format!("ftai {} <子命令> --help", cmd.name))
            ),
            Lang::En => format!(
                "\nRun {} for subcommand options.",
                s.accent(&format!("ftai {} <subcommand> --help", cmd.name))
            ),
        };
    }

    out.trim_end().to_owned()
}

/// 二级子命令的详细帮助（例如 `ftai remote on --help`）。
pub fn render_subcommand(text: Text, cmd: &CommandHelp, sub: &SubcommandHelp) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = format!("{}\n", pick(lang, sub.summary));

    if !sub.usage.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "用法",
                Lang::En => "Usage",
            })
        );
        for line in sub.usage {
            out += &format!("  {}\n", s.accent(pick(lang, *line)));
        }
    }

    if !sub.options.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "选项",
                Lang::En => "Options",
            })
        );
        let mut rows: Vec<(&str, &str)> = sub
            .options
            .iter()
            .map(|opt| (pick(lang, opt.spec), pick(lang, opt.about)))
            .collect();
        rows.push((
            "-h, --help",
            match lang {
                Lang::Zh => "查看帮助",
                Lang::En => "Show help",
            },
        ));
        render_aligned_rows(&mut out, &rows, |k| s.bold(k));
    }

    if !sub.examples.is_empty() {
        out += &format!(
            "\n{}:\n",
            s.bold(match lang {
                Lang::Zh => "示例",
                Lang::En => "Examples",
            })
        );
        render_examples(&mut out, lang, s, sub.examples);
    }

    let _ = cmd;
    out.trim_end().to_owned()
}

/// 无参数直接运行 `ftai` 时的终端快捷引导。`alert` 是有设备在等确认配对时的提醒，放在最上面。
pub fn render_bare_guide(
    text: Text,
    alert: Option<&str>,
    status_lines: &[String],
    needs_setup: bool,
) -> String {
    let s = text.style();
    let lang = text.lang();
    let mut out = String::new();
    out += &format!(
        "{}\n\n",
        s.bold(match lang {
            Lang::Zh => "FtAi 命令行工具",
            Lang::En => "FtAi CLI",
        })
    );
    push_alert(&mut out, alert);
    for line in status_lines {
        out += &format!("  {line}\n");
    }
    out += "\n";
    out += &format!(
        "{}:\n",
        s.bold(match lang {
            Lang::Zh => "常用操作",
            Lang::En => "Common commands",
        })
    );
    let actions: &[(&str, &str)] = match (lang, needs_setup) {
        (Lang::Zh, true) => &[
            ("ftai setup", "一键登录并配置远程控制（推荐首次运行）"),
            ("ftai status", "查看服务、账号和远程控制状态"),
            ("ftai doctor", "检查环境问题并获取修复命令"),
            ("ftai --help", "查看全部命令与示例"),
        ],
        (Lang::Zh, false) => &[
            ("ftai status", "查看完整运行状态"),
            ("ftai run \"你的任务\"", "使用默认模型让 AI 执行任务"),
            ("ftai models", "查看可用模型列表"),
            ("ftai remote devices", "管理已配对设备"),
            ("ftai --help", "查看全部命令与示例"),
        ],
        (Lang::En, true) => &[
            (
                "ftai setup",
                "Sign in and configure remote control (recommended)",
            ),
            (
                "ftai status",
                "Show service, account, and remote control status",
            ),
            ("ftai doctor", "Check your environment for issues"),
            ("ftai --help", "Show all commands and examples"),
        ],
        (Lang::En, false) => &[
            ("ftai status", "Show full status"),
            (
                "ftai run \"your task\"",
                "Run a task with your default model",
            ),
            ("ftai models", "List available models"),
            ("ftai remote devices", "Manage paired devices"),
            ("ftai --help", "Show all commands and examples"),
        ],
    };
    render_aligned_rows(&mut out, actions, |k| s.accent(k));
    out.trim_end().to_owned()
}

/// 状态上方的提醒，缩进与状态行对齐，后面空一行。
pub fn push_alert(out: &mut String, alert: Option<&str>) {
    if let Some(alert) = alert {
        for line in alert.lines() {
            *out += &format!("  {line}\n");
        }
        *out += "\n";
    }
}

/// 渲染示例区块：较短时左右对齐，包含较长命令时改为「# 说明 / 命令」两行格式，避免 80 列终端里出现难读的大段空白折行。
fn render_examples(out: &mut String, lang: Lang, s: crate::style::Style, examples: &[Example]) {
    let any_long = examples
        .iter()
        .any(|ex| display_width(pick(lang, ex.command)) > 34);
    if any_long {
        for (idx, ex) in examples.iter().enumerate() {
            if idx > 0 {
                *out += "\n";
            }
            *out += &format!(
                "  {}\n  {}\n",
                s.dim(&format!("# {}", pick(lang, ex.about))),
                s.accent(pick(lang, ex.command))
            );
        }
    } else {
        let rows: Vec<(&str, &str)> = examples
            .iter()
            .map(|ex| (pick(lang, ex.command), pick(lang, ex.about)))
            .collect();
        render_aligned_rows(out, &rows, |k| s.accent(k));
    }
}

/// 将 `(左列, 右列)` 按实际显示宽度自适应对齐输出；左列过长（超过 34 列）时说明另起一行，避免 80 列终端里挤成窄条。
fn render_aligned_rows(
    out: &mut String,
    rows: &[(&str, &str)],
    style_left: impl Fn(&str) -> String,
) {
    const MAX_LEFT_COL: usize = 34;
    let col = rows
        .iter()
        .map(|(left, _)| display_width(left))
        .filter(|w| *w <= MAX_LEFT_COL)
        .max()
        .unwrap_or(14)
        + 3;
    let indent = " ".repeat(2 + col);
    for (left, right) in rows {
        let styled = style_left(left);
        let w = display_width(left);
        let formatted_right = right.replace('\n', &format!("\n{indent}"));
        if w + 2 <= col {
            let gap = " ".repeat(col - w);
            *out += &format!("  {styled}{gap}{formatted_right}\n");
        } else {
            *out += &format!("  {styled}\n{indent}{formatted_right}\n");
        }
    }
}

fn pick(lang: Lang, pair: (&'static str, &'static str)) -> &'static str {
    match lang {
        Lang::Zh => pair.0,
        Lang::En => pair.1,
    }
}
