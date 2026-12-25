//! 本机的安装：宿主按自己所在的位置找到应用的其余部分（插件运行时、内置 Skill、主程序等），不由拉起它的进程经环境变量给出，
//! 桌面端还是别的入口拉起都一样。
//!
//! 放置宿主可执行文件的脚本在它旁边写下 [`INSTALL_FILE`]：打包版由 `scripts/package/after-pack.cjs` 写进 `Resources/binaries/`，开发版由
//! `scripts/package/prepare-rust-host.mjs` 写进仓库的 `binaries/`，命令行安装包由 `scripts/package/package-cli.mjs` 写在宿主旁。里面是构建时才知道的值（版本、服务端地址、浏览器扩展开关）与应用其余
//! 部分相对这个文件的位置。没有这个文件的宿主（cargo 直接起的、测试起的）没有 TS 插件进程、内置 Skill 与钥匙串小助手，也不写
//! 日志文件、不报 Sentry。
//!
//! 下面几个环境变量照旧生效，给测试、开发工具与隔离的走查用；打包版的桌面端只在以 `--user-data-dir` 隔离时给出第一个：
//! - `FTAI_DESKTOP_USER_DATA`：桌面端的 userData（旧版偏好、设备标识；Windows 上日志也在里面）；
//! - `FTAI_DESKTOP_LOG_DIR`：应用日志目录；
//! - `FTAI_PLUGIN_RUNTIME`、`FTAI_NODE_EXECUTABLE`：TS 插件运行时与以 Node 方式运行它的可执行文件；
//! - `FTAI_APP_EXECUTABLE`、`FTAI_KEYRING_HELPER`：以 Node 方式运行钥匙串小助手的主程序与小助手脚本（Windows 上没有小助手，不用）；
//! - `FTAI_IMPORTER`：`1` 打开、`0` 关掉旧版数据导入，没给时只有打包版导入；
//! - `FTAI_SENTRY_ENABLED`：`1` 打开、`0` 关掉 Sentry，没给时只有发给用户的构建（打包版、命令行安装包）上报（同主进程）。

use std::path::{Path, PathBuf};

use serde::Deserialize;

/// 宿主可执行文件旁的安装说明。
pub const INSTALL_FILE: &str = "ftai-rust-host.json";
/// 宿主旁边的命令行工具（`crates/cli`）。
const CLI_NAME: &str = if cfg!(windows) { "ftai.exe" } else { "ftai" };

/// 安装的来历。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Channel {
    /// 安装包里的应用。
    Packaged,
    /// 仓库里的开发版（`pnpm dev:electron`）。
    Dev,
    /// 命令行安装包（`ftai`，装在没有桌面端的机器上）：没有应用主程序与钥匙串，凭据存在数据目录的文件里，日志写在数据目录的
    /// `logs/`，不导入旧版数据。
    Cli,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallFile {
    channel: Option<Channel>,
    edition: Option<ftai_plugin_ftai_account::ActivityEdition>,
    product_name: Option<String>,
    version: Option<String>,
    ftai_base_url: Option<String>,
    account_base_url: Option<String>,
    /// 浏览器扩展的强制开关：不写时跟随管理端开关，`true` 强制开、`false` 强制关。
    #[serde(default)]
    browser_extension: Option<bool>,
    #[serde(default)]
    paths: InstallPaths,
}

/// 应用其余部分相对安装说明所在目录的位置。
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InstallPaths {
    app: Option<PathBuf>,
    plugin_node: Option<PathBuf>,
    plugin_runtime: Option<PathBuf>,
    skills: Option<PathBuf>,
    packs: Option<PathBuf>,
    officecli: Option<PathBuf>,
    keyring_module: Option<PathBuf>,
    keyring_helper: Option<PathBuf>,
    computer_use: Option<PathBuf>,
}

