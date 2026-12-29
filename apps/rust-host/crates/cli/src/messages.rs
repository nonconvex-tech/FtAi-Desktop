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
    /// `--lang`、环境变量与存下的偏好里的写法，不分大小写；同时接受 `zh`/`en` 简写。
    pub fn parse(value: &str) -> Option<Lang> {
        match value.trim().to_ascii_lowercase().as_str() {
            "zh" | "zh-cn" | "zh_cn" => Some(Lang::Zh),
            "en" | "en-us" | "en_us" => Some(Lang::En),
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

/// 一种语言的全部文案，带着这次输出用的样式。
#[derive(Clone, Copy)]
pub struct Text {
    lang: Lang,
    style: Style,
    /// 桌面安装包里的 `ftai`：宿主在应用里，没有后台服务。
    desktop: bool,
}

impl Text {
    pub const fn new(lang: Lang, style: Style) -> Text {
        Text {
            lang,
            style,
            desktop: false,
        }
    }

    pub const fn of_desktop(self, desktop: bool) -> Text {
        Text { desktop, ..self }
    }

    pub fn desktop(self) -> bool {
        self.desktop
    }

    /// 命令连的是谁：后台服务，桌面安装包里是应用。句首与单独成项时用。
    pub fn service(self) -> &'static str {
        match (self.desktop, self.lang) {
            (true, _) => "FtAi Desktop",
            (false, Lang::Zh) => "后台服务",
            (false, Lang::En) => "Background service",
        }
    }

    /// 说到后台服务的整句，桌面安装包里换成应用的名字，与两边的汉字之间留空格。
    fn said(self, sentence: &str) -> String {
        if !self.desktop {
            return sentence.to_owned();
        }
        let said = [
            "The background service",
            "the background service",
            "Background service",
        ]
        .iter()
        .fold(
            sentence.replace("后台服务", " FtAi Desktop "),
            |said, name| said.replace(name, "FtAi Desktop"),
        );
        said.trim().to_owned()
    }

    pub fn style(self) -> Style {
        self.style
    }

    pub fn lang(self) -> Lang {
        self.lang
    }

    /// 引导查看顶层帮助。
    pub fn see_help(self) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("运行 {} 查看全部可用命令与示例。", s.accent("ftai --help")),
            format!(
                "Run {} to see available commands and examples.",
                s.accent("ftai --help")
            ),
        )
    }

    pub fn failed(self, reason: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}：{reason}", s.bad("执行失败")),
            format!("{}: {reason}", s.bad("Failed")),
        )
    }

    pub fn telemetry_disabled(self) -> String {
        self.style.marked(
            crate::style::Tone::Good,
            text!(
                self.lang,
                "桌面端匿名活跃统计已关闭。",
                "Anonymous activity statistics for FtAi Desktop are disabled.",
            ),
        )
    }

    pub fn telemetry_disable_failed(self) -> String {
        self.style.marked(
            crate::style::Tone::Bad,
            &self.said(text!(
                self.lang,
                "未能关闭匿名活跃统计。若后台服务正在运行，请在桌面端设置中关闭，或先停止后台服务再试。",
                "Could not disable anonymous activity statistics. If the background service is running, opt out in the desktop app's settings or stop the background service and retry.",
            )),
        )
    }

    // ── 后台服务生命周期 ──────────────────────────────────────────────────

    pub fn service_already_running(self, pid: u32) -> String {
        let state = text!(
            self.lang,
            format!("后台服务已在运行 (PID {pid})"),
            format!("Background service is already running (PID {pid})"),
        );
        self.style
            .marked(crate::style::Tone::Good, &self.said(&state))
    }

    pub fn service_started(self, pid: u32) -> String {
        let state = match (self.desktop, self.lang) {
            (true, Lang::Zh) => "FtAi Desktop 已打开".to_owned(),
            (true, Lang::En) => "FtAi Desktop is open".to_owned(),
            (false, Lang::Zh) => format!("后台服务已启动 (PID {pid})"),
            (false, Lang::En) => format!("Background service started (PID {pid})"),
        };
        self.style.marked(crate::style::Tone::Good, &state)
    }

    pub fn service_restarted(self, pid: u32) -> String {
        let state = text!(
            self.lang,
            format!("后台服务已重启 (PID {pid})"),
            format!("Background service restarted (PID {pid})"),
        );
        self.style
            .marked(crate::style::Tone::Good, &self.said(&state))
    }

    // ── 桌面安装包里的 ftai ───────────────────────────────────────────────

    pub fn opening_app(self) -> String {
        self.style.dim(text!(
            self.lang,
            "FtAi Desktop 未运行，正在打开…",
            "FtAi Desktop is not running. Opening it…"
        ))
    }

    pub fn app_not_running(self) -> String {
        self.style.marked(
            crate::style::Tone::Dim,
            text!(
                self.lang,
                "FtAi Desktop 未运行",
                "FtAi Desktop is not running"
            ),
        )
    }

    pub fn app_quit(self) -> String {
        self.style.marked(
            crate::style::Tone::Good,
            text!(self.lang, "FtAi Desktop 已退出", "FtAi Desktop has quit"),
        )
    }

    /// 没连上应用的原因。
    pub fn app_unreached(self, reason: &crate::desktop::Unreached) -> String {
        use crate::desktop::Unreached;
        match reason {
            Unreached::DevNotRunning => text!(
                self.lang,
                "开发版没有在运行，请先在仓库里运行 pnpm dev:electron".to_owned(),
                "The development app is not running. Run pnpm dev:electron in the repository first"
                    .to_owned(),
            ),
            Unreached::Open(error) => text!(
                self.lang,
                format!("无法打开 FtAi Desktop：{error}"),
                format!("Could not open FtAi Desktop: {error}"),
            ),
            Unreached::NotReady => text!(
                self.lang,
                "FtAi Desktop 还没有准备好。请查看应用窗口里的说明，准备好后重新运行这条命令"
                    .to_owned(),
                "FtAi Desktop is not ready yet. Check the app window, then run this command again once it is ready"
                    .to_owned(),
            ),
        }
    }

    pub fn serve_not_for_desktop(self) -> String {
        let start = self.style.accent("ftai start");
        text!(
            self.lang,
            format!("这条命令只用于没有桌面端的服务器。这台电脑上运行 {start} 打开 FtAi Desktop"),
            format!(
                "This command is only for servers without the desktop app. On this computer, run {start} to open FtAi Desktop"
            ),
        )
    }

    // ── 升级 ──────────────────────────────────────────────────────────────

    pub fn upgrade_desktop(self) -> String {
        text!(
            self.lang,
            "这份 ftai 随 FtAi Desktop 一起更新。请在应用的「设置 → 软件更新」中更新。".to_owned(),
            "This ftai is updated together with FtAi Desktop. Update it in the app under Settings → Software Update.".to_owned(),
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
                format!("未知选项：{option}"),
                format!("Unknown option: {option}"),
            ),
            BadArgs::MissingValue(option) => text!(
                self.lang,
                format!("{option} 后面需要跟一个值"),
                format!("{option} requires a value"),
            ),
            BadArgs::BadTimeout => text!(
                self.lang,
                "--timeout 必须是正数（单位：秒）".to_owned(),
                "--timeout must be a positive number of seconds".to_owned(),
            ),
            BadArgs::NotADirectory(path) => text!(
                self.lang,
                format!("--cwd 不是有效目录：{}", path.display()),
                format!("--cwd is not a directory: {}", path.display()),
            ),
            BadArgs::NoTask => text!(
                self.lang,
                "请提供要执行的任务内容，或通过标准输入（管道）传入".to_owned(),
                "Provide a task on the command line or pipe it via stdin".to_owned(),
            ),
            BadArgs::EmptyTask => text!(
                self.lang,
                "任务内容不能为空".to_owned(),
                "The task cannot be empty".to_owned()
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
            (Lang::Zh, "package_not_found") => "插件源上找不到这个包",
            (Lang::Zh, "version_not_found") => "插件源上找不到这个版本",
            (Lang::Zh, "dependency_unavailable") => "插件的依赖无法解析",
            (Lang::Zh, "release_cooldown") => "版本发布未满冷却期，暂时无法安装",
            (Lang::Zh, "build_script_blocked") => "插件包含被禁止的安装脚本或构建失败",
            (Lang::Zh, "registry_unreachable") => "暂时连不上插件源",
            (Lang::Zh, "registry_auth_required") => "插件源拒绝访问（需要权限）",
            (Lang::Zh, "tarball_corrupted") => "下载的插件包文件损坏或校验失败",
            (Lang::Zh, "disk_full") => "磁盘空间不足",
            (Lang::Zh, "install_files_in_use") => "插件文件被占用或没有写权限",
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
            (Lang::En, "package_not_found") => "Package not found on the plugin registry",
            (Lang::En, "version_not_found") => "Version not found on the plugin registry",
            (Lang::En, "dependency_unavailable") => "A plugin dependency could not be resolved",
            (Lang::En, "release_cooldown") => {
                "Blocked by the release cooldown policy for newly published versions"
            }
            (Lang::En, "build_script_blocked") => {
                "The plugin's install or build script was blocked or failed"
            }
            (Lang::En, "registry_unreachable") => "Cannot reach the plugin registry",
            (Lang::En, "registry_auth_required") => "Access to the plugin registry was denied",
            (Lang::En, "tarball_corrupted") => {
                "The downloaded plugin package is corrupted or failed verification"
            }
            (Lang::En, "disk_full") => "Not enough disk space",
            (Lang::En, "install_files_in_use") => "Plugin files are in use or not writable",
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

    /// 要的模型来源不可用（宿主的 `llm/provider-unavailable`）。`reason` 是注册方说明的原因码。
    pub fn provider_unavailable(self, provider: &str, reason: Option<&str>) -> String {
        let s = self.style;
        let route = s.bold(provider);
        let login = s.accent("ftai login");
        let models = s.accent("ftai models");
        let why = match (self.lang, reason) {
            (_, None) => {
                return text!(
                    self.lang,
                    format!(
                        "{}：{route}（运行 {models} 查看可用模型与来源）",
                        s.bad("找不到模型来源")
                    ),
                    format!(
                        "{} {route} (run {models} to list available providers)",
                        s.bad("Unknown model provider")
                    ),
                );
            }
            (Lang::Zh, Some("signed-out")) => format!("当前未登录，请先运行 {login}"),
            (Lang::Zh, Some("unreachable")) => "无法连接 FtAi 服务，获取模型列表失败".to_owned(),
            (Lang::Zh, Some("rejected")) => "服务端拒绝了模型列表请求".to_owned(),
            (Lang::Zh, Some("invalid-response")) => "服务端返回的模型列表格式异常".to_owned(),
            (Lang::Zh, Some("credential-missing")) => {
                format!("尚未配置模型凭据，请运行 {login} 补充")
            }
            (Lang::Zh, Some("no-models")) => "当前账号暂无可用模型".to_owned(),
            (Lang::Zh, Some("other-account")) => {
                format!("该模型来源不适用于当前登录账号，请运行 {models} 查看可用模型")
            }
            (Lang::Zh, Some("loading")) => "模型列表加载超时，请稍后重试".to_owned(),
            (Lang::En, Some("signed-out")) => format!("not signed in. Run {login} first"),
            (Lang::En, Some("unreachable")) => {
                "cannot reach the FtAi service to load models".to_owned()
            }
            (Lang::En, Some("rejected")) => {
                "the service rejected the model list request".to_owned()
            }
            (Lang::En, Some("invalid-response")) => {
                "the service returned an unreadable model list".to_owned()
            }
            (Lang::En, Some("credential-missing")) => {
                format!("model credentials are not configured yet. Run {login} to add them")
            }
            (Lang::En, Some("no-models")) => "this account has no available models".to_owned(),
            (Lang::En, Some("other-account")) => {
                format!(
                    "this provider is not available for the signed-in account; run {models} to check"
                )
            }
            (Lang::En, Some("loading")) => {
                "loading the model list timed out. Try again shortly".to_owned()
            }
            (_, Some(other)) => other.to_owned(),
        };
        text!(
            self.lang,
            format!("{}：{why}", s.bad(&format!("模型来源 {provider} 不可用"))),
            format!(
                "{}: {why}",
                s.bad(&format!("Model provider {provider} is unavailable"))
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
            None => self.said(&text!(
                self.lang,
                format!("{seconds} 秒到了，还没连上后台服务"),
                format!("Timed out after {seconds} s before reaching the background service"),
            )),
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
        let (on, status) = (s.accent("ftai remote on"), s.accent("ftai remote status"));
        text!(
            self.lang,
            format!("远程控制尚未连接：先运行 {on}，等待 {status} 显示已连接"),
            format!(
                "Remote control is not connected yet. Run {on} and wait until {status} shows connected"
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

    pub fn host_restarted(self) -> String {
        self.said(text!(
            self.lang,
            "后台服务中途重启了，请重新运行这条命令",
            "The background service restarted midway. Run the command again"
        ))
    }

    pub fn disconnected(self) -> String {
        self.said(text!(
            self.lang,
            "与后台服务的连接断了",
            "The connection to the background service was lost"
        ))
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

    // ── 状态 ──────────────────────────────────────────────────────────────

    /// `ftai remote status` 时后台服务没在跑：不替用户拉起，直接告诉怎么启动。
    pub fn host_not_running(self) -> String {
        let s = self.style;
        let start = s.accent("ftai start");
        let verb = if self.desktop {
            "打开"
        } else {
            "启动服务"
        };
        text!(
            self.lang,
            format!(
                "{}{}（运行 {start} {verb}）",
                s.bold(&format!("{}：", self.service())),
                s.warn("未运行")
            ),
            format!(
                "{} {} (run {start} to start it)",
                s.bold(&format!("{}:", self.service())),
                s.warn("not running")
            ),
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
            (Lang::Zh, "paused") => s.warn(self.remote_paused()),
            (Lang::En, "disabled") => s.dim("not connected"),
            (Lang::En, "connecting") => s.warn("connecting"),
            (Lang::En, "connected") => s.good("connected"),
            (Lang::En, "errored") => s.bad("connection error, will retry"),
            (Lang::En, "replaced") => {
                s.warn("another instance of this device holds the connection")
            }
            (Lang::En, "paused") => s.warn(self.remote_paused()),
            (_, other) => other.to_owned(),
        };
        text!(
            self.lang,
            format!("{}{status}", s.bold("连接：")),
            format!("{} {status}", s.bold("Connection:")),
        )
    }

    /// 这次的登录存不下来，远程控制停用着。
    pub fn remote_paused(self) -> &'static str {
        text!(
            self.lang,
            "暂时停用：本次登录信息没有保存",
            "paused: this sign-in is not saved"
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

    /// Linux 上命令沙箱用不了时的建议：没装时给出安装命令（`install`），装了用不了时给出排查命令；修好后运行 `ftai restart` 生效。
    pub fn sandbox_advice(self, state: &str, install: &str) -> Option<String> {
        let s = self.style;
        let (restart, check) = (
            s.accent("ftai restart"),
            s.accent("bwrap --ro-bind / / true"),
        );
        let advice = match (self.lang, state) {
            (Lang::Zh, "missing") => format!(
                "{}：远程执行命令前会逐条请你确认。安装命令沙箱（bubblewrap）后，安全命令可直接自动执行：\n\n    {}\n\n安装后运行 {restart} 生效。",
                s.warn("未启用命令沙箱"),
                s.accent(install),
            ),
            (Lang::Zh, "unusable") => format!(
                "{}：当前环境不支持沙箱隔离（常见于容器或限制了用户命名空间），远程执行命令前需逐条确认。可运行 {check} 查看原因，修复后运行 {restart} 生效。",
                s.warn("命令沙箱不可用"),
            ),
            (Lang::En, "missing") => format!(
                "{}: remote commands will ask for your approval each time. Install bubblewrap to run safe commands automatically inside a sandbox:\n\n    {}\n\nThen run {restart} to apply.",
                s.warn("Command sandbox is not enabled"),
                s.accent(install),
            ),
            (Lang::En, "unusable") => format!(
                "{}: bubblewrap cannot run in this environment (common in containers or restricted user namespaces), so remote commands will ask for approval. Run {check} to inspect why, then run {restart} once fixed.",
                s.warn("Command sandbox is unavailable"),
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
        let pair = s.accent("ftai pair");
        match (self.lang, pairing_required) {
            (Lang::Zh, true) => format!(
                "{}。新设备连接时，运行 {pair} 并输入对方显示的 6 位验证码",
                s.good("远程控制已开启")
            ),
            (Lang::Zh, false) => format!(
                "{}：同账号的设备可直接连接，无需配对确认",
                s.good("远程控制已开启")
            ),
            (Lang::En, true) => format!(
                "{}. When a new device connects, run {pair} and enter its 6-digit code",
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
            (_, "paused") => s.warn(&self.connection(status)),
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
    pub fn autostart(self, state: &ftai_linux_setup::autostart::State) -> String {
        use ftai_linux_setup::autostart::State;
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
        let off = s.accent("ftai remote off");
        text!(
            self.lang,
            format!(
                "{}下次重启后仍会自动启动；如需彻底关闭，请运行 {off}",
                s.dim("提示：开机自启仍处于开启状态，")
            ),
            format!(
                "{}it will start again on next boot. To disable permanently, run {off}",
                s.dim("Note: autostart is still enabled; ")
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

    /// 有设备在等本机确认配对时，`ftai`、`ftai status` 与 `ftai remote status` 最上面的提醒；`now` 是毫秒时间戳。没有时
    /// 为 None。
    pub fn pairing_alert(
        self,
        requests: &[crate::flow::PairingRequest],
        now: u64,
    ) -> Option<String> {
        if requests.is_empty() {
            return None;
        }
        let s = self.style;
        let heading = text!(self.lang, "! 待确认配对", "! Pairing request");
        let mut lines: Vec<String> = requests
            .iter()
            .map(|request| {
                let seconds = request.seconds_left(now);
                let device = s.bold(&request.device.name);
                text!(
                    self.lang,
                    format!("「{device}」正在请求配对（剩余 {seconds} 秒）"),
                    format!("\"{device}\" asks to pair ({seconds}s left)"),
                )
            })
            .collect();
        let (direct, wait) = (
            s.accent(text!(
                self.lang,
                "ftai pair <6位验证码>",
                "ftai pair <6-digit code>"
            )),
            s.accent("ftai pair"),
        );
        lines.push(text!(
            self.lang,
            format!("运行 {direct} 或 {wait} 完成确认"),
            format!("Run {direct} or {wait} to confirm"),
        ));
        let indent = " ".repeat(crate::help::display_width(heading) + 2);
        Some(format!(
            "{}  {}",
            s.warn(heading),
            lines.join(&format!("\n{indent}"))
        ))
    }

    /// `ftai pair <验证码>` 核对的是哪台设备的请求。
    pub fn pairing_requested(self, device: &str) -> String {
        let device = self.style.bold(device);
        text!(
            self.lang,
            format!("设备「{device}」请求配对"),
            format!("Device \"{device}\" asks to pair"),
        )
    }

    pub fn authorized(self, device: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!("{}「{}」", s.good("已授权"), s.bold(device)),
            format!("{} \"{}\"", s.good("Authorized"), s.bold(device)),
        )
    }

    pub fn no_pairing_request(self) -> String {
        let s = self.style;
        let pair = s.accent("ftai pair");
        text!(
            self.lang,
            format!(
                "{}。请在桌面端点击「重新连接」后重试，或运行 {pair} 等待",
                s.warn("当前没有等待确认的配对请求")
            ),
            format!(
                "{}. Click \"Reconnect\" in the desktop app and try again, or run {pair} to wait for one",
                s.warn("No pairing request is waiting for confirmation")
            ),
        )
    }

    /// 有几台设备同时在请求配对，又问不了用户是哪一台。
    pub fn pairing_ambiguous(self, count: usize) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}，请在终端里运行这条命令，选择要确认的设备",
                s.warn(&format!("有 {count} 台设备正在请求配对"))
            ),
            format!(
                "{}. Run this command in a terminal to choose the one to confirm",
                s.warn(&format!("{count} devices are asking to pair"))
            ),
        )
    }

    fn pairing_device_question(self, count: usize) -> String {
        text!(
            self.lang,
            format!("有 {count} 台设备正在请求配对，选择显示这个验证码的设备："),
            format!("{count} devices are asking to pair. Choose the one showing this code:"),
        )
    }

    /// 纯文本里选验证码属于哪一台设备：逐行列出，请用户输入序号。
    pub fn pairing_device_prompt(self, devices: &[crate::flow::Device]) -> String {
        let s = self.style;
        let mut out = format!("{}\n", self.pairing_device_question(devices.len()));
        for (index, device) in devices.iter().enumerate() {
            out += &format!(
                "  {}. {}  {}\n",
                index + 1,
                s.bold(&device.name),
                s.dim(&device.id)
            );
        }
        out + text!(
            self.lang,
            "输入序号后回车，直接回车取消：",
            "Type its number and press Enter, or just press Enter to cancel: "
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
        let devices = s.accent("ftai remote devices");
        text!(
            self.lang,
            format!(
                "{} {}（运行 {devices} 查看设备列表与 ID）",
                s.bad("找不到已配对设备"),
                s.bold(id)
            ),
            format!(
                "{} {} (run {devices} to list paired devices)",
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
        let devices = s.accent("ftai remote devices");
        text!(
            self.lang,
            format!(
                "{}：请先运行 {devices} 查看设备 ID",
                s.bad("需要指定设备 ID")
            ),
            format!(
                "{}: run {devices} first to see device IDs",
                s.bad("Device ID required")
            ),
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
                "{}：回到 FtAi 桌面端「接入 Linux 服务器」，重新生成命令再运行",
                s.bad("这条命令里的添加码已失效")
            ),
            format!(
                "{}: go back to \"Add Linux server\" in the FtAi desktop app, get a new command and run it",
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
        let command = s.accent("ftai language zh|en");
        text!(
            self.lang,
            format!(
                "{}{}。运行 {command} 切换语言",
                s.bold("当前语言："),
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
                "{}：{}（可选 zh / zh-CN、en / en-US）",
                s.bad("不支持的语言"),
                s.bold(value)
            ),
            format!(
                "{}: {} (use zh / zh-CN or en / en-US)",
                s.bad("Unknown language"),
                s.bold(value)
            ),
        )
    }

    /// `ftai pair` 给的验证码不是 6 位数字。
    pub fn bad_pairing_code(self, value: &str) -> String {
        let s = self.style;
        text!(
            self.lang,
            format!(
                "{}：{}（应为 6 位数字）",
                s.bad("验证码格式不正确"),
                s.bold(value)
            ),
            format!(
                "{}: {} (expected 6 digits)",
                s.bad("Invalid pairing code"),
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
            Autostart::AlreadyOn => self.autostart(&ftai_linux_setup::autostart::State::On {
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
            Prompt::PairingDevice { devices } => self.pairing_device_question(devices.len()),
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
        if self.desktop {
            return text!(
                self.lang,
                format!(
                    "这台电脑上另一份 FtAi（{other}）正在使用这里的数据。请先退出它，再运行这条命令"
                ),
                format!(
                    "Another FtAi installation ({other}) on this computer is using this data. Quit it first, then run this command again"
                ),
            );
        }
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
            Prompt::Device { devices } | Prompt::PairingDevice { devices } => {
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
            Some(
                Prompt::Revoke { .. } | Prompt::Takeover { .. } | Prompt::PairingDevice { .. },
            ) => text!(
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
                        format!("未启用（远程命令需逐条确认）；运行 {install} && ftai restart 开启")
                    }
                    (Lang::Zh, _) => {
                        "不可用（远程命令需逐条确认）；运行 ftai doctor 查看排查步骤".to_owned()
                    }
                    (Lang::En, "missing") => format!(
                        "not enabled (remote commands need approval); run {install} && ftai restart"
                    ),
                    (Lang::En, _) => {
                        "unavailable (remote commands need approval); run ftai doctor to diagnose"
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
    /// 桌面安装包里没有后台服务，说到它的句子换成应用的名字。
    #[test]
    fn the_desktop_app_stands_in_for_the_background_service() {
        let text = |lang, desktop| Text::new(lang, Style::PLAIN).of_desktop(desktop);
        assert_eq!(text(Lang::Zh, false).disconnected(), "与后台服务的连接断了");
        assert_eq!(
            text(Lang::Zh, true).disconnected(),
            "与 FtAi Desktop 的连接断了"
        );
        assert_eq!(
            text(Lang::Zh, true).timed_out(3.0, None),
            "3 秒到了，还没连上 FtAi Desktop"
        );
        assert_eq!(
            text(Lang::En, true).disconnected(),
            "The connection to FtAi Desktop was lost"
        );
    }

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

    /// `--lang` 与存下的写法认 zh / zh-CN / en / en-US，不分大小写。
    #[test]
    fn languages_are_parsed() {
        assert_eq!(Lang::parse("zh-CN"), Some(Lang::Zh));
        assert_eq!(Lang::parse("zh"), Some(Lang::Zh));
        assert_eq!(Lang::parse("EN-us"), Some(Lang::En));
        assert_eq!(Lang::parse("en"), Some(Lang::En));
        assert_eq!(Lang::parse("fr"), None);
        assert_eq!(Lang::parse(Lang::En.code()), Some(Lang::En));
    }
}