/// 宿主所在的安装，路径都已是绝对路径。
#[derive(Debug, Clone, Default)]
pub struct Install {
    /// 没有安装说明时为 None。
    pub channel: Option<Channel>,
    /// 只有显式声明发行版的桌面安装包可参与匿名统计，开发、CLI 和旧版安装说明均不推断。
    pub activity_edition: Option<ftai_plugin_ftai_account::ActivityEdition>,
    /// 应用版本：终端的 TERM_PROGRAM_VERSION、反馈、账号、公告、远程控制与 Sentry 的 release。
    pub version: Option<String>,
    /// FTAI 服务端与账号服务的地址：构建时的 VITE_FTAI_BASE_URL、VITE_ACCOUNT_BASE_URL。
    pub ftai_base_url: Option<String>,
    pub account_base_url: Option<String>,
    /// Chrome 扩展的强制开关（能力键 `@ftai/browser-extension`）：None 时跟随管理端开关，`Some(true)` / `Some(false)` 固定开 / 关
    /// （开发与走查用的 `FTAI_BROWSER_EXTENSION=1` / `=0`）。
    pub browser_extension: Option<bool>,
    /// 应用主程序，以 Node 方式运行钥匙串小助手（Windows 上没有小助手，下面两项也没有）。
    pub app_executable: Option<PathBuf>,
    /// 钥匙串小助手脚本与它加载的 `@napi-rs/keyring` 原生模块。
    pub keyring_helper: Option<PathBuf>,
    pub keyring_module: Option<PathBuf>,
    /// TS 插件运行时目录（`@ftai/plugin-runtime`）与以 Node 方式运行它的可执行文件。
    pub plugin_runtime: Option<PathBuf>,
    pub plugin_node: Option<PathBuf>,
    /// 应用自带的 Skill 与能力包。
    pub skills_dir: Option<PathBuf>,
    pub packs_dir: Option<PathBuf>,
    /// 随包的 officecli，给 documents 插件。
    pub officecli: Option<PathBuf>,
    /// 电脑操控小程序的应用包，给 computer-use 插件拉起。没有时插件只连已经在运行的小程序。
    pub computer_use: Option<PathBuf>,
    /// 宿主旁边的命令行 `ftai`（三种安装都把它放在宿主旁边，项目规格文档），交给 TS 插件（`ctx.localInstall.cli`）。
    /// 不在时为 None。
    pub cli: Option<PathBuf>,
    /// 桌面端的 userData 与应用日志目录。
    pub user_data: Option<PathBuf>,
    pub log_dir: Option<PathBuf>,
}

impl Install {
    /// 读宿主可执行文件旁的安装说明，再叠上环境变量的覆盖。没有说明文件时只有环境变量给的那些；说明文件坏了时报错，宿主起不来，
    /// 免得带着一半的配置跑起来。
    pub fn load() -> anyhow::Result<Install> {
        let exe = std::env::current_exe()?;
        // 经符号链接起的宿主按真实位置找
        let exe = dunce::canonicalize(&exe).unwrap_or(exe);
        let dir = exe
            .parent()
            .ok_or_else(|| anyhow::anyhow!("the host executable has no parent directory"))?;
        let path = dir.join(INSTALL_FILE);
        let file = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|error| anyhow::anyhow!("{}: {error}", path.display()))?,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => InstallFile::default(),
            Err(error) => return Err(anyhow::anyhow!("{}: {error}", path.display())),
        };
        let mut install = Install::resolve(dir, file, &|name| std::env::var_os(name));
        install.cli = Some(dir.join(CLI_NAME)).filter(|cli| cli.is_file());
        Ok(install)
    }

    fn resolve(
        dir: &Path,
        file: InstallFile,
        env: &dyn Fn(&str) -> Option<std::ffi::OsString>,
    ) -> Install {
        let path = |relative: Option<PathBuf>| relative.map(|relative| dir.join(relative));
        let given = |name: &str| {
            env(name)
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
        };
        let paths = file.paths;
        let user_data = given("FTAI_DESKTOP_USER_DATA").or_else(|| {
            file.product_name
                .as_deref()
                .and_then(|product| default_user_data(product, env))
        });
        let log_dir = given("FTAI_DESKTOP_LOG_DIR").or_else(|| {
            file.product_name
                .as_deref()
                .and_then(|product| default_log_dir(product, user_data.as_deref(), env))
        });
        Install {
            channel: file.channel,
            activity_edition: file
                .edition
                .filter(|_| file.channel == Some(Channel::Packaged)),
            version: file.version,
            ftai_base_url: file.ftai_base_url,
            account_base_url: file.account_base_url,
            browser_extension: file.browser_extension,
            app_executable: given("FTAI_APP_EXECUTABLE").or_else(|| path(paths.app)),
            keyring_helper: given("FTAI_KEYRING_HELPER").or_else(|| path(paths.keyring_helper)),
            keyring_module: path(paths.keyring_module),
            plugin_runtime: given("FTAI_PLUGIN_RUNTIME").or_else(|| path(paths.plugin_runtime)),
            plugin_node: given("FTAI_NODE_EXECUTABLE").or_else(|| path(paths.plugin_node)),
            skills_dir: path(paths.skills),
            packs_dir: path(paths.packs),
            officecli: path(paths.officecli),
            computer_use: path(paths.computer_use),
            cli: None,
            user_data,
            log_dir,
        }
    }

    /// 电脑操控小程序监听的 socket。开发版自己的小程序用 `ftai-cu-dev.sock`，与正式版分开：
    /// 两份应用的系统授权互不影响，连错一个就操作不到目标机器上的窗口。
    ///
    /// 返回 `None` 时按正式版的默认名找（本用户临时目录下的 `ftai-cu.sock`，由插件自己算：
    /// 它已有一份与小程序一致的取法）。临时目录不用 `TMPDIR`——它跟着启动环境变，两边必须算出同一个路径。
    pub fn computer_use_socket(&self) -> Option<PathBuf> {
        if !self.dev() || self.computer_use.is_none() {
            return None;
        }
        #[cfg(target_os = "macos")]
        {
            let output = std::process::Command::new("/usr/bin/getconf")
                .arg("DARWIN_USER_TEMP_DIR")
                .output()
                .ok()?;
            let directory = String::from_utf8_lossy(&output.stdout).trim().to_string();
            if !output.status.success() || directory.is_empty() {
                return None;
            }
            Some(PathBuf::from(directory).join("ftai-cu-dev.sock"))
        }
        #[cfg(target_os = "windows")]
        {
            let dir = std::env::var_os("LOCALAPPDATA")
                .filter(|v| !v.is_empty())
                .map(|base| PathBuf::from(base).join("Temp"))
                .unwrap_or_else(std::env::temp_dir);
            Some(dir.join("ftai-cu-dev.sock"))
        }
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        {
            None
        }
    }

    /// 仓库里的开发版：出网代理、插件的设置文件与钥匙串条目用旧版开发构建的那一份，界面插件的启动图定时重算。
    pub fn dev(&self) -> bool {
        self.channel == Some(Channel::Dev)
    }

    /// 发给用户的构建（安装包里的应用、命令行安装包）：默认上报 Sentry，环境记为 production。
    pub fn released(&self) -> bool {
        matches!(self.channel, Some(Channel::Packaged | Channel::Cli))
    }

    /// 旧版数据导入：只在打包版里默认打开（开发版的 FTAI_HOME 是开发者本机真实的 ~/.ftai）。
    pub fn importer(&self) -> bool {
        match std::env::var("FTAI_IMPORTER").as_deref() {
            Ok("1") => true,
            Ok("0") => false,
            _ => self.channel == Some(Channel::Packaged),
        }
    }

    /// 旧版主进程的偏好：浏览器的「总是允许的网站」、一方插件的旧偏好与数据源的启用状态从这里导入一次。
    pub fn preferences_file(&self) -> Option<PathBuf> {
        self.user_data
            .as_ref()
            .map(|dir| dir.join("preferences.json"))
    }
}

fn home_dir(env: &dyn Fn(&str) -> Option<std::ffi::OsString>) -> Option<PathBuf> {
    env("HOME")
        .or_else(|| env("USERPROFILE"))
        .filter(|home| !home.is_empty())
        .map(PathBuf::from)
}

/// Electron 的 userData 默认位置：系统应用数据目录下以应用内部名命名的目录（`app.getPath("userData")`）。
fn default_user_data(
    product: &str,
    env: &dyn Fn(&str) -> Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    let app_data = if cfg!(target_os = "macos") {
        home_dir(env)?.join("Library").join("Application Support")
    } else if cfg!(windows) {
        match env("APPDATA").filter(|dir| !dir.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => home_dir(env)?.join("AppData").join("Roaming"),
        }
    } else {
        match env("XDG_CONFIG_HOME").filter(|dir| !dir.is_empty()) {
            Some(dir) => PathBuf::from(dir),
            None => home_dir(env)?.join(".config"),
        }
    };
    Some(app_data.join(product))
}

/// Electron 的应用日志目录（`app.getPath("logs")`）：macOS 上在 `~/Library/Logs/<应用名>`，不随 userData 改变；其他平台在
/// userData 下的 `logs`。
fn default_log_dir(
    product: &str,
    user_data: Option<&Path>,
    env: &dyn Fn(&str) -> Option<std::ffi::OsString>,
) -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        Some(home_dir(env)?.join("Library").join("Logs").join(product))
    } else {
        Some(user_data?.join("logs"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(json: &str, vars: &[(&str, &str)]) -> Install {
        let vars: Vec<(String, String)> = vars
            .iter()
            .map(|(name, value)| ((*name).to_owned(), (*value).to_owned()))
            .collect();
        let env = move |name: &str| {
            vars.iter()
                .find(|(key, _)| key == name)
                .map(|(_, value)| value.into())
        };
        Install::resolve(
            Path::new("/app/Resources/binaries"),
            serde_json::from_str(json).unwrap(),
            &env,
        )
    }

    /// 缺失发行版标记的旧包以及非桌面安装不得进入匿名统计。
    #[test]
    fn only_explicit_desktop_editions_participate() {
        use ftai_plugin_ftai_account::ActivityEdition;
        for channel in ["dev", "cli", "packaged"] {
            let json = format!(r#"{{"channel":"{channel}","edition":"oss"}}"#);
            assert_eq!(
                resolve(&json, &[]).activity_edition,
                (channel == "packaged").then_some(ActivityEdition::Oss)
            );
        }
        assert_eq!(
            resolve(r#"{"channel":"packaged","edition":"commercial"}"#, &[]).activity_edition,
            Some(ActivityEdition::Commercial)
        );
    }

    /// 说明文件里的位置相对它所在的目录；userData 与日志目录按应用名放在系统的位置。
    #[test]
    fn paths_are_relative_to_the_install_file() {
        let install = resolve(
            r#"{ "channel": "packaged", "productName": "FtAi Desktop", "version": "1.2.3",
                 "paths": { "pluginRuntime": "../host-runtime/plugin-runtime", "officecli": "officecli" } }"#,
            &[
                ("HOME", "/Users/u"),
                ("APPDATA", "C:\\Users\\u\\AppData\\Roaming"),
            ],
        );
        assert_eq!(install.channel, Some(Channel::Packaged));
        assert_eq!(install.version.as_deref(), Some("1.2.3"));
        assert_eq!(
            install.plugin_runtime.unwrap(),
            Path::new("/app/Resources/binaries/../host-runtime/plugin-runtime")
        );
        assert_eq!(
            install.officecli.unwrap(),
            Path::new("/app/Resources/binaries/officecli")
        );
        assert!(install.skills_dir.is_none());
        assert_eq!(install.activity_edition, None);
        let user_data = install.user_data.unwrap();
        assert!(
            user_data.ends_with("FtAi Desktop"),
            "{}",
            user_data.display()
        );
        let log_dir = install.log_dir.unwrap();
        if cfg!(target_os = "macos") {
            assert_eq!(log_dir, Path::new("/Users/u/Library/Logs/FtAi Desktop"));
        } else {
            assert_eq!(log_dir, user_data.join("logs"));
        }
    }

    /// 环境变量覆盖说明文件；桌面端以 `--user-data-dir` 隔离时给出的 userData 连带偏好文件一起换。
    #[test]
    fn the_environment_overrides_the_install_file() {
        let install = resolve(
            r#"{ "channel": "dev", "productName": "FtAi Desktop", "paths": { "pluginNode": "node" } }"#,
            &[
                ("HOME", "/Users/u"),
                ("FTAI_DESKTOP_USER_DATA", "/tmp/walk/userData"),
                ("FTAI_NODE_EXECUTABLE", "/usr/bin/node"),
            ],
        );
        assert!(install.dev());
        assert_eq!(
            install.plugin_node.as_deref(),
            Some(Path::new("/usr/bin/node"))
        );
        assert_eq!(
            install.preferences_file().unwrap(),
            Path::new("/tmp/walk/userData/preferences.json")
        );
    }

    /// 命令行安装包：没有应用名，也就没有桌面端的 userData 与日志目录；算发给用户的构建，不导入旧版数据。
    #[test]
    fn the_cli_install_has_no_desktop_directories() {
        let install = resolve(
            r#"{ "channel": "cli", "version": "1.2.3", "paths": { "skills": "skills" } }"#,
            &[("HOME", "/home/u")],
        );
        assert_eq!(install.channel, Some(Channel::Cli));
        assert!(install.released() && !install.dev());
        assert!(install.user_data.is_none() && install.log_dir.is_none());
        assert!(install.app_executable.is_none() && install.plugin_runtime.is_none());
        assert_eq!(
            install.skills_dir.unwrap(),
            Path::new("/app/Resources/binaries/skills")
        );
    }

    /// 浏览器扩展的强制开关是三态：不写 = 跟随管理端开关（None），`true` / `false` 固定开 / 关。
    #[test]
    fn the_browser_extension_switch_has_three_states() {
        assert_eq!(resolve("{}", &[]).browser_extension, None);
        assert_eq!(
            resolve(r#"{ "browserExtension": true }"#, &[]).browser_extension,
            Some(true)
        );
        assert_eq!(
            resolve(r#"{ "browserExtension": false }"#, &[]).browser_extension,
            Some(false)
        );
    }

    /// 没有说明文件：只有环境变量给的那些，没有 userData 与日志目录。
    #[test]
    fn without_an_install_file_only_the_environment_counts() {
        let install = resolve("{}", &[("HOME", "/Users/u")]);
        assert_eq!(install.channel, None);
        assert!(install.user_data.is_none() && install.log_dir.is_none());
        assert!(install.plugin_runtime.is_none());
    }

    /// 小程序的位置同样相对说明文件；开发版给的是绝对路径，原样保留。
    #[test]
    fn the_computer_use_app_is_relative_to_the_install_file() {
        let packaged = resolve(
            r#"{ "channel": "packaged", "paths": { "computerUse": "FtAi Computer Use.app" } }"#,
            &[],
        );
        assert_eq!(
            packaged.computer_use.unwrap(),
            Path::new("/app/Resources/binaries/FtAi Computer Use.app")
        );

        let dev = resolve(
            r#"{ "channel": "dev", "paths": { "computerUse": "/Users/u/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app" } }"#,
            &[],
        );
        assert_eq!(
            dev.computer_use.unwrap(),
            Path::new(
                "/Users/u/Library/Application Support/FtAi Computer Use Dev/FtAi Computer Use Dev.app"
            )
        );
    }
}
